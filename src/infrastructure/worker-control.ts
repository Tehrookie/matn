import { documentImageDimensions } from "../documents/image.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, rm } from "node:fs/promises";
import { createTemporaryRetention } from "./temporary-retention.js";
import { basename, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Pool } from "pg";
import type { PayloadStore } from "../ingestion/service.js";
import type { AcceptedPayloadStore } from "../artifacts/service.js";
import type { ExecutionClaim, ExecutionDispatcher, ExecutionRepository } from "../execution/service.js";
import type { CandidatePublication, ExecutionContext, WorkerControl, WorkerSnapshot } from "../execution/worker-control.js";
import { createUuidV7 } from "../shared/identity.js";
import { auditWorker, authorizeWorker, resolveWorkerAuthorization, type WorkerAction, type WorkerCredential } from "./worker-security.js";
import { validateInspection } from "../documents/contracts.js";
import { applyDocumentIrCorrections, documentIrToMarkdown, documentIrToRagProjection, validateDocumentIr } from "../documents/document-ir.js";
import { createExecutionArtifactAccess } from "./artifacts.js";
import { cloudTranscribeAdapterId } from "../execution/cloud-transcribe-models.js";
import { validateOcrEvidence } from "../execution/candidate-validation.js";
import { isValidTranscribeOutput, type TranscribeOutput } from "../media/transcribe.js";
import { DOCUMENT_OUTPUT_POLICIES } from "../documents/contracts.js";
import { MEDIA_OUTPUT_POLICIES } from "../media/contracts.js";
import { isValidMediaFetchResult, isValidMediaNormalizeResult } from "../media/contracts.js";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
interface InputPayload { key: string; sizeBytes: number; sha256: string }
interface StagedOutput { key: string; sha256: string; sizeBytes: number }

/** Local implementation owns DB, dispatcher and storage. No transport or Owner authority is exposed. */
export async function createLocalWorkerControl(dependencies: {
  pool: Pool;
  repository: ExecutionRepository;
  dispatcher: ExecutionDispatcher;
  payloadStore: PayloadStore & AcceptedPayloadStore;
  credential: WorkerCredential;
  leaseDurationMilliseconds?: number;
  scheduleEligibleJobs?: boolean;
}): Promise<WorkerControl> {
  const temporaryRetention = createTemporaryRetention(dependencies.pool,{payloadStore:dependencies.payloadStore});
  let lastTemporaryReconciliation = 0;
  const principal = await resolveWorkerAuthorization(dependencies.pool, dependencies.credential);
  const snapshotId = createUuidV7();
  const leaseDuration = dependencies.leaseDurationMilliseconds ?? 120_000;
  let snapshot: WorkerSnapshot | undefined;
  async function guarded<T>(action: WorkerAction, perform: () => Promise<T>): Promise<T> {
    try { return await perform(); }
    catch (error) {
      await auditWorker(dependencies.pool, principal, action, "denied");
      throw error;
    }
  }
  async function authorized<T>(action: WorkerAction, perform: (client: import("pg").PoolClient) => Promise<T>): Promise<T> {
    return guarded(action, async () => {
      const client = await dependencies.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        await authorizeWorker(client, principal, action);
        const result = await perform(client);
        await client.query("COMMIT");
        return result;
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    });
  }
  return {
    async register(input) {
      await authorized("WorkerRegister", async client => {
        if (input.workerInstanceId !== principal.workerInstanceId || input.schemaVersion !== "worker-capability-snapshot-v1"
          || input.executionEnvironment !== "Local" || !input.runtimeRevision || input.runtimeRevision.endsWith("-unavailable")
          || (input.cpuProfile !== undefined && input.cpuProfile !== "ampere-a1")
          || !Array.isArray(input.adapters) || !Array.isArray(input.runtimeAssets) || !Array.isArray(input.resourceClasses)
          || [input.capacity.cpuCores, input.capacity.memoryBytes, input.capacity.temporaryStorageBytes].some(value => !Number.isFinite(value) || value <= 0)) throw new Error("worker_snapshot_invalid");
        const copy: WorkerSnapshot = { schemaVersion: input.schemaVersion, workerInstanceId: input.workerInstanceId,
          executionEnvironment: input.executionEnvironment, runtimeRevision: input.runtimeRevision,
          adapters: structuredClone(input.adapters), runtimeAssets: structuredClone(input.runtimeAssets),
          resourceClasses: [...input.resourceClasses], capacity: { ...input.capacity },
          ...(input.cpuProfile ? { cpuProfile: input.cpuProfile } : {}) };
        if (snapshot && !isDeepStrictEqual(snapshot, copy)) throw new Error("worker_snapshot_immutable");
        const existing = await client.query<{ id: string; snapshot: WorkerSnapshot }>(`SELECT id, snapshot
          FROM execution.worker_capability_snapshots WHERE worker_instance_id=$1 AND client_identity_id=$2`,
        [principal.workerInstanceId, principal.clientIdentityId]);
        if (existing.rows[0]) {
          if (!isDeepStrictEqual(existing.rows[0].snapshot, copy)) throw new Error("worker_snapshot_immutable");
        } else {
          await client.query(`INSERT INTO execution.worker_capability_snapshots
            (id,worker_instance_id,execution_environment,snapshot,observed_at,created_at,client_identity_id)
            VALUES ($1,$2,'Local',$3::jsonb,clock_timestamp(),clock_timestamp(),$4)`,
          [snapshotId, principal.workerInstanceId, JSON.stringify(copy), principal.clientIdentityId]);
        }
        snapshot = copy;
      });
    },
    async claim(input) {
      if (!snapshot) throw new Error("worker_not_registered");
      // Authenticate even when the queue is empty, and before consuming an IDs-only notification.
      await authorized("WorkerClaim", async () => undefined);
      if (process.env.ARTIFACT_RETENTION_ENABLED === "1" && Date.now()-lastTemporaryReconciliation>60_000) {
        await temporaryRetention.reconcile();
        lastTemporaryReconciliation=Date.now();
      }
      const message = await dependencies.dispatcher.receive(input.timeoutSeconds);
      if (!message) return { received: false };
      const available = input.availability.available;
      if ([available.cpuCores, available.memoryBytes, available.temporaryStorageBytes].some(value => !Number.isFinite(value) || value < 0)) throw new Error("worker_availability_invalid");
      const now = new Date();
      const registered = await dependencies.pool.query<{ id: string }>(`SELECT id FROM execution.worker_capability_snapshots
        WHERE worker_instance_id=$1 AND client_identity_id=$2`, [principal.workerInstanceId, principal.clientIdentityId]);
      const claim = await guarded("WorkerClaim", () => dependencies.repository.claim({ message,
        attemptId: createUuidV7(), leaseToken: createUuidV7(), workerInstanceId: principal.workerInstanceId,
        now, leasedUntil: new Date(now.getTime() + leaseDuration), argv: ["sandbox-exec"],
        workerCapabilitySnapshotId: registered.rows[0]!.id,
        workerCapabilitySnapshot: { ...snapshot!, ...input.availability },
        workerAuthorization: principal, scheduleEligibleJobs: dependencies.scheduleEligibleJobs ?? true }));
      if (!claim) return { received: true, execution: null };
      const workDirectory = await temporaryRetention.register(claim.attemptId);
      const context = makeContext(claim, workDirectory);
      const { inputStorageKey, inputBundleMembers, workerAuthorization, inputArtifactId, inputSha256, ...info } = claim;
      const primary = createUuidV7();
      const inputs = new Map<string, InputPayload>([[primary, { key: inputStorageKey, sizeBytes: claim.inputSizeBytes, sha256: inputSha256! }]]);
      const members = inputBundleMembers?.map(member => {
        const reference = createUuidV7();
        inputs.set(reference, { key: member.storageKey, sizeBytes: member.sizeBytes, sha256: member.sha256! });
        return { reference, sizeBytes: member.sizeBytes };
      });
      context.setInputs(inputs);
      return { received: true, execution: { claim: { ...structuredClone(info), input: { reference: primary, sizeBytes: claim.inputSizeBytes },
        ...(members ? { inputBundleMembers: members } : {}) }, context: context.api } };
    },
  };

  function makeContext(claim: ExecutionClaim, workDirectory: string) {
    let closed = false;
    let resumeVerified = !claim.resumeCheckpointId;
    let inputs = new Map<string, InputPayload>();
    const outputs = new Map<string, StagedOutput>();
    let stagedBytes = 0;
    let stagedFiles = 0;
    const maximumStagedFiles = 32;
    let staging = Promise.resolve();
    async function serialized<T>(perform: () => Promise<T>): Promise<T> {
      const previous = staging;
      let release!: () => void;
      staging = new Promise<void>(resolve => { release = resolve; });
      await previous;
      try { return await perform(); } finally { release(); }
    }
    const budget = claim.resourceAllocation.temporaryStorageBytes;
    async function active<T>(action: WorkerAction, perform: (client: import("pg").PoolClient, cancellation: boolean) => Promise<T>, allowCancellation = false): Promise<T> {
      if (closed) throw new Error("execution_context_closed");
      if (!resumeVerified && ["WorkerStageInput","WorkerStageOutput","WorkerPublishCandidate"].includes(action)) throw new Error("checkpoint_invalid");
      return authorized(action, async client => {
        const result = await client.query<{ cancellation: boolean }>(`SELECT job.cancellation_requested_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM execution.control_requests WHERE job_id=job.id AND request_type='Cancellation' AND status='Pending') AS cancellation
          FROM execution.jobs job JOIN execution.job_attempts attempt ON attempt.job_id=job.id
          WHERE job.id=$1 AND job.operation_run_id=$2 AND job.status='Running'
            AND job.lease_token=$3 AND job.lease_generation=$4 AND job.leased_until >= clock_timestamp()
            AND job.deadline_at > clock_timestamp()
            AND job.created_at + job.elapsed_retry_budget_ms * interval '1 millisecond' > clock_timestamp()
            AND (attempt.execution_deadline_at IS NULL OR attempt.execution_deadline_at > clock_timestamp())
            AND attempt.id=$5 AND attempt.status='Running' AND attempt.lease_generation=job.lease_generation
            AND attempt.worker_instance_id=$6 AND attempt.worker_client_identity_id=$7
            AND attempt.worker_authorization_grant_id=$8 FOR SHARE OF job, attempt`,
        [claim.jobId, claim.operationRunId, claim.leaseToken, claim.leaseGeneration, claim.attemptId,
          principal.workerInstanceId, principal.clientIdentityId, principal.authorizationGrantId]);
        const row = result.rows[0];
        if (!row) throw new Error("stale_execution_result");
        if (row.cancellation && !allowCancellation) throw new Error("execution_cancelled");
        return perform(client, row.cancellation);
      });
    }
    function output(reference: string, sha256: string, sizeBytes: number): StagedOutput {
      const value = outputs.get(reference);
      if (!value || value.sha256 !== sha256 || value.sizeBytes !== sizeBytes) throw new Error("candidate_reference_invalid");
      return value;
    }
    const api: ExecutionContext = {
      workDirectory,
      async stageInput(reference, fileName) {
        return serialized(() => active("WorkerStageInput", async client => {
          if (stagedFiles >= maximumStagedFiles) throw new Error("attempt_staging_limit");
          const input = inputs.get(reference);
          if (!input) throw new Error("artifact_reference_invalid");
          const artifacts = createExecutionArtifactAccess(client);
          const live = claim.inputArtifactId ? await artifacts.findInput(claim.inputArtifactId) : null;
          if (!live) throw new Error("input_artifact_unavailable");
          const members = await artifacts.findBundlePayloads(live.id);
          if (live.availableBundleMemberCount !== live.bundleMemberCount
            || ![live, ...members].some(item => item.storageKey === input.key && item.sha256 === input.sha256)) throw new Error("input_artifact_unavailable");
          if (await realpath(workDirectory) !== workDirectory) throw new Error("invalid_staging_path");
          if (basename(fileName) !== fileName || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(fileName)) throw new Error("invalid_staging_path");
          if (input.sizeBytes > budget - stagedBytes) throw new Error("attempt_storage_limit");
          const path = join(workDirectory, fileName);
          const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          let size = 0;
          const hash = createHash("sha256");
          try {
            const content = await dependencies.payloadStore.read(input.key);
            for await (const chunk of content) {
              size += chunk.byteLength;
              if (size > input.sizeBytes || size > budget - stagedBytes) throw new Error("attempt_storage_limit");
              hash.update(chunk);
              await file.writeFile(chunk);
            }
            if (size !== input.sizeBytes || hash.digest("hex") !== input.sha256) throw new Error("input_payload_integrity_mismatch");
            stagedBytes += size;
            stagedFiles += 1;
            return path;
          } catch (error) { await rm(path, { force: true }); throw error; }
          finally { await file.close(); }
        }));
      },
      async stageOutput(source) {
        return serialized(() => active("WorkerStageOutput", async () => {
          if (stagedFiles >= maximumStagedFiles) throw new Error("attempt_staging_limit");
          if (await realpath(workDirectory) !== workDirectory) throw new Error("invalid_staging_path");
          const reference = createUuidV7();
          const key = `candidate/${claim.attemptId}/${reference}`;
          const hash = createHash("sha256");
          let sizeBytes = 0;
          let file: Awaited<ReturnType<typeof open>> | undefined;
          try {
            let content: AsyncIterable<Uint8Array>;
            if (source instanceof Uint8Array) content = (async function* () { yield source; })();
            else {
              const path = resolve(source.path);
              const canonical = await realpath(path);
              if (!path.startsWith(workDirectory + sep) || canonical !== path) throw new Error("invalid_staging_path");
              file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
              const stat = await file.stat();
              if (!stat.isFile()) throw new Error("invalid_staging_file");
              if (stat.size > budget - stagedBytes) throw new Error("attempt_storage_limit");
              content = file.createReadStream({ autoClose: false });
            }
            const bounded = async function* () {
              for await (const chunk of content) {
                sizeBytes += chunk.byteLength;
                if (sizeBytes > budget - stagedBytes) throw new Error("attempt_storage_limit");
                hash.update(chunk);
                yield chunk;
              }
            };
            await temporaryRetention.registerStaging(workDirectory,key);
            await dependencies.payloadStore.writeQuarantine(key, bounded(), budget - stagedBytes);
            const sha256 = hash.digest("hex");
            outputs.set(reference, { key, sha256, sizeBytes });
            stagedBytes += sizeBytes;
            stagedFiles += 1;
            return reference;
          } catch (error) { await dependencies.payloadStore.discardQuarantine(key); throw error; }
          finally { await file?.close(); }
        }));
      },
      async heartbeat(input) {
        if (closed) throw new Error("execution_context_closed");
        const now = new Date();
        return guarded("WorkerHeartbeat", () => dependencies.repository.heartbeat({ ...input, claim,
          observedAt: now, leasedUntil: new Date(now.getTime() + leaseDuration) }));
      },
      async observeControl() {
        return active("WorkerObserveControl", async (client, cancellation) => {
          if (cancellation) return "Cancel";
          const hold = await client.query("SELECT 1 FROM execution.control_requests WHERE job_id=$1 AND request_type='Hold' AND status='Pending'",[claim.jobId]);
          return hold.rowCount ? "Hold" : "Continue";
        }, true);
      },
      async beginValidation(input) {
        if (!resumeVerified) throw new Error("checkpoint_invalid");
        if (closed) throw new Error("execution_context_closed");
        await guarded("WorkerPublishCandidate", () => dependencies.repository.beginValidation({ ...input, claim, startedAt: new Date() }));
      },
      async rejectCandidate(input) {
        if (closed) throw new Error("execution_context_closed");
        await guarded("WorkerPublishCandidate", () => dependencies.repository.rejectCandidate({ ...input, claim, completedAt: new Date() }));
      },
      async failAttempt(input) {
        if (closed) throw new Error("execution_context_closed");
        await guarded("WorkerReportFailure", () => dependencies.repository.failAttempt({ ...input, claim, completedAt: new Date() }));
      },
      async publishCandidate(publication) {
        const input = structuredClone(publication);
        return serialized(() => guarded("WorkerPublishCandidate", async () => {
          // References resolve only within this context. No caller-supplied storage metadata is trusted.
          await active("WorkerPublishCandidate", async () => undefined);
          const primary = output(input.outputReference, input.outputSha256, input.outputSizeBytes);
          const additional = (input.additionalOutputs ?? []).map(item => ({ ...item,
            storageKey: output(item.reference, item.sha256, item.sizeBytes).key }));
          const media = claim.capability === "MediaFetch" || claim.capability === "MediaNormalize";
          const primaryBytes = media ? undefined : await collect(primary);
          if (media) await verifyBytes(primary);
          const additionalBytes = new Map<string, Buffer>();
          for (const item of input.additionalOutputs ?? []) additionalBytes.set(item.outputPort === "images" ? `images:${item.artifactId}` : item.outputPort,
            await collect(output(item.reference, item.sha256, item.sizeBytes), item.outputPort === "searchablePdf" ? 512 * 1024 ** 2 : undefined));
          await validateCandidate(claim, input, primary, primaryBytes, additionalBytes);
          // Promotion follows successful integrity/semantic validation. DB adoption retains its own atomic fences.
          const promoted = await dependencies.payloadStore.acceptQuarantine(primary.key, primary.sha256);
          // Content-addressed dedup may return a pre-existing object. Verify the actual adopted bytes too.
          await verifyBytes({ ...primary, key: promoted });
          const promotedAdditional: NonNullable<Parameters<ExecutionRepository["finalizeSuccess"]>[0]["additionalOutputs"]> = [];
          for (const item of additional) {
            const storageKey = await dependencies.payloadStore.acceptQuarantine(item.storageKey, item.sha256);
            await verifyBytes({ key: storageKey, sha256: item.sha256, sizeBytes: item.sizeBytes });
            promotedAdditional.push({ ...item, storageKey });
          }
          await dependencies.repository.finalizeSuccess({ ...input, claim,
            outputStorageKey: promoted, additionalOutputs: promotedAdditional, completedAt: new Date() });
        }));
      },
      async checkpoint(input) {
        if (!claim.checkpointProtocol || !input || !dependencies.repository.saveCheckpoint) {
          await api.observeControl();
          throw new Error("checkpoint_not_supported");
        }
        const checkpoint = { schemaId:input.schemaId, version:input.version, payload:Buffer.from(input.payload) };
        return serialized(async () => {
          if (closed) throw new Error("execution_context_closed");
          return guarded("WorkerCheckpoint", () => dependencies.repository.saveCheckpoint!({ claim, checkpoint, now: new Date() }));
        });
      },
      async restoreCheckpoint() {
        if (closed) throw new Error("execution_context_closed");
        if (!dependencies.repository.restoreCheckpoint) return null;
        const bytes = await guarded("WorkerCheckpoint", () => dependencies.repository.restoreCheckpoint!({ claim,now:new Date() }));
        if (claim.resumeCheckpointId && !bytes) throw new Error("checkpoint_invalid");
        resumeVerified = true;
        return bytes;
      },
      async close() {
        await serialized(async () => {
          closed = true;
          for (const item of outputs.values()) await dependencies.payloadStore.discardQuarantine(item.key);
          await rm(workDirectory, { recursive: true, force: true });
          await temporaryRetention.markCleaned(workDirectory);
        });
      },
    };
    async function collect(value: StagedOutput, maximumBytes = 64 * 1024 ** 2): Promise<Buffer> {
      if (value.sizeBytes > Math.min(maximumBytes, claim.resourceAllocation.memoryBytes / 2)) throw new Error("candidate_validation_limit");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of await dependencies.payloadStore.read(value.key)) {
        size += chunk.byteLength;
        if (size > value.sizeBytes) throw new Error("candidate_payload_integrity_mismatch");
        chunks.push(Buffer.from(chunk));
      }
      const bytes = Buffer.concat(chunks);
      if (size !== value.sizeBytes || digest(bytes) !== value.sha256) throw new Error("candidate_payload_integrity_mismatch");
      return bytes;
    }
    async function verifyBytes(value: StagedOutput) {
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of await dependencies.payloadStore.read(value.key)) {
        size += chunk.byteLength;
        if (size > value.sizeBytes) throw new Error("candidate_payload_integrity_mismatch");
        hash.update(chunk);
      }
      if (size !== value.sizeBytes || hash.digest("hex") !== value.sha256) throw new Error("candidate_payload_integrity_mismatch");
    }
    async function validateCandidate(claim: ExecutionClaim, input: CandidatePublication, primary: StagedOutput,
      bytes: Buffer | undefined, additional: Map<string, Buffer>) {
      const capability = claim.capability;
      const result = input.normalizedResult;
      const invalid = () => { throw new Error("candidate_validation_failed"); };
      const policies = { ...DOCUMENT_OUTPUT_POLICIES, ...MEDIA_OUTPUT_POLICIES };
      if (!capability) return invalid();
      const policy = policies[capability];
      if (input.primaryMediaType && input.primaryMediaType !== policy.primaryMediaType
        && capability !== "MediaFetch") return invalid();
      const expectedPorts: Record<string, string> = capability === "ExtractDigitalPdf" ? { markdown: "text/markdown; charset=utf-8" }
        : capability === "CorrectDocumentIr" ? { markdown: "text/markdown; charset=utf-8", ragProjection: "application/vnd.personal-platform.rag-projection+json" }
        : capability === "OcrScannedPdf" ? { searchablePdf: "application/pdf" }
        : capability === "Transcribe" ? { scoringView: "text/plain; charset=utf-8" } : {};
      const imageOutputs = (input.additionalOutputs ?? []).filter(item => item.outputPort === "images");
      const ordinaryOutputs = (input.additionalOutputs ?? []).filter(item => item.outputPort !== "images");
      const allIds = [input.outputArtifactId, ...(input.additionalOutputs ?? []).map(o => o.artifactId)];
      const descriptorIds = [input.contentDescriptorId, ...(input.additionalOutputs ?? []).map(o => o.contentDescriptorId)];
      if (new Set(allIds).size !== allIds.length || new Set(descriptorIds).size !== descriptorIds.length
        || Object.keys(expectedPorts).length !== ordinaryOutputs.length
        || ordinaryOutputs.some(item => expectedPorts[item.outputPort] !== item.mediaType)
        || additional.size !== Object.keys(expectedPorts).length + imageOutputs.length
        || (imageOutputs.length && !["ExtractDigitalPdf", "OcrScannedPdf"].includes(capability))) return invalid();
      if (capability === "InspectPdf") {
        const inspection = validateInspection(result);
        if (!inspection || inspection.encrypted || !isDeepStrictEqual(JSON.parse(bytes!.toString("utf8")), result)
          || !isDeepStrictEqual(validateInspection(input.rawEvidence), inspection)) return invalid();
      } else if (["ExtractDigitalPdf", "OcrScannedPdf", "CorrectDocumentIr", "DeriveMarkdown"].includes(capability)) {
        const ir = validateDocumentIr(result as import("../documents/document-ir.js").DocumentIr);
        const images = ir.elements.filter(e => e.image?.artifactId).map(e => e.image!);
        if (["CorrectDocumentIr", "DeriveMarkdown"].includes(capability)) {
          const source = [...inputs.values()][0];
          if (!source) return invalid();
          const sourceIr = validateDocumentIr(JSON.parse((await collect(source)).toString("utf8")));
          const expectedIr = capability === "CorrectDocumentIr" ? applyDocumentIrCorrections(sourceIr, claim.corrections ?? []) : sourceIr;
          if (!isDeepStrictEqual(expectedIr, ir)) return invalid();
          for (const image of images) {
            const descriptor = image.contentDescriptor!;
            const live = await active("WorkerPublishCandidate", client => createExecutionArtifactAccess(client).findInput(image.artifactId!));
            if (!live || live.mediaType !== descriptor.mediaType || live.sha256 !== descriptor.sha256 || live.sizeBytes !== descriptor.sizeBytes) return invalid();
            const imageBytes = await collect({ key: live.storageKey, sizeBytes: live.sizeBytes, sha256: live.sha256 });
            const dimensions = documentImageDimensions(imageBytes);
            if (image.width !== dimensions.width || image.height !== dimensions.height) return invalid();
          }
        } else {
          if (new Set(images.map(i => i.artifactId)).size !== imageOutputs.length) return invalid();
          for (const image of images) {
            const output = imageOutputs.find(o => o.artifactId === image.artifactId);
            const descriptor = image.contentDescriptor!;
            if (!output || output.mediaType !== "image/png" || output.contentDescriptorId !== descriptor.id
              || output.sha256 !== descriptor.sha256 || output.sizeBytes !== descriptor.sizeBytes) return invalid();
            const dimensions = documentImageDimensions(additional.get(`images:${output.artifactId}`)!);
            if (image.width !== dimensions.width || image.height !== dimensions.height) return invalid();
          }
        }
        if (capability === "DeriveMarkdown") {
          if (bytes!.toString("utf8") !== documentIrToMarkdown(ir)) return invalid();
        } else if (!isDeepStrictEqual(JSON.parse(bytes!.toString("utf8")), ir)) return invalid();
        if (additional.has("markdown") && additional.get("markdown")!.toString("utf8") !== documentIrToMarkdown(ir)) return invalid();
        if (additional.has("ragProjection") && !isDeepStrictEqual(JSON.parse(additional.get("ragProjection")!.toString("utf8")), documentIrToRagProjection(ir))) return invalid();
        if (capability === "OcrScannedPdf" && !isDeepStrictEqual(ir, validateOcrEvidence(input.rawEvidence, additional.get("searchablePdf")!,
          claim.effectiveSettings?.profile as "Fast" | "Balanced" | "Quality", { id: claim.adapterId!, revision: claim.adapterRevision! }))) return invalid();
      } else if (capability === "MediaFetch" || capability === "MediaNormalize") {
        const media = result as import("../media/contracts.js").MediaFetchResult;
        if (!(capability === "MediaFetch" ? isValidMediaFetchResult(media) : isValidMediaNormalizeResult(result as import("../media/contracts.js").MediaNormalizeResult))
          || media.sha256 !== primary.sha256 || media.sizeBytes !== primary.sizeBytes
          || capability === "MediaFetch" && input.primaryMediaType !== media.mediaType) return invalid();
      } else if (capability === "Transcribe") {
        const transcribe = result as import("../media/transcribe.js").TranscribeResult;
        const cloud = claim.adapterId === cloudTranscribeAdapterId;
        const settings = claim.effectiveSettings ?? {};
        if (!isValidTranscribeOutput({ result: transcribe, evidence: input.rawEvidence as TranscribeOutput["evidence"],
          strictTranscript: bytes!.toString("utf8"), normalizedScoringView: additional.get("scoringView")!.toString("utf8"), warnings: input.warnings }, {
          profile: settings.profile as "Quality" | "Cloud", model: String(settings.model), modelRevision: String(settings.modelRevision),
          computeType: cloud ? null : settings.computeType as "int8_float32", beamSize: cloud ? null : Number(settings.beamSize),
          vad: cloud ? null : settings.vad === true, vadConfig: typeof settings.vadConfig === "string" ? settings.vadConfig : null,
          adapter: { id: claim.adapterId!, revision: claim.adapterRevision! } })) return invalid();
      } else return invalid();
    }
    return { api, setInputs(value: typeof inputs) { inputs = value; } };
  }
}
