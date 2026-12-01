import { operationDiagnostics, type DiagnosticFacts } from "../execution/diagnostics.js";
import { documentNormalizer, documentNormalizerAsset } from "../execution/ocr-normalizer.js";
import { checkpointProtocol, checkpointDigest, payloadDigest, validCheckpointState } from "../execution/checkpoint.js";
import { createUuidV7 } from "../shared/identity.js";
import { attemptExecutionMilliseconds, elapsedBudgetAvailable } from "../execution/timeouts.js";
import { authorizeWorker } from "./worker-security.js";
import { DOCUMENT_OUTPUT_POLICIES } from "../documents/contracts.js";
import { MEDIA_OUTPUT_POLICIES } from "../media/contracts.js";
import { createExecutionArtifactAccess } from "./artifacts.js";
import type { ExecutionArtifactInput } from "../artifacts/service.js";
import { isDeepStrictEqual } from "node:util";
import { cloudModelForRevision, cloudTranscribeAdapterId } from "../execution/cloud-transcribe-models.js";
import { createCloudTranscribePlan } from "../execution/cloud-transcribe-config.js";
import { ocrNormalizerAsset } from "../execution/ocr-normalizer.js";
import { whisperAudioDecoder } from "../media/whisper-audio-decoder.js";
import type { Pool, PoolClient } from "pg";

import {
  ExecutionError,
  type ClientEvent,
  type ClientEventPayloads,
  type DispatchMessage,
  type ExecutionFailureCode,
  type ExecutionCapability,
  type ExecutionClaim,
  type ExecutionRepository,
  type OperationProgress,
  type ResourceUsage,
  type OperationRunPhase,
  type OperationStatusReason,
  type OperationRunView,
} from "../execution/service.js";
import {
  decideAdmission,
  localExecutionRuntimeRevision,
  resourceRequirement,
  type ResourceAllocation,
  type ResourceClass,
  type ResourceRequirement,
} from "../execution/admission-control.js";
import { pdfExecutionFingerprint } from "../execution/fingerprint.js";
import { WHISPER_MODEL_REVISIONS } from "../execution/adapters/whisper-sandbox.js";
import { areResultCachePayloadsPresent, orchestrateResultCache } from "../execution/result-cache.js";
import {
  ProviderSelectionError,
  selectProvider,
  type ProviderCandidate,
  type ProviderExclusion,
  type ProviderSelection,
  type ProviderSelectionReason,
} from "../providers/selection.js";
import { ProviderError } from "../providers/service.js";
import { createAzureDisclosurePlan, estimatedMaximumCost, type AzureDestination } from "../execution/azure-config.js";
import { matchingEasyModeGrant } from "./easy-mode.js";

interface OperationRunRow {
  schema_version: "operation-run-v1";
  id: string;
  input_artifact_id: string;
  resource_version: string;
  job_id: string | null;
  job_status: string | null;
  job_replay_safety: string | null;
  checkpoint_protocol: unknown;
  binding_adapter_id: string;
  hold_pending: boolean;
  resume_checkpoint_id: string | null;
  attempt_count: number | null;
  capability_id: import("../execution/service.js").ExecutionCapability;
  status: OperationRunView["status"];
  phase: OperationRunPhase;
  warnings: string[];
  safe_error_code: ExecutionFailureCode | null;
  provider_name: string;
  provider_revision: string;
  adapter_name: string;
  adapter_revision: string;
  selection_reason: ProviderSelectionReason;
  exclusions: ProviderExclusion[];
  effective_settings: Record<string, unknown>;
  profile_revision: string | null;
  catalog_revision: string;
  normalized_result: unknown | null;
  outputs: import("../execution/service.js").ExecutionOutputs | null;
  status_reason: OperationStatusReason | null;
  last_progress: (OperationProgress & { updatedAt: string }) | null;
  cancellation_pending: boolean;
  execution_fingerprint: string | null;
  result_source: "Execution" | "ResultCache";
  source_operation_run_id: string | null;
  corrections: import("../documents/document-ir.js").DocumentIrCorrection[] | null;
  actual_resource_usage: ResourceUsage | null;
  disclosure_plan: import("../execution/service.js").DisclosurePlan | null;
}

interface SelectionSnapshot {
  catalog_snapshot_id: string;
  provider_revision_id: string;
  capability_binding_id: string;
  reason: ProviderSelectionReason;
  exclusions: ProviderExclusion[];
  profile_revision_id?: string;
  effective_settings: Record<string, unknown>;
  adapter_id: string;
  adapter_revision: string;
  resource_class: ResourceClass;
  provider_configuration: {
    package?: string;
    version?: string;
    defaultSettings?: Record<string, unknown>;
    modelId?: "prebuilt-read" | "prebuilt-layout";
  };
  provider_revision: string;
  contract_revision: string;
}

const capabilityOutputPolicies = {
  ...DOCUMENT_OUTPUT_POLICIES,
  ...MEDIA_OUTPUT_POLICIES,
} as const;

function outputPolicy(capability: ExecutionClaim["capability"]) {
  return capabilityOutputPolicies[capability ?? "InspectPdf"];
}

const operationRunSelect = `
  SELECT operation_run.schema_version, operation_run.id, operation_run.input_artifact_id, operation_run.resource_version,
         job.id AS job_id, job.status AS job_status, job.replay_safety AS job_replay_safety, job.checkpoint_protocol, job.resume_checkpoint_id,
         binding.adapter_id AS binding_adapter_id,
         EXISTS(SELECT 1 FROM execution.control_requests cr WHERE cr.job_id=job.id AND cr.request_type='Hold' AND cr.status='Pending') AS hold_pending,
         job.lease_generation AS attempt_count, operation_run.capability_id,
         operation_run.status, operation_run.phase, operation_run.warnings,
         operation_run.safe_error_code, provider.display_name AS provider_name,
         provider_revision.revision AS provider_revision,
         adapter.display_name AS adapter_name, binding.adapter_revision,
         decision.reason AS selection_reason, decision.exclusions,
         decision.effective_settings, profile_revision.revision AS profile_revision,
         catalog.revision AS catalog_revision,
         candidate.normalized_result, manifest.outputs,
         operation_run.status_reason, operation_run.last_progress,
         operation_run.execution_fingerprint, operation_run.result_source,
         operation_run.source_operation_run_id, operation_run.corrections,
         disclosure.plan AS disclosure_plan,
         (SELECT actual_resource_usage FROM execution.job_attempts ja WHERE ja.job_id = job.id AND ja.actual_resource_usage IS NOT NULL ORDER BY lease_generation DESC LIMIT 1) AS actual_resource_usage,
         EXISTS (
           SELECT 1 FROM execution.control_requests control_request
            WHERE control_request.job_id = job.id
              AND control_request.request_type = 'Cancellation'
              AND control_request.status = 'Pending'
         ) AS cancellation_pending
    FROM execution.operation_runs operation_run
    LEFT JOIN execution.jobs job ON job.operation_run_id = operation_run.id
    JOIN execution.selection_decisions decision ON decision.operation_run_id = operation_run.id
    JOIN providers.provider_revisions provider_revision ON provider_revision.id = decision.provider_revision_id
    JOIN providers.providers provider ON provider.id = provider_revision.provider_id
    JOIN providers.capability_bindings binding ON binding.id = decision.capability_binding_id
    JOIN providers.adapters adapter ON adapter.id = binding.adapter_id
    JOIN providers.catalog_snapshots catalog ON catalog.id = decision.catalog_snapshot_id
    LEFT JOIN providers.profile_revisions profile_revision
      ON profile_revision.id = decision.profile_revision_id
    LEFT JOIN execution.candidate_results candidate
      ON candidate.operation_run_id = COALESCE(operation_run.source_operation_run_id, operation_run.id)
     AND candidate.status = 'Validated'
    LEFT JOIN execution.output_manifests manifest ON manifest.operation_run_id = operation_run.id
    LEFT JOIN execution.disclosure_plans disclosure ON disclosure.operation_run_id = operation_run.id`;

function operationRunView(row: OperationRunRow): OperationRunView {
  const supports = row.job_replay_safety === "ReplaySafe" && !!checkpointProtocol(row.checkpoint_protocol, row.adapter_revision);
  const operationDescription = row.capability_id === "Transcribe" ? "audio transcription" : "PDF inspection";
  return {
    schemaVersion: row.schema_version,
    id: row.id,
    inputArtifactId: row.input_artifact_id,
    resourceVersion: Number(row.resource_version),
    ...(row.attempt_count === null ? {} : { attemptCount: row.attempt_count }),
    allowedActions: row.status === "AwaitingApproval"
      ? ["ApproveDisclosurePlan", "RequestOperationCancellation"]
      : ["Queued", "Running"].includes(row.status) && !row.cancellation_pending
      ? ["RequestOperationCancellation", ...(supports && row.job_status === "Held" ? ["ResumeOperation" as const]
        : supports && row.job_status === "Running" && !row.hold_pending ? ["HoldOperation" as const] : [])] : [],
    executionControl: { state: row.job_status === "Held" ? "Held" : row.hold_pending ? "HoldRequested"
      : row.job_status === "Queued" && row.resume_checkpoint_id ? "ResumeQueued" : "Active",
      pauseSupport: supports ? "Checkpoint" : "PauseUnsupported" },
    estimate: { status: "EstimateUnavailable" },
    capability: row.capability_id,
    status: row.status,
    phase: row.phase,
    warnings: row.warnings,
    ...(row.disclosure_plan ? { disclosurePlan: row.disclosure_plan } : {}),
    ...(row.status_reason === null ? {} : { statusReason: row.status_reason }),
    ...(row.last_progress === null ? {} : { progress: row.last_progress }),
    selectionDecision: {
      reason: row.selection_reason,
      provider: row.provider_name,
      providerRevision: row.provider_revision,
      adapter: row.adapter_name,
      adapterRevision: row.adapter_revision,
      exclusions: row.exclusions,
      effectiveSettings: row.effective_settings,
      ...(row.profile_revision === null ? {} : { profileRevision: row.profile_revision }),
    },
    catalogSnapshot: { revision: row.catalog_revision },
    ...(row.execution_fingerprint === null ? {} : { executionFingerprint: row.execution_fingerprint }),
    ...(row.corrections === null || row.corrections === undefined ? {} : { corrections: row.corrections }),
    resultSource: row.result_source === "ResultCache"
      ? { kind: "ResultCache", operationRunId: row.source_operation_run_id! }
      : { kind: "Execution" },
    ...(row.normalized_result === null ? {} : {
      result: row.normalized_result as NonNullable<OperationRunView["result"]>,
    }),
    ...(row.outputs === null ? {} : { outputManifest: { outputs: row.outputs } }),
    ...(row.actual_resource_usage === null || row.actual_resource_usage === undefined ? {} : { actualResourceUsage: row.actual_resource_usage }),
    ...(row.safe_error_code === null ? {} : {
      error: {
        code: row.safe_error_code,
        message: row.safe_error_code === "candidate_validation_failed"
          ? `The ${operationDescription} result did not satisfy the Capability contract.`
          : `The ${operationDescription} could not be completed safely.`,
      },
    }),
  };
}

async function selectOperationRun(client: Pool | PoolClient, operationRunId: string, clientIdentityId?: string) {
  const result = await client.query<OperationRunRow>(
    `${operationRunSelect}
      WHERE operation_run.id = $1
        AND ($2::uuid IS NULL OR operation_run.client_identity_id = $2)`,
    [operationRunId, clientIdentityId ?? null],
  );
  return result.rows[0] ? operationRunView(result.rows[0]) : null;
}

async function appendClientEvent<EventType extends keyof ClientEventPayloads>(
  client: PoolClient,
  operationRunId: string,
  eventType: EventType,
  payload: ClientEventPayloads[EventType],
  occurredAt: Date,
  eventId?: string,
): Promise<void> {
  await client.query(
    `INSERT INTO execution.client_events
       (event_id, client_identity_id, operation_run_id, event_type, resource_version,
        correlation_id, causation_id, payload, occurred_at)
     SELECT COALESCE($1::uuid, gen_random_uuid()), operation_run.client_identity_id,
            operation_run.id, $3, operation_run.resource_version,
            operation_run.correlation_id, operation_run.causation_id, $4::jsonb, $5
       FROM execution.operation_runs operation_run
      WHERE operation_run.id = $2`,
    [eventId ?? null, operationRunId, eventType,
      JSON.stringify(allowlistedClientEventPayload(eventType, payload)), occurredAt],
  );
}

function allowlistedClientEventPayload<EventType extends keyof ClientEventPayloads>(
  eventType: EventType,
  payload: ClientEventPayloads[EventType],
): ClientEventPayloads[EventType] {
  switch (eventType) {
    case "OperationAwaitingApproval": {
      const value = payload as ClientEventPayloads["OperationAwaitingApproval"];
      return { status: value.status, phase: value.phase,
        disclosurePlan: value.disclosurePlan } as ClientEventPayloads[EventType];
    }
    case "DisclosureApproved": {
      const value = payload as ClientEventPayloads["DisclosureApproved"];
      return { status: value.status, phase: value.phase,
        approvedAt: value.approvedAt } as ClientEventPayloads[EventType];
    }
    case "OperationQueued": {
      const value = payload as ClientEventPayloads["OperationQueued"];
      return { status: value.status, phase: value.phase, queryHref: value.queryHref } as ClientEventPayloads[EventType];
    }
    case "OperationAdmissionDeferred": {
      const value = payload as ClientEventPayloads["OperationAdmissionDeferred"];
      return {
        status: value.status,
        phase: value.phase,
        reason: value.reason,
      } as ClientEventPayloads[EventType];
    }
    case "OperationStarted": {
      const value = payload as ClientEventPayloads["OperationStarted"];
      return { status: value.status, phase: value.phase } as ClientEventPayloads[EventType];
    }
    case "OperationPhaseChanged": {
      const value = payload as ClientEventPayloads["OperationPhaseChanged"];
      return { status: value.status, phase: value.phase } as ClientEventPayloads[EventType];
    }
    case "OperationProgressed": {
      const value = payload as ClientEventPayloads["OperationProgressed"];
      return {
        status: value.status,
        phase: value.phase,
        progress: value.progress,
      } as ClientEventPayloads[EventType];
    }
    case "OperationRetryScheduled": {
      const value = payload as ClientEventPayloads["OperationRetryScheduled"];
      return {
        status: value.status,
        phase: value.phase,
        reason: value.reason,
        attempt: value.attempt,
      } as ClientEventPayloads[EventType];
    }
    case "OperationControlChanged":
    case "OperationCancellationRequested": {
      const value = payload as ClientEventPayloads["OperationCancellationRequested"];
      return { status: value.status, phase: value.phase, reason: value.reason } as ClientEventPayloads[EventType];
    }
    case "OperationReconciled": {
      const value = payload as ClientEventPayloads["OperationReconciled"];
      return { status: value.status, phase: value.phase, reason: value.reason } as ClientEventPayloads[EventType];
    }
    case "OperationSucceeded": {
      const value = payload as ClientEventPayloads["OperationSucceeded"];
      return {
        status: value.status,
        phase: value.phase,
        warnings: value.warnings,
        outputManifest: {
          outputs: Object.fromEntries(
            Object.entries(value.outputManifest.outputs)
              .filter(([port, artifactIds]) =>
                ["inspection", "documentIr", "markdown", "searchablePdf", "ragProjection", "media", "audio", "transcript", "scoringView"].includes(port)
                && Array.isArray(artifactIds)
                && artifactIds.every((artifactId) => typeof artifactId === "string")),
          ),
        },
      } as ClientEventPayloads[EventType];
    }
    case "OperationFailed": {
      const value = payload as ClientEventPayloads["OperationFailed"];
      return {
        status: value.status,
        phase: value.phase,
        ...(value.warnings === undefined ? {} : { warnings: value.warnings }),
        error: { code: value.error.code },
      } as ClientEventPayloads[EventType];
    }
    case "OperationCancelled": {
      const value = payload as ClientEventPayloads["OperationCancelled"];
      return { status: value.status, phase: value.phase } as ClientEventPayloads[EventType];
    }
  }
}

async function transitionOperationRun<EventType extends keyof ClientEventPayloads>(input: {
  client: PoolClient;
  operationRunId: string;
  eventType: EventType;
  payload: ClientEventPayloads[EventType];
  occurredAt: Date;
  update: Promise<{ rowCount: number | null }>;
}): Promise<void> {
  const updated = await input.update;
  if (updated.rowCount !== 1) throw new Error("Operation Run transition conflict.");
  await appendClientEvent(
    input.client,
    input.operationRunId,
    input.eventType,
    input.payload,
    input.occurredAt,
  );
}

async function recordResourceUsage(
  client: PoolClient,
  attemptId: string,
  usage: ResourceUsage | undefined,
): Promise<void> {
  if (!usage) return;
  await client.query(
    `UPDATE execution.job_attempts SET actual_resource_usage = $2::jsonb WHERE id = $1`,
    [attemptId, JSON.stringify(usage)],
  );
}

async function insertSelectionDecision(input: {
  client: PoolClient;
  id: string;
  operationRunId: string;
  selection: SelectionSnapshot;
  now: Date;
}): Promise<void> {
  await input.client.query(
    `INSERT INTO execution.selection_decisions
       (id, operation_run_id, provider_revision_id, capability_binding_id,
        catalog_snapshot_id, reason, exclusions, profile_revision_id,
        effective_settings, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::jsonb, $10)`,
    [input.id, input.operationRunId, input.selection.provider_revision_id,
      input.selection.capability_binding_id, input.selection.catalog_snapshot_id,
      input.selection.reason, JSON.stringify(input.selection.exclusions),
      input.selection.profile_revision_id ?? null,
      JSON.stringify(input.selection.effective_settings), input.now],
  );
}

export function createPostgresExecutionRepository(
  pool: Pool,
  dependencies: {
    payloadExists: (storageKey: string) => Promise<boolean>;
    checkpointStore?: Pick<import("../ingestion/service.js").PayloadStore, "read" | "writeQuarantine" | "discardQuarantine" | "acceptQuarantine">;
    azureDestination?: AzureDestination;
    attemptArgv?: (input: {
      capability: ExecutionCapability;
      adapterId?: string;
      effectiveSettings: Record<string, unknown>;
    }) => string[];
  },
): ExecutionRepository {
  async function readCheckpoint(client: PoolClient, jobId: string, id: string, compatibility: Awaited<ReturnType<typeof checkpointCompatibility>>, protocol: import("../execution/checkpoint.js").CheckpointProtocol): Promise<Uint8Array> {
    const result = await client.query<{ attempt_id: string; lease_generation: number; schema_id: string; schema_version: number;
      storage_key: string; sha256: string; size_bytes: number; compatibility: unknown; fingerprint: string }>(
      `SELECT cp.* FROM execution.checkpoints cp JOIN execution.job_attempts attempt ON attempt.id=cp.attempt_id
       JOIN execution.jobs job ON job.id=cp.job_id
       WHERE cp.id=$1 AND cp.job_id=$2 AND attempt.job_id=cp.job_id AND attempt.status='Held'
         AND attempt.lease_generation=cp.lease_generation
         AND cp.id=job.resume_checkpoint_id
         AND (job.status <> 'Held' OR cp.lease_generation=job.lease_generation)
         AND cp.lease_generation=(SELECT max(latest.lease_generation) FROM execution.checkpoints latest WHERE latest.job_id=job.id)`, [id,jobId]);
    const cp = result.rows[0];
    if (!cp || !dependencies.checkpointStore || cp.schema_id !== protocol.schemaId || cp.schema_version !== protocol.version
      || cp.size_bytes > protocol.maximumBytes || !isDeepStrictEqual(cp.compatibility,compatibility)
      || cp.fingerprint !== checkpointDigest({ id,jobId,attemptId:cp.attempt_id,generation:cp.lease_generation,compatibility,sha256:cp.sha256,sizeBytes:cp.size_bytes,schemaId:cp.schema_id,version:cp.schema_version })) throw new ExecutionError("checkpoint_invalid");
    try {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of await dependencies.checkpointStore.read(cp.storage_key)) {
        size += chunk.byteLength;
        if (size > cp.size_bytes) throw new Error("checkpoint_size_mismatch");
        chunks.push(Buffer.from(chunk));
      }
      const bytes = Buffer.concat(chunks);
      if (size !== cp.size_bytes || payloadDigest(bytes) !== cp.sha256) throw new Error("checkpoint_integrity_mismatch");
      if (!validCheckpointState(bytes,protocol.payloadSchema)) throw new ExecutionError("checkpoint_invalid");
      return bytes;
    } catch { throw new ExecutionError("checkpoint_invalid"); }
  }
  return {
    async requestControl(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        // Common lock order with cancellation/finalization: Operation, then Job/Attempt.
        const operation = await client.query<{ status: string; resource_version: string }>(
          `SELECT status, resource_version FROM execution.operation_runs WHERE id=$1 AND client_identity_id=$2 FOR UPDATE`,
          [input.operationRunId, input.clientIdentityId]);
        const op = operation.rows[0];
        if (!op) throw new ExecutionError("operation_run_not_found");
        const jobs = await client.query<{ id: string; status: string; checkpoint_protocol: unknown; resume_checkpoint_id: string | null;
          deadline_at: Date; created_at: Date; elapsed_retry_budget_ms: number; cancellation_requested_at: Date | null }>(
          "SELECT * FROM execution.jobs WHERE operation_run_id=$1 FOR UPDATE", [input.operationRunId]);
        const job = jobs.rows[0];
        // A retry after a crash between domain commit and Command Receipt commit returns the same effect.
        const replay = await client.query(`SELECT 1 FROM execution.control_requests WHERE id=$1 AND job_id=$2
          AND client_identity_id=$3 AND request_type=$4 AND expected_version=$5 AND reason=$6`,
        [input.controlRequestId, job?.id, input.clientIdentityId, input.type, input.expectedVersion, input.reason]);
        if (replay.rowCount) {
          await client.query("COMMIT");
          return (await selectOperationRun(pool, input.operationRunId, input.clientIdentityId))!;
        }
        if (Number(op.resource_version) !== input.expectedVersion || !job || job.cancellation_requested_at
          || !["Queued", "Running"].includes(op.status)) throw new ExecutionError("operation_control_conflict");
        const compatibility = await checkpointCompatibility(client, job.id);
        const protocol = checkpointProtocol(job.checkpoint_protocol, compatibility.adapterRevision);
        if (!protocol || compatibility.replaySafety !== "ReplaySafe") throw new ExecutionError("PauseUnsupported");
        if (input.now >= job.deadline_at || !elapsedBudgetAvailable(job.created_at, input.now, job.elapsed_retry_budget_ms))
          throw new ExecutionError("execution_budget_exhausted");
        if (input.type === "Hold") {
          if (job.status !== "Running") throw new ExecutionError("operation_control_conflict");
          const pending = await client.query("SELECT 1 FROM execution.control_requests WHERE job_id=$1 AND request_type='Hold' AND status='Pending'", [job.id]);
          if (pending.rowCount) throw new ExecutionError("operation_control_conflict");
        } else {
          if (job.status !== "Held" || !job.resume_checkpoint_id) throw new ExecutionError("operation_control_conflict");
          await readCheckpoint(client, job.id, job.resume_checkpoint_id, compatibility, protocol);
        }
        await client.query(`INSERT INTO execution.control_requests
          (id,job_id,client_identity_id,request_type,reason,status,requested_at,applied_at,expected_version)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [input.controlRequestId, job.id, input.clientIdentityId, input.type, input.reason,
          input.type === "Hold" ? "Pending" : "Applied", input.now, input.type === "Resume" ? input.now : null, input.expectedVersion]);
        if (input.type === "Resume") {
          await client.query("UPDATE execution.jobs SET status='Queued', retry_available_at=NULL WHERE id=$1", [job.id]);
          await client.query("UPDATE execution.dispatch_intents SET dispatched_at=NULL WHERE job_id=$1", [job.id]);
        }
        const reason: OperationStatusReason = { kind: "Control", code: input.type === "Hold" ? "hold_requested" : "resume_queued",
          message: input.type === "Hold" ? "Waiting for the Adapter to save resumable state." : "A compatible checkpoint is queued for a new fenced Attempt." };
        await transitionOperationRun({ client, operationRunId: input.operationRunId, eventType: "OperationControlChanged",
          payload: { status: input.type === "Hold" ? "Running" : "Queued", phase: input.type === "Hold" ? "Inspection" : "Queued", reason },
          occurredAt: input.now, update: client.query(`UPDATE execution.operation_runs SET status=$2, phase=$3,
            status_reason=$4::jsonb, resource_version=resource_version+1 WHERE id=$1`,
          [input.operationRunId, input.type === "Hold" ? "Running" : "Queued", input.type === "Hold" ? "Inspection" : "Queued", JSON.stringify(reason)]) });
        await client.query("COMMIT");
        return (await selectOperationRun(pool, input.operationRunId, input.clientIdentityId))!;
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    },

    async saveCheckpoint(input) {
      const client = await pool.connect();
      let key: string | undefined;
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        await client.query("SELECT id FROM execution.operation_runs WHERE id=$1 FOR UPDATE", [input.claim.operationRunId]);
        await assertWorkerAttempt(client, input.claim, "WorkerCheckpoint");
        await assertActiveLease(client, input.claim, input.now, true);
        const compatibility = await checkpointCompatibility(client, input.claim.jobId);
        const protocol = checkpointProtocol(compatibility.protocol, compatibility.adapterRevision);
        if (!protocol || !dependencies.checkpointStore || compatibility.replaySafety !== "ReplaySafe") throw new ExecutionError("PauseUnsupported");
        const pending = await client.query(`SELECT id FROM execution.control_requests
          WHERE job_id=$1 AND request_type='Hold' AND status='Pending'`, [input.claim.jobId]);
        if (!pending.rowCount) throw new ExecutionError("operation_control_conflict");
        const cp = input.checkpoint;
        if (cp.schemaId !== protocol.schemaId || cp.version !== protocol.version || !(cp.payload instanceof Uint8Array)
          || !cp.payload.byteLength || cp.payload.byteLength > protocol.maximumBytes) throw new ExecutionError("checkpoint_invalid");
        if (!validCheckpointState(cp.payload,protocol.payloadSchema)) throw new ExecutionError("checkpoint_invalid");
        const bytes = Buffer.from(cp.payload), id = createUuidV7();
        key = `execution/checkpoints/${input.claim.jobId}/${id}`;
        await dependencies.checkpointStore.writeQuarantine(key, (async function* () { yield bytes; })(), protocol.maximumBytes);
        const sha256 = payloadDigest(bytes);
        const storageKey = await dependencies.checkpointStore.acceptQuarantine(key,sha256);
        const check: Buffer[] = []; let actualSize = 0;
        for await (const chunk of await dependencies.checkpointStore.read(storageKey)) {
          actualSize += chunk.byteLength;
          if (actualSize > bytes.byteLength) throw new ExecutionError("checkpoint_invalid");
          check.push(Buffer.from(chunk));
        }
        if (actualSize !== bytes.byteLength || payloadDigest(Buffer.concat(check)) !== sha256) throw new ExecutionError("checkpoint_invalid");
        await client.query(`INSERT INTO artifacts.payload_objects(sha256,storage_key,size_bytes,created_at)
          VALUES($1,$2,$3,$4) ON CONFLICT(sha256) DO UPDATE SET deleted_at=NULL`,[sha256,storageKey,bytes.byteLength,input.now]);
        const fingerprint = checkpointDigest({ id,jobId:input.claim.jobId,attemptId:input.claim.attemptId,generation:input.claim.leaseGeneration,compatibility, sha256, sizeBytes: bytes.byteLength, schemaId: cp.schemaId, version: cp.version });
        // Storage IO cannot outlive its lease/deadline and commit a late checkpoint.
        await assertActiveLease(client, input.claim, input.now, true);
        await client.query(`INSERT INTO execution.checkpoints
          (id,job_id,attempt_id,lease_generation,schema_id,schema_version,storage_key,sha256,size_bytes,compatibility,fingerprint,created_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)`,
        [id,input.claim.jobId,input.claim.attemptId,input.claim.leaseGeneration,cp.schemaId,cp.version,storageKey,sha256,bytes.byteLength,JSON.stringify(compatibility),fingerprint,input.now]);
        await client.query("UPDATE execution.job_attempts SET status='Held',completed_at=$2 WHERE id=$1", [input.claim.attemptId,input.now]);
        await client.query(`UPDATE execution.jobs SET status='Held',resume_checkpoint_id=$2,lease_token=NULL,leased_until=NULL WHERE id=$1`, [input.claim.jobId,id]);
        await client.query("UPDATE execution.control_requests SET status='Applied',applied_at=$2 WHERE id=$1", [pending.rows[0].id,input.now]);
        const reason: OperationStatusReason = { kind: "Control", code: "checkpoint_saved", message: "Resumable state is durably saved; the Job is Held." };
        await transitionOperationRun({ client, operationRunId: input.claim.operationRunId,eventType:"OperationControlChanged",
          payload:{status:"Running",phase:"Inspection",reason},occurredAt:input.now,
          update:client.query(`UPDATE execution.operation_runs SET status_reason=$2::jsonb,last_progress=NULL,resource_version=resource_version+1 WHERE id=$1`,[input.claim.operationRunId,JSON.stringify(reason)]) });
        await client.query("COMMIT");
        return id;
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally {
        client.release();
        if (key) await dependencies.checkpointStore?.discardQuarantine(key);
      }
    },

    async restoreCheckpoint(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        await client.query("SELECT id FROM execution.operation_runs WHERE id=$1 FOR UPDATE", [input.claim.operationRunId]);
        await assertWorkerAttempt(client,input.claim,"WorkerCheckpoint");
        await assertActiveLease(client,input.claim,input.now,true);
        const current = await client.query<{ resume_checkpoint_id: string | null }>("SELECT resume_checkpoint_id FROM execution.jobs WHERE id=$1",[input.claim.jobId]);
        const id = current.rows[0]?.resume_checkpoint_id;
        if (!id) { await client.query("COMMIT"); return null; }
        const compatibility = await checkpointCompatibility(client,input.claim.jobId);
        const protocol = checkpointProtocol(compatibility.protocol,compatibility.adapterRevision);
        if (!protocol) throw new ExecutionError("checkpoint_invalid");
        const bytes = await readCheckpoint(client,input.claim.jobId,id,compatibility,protocol);
        await assertActiveLease(client,input.claim,input.now,true);
        await client.query("COMMIT");
        return bytes;
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    },

    async moduleOperations() {
      const result = await pool.query<{ id: string; client_identity_id: string; causation_id: string; experiment_id: string | null }>(
        `SELECT op.id, op.client_identity_id, op.causation_id, op.experiment_id
           FROM execution.operation_runs op LEFT JOIN execution.jobs job ON job.operation_run_id = op.id
          WHERE op.status IN ('Queued', 'Running', 'AwaitingApproval')
            AND job.cancellation_requested_at IS NULL`);
      return result.rows.map(row => ({ operationRunId: row.id, clientIdentityId: row.client_identity_id,
        causationId: row.causation_id, experimentId: row.experiment_id }));
    },

    async createOperationRun(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        const existing = await selectOperationRun(client, input.operationRunId);
        if (existing) {
          const ownership = await selectOperationRun(client, input.operationRunId, input.clientIdentityId);
          if (!ownership) throw new ExecutionError("operation_run_not_found");
          const existingJob = await client.query<{ id: string }>(
            "SELECT id FROM execution.jobs WHERE operation_run_id = $1",
            [input.operationRunId],
          );
          await client.query("COMMIT");
          return {
            view: ownership,
            message: {
              operationRunId: ownership.id,
              jobId: existingJob.rows[0]?.id ?? input.jobId,
            },
          };
        }
        const selected = await client.query<{
          catalog_snapshot_id: string;
          provider_revision_id: string;
          capability_binding_id: string;
          reason: "Platform Default";
          adapter_id: string;
          adapter_revision: string;
          resource_class: ResourceClass;
          provider_configuration: {
            package?: string;
            version?: string;
            defaultSettings?: Record<string, unknown>;
            modelId?: "prebuilt-read" | "prebuilt-layout";
          };
        }>(
          `SELECT current_snapshot.catalog_snapshot_id, platform_default.provider_revision_id,
                  binding.id AS capability_binding_id, platform_default.reason,
                  binding.adapter_id, binding.adapter_revision,
                  COALESCE(binding.constraints->>'resourceClass', 'light.cpu') AS resource_class,
                  provider_revision.configuration AS provider_configuration
             FROM providers.platform_defaults platform_default
             JOIN providers.current_catalog_snapshots current_snapshot
               ON current_snapshot.capability_id = platform_default.capability_id
             JOIN providers.provider_revisions provider_revision
               ON provider_revision.id = platform_default.provider_revision_id
             JOIN providers.providers provider ON provider.id = provider_revision.provider_id
             JOIN providers.capability_bindings binding
               ON binding.provider_revision_id = provider_revision.id
              AND binding.capability_id = platform_default.capability_id
            WHERE platform_default.capability_id = $1`,
          [input.capability],
        );
        const platformSelection = selected.rows[0];
        if (!platformSelection) throw new ExecutionError("unsupported_capability");
        const candidateResult = await client.query<{
          provider_id: string;
          provider_revision_id: string;
          binding_id: string;
          revision_state: "Active" | "Retired" | "Revoked";
          administrative_state: "Enabled" | "Disabled";
          health: "Unknown" | "Healthy" | "Degraded" | "Unavailable";
          contract_revision: string;
          media_types: string[];
          capacity_available: boolean;
          resources_available: boolean;
          authorized: boolean;
          disclosure_allowed: boolean;
          selection_role: "Provider" | "Challenger";
          adapter_id: string;
          adapter_revision: string;
          resource_class: ResourceClass;
          provider_configuration: {
            package?: string;
            version?: string;
            defaultSettings?: Record<string, unknown>;
            modelId?: "prebuilt-read" | "prebuilt-layout";
          };
          provider_revision: string;
        }>(
          "SELECT provider.id AS provider_id, revision.id AS provider_revision_id, "
          + "binding.id AS binding_id, revision.state AS revision_state, "
          + "provider.administrative_state, provider.health, capability.contract_revision, "
          + "COALESCE(ARRAY(SELECT jsonb_array_elements_text(binding.constraints->'mediaTypes')), ARRAY[]::text[]) AS media_types, "
          + "COALESCE(availability.capacity_available, false) AS capacity_available, "
          + "COALESCE(availability.resources_available, false) AS resources_available, "
          + "EXISTS (SELECT 1 FROM security.client_identities identity "
          + "JOIN security.authorization_grants grant_record ON grant_record.client_identity_id = identity.id "
          + "JOIN security.authorization_policies policy ON policy.client_identity_id = identity.id "
          + "WHERE identity.id = $2 AND identity.revoked_at IS NULL "
          + "AND grant_record.revoked_at IS NULL "
          + "AND policy.revoked_at IS NULL "
          + "AND (grant_record.expires_at IS NULL OR grant_record.expires_at > now()) "
          + "AND 'StartOperationRun' = ANY(identity.channel_actions) "
          + "AND 'StartOperationRun' = ANY(grant_record.granted_actions) "
          + "AND 'StartOperationRun' = ANY(policy.allowed_actions)) AS authorized, "
          + "CASE WHEN revision.configuration->>'selectionRole' = 'Challenger' "
          + "AND NOT EXISTS (SELECT 1 FROM experiments.promotion_applications application "
          + "JOIN experiments.promotion_proposals proposal ON proposal.id = application.proposal_id "
          + "WHERE proposal.provider_revision_id = revision.id AND proposal.capability_id = $1) "
          + "THEN 'Challenger' ELSE 'Provider' END AS selection_role, "
          + "(COALESCE((revision.configuration->>'local')::boolean, false) "
          + "AND NOT COALESCE((binding.constraints->>'requiresDisclosure')::boolean, false)) AS disclosure_allowed, "
          + "binding.adapter_id, binding.adapter_revision, "
          + "COALESCE(binding.constraints->>'resourceClass', 'light.cpu') AS resource_class, "
          + "revision.configuration AS provider_configuration, revision.revision AS provider_revision "
          + "FROM providers.capabilities capability "
          + "JOIN providers.capability_bindings binding ON binding.capability_id = capability.id "
          + "JOIN providers.provider_revisions revision ON revision.id = binding.provider_revision_id "
          + "JOIN providers.providers provider ON provider.id = revision.provider_id "
          + "LEFT JOIN providers.provider_operational_availability availability "
          + "ON availability.provider_revision_id = revision.id "
          + "WHERE capability.id = $1 ORDER BY provider.display_name, revision.revision",
          [input.capability, input.clientIdentityId],
        );
        const profileResult = input.profileRevisionId
          ? await client.query<{
              id: string;
              default_provider_revision_id: string;
              settings: Record<string, unknown>;
              catalog_snapshot_id: string;
            }>(
              "SELECT revision.id, revision.default_provider_revision_id, revision.settings, "
              + "revision.catalog_snapshot_id FROM providers.profile_revisions revision "
              + "JOIN providers.profiles profile ON profile.id = revision.profile_id "
              + "WHERE revision.id = $1 AND revision.state = 'Active' AND profile.capability_id = $2",
              [input.profileRevisionId, input.capability],
            )
          : undefined;
        const profile = profileResult?.rows[0];
        if (input.profileRevisionId && !profile) {
          throw new ProviderError("profile_revision_not_found");
        }
        const ownerResult = await client.query<{
          provider_revision_id: string;
          catalog_snapshot_id: string;
        }>(
          "SELECT revision.provider_revision_id, catalog_pointer.catalog_snapshot_id "
          + "FROM providers.owner_defaults current_default "
          + "JOIN providers.owner_default_revisions revision "
          + "ON revision.id = current_default.owner_default_revision_id "
          + "JOIN providers.current_catalog_snapshots catalog_pointer ON catalog_pointer.capability_id = current_default.capability_id "
          + "WHERE current_default.capability_id = $1",
          [input.capability],
        );
        const ownerDefault = ownerResult.rows[0];
        if (input.runOverride && Object.keys(input.runOverride.settings).length > 0) {
          throw new ProviderError("invalid_run_override");
        }
        const runOverrideSnapshotResult = input.runOverride
          ? await client.query<{ id: string }>(
              "SELECT id FROM providers.catalog_snapshots "
              + "WHERE ($2::uuid IS NULL OR id = $2::uuid) AND (snapshot @> jsonb_build_object('providers', "
              + "jsonb_build_array(jsonb_build_object('revisionId', $1::text))) "
              + "OR snapshot @> jsonb_build_object('provider', "
              + "jsonb_build_object('revisionId', $1::text))) "
              + "ORDER BY created_at DESC LIMIT 1",
              [input.runOverride.providerRevisionId, input.catalogSnapshotId ?? null],
            )
          : undefined;
        const runOverrideSnapshot = runOverrideSnapshotResult?.rows[0];
        const providerCandidates = candidateResult.rows.map((row): ProviderCandidate => ({
          providerId: row.provider_id,
          providerRevisionId: row.provider_revision_id,
          bindingId: row.binding_id,
          selectionRole: row.selection_role,
          capability: input.capability,
          contractRevision: row.contract_revision,
          mediaTypes: row.media_types,
          revisionState: row.revision_state,
          administrativeState: row.administrative_state,
          health: row.health,
          capacityAvailable: row.capacity_available,
          resourcesAvailable: row.resources_available,
          authorized: row.authorized,
          disclosureAllowed: row.disclosure_allowed || ["azure-document-intelligence", cloudTranscribeAdapterId].includes(row.adapter_id),
        }));
        const expectedMediaTypes = input.capability === "CorrectDocumentIr" || input.capability === "DeriveMarkdown"
          ? ["application/vnd.personal-platform.document-ir+json"]
          : input.capability === "MediaFetch"
          ? [
              "application/vnd.personal-platform.media-source-url+json",
              "application/json",
              "video/mp4",
              "audio/mpeg",
              "audio/wav",
              "audio/webm",
              "video/webm",
              "audio/ogg",
              "application/octet-stream",
            ]
          : input.capability === "MediaNormalize"
          ? [
              "application/vnd.personal-platform.media",
              "video/mp4",
              "audio/mpeg",
              "audio/wav",
              "audio/webm",
              "video/webm",
              "audio/ogg",
              "application/octet-stream",
            ]
          : input.capability === "Transcribe"
          ? ["audio/wav"]
          : ["application/pdf", "application/vnd.personal-platform.recovered-page-bundle+json"];
        const artifacts = createExecutionArtifactAccess(client);
        const availableArtifact = await artifacts.findInput(input.inputArtifactId);
        if (!availableArtifact || !expectedMediaTypes.includes(availableArtifact.mediaType)) {
          throw new ExecutionError("artifact_not_available");
        }
        const inputMediaType = availableArtifact.mediaType.split(";")[0]!.trim();
        if (inputMediaType === "application/vnd.personal-platform.recovered-page-bundle+json") {
          if (input.acceptPartial !== true) throw new ExecutionError("partial_output_not_accepted");
          const members = await artifacts.findBundlePayloads(input.inputArtifactId);
          if (members.length === 0 || members.length !== availableArtifact.bundleMemberCount) {
            throw new ExecutionError("artifact_not_available");
          }
        }
        const selectionMediaType = inputMediaType === "application/vnd.personal-platform.recovered-page-bundle+json"
          ? "application/pdf"
          : inputMediaType;

        const resolveSelection = (purpose: "Execution" | "ResultReuse"): SelectionSnapshot => {
          let decision: ProviderSelection;
          try {
            decision = selectProvider({
              capability: input.capability,
              contractRevision: candidateResult.rows[0]?.contract_revision ?? "",
              mediaType: selectionMediaType,
              candidates: providerCandidates,
              ...(input.runOverride
                ? { runOverrideProviderRevisionId: input.runOverride.providerRevisionId }
                : {}),
              ...(profile
                ? { profileDefaultProviderRevisionId: profile.default_provider_revision_id }
                : {}),
              ...(ownerDefault
                ? { ownerDefaultProviderRevisionId: ownerDefault.provider_revision_id }
                : {}),
              platformDefaultProviderRevisionId: platformSelection.provider_revision_id,
              purpose,
            });
          } catch (error) {
            if (error instanceof ProviderSelectionError) {
              throw new ProviderError("provider_selection_unavailable", {
                exclusions: error.exclusions,
              });
            }
            throw error;
          }
          const selectedCandidate = candidateResult.rows.find(
            (candidate) => candidate.provider_revision_id === decision.providerRevisionId,
          );
          if (!selectedCandidate || (selectedCandidate.adapter_id === cloudTranscribeAdapterId && profile)) throw new ProviderError("provider_selection_unavailable");
          if (input.runOverride && !runOverrideSnapshot) {
            throw new ProviderError("provider_selection_unavailable", {
              exclusions: [{
                providerRevisionId: decision.providerRevisionId,
                code: "provider_revision_not_found",
                message: "The explicitly selected Provider Revision is not present in a Catalog Snapshot.",
              }],
            });
          }
          return {
            catalog_snapshot_id: runOverrideSnapshot?.id
              ?? ownerDefault?.catalog_snapshot_id
              ?? profile?.catalog_snapshot_id
              ?? platformSelection.catalog_snapshot_id,
            provider_revision_id: decision.providerRevisionId,
            capability_binding_id: decision.bindingId,
            reason: decision.reason,
            exclusions: decision.exclusions,
            ...(profile ? { profile_revision_id: profile.id } : {}),
            effective_settings: {
              ...(selectedCandidate.provider_configuration.defaultSettings ?? {}),
              ...(profile?.settings ?? {}),
              ...(input.runOverride?.settings ?? {}),
            },
            adapter_id: selectedCandidate.adapter_id,
            adapter_revision: selectedCandidate.adapter_revision,
            resource_class: (profile?.settings?.resourceClass as ResourceClass) ?? selectedCandidate.resource_class,
            provider_configuration: selectedCandidate.provider_configuration,
            provider_revision: selectedCandidate.provider_revision,
            contract_revision: candidateResult.rows[0]?.contract_revision ?? "",
          };
        };
        const fingerprintSelection = (selection: SelectionSnapshot) => pdfExecutionFingerprint({
          capability: input.capability,
          contractRevision: selection.contract_revision,
          providerRevision: selection.provider_revision,
          adapter: { id: selection.adapter_id, revision: selection.adapter_revision },
          runtimeRevision: localExecutionRuntimeRevision,
          runtime: selection.provider_configuration,
          effectiveSettings: selection.effective_settings,
          inputPayloadSha256: availableArtifact.sha256,
          ...(input.corrections ? { corrections: input.corrections } : {}),
        });
        interface CachedResult {
          sourceOperationRunId: string;
          outputs: import("../execution/service.js").ExecutionOutputs;
          warnings: string[];
          storageKeys: string[];
        }
        const cacheOutputManifestId = input.resultCache.mode === "Use"
          ? input.resultCache.outputManifestId
          : undefined;

        const externalSelection = candidateResult.rows.some((candidate) =>
          candidate.provider_revision_id === input.runOverride?.providerRevisionId
          && ["azure-document-intelligence", cloudTranscribeAdapterId].includes(candidate.adapter_id));
        return await orchestrateResultCache<SelectionSnapshot, CachedResult, {
          view: OperationRunView;
          message: DispatchMessage;
        }>({
          mode: externalSelection ? "Bypass" : input.resultCache.mode,
          select: resolveSelection,
          fingerprint: fingerprintSelection,
          payloadExists: dependencies.payloadExists,
          async lookup(fingerprint) {
            const cached = await client.query<{
              source_operation_run_id: string;
              outputs: import("../execution/service.js").ExecutionOutputs;
              warnings: string[];
            }>(
              `SELECT cache_entry.source_operation_run_id, manifest.outputs, source.warnings
                 FROM execution.result_cache_entries cache_entry
                 JOIN execution.operation_runs source ON source.id = cache_entry.source_operation_run_id
                 JOIN execution.output_manifests manifest ON manifest.operation_run_id = source.id
                WHERE cache_entry.execution_fingerprint = $1 AND source.status = 'Succeeded'
                FOR UPDATE OF cache_entry`, [fingerprint]);
            const row = cached.rows[0];
            const storageKeys = row && await artifacts.findOutputStorageKeys(row.source_operation_run_id, row.outputs);
            return row && storageKeys ? {
              sourceOperationRunId: row.source_operation_run_id,
              outputs: row.outputs, warnings: row.warnings, storageKeys,
            } : undefined;
          },
          async reuse(selection, fingerprint, cacheHit) {
            if (!cacheOutputManifestId) throw new Error("Result Cache manifest identity is required.");
            await client.query(
              `UPDATE execution.result_cache_entries SET last_used_at = $2
                WHERE execution_fingerprint = $1`,
              [fingerprint, input.now],
            );
            await client.query(
              `INSERT INTO execution.operation_runs
                 (id, client_identity_id, capability_id, input_artifact_id, catalog_snapshot_id,
                  capability_binding_id, provider_revision_id, status, phase, correlation_id,
                  causation_id, created_at, completed_at, warnings, execution_fingerprint,
                  result_source, source_operation_run_id, corrections)
               VALUES ($1, $2, $3, $4, $5, $6, $7, 'Succeeded', 'Completed', $8, $9, $10,
                       $10, $11::jsonb, $12, 'ResultCache', $13, $14::jsonb)`,
              [input.operationRunId, input.clientIdentityId, input.capability, input.inputArtifactId,
                selection.catalog_snapshot_id, selection.capability_binding_id,
                selection.provider_revision_id, input.causality.correlationId,
                input.causality.causationId, input.now, JSON.stringify(cacheHit.warnings), fingerprint,
                cacheHit.sourceOperationRunId,
                input.corrections ? JSON.stringify(input.corrections) : null],
            );
            await insertSelectionDecision({
              client,
              id: input.selectionDecisionId,
              operationRunId: input.operationRunId,
              selection,
              now: input.now,
            });
            await client.query(
              `INSERT INTO execution.output_manifests (id, operation_run_id, outputs, created_at)
               VALUES ($1, $2, $3::jsonb, $4)`,
              [cacheOutputManifestId, input.operationRunId,
                JSON.stringify(cacheHit.outputs), input.now],
            );
            await appendClientEvent(
              client,
              input.operationRunId,
              "OperationSucceeded",
              {
                status: "Succeeded",
                phase: "Completed",
                warnings: cacheHit.warnings,
                outputManifest: { outputs: cacheHit.outputs },
              },
              input.now,
              input.queuedEventId,
            );
            await client.query("COMMIT");
            const created = await selectOperationRun(pool, input.operationRunId, input.clientIdentityId);
            if (!created) throw new Error("Operation Run could not be resolved.");
            return {
              view: created,
              message: { operationRunId: input.operationRunId, jobId: input.jobId },
            };
          },
          async invalidate(fingerprint) {
            await client.query(
            `DELETE FROM execution.result_cache_entries
              WHERE execution_fingerprint = $1`,
              [fingerprint],
            );
          },
          async execute(selection, fingerprint) {
            if (["azure-document-intelligence", cloudTranscribeAdapterId].includes(selection.adapter_id)) {
              const cloudModel = cloudModelForRevision(selection.provider_revision_id);
              if (!input.runOverride || input.capability !== (cloudModel ? "Transcribe" : "ExtractDigitalPdf")
                || !selection.provider_configuration.modelId) {
                throw new ProviderError("provider_selection_unavailable");
              }
              const plan = cloudModel ? createCloudTranscribePlan({
                operationRunId: input.operationRunId, nonce: input.disclosureNonce ?? input.operationRunId,
                providerRevision: selection.provider_revision, modelId: cloudModel.id,
                sha256: availableArtifact.sha256, sizeBytes: availableArtifact.sizeBytes,
              }) : createAzureDisclosurePlan({
                operationRunId: input.operationRunId,
                nonce: input.disclosureNonce ?? input.operationRunId,
                providerRevision: selection.provider_revision,
                modelId: selection.provider_configuration.modelId,
                sha256: availableArtifact.sha256,
                sizeBytes: availableArtifact.sizeBytes,
                destination: dependencies.azureDestination ?? (() => { throw new ExecutionError("azure_configuration_unavailable"); })(),
              });
              await client.query(
                // A parked external Operation Run keeps its Experiment identity: the
                // local-runner reservation in the Worker's leasing rule recognizes a Job
                // only through its Experiment, so a deferred Trial would otherwise stay
                // unleasable for as long as the Experiment is Running.
                `INSERT INTO execution.operation_runs
                   (id, client_identity_id, capability_id, input_artifact_id, catalog_snapshot_id,
                    capability_binding_id, provider_revision_id, status, phase, correlation_id,
                    causation_id, created_at, execution_fingerprint, experiment_id)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,'AwaitingApproval','AwaitingApproval',$8,$9,$10,$11,$12)`,
                [input.operationRunId, input.clientIdentityId, input.capability, input.inputArtifactId,
                  selection.catalog_snapshot_id, selection.capability_binding_id, selection.provider_revision_id,
                  input.causality.correlationId, input.causality.causationId, input.now, fingerprint,
                  input.experimentId ?? null],
              );
              await insertSelectionDecision({ client, id: input.selectionDecisionId,
                operationRunId: input.operationRunId, selection, now: input.now });
              await client.query(
                `INSERT INTO execution.disclosure_plans (operation_run_id, nonce, plan)
                 VALUES ($1,$2,$3::jsonb)`,
                [input.operationRunId, plan.nonce, JSON.stringify(plan)],
              );
              const easyModeGrantId = plan.purpose === "Audio transcription" ? undefined : await matchingEasyModeGrant(client,
                selection.provider_revision_id, plan, input.now);
              await client.query(`INSERT INTO execution.external_audit (operation_run_id, event_type, details)
                VALUES ($1,$2,$3::jsonb)`, [input.operationRunId,
                easyModeGrantId ? "EasyModeMatched" : "StrictModeRequired",
                JSON.stringify(easyModeGrantId ? { grantId: easyModeGrantId, reason: "scope_matched" }
                  : { reason: "no_live_matching_grant" })]);
              if (easyModeGrantId) {
                await client.query(`UPDATE execution.disclosure_plans SET easy_mode_grant_id = $2
                  WHERE operation_run_id = $1`, [input.operationRunId, easyModeGrantId]);
                await client.query(`UPDATE execution.operation_runs
                  SET status = 'Queued', phase = 'Queued' WHERE id = $1`, [input.operationRunId]);
                const requirement = resourceRequirement({ resourceClass: "light.cpu",
                  adapter: { id: selection.adapter_id, revision: selection.adapter_revision },
                  runtimeAssets: documentNormalizer(selection.adapter_id) ? [documentNormalizerAsset] : [] });
                await client.query(`INSERT INTO execution.jobs
                  (id, operation_run_id, status, priority, resource_requirement, created_at, deadline_at)
                  VALUES ($1,$2,'Queued','Normal',$3::jsonb,$4,$4::timestamptz + interval '24 hours')`,
                  [input.jobId, input.operationRunId, JSON.stringify(requirement), input.now]);
                await client.query(`UPDATE execution.jobs SET replay_safety = 'Unsafe', max_attempts = 1
                  WHERE id = $1`, [input.jobId]);
                await client.query(`INSERT INTO execution.dispatch_intents (id, job_id, message, created_at)
                  VALUES ($1,$2,$3::jsonb,$4)`, [input.dispatchIntentId, input.jobId,
                  JSON.stringify({ operationRunId: input.operationRunId, jobId: input.jobId }), input.now]);
                await appendClientEvent(client, input.operationRunId, "OperationQueued",
                  { status: "Queued", phase: "Queued", queryHref: `/operation-runs/${input.operationRunId}` },
                  input.now, input.queuedEventId);
              } else {
                await appendClientEvent(client, input.operationRunId, "OperationAwaitingApproval",
                  { status: "AwaitingApproval", phase: "AwaitingApproval", disclosurePlan: plan },
                  input.now, input.queuedEventId);
              }
              await client.query("COMMIT");
              const view = await selectOperationRun(pool, input.operationRunId, input.clientIdentityId);
              if (!view) throw new Error("Operation Run could not be resolved.");
              return { view, message: { operationRunId: input.operationRunId, jobId: input.jobId } };
            }
            const normalizer = ocrNormalizerAsset(selection.adapter_id);
            const requiredAssets: Array<{ id: string; revision: string }> = normalizer ? [normalizer] : [];
            const documentAsset = documentNormalizer(selection.adapter_id);
            if (documentAsset) requiredAssets.push(documentAsset);
            const audioDecoder = whisperAudioDecoder(selection.adapter_id);
            if (audioDecoder) requiredAssets.push(audioDecoder);
            if (selection.provider_configuration.package && selection.provider_configuration.version) {
              requiredAssets.push({
                id: selection.provider_configuration.package,
                revision: selection.provider_configuration.version,
              });
            }
            if (input.capability === "Transcribe") {
              const model = String(selection.effective_settings.model ?? "large-v3");
              const modelRevision = String(
                selection.effective_settings.modelRevision
                  ?? WHISPER_MODEL_REVISIONS[model as keyof typeof WHISPER_MODEL_REVISIONS]
                  ?? "missing",
              );
              requiredAssets.push({
                id: `whisper-model-${model}`,
                revision: modelRevision,
              });
              requiredAssets.push({
                id: "faster-whisper-compute-type",
                revision: String(selection.effective_settings.computeType ?? "missing"),
              });
              if (selection.effective_settings.vad === true) {
                requiredAssets.push({
                  id: "silero-vad",
                  revision: String(selection.effective_settings.vadConfig ?? "missing"),
                });
              }
            }
            const requirement = resourceRequirement({
              resourceClass: selection.resource_class,
              adapter: { id: selection.adapter_id, revision: selection.adapter_revision },
              runtimeAssets: requiredAssets,
            });
            await client.query(
          `INSERT INTO execution.operation_runs
             (id, client_identity_id, capability_id, input_artifact_id, catalog_snapshot_id,
              capability_binding_id, provider_revision_id, status, phase, correlation_id,
              causation_id, created_at, execution_fingerprint, corrections, experiment_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'Queued', 'Queued', $8, $9, $10, $11, $12::jsonb, $13)`,
          [input.operationRunId, input.clientIdentityId, input.capability, input.inputArtifactId,
            selection.catalog_snapshot_id, selection.capability_binding_id,
            selection.provider_revision_id, input.causality.correlationId,
            input.causality.causationId, input.now, fingerprint,
            input.corrections ? JSON.stringify(input.corrections) : null, input.experimentId ?? null],
            );
            await appendClientEvent(
              client,
              input.operationRunId,
              "OperationQueued",
              { status: "Queued", phase: "Queued", queryHref: "/operation-runs/" + input.operationRunId },
              input.now,
              input.queuedEventId,
            );
            await insertSelectionDecision({
              client,
              id: input.selectionDecisionId,
              operationRunId: input.operationRunId,
              selection,
              now: input.now,
            });
            await client.query(
          `INSERT INTO execution.jobs
             (id, operation_run_id, status, priority, resource_requirement, created_at, deadline_at)
           VALUES ($1, $2, 'Queued', $3, $4::jsonb, $5::timestamptz,
                   $5::timestamptz + interval '24 hours')`,
          [input.jobId, input.operationRunId, input.priority ?? "Normal",
            JSON.stringify(requirement), input.now],
            );
            await client.query(`UPDATE execution.jobs job SET checkpoint_protocol=binding.constraints->'checkpoint'
              FROM providers.capability_bindings binding WHERE job.id=$1 AND binding.id=$2`, [input.jobId, selection.capability_binding_id]);
            const message: DispatchMessage = { operationRunId: input.operationRunId, jobId: input.jobId };
            await client.query(
          `INSERT INTO execution.dispatch_intents (id, job_id, message, created_at)
           VALUES ($1, $2, $3::jsonb, $4)`,
          [input.dispatchIntentId, input.jobId, JSON.stringify(message), input.now],
            );
            await client.query("COMMIT");
            const created = await selectOperationRun(pool, input.operationRunId, input.clientIdentityId);
            if (!created) throw new Error("Operation Run could not be resolved.");
            return { view: created, message };
          },
        });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async approveDisclosure(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        const found = await client.query<{
          status: OperationRunView["status"];
          resource_version: string;
          nonce: string;
          plan: import("../execution/service.js").DisclosurePlan;
          adapter_id: string; provider_revision_id: string; input_artifact_id: string;
          adapter_revision: string;
        }>(
          `SELECT run.status, run.resource_version, run.input_artifact_id, disclosure.nonce, disclosure.plan,
                  binding.adapter_revision, binding.adapter_id, run.provider_revision_id
             FROM execution.operation_runs run
             JOIN execution.disclosure_plans disclosure ON disclosure.operation_run_id = run.id
             JOIN providers.capability_bindings binding ON binding.id = run.capability_binding_id
            WHERE run.id = $1 AND run.client_identity_id = $2 FOR UPDATE OF run, disclosure`,
          [input.operationRunId, input.clientIdentityId],
        );
        const row = found.rows[0];
        if (!row) throw new ExecutionError("operation_run_not_found");
        if (row.status !== "AwaitingApproval" || row.nonce !== input.nonce
          || Number(row.resource_version) !== input.expectedVersion) {
          throw new ExecutionError("disclosure_approval_conflict");
        }
        if (row.plan.purpose === "Audio transcription") {
          const model = cloudModelForRevision(row.provider_revision_id);
          if (!model || row.adapter_id !== cloudTranscribeAdapterId) throw new ExecutionError("disclosure_approval_conflict");
          const expected = createCloudTranscribePlan({ operationRunId: input.operationRunId,
            nonce: row.nonce, providerRevision: row.plan.providerRevision, modelId: model.id,
            sha256: row.plan.payload.sha256, sizeBytes: row.plan.payload.sizeBytes });
          if (!isDeepStrictEqual(expected, row.plan)) throw new ExecutionError("disclosure_approval_conflict");
        } else {
          const destination = dependencies.azureDestination;
          if (!destination) throw new ExecutionError("azure_configuration_unavailable");
          if (destination.endpoint !== row.plan.destination || destination.region !== row.plan.region
            || destination.costModelRevision !== row.plan.estimatedMaximumCost.costModelRevision
            || estimatedMaximumCost(destination.costPerPage) !== row.plan.estimatedMaximumCost.amount) {
            throw new ExecutionError("disclosure_approval_conflict");
          }
        }
        const artifact = await createExecutionArtifactAccess(client).findInput(row.input_artifact_id);
        if (!artifact || artifact.sha256 !== row.plan.payload.sha256 || artifact.sizeBytes !== row.plan.payload.sizeBytes) {
          throw new ExecutionError("artifact_not_available");
        }
        await client.query(
          `UPDATE execution.disclosure_plans SET approved_by = $2, approved_at = $3
            WHERE operation_run_id = $1`,
          [input.operationRunId, input.clientIdentityId, input.now],
        );
        await client.query(
          `INSERT INTO execution.external_audit (operation_run_id, event_type, details, occurred_at)
           VALUES ($1, 'StrictModeApproved', $2::jsonb, $3)`,
          [input.operationRunId, JSON.stringify({ approvedBy: input.clientIdentityId }), input.now],
        );
        await client.query(
          `UPDATE execution.operation_runs SET status = 'Queued', phase = 'Queued',
                  resource_version = resource_version + 1 WHERE id = $1`,
          [input.operationRunId],
        );
        const requirement = resourceRequirement({ resourceClass: "light.cpu",
          adapter: { id: row.adapter_id, revision: row.adapter_revision }, runtimeAssets: [documentNormalizerAsset] });
        await client.query(
          `INSERT INTO execution.jobs
             (id, operation_run_id, status, priority, resource_requirement, created_at, deadline_at)
           VALUES ($1,$2,'Queued','Normal',$3::jsonb,$4,$4::timestamptz + interval '24 hours')`,
          [input.jobId, input.operationRunId, JSON.stringify(requirement), input.now],
        );
        await client.query(
          `UPDATE execution.jobs SET replay_safety = 'Unsafe', max_attempts = 1 WHERE id = $1`,
          [input.jobId],
        );
        const message = { operationRunId: input.operationRunId, jobId: input.jobId };
        await client.query(
          `INSERT INTO execution.dispatch_intents (id, job_id, message, created_at)
           VALUES ($1,$2,$3::jsonb,$4)`,
          [input.dispatchIntentId, input.jobId, JSON.stringify(message), input.now],
        );
        await appendClientEvent(client, input.operationRunId, "DisclosureApproved",
          { status: "Queued", phase: "Queued", approvedAt: input.now.toISOString() }, input.now, input.eventId);
        await client.query("COMMIT");
        const view = await selectOperationRun(pool, input.operationRunId, input.clientIdentityId);
        if (!view) throw new Error("Operation Run could not be resolved.");
        return { view, message };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally { client.release(); }
    },

    async getOperationRunDiagnostics(input) {
      // Same-client scope only. ADR0040's Web observation exception does not grant diagnostics.
      // One snapshot and latest generation only, independent of event retention/history length.
      const result = await pool.query<DiagnosticFacts>(`
        SELECT op.status, op.phase, op.status_reason->>'code' AS reason_code, op.safe_error_code,
               attempt.lease_generation AS attempt_number, attempt.status AS attempt_status,
               (SELECT safe_error_code FROM execution.job_attempts
                 WHERE job_id = job.id AND safe_error_code IS NOT NULL
                 ORDER BY lease_generation DESC LIMIT 1) AS attempt_error_code, job.replay_safety,
               (job.status = 'Queued' AND job.retry_available_at IS NOT NULL) AS retry_scheduled
          FROM execution.operation_runs op
          LEFT JOIN execution.jobs job ON job.operation_run_id = op.id
          LEFT JOIN LATERAL (
            SELECT lease_generation, status, safe_error_code FROM execution.job_attempts
             WHERE job_id = job.id ORDER BY lease_generation DESC LIMIT 1
          ) attempt ON true
         WHERE op.id = $1 AND op.client_identity_id = $2`,
        [input.operationRunId, input.clientIdentityId]);
      return result.rows[0] ? operationDiagnostics(result.rows[0]) : null;
    },

    async getOperationRun(input) {
      const owned = await selectOperationRun(pool, input.operationRunId, input.clientIdentityId);
      if (owned || !input.ownerObservation) return owned;
      const observed = await selectOperationRun(pool, input.operationRunId);
      return observed ? { ...observed, allowedActions: [] } : null;
    },

    async findReusableCachedResult(input) {
      const result = await pool.query<{
        outputs: import("../execution/service.js").ExecutionOutputs;
        source_operation_run_id: string;
      }>(
        `SELECT manifest.outputs, source.id AS source_operation_run_id
           FROM execution.operation_runs target
           JOIN execution.result_cache_entries cache_entry ON cache_entry.execution_fingerprint = target.execution_fingerprint
           JOIN execution.operation_runs source ON source.id = cache_entry.source_operation_run_id
           JOIN execution.output_manifests manifest ON manifest.operation_run_id = source.id
          WHERE target.id = $1 AND target.client_identity_id = $2
            AND target.status = 'Succeeded' AND source.status = 'Succeeded'`,
        [input.operationRunId, input.clientIdentityId]);
      const row = result.rows[0];
      const storageKeys = row && await createExecutionArtifactAccess(pool)
        .findOutputStorageKeys(row.source_operation_run_id, row.outputs);
      if (!row || !storageKeys || !await areResultCachePayloadsPresent(storageKeys, dependencies.payloadExists)) return null;
      return { outputs: row.outputs, storageKeys };
    },

    async getClientEvents(input) {
      const operationRun = await pool.query<{ status: OperationRunView["status"]; resource_version: string }>(
        `SELECT status, resource_version
           FROM execution.operation_runs
          WHERE id = $1 AND client_identity_id = $2`,
        [input.operationRunId, input.clientIdentityId],
      );
      const current = operationRun.rows[0];
      if (!current) return null;
      const result = await pool.query<{
        event_id: string;
        event_type: ClientEvent["eventType"];
        event_version: 1;
        occurred_at: Date;
        operation_run_id: string;
        resource_version: string;
        correlation_id: string;
        causation_id: string;
        payload: ClientEvent["payload"];
      }>(
        `SELECT event_id, event_type, event_version, occurred_at, operation_run_id,
                resource_version, correlation_id, causation_id, payload
           FROM execution.client_events
          WHERE client_identity_id = $1 AND operation_run_id = $2 AND resource_version > $3
          ORDER BY resource_version
          LIMIT $4`,
        [input.clientIdentityId, input.operationRunId, input.afterSequence, input.limit],
      );
      return {
        events: result.rows.map((row): ClientEvent => ({
          schemaVersion: "client-event-v1",
          eventId: row.event_id,
          eventType: row.event_type,
          eventVersion: row.event_version,
          occurredAt: row.occurred_at.toISOString(),
          resource: {
            type: "OperationRun",
            id: row.operation_run_id,
            queryHref: "/operation-runs/" + row.operation_run_id,
          },
          sequence: Number(row.resource_version),
          resourceVersion: Number(row.resource_version),
          correlationId: row.correlation_id,
          causationId: row.causation_id,
          payload: row.payload,
        })),
        terminal: ["Succeeded", "Failed", "Cancelled"].includes(current.status),
        resourceVersion: Number(current.resource_version),
      };
    },

    async pendingDispatches(limit) {
      const result = await pool.query<{ message: DispatchMessage }>(
        `SELECT intent.message
           FROM execution.dispatch_intents intent
           JOIN execution.jobs job ON job.id = intent.job_id
          WHERE job.status = 'Queued'
            AND (job.retry_available_at IS NULL OR job.retry_available_at <= now())
            AND job.deadline_at > now() AND job.created_at + job.elapsed_retry_budget_ms * interval '1 millisecond' > now()
            AND job.cancellation_requested_at IS NULL
          ORDER BY intent.created_at
          LIMIT $1`,
        [limit],
      );
      return result.rows.map(({ message }) => message);
    },

    async markDispatched(jobId, dispatchedAt) {
      await pool.query(
        `UPDATE execution.dispatch_intents SET dispatched_at = $2 WHERE job_id = $1`,
        [jobId, dispatchedAt],
      );
    },

    async requestCancellation(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        const current = await client.query<{
          status: OperationRunView["status"];
          phase: OperationRunPhase;
          resource_version: string;
        }>(
          `SELECT operation_run.status, operation_run.phase, operation_run.resource_version
             FROM execution.operation_runs operation_run
            WHERE operation_run.id = $1 AND operation_run.client_identity_id = $2
            FOR UPDATE OF operation_run`,
          [input.operationRunId, input.clientIdentityId],
        );
        const row = current.rows[0];
        if (!row) throw new ExecutionError("operation_run_not_found");
        if (input.disclosureDecision) {
          const disclosure = await client.query<{ nonce: string }>(
            `SELECT nonce FROM execution.disclosure_plans WHERE operation_run_id = $1 FOR UPDATE`,
            [input.operationRunId],
          );
          if (row.status !== "AwaitingApproval"
            || Number(row.resource_version) !== input.disclosureDecision.expectedVersion
            || disclosure.rows[0]?.nonce !== input.disclosureDecision.nonce) {
            throw new ExecutionError("disclosure_approval_conflict");
          }
        }
        if (["Succeeded", "Failed", "Cancelled"].includes(row.status)) {
          throw new ExecutionError("operation_run_terminal");
        }
        if (row.status === "AwaitingApproval") {
          await client.query(
            `INSERT INTO execution.external_audit (operation_run_id, event_type, details, occurred_at)
             VALUES ($1, 'DisclosureBlocked', $2::jsonb, $3)`,
            [input.operationRunId, JSON.stringify({ reason: input.reason || "owner_rejected", clientIdentityId: input.clientIdentityId }), input.requestedAt],
          );
          await transitionOperationRun({
            client,
            operationRunId: input.operationRunId,
            eventType: "OperationCancelled",
            payload: { status: "Cancelled", phase: "AwaitingApproval" },
            occurredAt: input.requestedAt,
            update: client.query(
              `UPDATE execution.operation_runs SET status = 'Cancelled', completed_at = $2,
                      resource_version = resource_version + 1
                WHERE id = $1 AND status = 'AwaitingApproval'`,
              [input.operationRunId, input.requestedAt],
            ),
          });
          await client.query("COMMIT");
          const view = await selectOperationRun(pool, input.operationRunId, input.clientIdentityId);
          if (!view) throw new ExecutionError("operation_run_not_found");
          return view;
        }
        const job = await client.query<{ id: string; status: string }>(
          `SELECT id,status FROM execution.jobs WHERE operation_run_id = $1 FOR UPDATE`,
          [input.operationRunId],
        );
        const jobId = job.rows[0]?.id;
        if (!jobId) throw new Error("Operation Run Job could not be resolved.");
        const pending = await client.query(
          "SELECT 1 FROM execution.control_requests WHERE job_id = $1 AND request_type = 'Cancellation' AND status = 'Pending'", [jobId]);
        if (pending.rowCount) {
          await client.query("COMMIT");
          return (await selectOperationRun(pool, input.operationRunId, input.clientIdentityId))!;
        }
        const reason: OperationStatusReason = {
          kind: "Cancellation",
          code: "owner_requested",
          message: input.reason,
        };
        await client.query(
          `INSERT INTO execution.control_requests
             (id, job_id, client_identity_id, request_type, reason, status, requested_at)
           VALUES ($1, $2, $3, 'Cancellation', $4, $5, $6)`,
          [input.controlRequestId, jobId, input.clientIdentityId, input.reason,
            row.status === "Queued" || job.rows[0]?.status === "Held" ? "Applied" : "Pending", input.requestedAt],
        );
        await client.query(
          `UPDATE execution.jobs SET cancellation_requested_at = $2 WHERE id = $1`,
          [jobId, input.requestedAt],
        );
        if (row.status === "Queued" || job.rows[0]?.status === "Held") {
          await applyCancellation(client, {
            jobId,
            operationRunId: input.operationRunId,
            controlRequestId: input.controlRequestId,
            phase: row.phase,
            completedAt: input.requestedAt,
            expectedStatus: row.status === "Queued" ? "Queued" : "Running",
            statusReason: reason,
          });
        } else {
          await transitionOperationRun({
            client,
            operationRunId: input.operationRunId,
            eventType: "OperationCancellationRequested",
            payload: { status: "Running", phase: row.phase, reason },
            occurredAt: input.requestedAt,
            update: client.query(
              `UPDATE execution.operation_runs
                  SET status_reason = $2::jsonb, resource_version = resource_version + 1
                WHERE id = $1 AND status = 'Running'`,
              [input.operationRunId, JSON.stringify(reason)],
            ),
          });
        }
        await client.query("COMMIT");
        const view = await selectOperationRun(pool, input.operationRunId, input.clientIdentityId);
        if (!view) throw new ExecutionError("operation_run_not_found");
        return view;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async heartbeat(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        await client.query("SELECT id FROM execution.operation_runs WHERE id=$1 FOR UPDATE", [input.claim.operationRunId]);
        await assertWorkerAttempt(client, input.claim, "WorkerHeartbeat");
        const active = await client.query<{ phase: "Inspection" | "Validation"; cancellation_id: string | null;
          deadline_at: Date; created_at: Date; elapsed_retry_budget_ms: number; execution_deadline_at: Date | null }>(
          `SELECT operation_run.phase, job.deadline_at,job.created_at,job.elapsed_retry_budget_ms,attempt.execution_deadline_at,
                  (SELECT control_request.id::text
                     FROM execution.control_requests control_request
                    WHERE control_request.job_id = job.id
                      AND control_request.request_type = 'Cancellation'
                      AND control_request.status = 'Pending'
                    LIMIT 1) AS cancellation_id
             FROM execution.jobs job
             JOIN execution.operation_runs operation_run ON operation_run.id = job.operation_run_id
             JOIN execution.job_attempts attempt ON attempt.job_id = job.id
            WHERE job.id = $1 AND operation_run.id = $2 AND job.status = 'Running'
              AND job.lease_token = $3 AND job.lease_generation = $4
              AND job.leased_until >= $6
              AND (attempt.worker_client_identity_id IS NULL OR job.leased_until >= clock_timestamp())
              AND attempt.id = $5 AND attempt.status = 'Running'
              AND attempt.lease_generation = job.lease_generation
            FOR UPDATE OF job, operation_run, attempt`,
          [input.claim.jobId, input.claim.operationRunId, input.claim.leaseToken,
            input.claim.leaseGeneration, input.claim.attemptId, input.observedAt],
        );
        const row = active.rows[0];
        if (!row) throw new Error("stale_execution_result");
        await recordResourceUsage(client, input.claim.attemptId, input.resourceUsage);
        if (row.cancellation_id) {
          await applyCancellation(client, {
            jobId: input.claim.jobId,
            operationRunId: input.claim.operationRunId,
            controlRequestId: row.cancellation_id,
            phase: row.phase,
            completedAt: input.observedAt,
            expectedStatus: "Running",
            attemptId: input.claim.attemptId,
          });
          await client.query("COMMIT");
          return "Cancel";
        }
        if (input.observedAt >= row.deadline_at || !elapsedBudgetAvailable(row.created_at,input.observedAt,row.elapsed_retry_budget_ms)
          || (row.execution_deadline_at && input.observedAt >= row.execution_deadline_at)) {
          await completeAttemptOrRetry(client,input.claim,input.observedAt >= row.deadline_at ? "job_deadline_exceeded" : "processor_timed_out",row.phase,input.observedAt);
          await client.query("COMMIT");
          return "Cancel";
        }
        await client.query(
          `UPDATE execution.jobs SET leased_until = LEAST($2,clock_timestamp()+lease_ttl_ms*interval '1 millisecond',deadline_at) WHERE id = $1`,
          [input.claim.jobId, input.leasedUntil],
        );
        if (input.progress) {
          const progress = { ...input.progress, updatedAt: input.observedAt.toISOString() };
          await transitionOperationRun({
            client,
            operationRunId: input.claim.operationRunId,
            eventType: "OperationProgressed",
            payload: { status: "Running", phase: row.phase, progress },
            occurredAt: input.observedAt,
            update: client.query(
              `UPDATE execution.operation_runs
                  SET last_progress = $2::jsonb, resource_version = resource_version + 1
                WHERE id = $1 AND status = 'Running'`,
              [input.claim.operationRunId, JSON.stringify(progress)],
            ),
          });
        }
        await client.query("COMMIT");
        const hold = await client.query("SELECT 1 FROM execution.control_requests WHERE job_id=$1 AND request_type='Hold' AND status='Pending'", [input.claim.jobId]);
        return hold.rowCount ? "Hold" : "Continue";
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async reconcile(input) {
      const client = await pool.connect();
      const dispatches: DispatchMessage[] = [];
      let retried = 0;
      let cancelled = 0;
      let finalized = 0;
      let failed = 0;
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        await client.query(`UPDATE execution.jobs job SET status = 'Running'
          WHERE job.status = 'Leased' AND job.leased_until < $1
            AND EXISTS (SELECT 1 FROM execution.job_attempts attempt
              WHERE attempt.job_id = job.id AND attempt.lease_generation = job.lease_generation AND attempt.status = 'Running')`, [input.now]);
        // Legacy leases without an Attempt never reached execution; return them to scheduling.
        const unstartedLeases = await client.query<{ job_id: string; operation_run_id: string; operation_status: "Queued" | "Running"; phase: OperationRunPhase; cancellation_id: string | null }>(
          `SELECT job.id AS job_id, job.operation_run_id, operation_run.status AS operation_status, operation_run.phase,
              (SELECT id FROM execution.control_requests cr WHERE cr.job_id = job.id AND cr.request_type = 'Cancellation' AND cr.status = 'Pending' LIMIT 1) AS cancellation_id
             FROM execution.jobs job JOIN execution.operation_runs operation_run ON operation_run.id = job.operation_run_id
            WHERE job.status = 'Leased'
              AND (job.leased_until <= $1 OR job.lease_issued_at + job.lease_start_timeout_ms * interval '1 millisecond' <= $1)
              AND NOT EXISTS (SELECT 1 FROM execution.job_attempts attempt
                WHERE attempt.job_id = job.id AND attempt.lease_generation = job.lease_generation)
            LIMIT $2 FOR UPDATE OF job SKIP LOCKED`, [input.now, input.limit],
        );
        for (const row of unstartedLeases.rows) {
          if (row.cancellation_id) {
            await applyCancellation(client, { jobId: row.job_id, operationRunId: row.operation_run_id,
              controlRequestId: row.cancellation_id, phase: row.phase, completedAt: input.now, expectedStatus: row.operation_status });
            cancelled++; continue;
          }
          const reason: OperationStatusReason = { kind: "Reconciliation", code: "unstarted_lease_expired",
            message: "A lease without a Job Attempt was safely returned to scheduling." };
          await client.query("UPDATE execution.jobs SET status = 'Queued', lease_token = NULL, leased_until = NULL WHERE id = $1", [row.job_id]);
          await transitionOperationRun({ client, operationRunId: row.operation_run_id,
            eventType: "OperationReconciled", payload: { status: "Queued", phase: "Queued", reason }, occurredAt: input.now,
            update: client.query(`UPDATE execution.operation_runs SET status = 'Queued', phase = 'Queued',
              status_reason = $2::jsonb, resource_version = resource_version + 1 WHERE id = $1`, [row.operation_run_id, JSON.stringify(reason)]),
          });
          retried++;
        }
        const expiredQueued = await client.query<{
          job_id: string;
          operation_run_id: string;
          deadline_at: Date;
        }>(
          `SELECT job.id AS job_id,job.deadline_at, operation_run.id AS operation_run_id
             FROM execution.jobs job
             JOIN execution.operation_runs operation_run ON operation_run.id = job.operation_run_id
            WHERE job.status IN ('Queued','Held') AND (job.deadline_at <= $1 OR job.created_at + job.elapsed_retry_budget_ms * interval '1 millisecond' <= $1)
            ORDER BY job.deadline_at
            LIMIT $2
            FOR UPDATE OF job, operation_run SKIP LOCKED`,
          [input.now, input.limit],
        );
        for (const row of expiredQueued.rows) {
          const reason: OperationStatusReason = {
            kind: "Reconciliation",
            code: row.deadline_at <= input.now ? "job_deadline_exceeded" : "elapsed_retry_budget_exhausted",
            message: row.deadline_at <= input.now ? "The Job deadline elapsed before another safe attempt could start." : "The elapsed retry budget is exhausted.",
          };
          await client.query(
            `UPDATE execution.jobs SET status = 'Failed', completed_at = $2 WHERE id = $1`,
            [row.job_id, input.now],
          );
          await transitionOperationRun({
            client,
            operationRunId: row.operation_run_id,
            eventType: "OperationReconciled",
            payload: { status: "Failed", phase: "Queued", reason },
            occurredAt: input.now,
            update: client.query(
              `UPDATE execution.operation_runs
                  SET status = 'Failed', safe_error_code = $4,
                      status_reason = $2::jsonb, completed_at = $3,
                      resource_version = resource_version + 1
                WHERE id = $1 AND status IN ('Queued','Running')`,
              [row.operation_run_id, JSON.stringify(reason), input.now,reason.code],
            ),
          });
          failed += 1;
        }
        const expired = await client.query<{
          job_id: string;
          operation_run_id: string;
          attempt_id: string;
          lease_token: string;
          lease_generation: number;
          max_attempts: number;
          retry_attempt_count: number;
          created_at: Date;
          elapsed_retry_budget_ms: number;
          execution_deadline_at: Date | null;
          deadline_at: Date;
          replay_safety: "ReplaySafe" | "ReconcileFirst" | "Unsafe";
          phase: "Inspection" | "Validation";
          cancellation_id: string | null;
          resource_requirement: ResourceRequirement;
          resource_allocation: ResourceAllocation;
        }>(
          `SELECT job.id AS job_id, job.operation_run_id, attempt.id AS attempt_id,
                  job.lease_token, job.lease_generation, job.max_attempts,
                  (SELECT count(*) FROM execution.job_attempts prior WHERE prior.job_id=job.id AND prior.status IN ('Failed','Abandoned','Running'))::integer AS retry_attempt_count,
                  job.deadline_at, job.created_at,job.elapsed_retry_budget_ms,attempt.execution_deadline_at,
                  job.replay_safety, operation_run.phase,
                  attempt.resource_requirement, attempt.resource_allocation,
                  (SELECT control_request.id::text
                     FROM execution.control_requests control_request
                    WHERE control_request.job_id = job.id
                      AND control_request.request_type = 'Cancellation'
                      AND control_request.status = 'Pending'
                    LIMIT 1) AS cancellation_id
             FROM execution.jobs job
             JOIN execution.operation_runs operation_run ON operation_run.id = job.operation_run_id
             JOIN execution.job_attempts attempt
               ON attempt.job_id = job.id AND attempt.lease_generation = job.lease_generation
            WHERE job.status = 'Running' AND attempt.status = 'Running'
              AND (job.leased_until < $1 OR attempt.execution_deadline_at <= $1 OR job.deadline_at <= $1
                OR job.created_at + job.elapsed_retry_budget_ms * interval '1 millisecond' <= $1)
            ORDER BY job.leased_until
            LIMIT $2
            FOR UPDATE OF job, operation_run, attempt SKIP LOCKED`,
          [input.now, Math.max(0, input.limit - expiredQueued.rows.length)],
        );
        for (const row of expired.rows) {
          if (row.cancellation_id) {
            await applyCancellation(client, {
              jobId: row.job_id,
              operationRunId: row.operation_run_id,
              controlRequestId: row.cancellation_id,
              phase: row.phase,
              completedAt: input.now,
              expectedStatus: "Running",
              attemptId: row.attempt_id,
            });
            cancelled += 1;
            continue;
          }
          if ((row.execution_deadline_at && row.execution_deadline_at <= input.now) || row.deadline_at <= input.now
            || !elapsedBudgetAvailable(row.created_at,input.now,row.elapsed_retry_budget_ms)) {
            await completeAttemptOrRetry(client,{ operationRunId:row.operation_run_id,jobId:row.job_id,attemptId:row.attempt_id,
              leaseToken:row.lease_token,leaseGeneration:row.lease_generation,leasedUntil:input.now,inputStorageKey:"",inputSizeBytes:0,
              resourceRequirement:row.resource_requirement,resourceAllocation:row.resource_allocation },
              row.deadline_at <= input.now ? "job_deadline_exceeded" : "processor_timed_out",row.phase,input.now);
            const result = await client.query<{status:string}>("SELECT status FROM execution.jobs WHERE id=$1",[row.job_id]);
            if (result.rows[0]?.status === "Queued") { retried += 1; dispatches.push({jobId:row.job_id,operationRunId:row.operation_run_id}); }
            else failed += 1;
            continue;
          }
          if (
            row.replay_safety === "ReplaySafe"
            && row.retry_attempt_count < row.max_attempts
            && row.deadline_at >= input.now
          ) {
            const reason: OperationStatusReason = {
              kind: "Retry",
              code: "worker_lease_expired",
              message: "The Worker lease expired; the same Job was safely queued for another attempt.",
            };
            await queueRetry(client, {
              jobId: row.job_id,
              operationRunId: row.operation_run_id,
              attemptId: row.attempt_id,
              attemptStatus: "Abandoned",
              errorCode: "lease_expired",
              retryAt: input.now,
              nextAttempt: row.lease_generation + 1,
              reason,
              occurredAt: input.now,
            });
            dispatches.push({ jobId: row.job_id, operationRunId: row.operation_run_id });
            retried += 1;
            continue;
          }
          const terminalCode: ExecutionFailureCode = row.deadline_at < input.now
            ? "job_deadline_exceeded"
            : "lease_expired";
          const reconciliationReason: OperationStatusReason = {
            kind: "Reconciliation",
            code: row.deadline_at < input.now
              ? "job_deadline_exceeded"
              : row.retry_attempt_count >= row.max_attempts
              ? "attempt_budget_exhausted"
              : "replay_not_safe",
            message: row.deadline_at < input.now
              ? "The Job deadline elapsed during recovery."
              : row.retry_attempt_count >= row.max_attempts
              ? "The Job reached its bounded attempt budget during recovery."
              : "Recovery could not replay this Job safely.",
          };
          await completeFailure(
            client,
            {
              operationRunId: row.operation_run_id,
              jobId: row.job_id,
              attemptId: row.attempt_id,
              leaseToken: row.lease_token,
              leaseGeneration: row.lease_generation,
              leasedUntil: input.now,
              inputStorageKey: "",
              inputSizeBytes: 0,
              resourceRequirement: row.resource_requirement,
              resourceAllocation: row.resource_allocation,
            },
            terminalCode,
            row.phase,
            input.now,
            [],
            true,
            reconciliationReason,
          );
          failed += 1;
        }
        const finalizationLimit = Math.max(0, input.limit - expiredQueued.rows.length - expired.rows.length);
        const inspectedFinalizations: string[] = [];
        while (finalized < finalizationLimit) {
          const incompleteFinalizations = await client.query<{
            job_id: string;
            operation_run_id: string;
            attempt_id: string;
          }>(
            `SELECT job.id AS job_id, operation_run.id AS operation_run_id,
                    candidate.job_attempt_id AS attempt_id
               FROM execution.operation_runs operation_run
               JOIN execution.jobs job ON job.operation_run_id = operation_run.id
               JOIN execution.candidate_results candidate
                 ON candidate.operation_run_id = operation_run.id AND candidate.status = 'Validated'
               JOIN execution.output_manifests manifest ON manifest.operation_run_id = operation_run.id
              WHERE operation_run.status <> 'Succeeded' AND operation_run.id <> ALL($2::uuid[])
              ORDER BY operation_run.created_at
              LIMIT $1
              FOR UPDATE OF operation_run, job SKIP LOCKED`,
            [finalizationLimit - finalized, inspectedFinalizations],
          );
          if (incompleteFinalizations.rows.length === 0) break;
          for (const row of incompleteFinalizations.rows) {
            inspectedFinalizations.push(row.operation_run_id);
            if (!await createExecutionArtifactAccess(client).hasOperationProvenance(row.operation_run_id)) continue;
            const reason: OperationStatusReason = {
              kind: "Reconciliation",
              code: "incomplete_finalization_committed",
              message: "Committed output records were reconciled to their successful terminal state.",
            };
            await client.query(
              `UPDATE execution.job_attempts
                  SET status = 'Succeeded', completed_at = COALESCE(completed_at, $2)
                WHERE id = $1`,
              [row.attempt_id, input.now],
            );
            await client.query(
              `UPDATE execution.jobs
                  SET status = 'Succeeded', completed_at = COALESCE(completed_at, $2),
                      lease_token = NULL, leased_until = NULL
                WHERE id = $1`,
              [row.job_id, input.now],
            );
            await transitionOperationRun({
              client,
              operationRunId: row.operation_run_id,
              eventType: "OperationReconciled",
              payload: { status: "Succeeded", phase: "Completed", reason },
              occurredAt: input.now,
              update: client.query(
                `UPDATE execution.operation_runs
                    SET status = 'Succeeded', phase = 'Completed', status_reason = $2::jsonb,
                        completed_at = COALESCE(completed_at, $3), resource_version = resource_version + 1
                  WHERE id = $1 AND status <> 'Succeeded'`,
                [row.operation_run_id, JSON.stringify(reason), input.now],
              ),
            });
            finalized += 1;
          }
        }
        await client.query("COMMIT");
        return { dispatches, retried, cancelled, finalized, failed };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async claim(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Admission may be held while cancellation and policy work must continue.
        // Always acquire it before the retention lock, then take row locks.
        await client.query("SELECT pg_advisory_xact_lock(hashtext('execution-admission-local'))");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        if (input.workerAuthorization) {
          if (input.workerAuthorization.workerInstanceId !== input.workerInstanceId) throw new Error("worker_not_authorized");
          await authorizeWorker(client, input.workerAuthorization, "WorkerClaim");
          const registered = await client.query<{ snapshot: import("../execution/worker-control.js").WorkerSnapshot }>(
            `SELECT snapshot FROM execution.worker_capability_snapshots
              WHERE id=$1 AND worker_instance_id=$2 AND client_identity_id=$3`,
            [input.workerCapabilitySnapshotId, input.workerInstanceId, input.workerAuthorization.clientIdentityId]);
          const snapshot = registered.rows[0]?.snapshot;
          if (!snapshot) throw new Error("worker_not_authorized");
          input = { ...input, workerCapabilitySnapshot: { ...snapshot,
            available: input.workerCapabilitySnapshot.available, observedAt: input.workerCapabilitySnapshot.observedAt } };
        }

        const active = await client.query<{ resource_allocation: ResourceAllocation }>(
          `SELECT attempt.resource_allocation
             FROM execution.job_attempts attempt
             JOIN execution.jobs job ON job.id = attempt.job_id
            WHERE attempt.status = 'Running'
              AND attempt.resource_allocation IS NOT NULL
              AND job.status = 'Running'
              AND job.leased_until >= $1`,
          [input.now],
        );
        const available = await client.query<{
          operation_run_id: string;
          input_artifact_id: string;
          job_id: string;
          checkpoint_protocol: unknown;
          resume_checkpoint_id: string | null;
          deadline_at: Date;
          resource_requirement: ResourceRequirement;
          resource_escalation_reason: string | null;
          capability_id: import("../execution/service.js").ExecutionCapability;
          adapter_id: string;
          adapter_revision: string;
          effective_settings: Record<string, unknown>;
          corrections: import("../documents/document-ir.js").DocumentIrCorrection[] | null;
        }>(
          `SELECT operation_run.id AS operation_run_id, operation_run.input_artifact_id,
                  job.id AS job_id, job.checkpoint_protocol, job.resume_checkpoint_id, job.deadline_at, operation_run.capability_id, operation_run.corrections,
                  job.resource_requirement, job.resource_escalation_reason,
                  decision.effective_settings, binding.adapter_id, binding.adapter_revision
             FROM execution.jobs job
             JOIN execution.operation_runs operation_run ON operation_run.id = job.operation_run_id
             JOIN execution.selection_decisions decision ON decision.operation_run_id = operation_run.id
             JOIN providers.capability_bindings binding ON binding.id = decision.capability_binding_id
            WHERE ($4::boolean OR (job.id = $1 AND operation_run.id = $2))
              AND job.status = 'Queued'
              AND (job.retry_available_at IS NULL OR job.retry_available_at <= $3)
              AND LEAST(job.deadline_at,job.created_at + interval '24 hours') > $3
              AND job.created_at + job.elapsed_retry_budget_ms * interval '1 millisecond' > $3
              AND job.cancellation_requested_at IS NULL
              AND ((NOT EXISTS (SELECT 1 FROM experiments.experiments experiment WHERE experiment.status = 'Running')
                AND NOT EXISTS (SELECT 1 FROM execution.jobs active_job
                  JOIN execution.operation_runs active_run ON active_run.id = active_job.operation_run_id
                  WHERE active_run.experiment_id IS NOT NULL AND active_job.status = 'Running'
                    AND active_job.leased_until >= $3))
                OR EXISTS (SELECT 1 FROM experiments.experiments experiment
                  WHERE experiment.id = operation_run.experiment_id AND experiment.status = 'Running'
                    AND NOT EXISTS (SELECT 1 FROM experiments.trials trial
                      WHERE trial.experiment_id = experiment.id AND trial.workflow_run_id = operation_run.causation_id
                        AND trial.status <> 'Running')))
              AND NOT EXISTS (
                SELECT 1 FROM execution.control_requests control_request
                 WHERE control_request.job_id = job.id
                   AND control_request.request_type = 'Cancellation'
                   AND control_request.status = 'Pending'
              )
            ORDER BY GREATEST(0,
              CASE job.priority WHEN 'Interactive' THEN 0 WHEN 'Normal' THEN 1 ELSE 2 END
              - FLOOR(EXTRACT(EPOCH FROM ($3 - job.created_at)) / 300)::integer
            ), job.created_at, job.id
            FOR UPDATE OF job SKIP LOCKED`,
          [input.message.jobId, input.message.operationRunId, input.now,
            input.scheduleEligibleJobs ?? false],
        );
        if (available.rows.length === 0) {
          await client.query("COMMIT");
          return null;
        }
        let selected: (typeof available.rows[number] & { artifact: ExecutionArtifactInput }) | undefined;
        let allocation: ResourceAllocation | undefined;
        const workerSnapshot = input.workerCapabilitySnapshot;
        for (const candidate of available.rows) {
          const artifact = await createExecutionArtifactAccess(client).findInput(candidate.input_artifact_id);
          const incompleteBundle = artifact?.mediaType === "application/vnd.personal-platform.recovered-page-bundle+json"
            && (artifact.bundleMemberCount === 0 || artifact.bundleMemberCount !== artifact.availableBundleMemberCount);
          if (!artifact || incompleteBundle) {
            await client.query(
              `UPDATE execution.jobs SET status = 'Failed', completed_at = $2
                WHERE id = $1 AND status = 'Queued'`,
              [candidate.job_id, input.now],
            );
            await transitionOperationRun({
              client,
              operationRunId: candidate.operation_run_id,
              eventType: "OperationFailed",
              payload: {
                status: "Failed",
                phase: "Inspection",
                error: { code: "input_artifact_unavailable" },
              },
              occurredAt: input.now,
              update: client.query(
                `UPDATE execution.operation_runs
                    SET status = 'Failed', phase = 'Inspection',
                        safe_error_code = 'input_artifact_unavailable', completed_at = $2,
                        resource_version = resource_version + 1
                  WHERE id = $1 AND status = 'Queued'`,
                [candidate.operation_run_id, input.now],
              ),
            });
            continue;
          }
          const decision = decideAdmission({
            requirement: candidate.resource_requirement,
            worker: workerSnapshot,
            activeAllocations: active.rows.map(({ resource_allocation }) => resource_allocation),
            workerInstanceId: input.workerInstanceId,
            now: input.now,
          });
          if (!decision.admitted) {
            const reason: OperationStatusReason = {
              kind: "Admission",
              code: decision.reason.code,
              message: decision.reason.message,
            };
            const changed = await client.query(
              `UPDATE execution.operation_runs
                  SET status_reason = $2::jsonb, resource_version = resource_version + 1
                WHERE id = $1 AND status = 'Queued'
                  AND status_reason IS DISTINCT FROM $2::jsonb`,
              [candidate.operation_run_id, JSON.stringify(reason)],
            );
            if (changed.rowCount === 1) {
              await appendClientEvent(client, candidate.operation_run_id, "OperationAdmissionDeferred", {
                status: "Queued",
                phase: "Queued",
                reason,
              }, input.now);
            }
            await client.query(
              "UPDATE execution.dispatch_intents SET dispatched_at = NULL WHERE job_id = $1",
              [candidate.job_id],
            );
            continue;
          }
          selected = { ...candidate, artifact };
          allocation = decision.allocation;
          break;
        }
        const row = selected;
        if (!row || !allocation) {
          await client.query("COMMIT");
          return null;
        }
        const snapshotId = input.workerCapabilitySnapshotId;
        const bundleMembers = await createExecutionArtifactAccess(client).findBundlePayloads(row.input_artifact_id);
        if (row.artifact.mediaType === "application/vnd.personal-platform.recovered-page-bundle+json"
          && bundleMembers.length !== row.artifact.bundleMemberCount) {
          await client.query(
            `UPDATE execution.jobs SET status = 'Failed', completed_at = $2
              WHERE id = $1 AND status = 'Queued'`,
            [row.job_id, input.now],
          );
          await transitionOperationRun({
            client,
            operationRunId: row.operation_run_id,
            eventType: "OperationFailed",
            payload: {
              status: "Failed",
              phase: "Inspection",
              error: { code: "input_artifact_unavailable" },
            },
            occurredAt: input.now,
            update: client.query(
              `UPDATE execution.operation_runs
                  SET status = 'Failed', phase = 'Inspection',
                      safe_error_code = 'input_artifact_unavailable', completed_at = $2,
                      resource_version = resource_version + 1
                WHERE id = $1 AND status = 'Queued'`,
              [row.operation_run_id, input.now],
            ),
          });
          await client.query("COMMIT");
          return null;
        }
        const argv = dependencies.attemptArgv?.({
          capability: row.capability_id,
          adapterId: row.adapter_id,
          effectiveSettings: row.effective_settings,
        }) ?? input.argv;
        if (!input.workerAuthorization) await client.query(
          `INSERT INTO execution.worker_capability_snapshots
             (id, worker_instance_id, execution_environment, snapshot, observed_at, created_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
          [snapshotId, workerSnapshot.workerInstanceId, workerSnapshot.executionEnvironment,
            JSON.stringify(workerSnapshot), workerSnapshot.observedAt, input.now],
        );
        const claimed = await client.query<{ lease_generation: number; leased_until: Date }>(
          `UPDATE execution.jobs
              SET status = 'Running', lease_generation = lease_generation + 1,
                  lease_token = $2, lease_issued_at=$4, leased_until = LEAST($3,$4::timestamptz + lease_ttl_ms * interval '1 millisecond',deadline_at), retry_available_at = NULL
            WHERE id = $1 AND status = 'Queued'
          RETURNING lease_generation, leased_until`,
          [row.job_id, input.leaseToken, input.leasedUntil, input.now],
        );
        const leaseGeneration = claimed.rows[0]?.lease_generation;
        if (leaseGeneration === undefined) throw new Error("execution_claim_conflict");
        await client.query(
          `INSERT INTO execution.job_attempts
             (id, job_id, worker_instance_id, lease_generation, status,
              sandbox_network, argv, started_at, worker_capability_snapshot_id,
              resource_requirement, resource_allocation, resource_escalation_reason,
              worker_client_identity_id, worker_authorization_grant_id)
           VALUES ($1, $2, $3, $4, 'Running',
                   CASE WHEN $11 = 'MediaFetch' OR $12 IN ('azure-document-intelligence','cloud-transcribe') THEN 'Brokered' ELSE 'Denied' END,
                   $5::jsonb, $6, $7,
                   $8::jsonb, $9::jsonb, $10, $13, $14)`,
          [input.attemptId, row.job_id, input.workerInstanceId, leaseGeneration,
            JSON.stringify(argv), input.now, snapshotId,
            JSON.stringify(row.resource_requirement), JSON.stringify(allocation),
            row.resource_escalation_reason, row.capability_id, row.adapter_id,
            input.workerAuthorization?.clientIdentityId ?? null, input.workerAuthorization?.authorizationGrantId ?? null],
        );
        await transitionOperationRun({
          client,
          operationRunId: row.operation_run_id,
          eventType: "OperationStarted",
          payload: { status: "Running", phase: "Inspection" },
          occurredAt: input.now,
          update: client.query(
            `UPDATE execution.operation_runs
                SET status = 'Running', phase = 'Inspection', started_at = COALESCE(started_at, $2),
                    status_reason = NULL, resource_version = resource_version + 1
              WHERE id = $1`,
            [row.operation_run_id, input.now],
          ),
        });
        const attemptExecutionDeadline = new Date(Math.min(row.deadline_at.getTime(), input.now.getTime() + attemptExecutionMilliseconds(row.adapter_id, row.capability_id)));
        await client.query(`UPDATE execution.job_attempts SET execution_deadline_at=$2,resumed_from_checkpoint_id=$3 WHERE id=$1`,
          [input.attemptId,attemptExecutionDeadline,row.resume_checkpoint_id]);
        await client.query("COMMIT");
        return {
          attemptExecutionDeadline,
          ...(checkpointProtocol(row.checkpoint_protocol,row.adapter_revision) ? { checkpointProtocol: checkpointProtocol(row.checkpoint_protocol,row.adapter_revision)! } : {}),
          ...(row.resume_checkpoint_id ? { resumeCheckpointId: row.resume_checkpoint_id } : {}),
          operationRunId: row.operation_run_id,
          jobId: row.job_id,
          attemptId: input.attemptId,
          leaseToken: input.leaseToken,
          leaseGeneration,
          leasedUntil: claimed.rows[0]!.leased_until,
          ...(input.workerAuthorization ? { workerAuthorization: input.workerAuthorization } : {}),
          inputArtifactId: row.input_artifact_id,
          inputSha256: row.artifact.sha256,
          inputStorageKey: row.artifact.storageKey,
          inputSizeBytes: row.artifact.sizeBytes,
          ...(bundleMembers.length > 0 ? {
            inputBundleMembers: bundleMembers,
          } : {}),
          resourceRequirement: row.resource_requirement,
          resourceAllocation: allocation,
          capability: row.capability_id,
          adapterId: row.adapter_id,
          adapterRevision: row.adapter_revision,
          effectiveSettings: row.effective_settings,
          ...(row.corrections ? { corrections: row.corrections } : {}),
        };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async beginValidation(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        await client.query("SELECT id FROM execution.operation_runs WHERE id=$1 FOR UPDATE", [input.claim.operationRunId]);
        await assertWorkerAttempt(client, input.claim, "WorkerPublishCandidate");
        await assertActiveLease(client, input.claim, input.startedAt);
        await transitionOperationRun({
          client,
          operationRunId: input.claim.operationRunId,
          eventType: "OperationPhaseChanged",
          payload: { status: "Running", phase: "Validation" },
          occurredAt: input.startedAt,
          update: client.query(
            `UPDATE execution.operation_runs
                SET phase = 'Validation', resource_version = resource_version + 1
              WHERE id = $1 AND status = 'Running'`,
            [input.claim.operationRunId],
          ),
        });
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async rejectCandidate(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        await client.query("SELECT id FROM execution.operation_runs WHERE id=$1 FOR UPDATE", [input.claim.operationRunId]);
        await assertWorkerAttempt(client, input.claim, "WorkerPublishCandidate");
        await assertActiveLease(client, input.claim, input.completedAt);
        await recordResourceUsage(client, input.claim.attemptId, input.resourceUsage);
        const policy = outputPolicy(input.claim.capability);
        await client.query(
          `INSERT INTO execution.raw_evidence
             (id, operation_run_id, job_attempt_id, media_type, evidence, created_at)
           VALUES ($1, $2, $3, $6, $4::jsonb, $5)`,
          [input.rawEvidenceId, input.claim.operationRunId, input.claim.attemptId,
            JSON.stringify(input.rawEvidence), input.completedAt, policy.rawEvidenceMediaType],
        );
        if (input.errorCode !== "encrypted_input_detected") {
          await client.query(
            `INSERT INTO execution.candidate_results
               (id, operation_run_id, job_attempt_id, raw_evidence_id, status,
                normalized_result, validation_error_code, created_at)
             VALUES ($1, $2, $3, $4, 'Rejected', $5::jsonb, $6, $7)`,
            [input.candidateId, input.claim.operationRunId, input.claim.attemptId,
              input.rawEvidenceId, JSON.stringify(input.normalizedResult), input.errorCode, input.completedAt],
          );
        }
        await completeFailure(
          client,
          input.claim,
          input.errorCode,
          "Validation",
          input.completedAt,
          input.warnings,
          false,
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async failAttempt(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        await client.query("SELECT id FROM execution.operation_runs WHERE id=$1 FOR UPDATE", [input.claim.operationRunId]);
        await assertWorkerAttempt(client, input.claim, "WorkerReportFailure");
        if (input.failureEvidence) {
          await assertActiveLease(client, input.claim, input.completedAt);
          await client.query(
            `INSERT INTO execution.raw_evidence
               (id, operation_run_id, job_attempt_id, media_type, evidence, created_at)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
            [input.failureEvidence.id, input.claim.operationRunId, input.claim.attemptId,
              outputPolicy(input.claim.capability).rawEvidenceMediaType,
              JSON.stringify(input.failureEvidence.evidence), input.completedAt],
          );
        }
        await recordResourceUsage(client, input.claim.attemptId, input.resourceUsage);
        await completeAttemptOrRetry(client, input.claim, input.errorCode, "Inspection", input.completedAt);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async finalizeSuccess(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        await client.query("SELECT id FROM execution.operation_runs WHERE id=$1 FOR UPDATE", [input.claim.operationRunId]);
        await assertWorkerAttempt(client, input.claim, "WorkerPublishCandidate");
        await assertActiveLease(client, input.claim, input.completedAt);
        if (input.claim.adapterId === "azure-document-intelligence") {
          const authority = await client.query<{ approved_at: Date | null; easy_mode_grant_id: string | null }>(
            `SELECT approved_at, easy_mode_grant_id FROM execution.disclosure_plans
              WHERE operation_run_id = $1`, [input.claim.operationRunId]);
          const disclosure = authority.rows[0];
          if (!disclosure) throw new Error("azure_disclosure_revoked");
          if (!disclosure.approved_at) {
            const live = await client.query(
              `SELECT grant_record.id FROM security.easy_mode_grants grant_record
                 JOIN execution.disclosure_plans disclosure ON disclosure.easy_mode_grant_id = grant_record.id
                 JOIN execution.operation_runs run ON run.id = disclosure.operation_run_id
                 JOIN providers.provider_revisions revision ON revision.id = grant_record.provider_revision_id
                WHERE run.id = $1 AND grant_record.revoked_at IS NULL
                  AND (grant_record.expires_at IS NULL OR grant_record.expires_at > now())
                  AND revision.state = 'Active' AND revision.id = run.provider_revision_id
                  AND revision.revision = disclosure.plan->>'providerRevision'
                  AND grant_record.capability_id = run.capability_id
                  AND grant_record.data_category = disclosure.plan->'payload'->>'mediaType'
                  AND (grant_record.destination = disclosure.plan->>'destination'
                    OR grant_record.region = disclosure.plan->>'region')
                FOR SHARE OF grant_record`, [input.claim.operationRunId]);
            if (!live.rows[0]) throw new Error("azure_disclosure_revoked");
          }
        }
        await recordResourceUsage(client, input.claim.attemptId, input.resourceUsage);
        const policy = outputPolicy(input.claim.capability);
        await client.query(
          `INSERT INTO execution.raw_evidence
             (id, operation_run_id, job_attempt_id, media_type, evidence, created_at)
           VALUES ($1, $2, $3, $6, $4::jsonb, $5)`,
          [input.rawEvidenceId, input.claim.operationRunId, input.claim.attemptId,
            JSON.stringify(input.rawEvidence), input.completedAt, policy.rawEvidenceMediaType],
        );
        await client.query(
          `INSERT INTO execution.candidate_results
             (id, operation_run_id, job_attempt_id, raw_evidence_id, status,
              normalized_result, created_at, validated_at)
           VALUES ($1, $2, $3, $4, 'Validated', $5::jsonb, $6, $6)`,
          [input.candidateId, input.claim.operationRunId, input.claim.attemptId,
            input.rawEvidenceId, JSON.stringify(input.normalizedResult), input.completedAt],
        );
        // Lease, cancellation and disclosure fencing are checked above on this same client.
        await createExecutionArtifactAccess(client).adoptOperationOutputs({
          operationRunId: input.claim.operationRunId,
          inputArtifactId: (await client.query<{ input_artifact_id: string }>(
            "SELECT input_artifact_id FROM execution.operation_runs WHERE id = $1",
            [input.claim.operationRunId])).rows[0]!.input_artifact_id,
          createdAt: input.completedAt,
          ...("schemaVersion" in input.normalizedResult && input.normalizedResult.schemaVersion === "document-ir-v3"
            && policy.primaryPort === "documentIr" ? { documentImages: {
              documentArtifactId: input.outputArtifactId,
              references: input.normalizedResult.elements.filter(e => e.image?.artifactId).map(e => ({
                elementId: e.id, artifactId: e.image!.artifactId!, contentDescriptor: e.image!.contentDescriptor!,
              })),
            } } : {}),
          outputs: [{
            artifactId: input.outputArtifactId,
            contentDescriptorId: input.contentDescriptorId,
            storageKey: input.outputStorageKey,
            mediaType: input.primaryMediaType ?? policy.primaryMediaType,
            sizeBytes: input.outputSizeBytes,
            sha256: input.outputSha256,
            outputPort: policy.primaryPort,
          }, ...(input.additionalOutputs ?? [])],
        });
        const outputs = policy.outputs(input.outputArtifactId, input.additionalOutputs ?? []);
        await client.query(
          `INSERT INTO execution.output_manifests (id, operation_run_id, outputs, created_at)
           VALUES ($1, $2, $3::jsonb, $4)`,
          [input.outputManifestId, input.claim.operationRunId, JSON.stringify(outputs), input.completedAt],
        );
        await client.query(
          `INSERT INTO execution.result_cache_entries
             (execution_fingerprint, source_operation_run_id, created_at, last_used_at)
           SELECT operation_run.execution_fingerprint, operation_run.id, $2, $2
             FROM execution.operation_runs operation_run
            WHERE operation_run.id = $1 AND operation_run.execution_fingerprint IS NOT NULL
           ON CONFLICT (execution_fingerprint) DO UPDATE
             SET source_operation_run_id = EXCLUDED.source_operation_run_id,
                 last_used_at = EXCLUDED.last_used_at`,
          [input.claim.operationRunId, input.completedAt],
        );
        await client.query(
          `UPDATE execution.job_attempts
              SET status = 'Succeeded', completed_at = $2
            WHERE id = $1`,
          [input.claim.attemptId, input.completedAt],
        );
        await client.query(
          `UPDATE execution.jobs SET status = 'Succeeded', completed_at = $2 WHERE id = $1`,
          [input.claim.jobId, input.completedAt],
        );
        await transitionOperationRun({
          client,
          operationRunId: input.claim.operationRunId,
          eventType: "OperationSucceeded",
          payload: {
            status: "Succeeded",
            phase: "Completed",
            warnings: input.warnings,
            outputManifest: { outputs },
          },
          occurredAt: input.completedAt,
          update: client.query(
            `UPDATE execution.operation_runs
                SET status = 'Succeeded', phase = 'Completed', warnings = $3::jsonb, completed_at = $2,
                    resource_version = resource_version + 1
              WHERE id = $1`,
            [input.claim.operationRunId, input.completedAt, JSON.stringify(input.warnings)],
          ),
        });
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

async function applyCancellation(
  client: PoolClient,
  input: {
    jobId: string;
    operationRunId: string;
    controlRequestId: string;
    phase: OperationRunPhase;
    completedAt: Date;
    expectedStatus: "Queued" | "Running";
    attemptId?: string;
    statusReason?: OperationStatusReason;
  },
): Promise<void> {
  if (input.attemptId) {
    await client.query(
      `UPDATE execution.job_attempts SET status = 'Cancelled', completed_at = $2
        WHERE id = $1 AND status = 'Running'`,
      [input.attemptId, input.completedAt],
    );
  }
  await client.query(
    `UPDATE execution.jobs
        SET status = 'Cancelled', completed_at = $2, lease_token = NULL, leased_until = NULL
      WHERE id = $1`,
    [input.jobId, input.completedAt],
  );
  await client.query(
    `UPDATE execution.control_requests
        SET status = 'Applied', applied_at = $2 WHERE id = $1`,
    [input.controlRequestId, input.completedAt],
  );
  await client.query("UPDATE execution.control_requests SET status='Superseded',applied_at=$2 WHERE job_id=$1 AND status='Pending' AND request_type <> 'Cancellation'",[input.jobId,input.completedAt]);
  await transitionOperationRun({
    client,
    operationRunId: input.operationRunId,
    eventType: "OperationCancelled",
    payload: { status: "Cancelled", phase: input.phase },
    occurredAt: input.completedAt,
    update: client.query(
      `UPDATE execution.operation_runs
          SET status = 'Cancelled', completed_at = $2,
              status_reason = COALESCE($4::jsonb, status_reason),
              resource_version = resource_version + 1
        WHERE id = $1 AND status = $3`,
      [input.operationRunId, input.completedAt, input.expectedStatus,
        input.statusReason ? JSON.stringify(input.statusReason) : null],
    ),
  });
}

async function completeAttemptOrRetry(
  client: PoolClient,
  claim: ExecutionClaim,
  requestedCode: ExecutionFailureCode,
  phase: Extract<OperationRunPhase, "Inspection" | "Validation">,
  completedAt: Date,
): Promise<void> {
  const errorCode = await resolveFailureCode(client, claim, requestedCode, completedAt);
  const policy = await client.query<{
    max_attempts: number;
    retry_attempt_count: number;
    deadline_at: Date;
    created_at: Date;
    elapsed_retry_budget_ms: number;
    replay_safety: "ReplaySafe" | "ReconcileFirst" | "Unsafe";
    cancellation_id: string | null;
  }>(
    `SELECT job.max_attempts,
            (SELECT count(*) FROM execution.job_attempts prior WHERE prior.job_id=job.id AND prior.status IN ('Failed','Abandoned','Running'))::integer AS retry_attempt_count,
            job.deadline_at, job.created_at, job.elapsed_retry_budget_ms, job.replay_safety,
            (SELECT control_request.id::text
               FROM execution.control_requests control_request
              WHERE control_request.job_id = job.id
                AND control_request.request_type = 'Cancellation'
                AND control_request.status = 'Pending'
              LIMIT 1) AS cancellation_id
       FROM execution.jobs job
      WHERE job.id = $1`,
    [claim.jobId],
  );
  const row = policy.rows[0];
  if (row?.cancellation_id) {
    await applyCancellation(client, {
      jobId: claim.jobId,
      operationRunId: claim.operationRunId,
      controlRequestId: row.cancellation_id,
      phase,
      completedAt,
      expectedStatus: "Running",
      attemptId: claim.attemptId,
    });
    return;
  }
  const retryable = [
    "sandbox_unavailable",
    "processor_timed_out",
    "attempt_execution_timed_out",
    "pdf_inspection_failed",
    "lease_expired",
  ].includes(errorCode);
  if (
    row
    && retryable
    && row.replay_safety === "ReplaySafe"
    && row.retry_attempt_count < row.max_attempts
    && row.deadline_at > completedAt
    && elapsedBudgetAvailable(row.created_at,completedAt,row.elapsed_retry_budget_ms)
  ) {
    const backoffMilliseconds = Math.min(30_000, 1_000 * 2 ** (row.retry_attempt_count - 1));
    const retryAt = new Date(completedAt.getTime() + backoffMilliseconds);
    if (retryAt < row.deadline_at && elapsedBudgetAvailable(row.created_at,retryAt,row.elapsed_retry_budget_ms)) {
      const reason: OperationStatusReason = {
        kind: "Retry",
        code: errorCode,
        message: "A replay-safe failure queued the same Job for another bounded attempt.",
      };
      await queueRetry(client, {
        jobId: claim.jobId,
        operationRunId: claim.operationRunId,
        attemptId: claim.attemptId,
        attemptStatus: "Failed",
        errorCode,
        retryAt,
        nextAttempt: claim.leaseGeneration + 1,
        reason,
        occurredAt: completedAt,
      });
      return;
    }
  }
  await completeFailure(client, claim, errorCode, phase, completedAt, [], false);
}

async function queueRetry(
  client: PoolClient,
  input: {
    jobId: string;
    operationRunId: string;
    attemptId: string;
    attemptStatus: "Failed" | "Abandoned";
    errorCode: ExecutionFailureCode;
    retryAt: Date;
    nextAttempt: number;
    reason: OperationStatusReason;
    occurredAt: Date;
  },
): Promise<void> {
  await client.query("UPDATE execution.control_requests SET status='Superseded',applied_at=$2 WHERE job_id=$1 AND request_type='Hold' AND status='Pending'",[input.jobId,input.occurredAt]);
  await client.query(
    `UPDATE execution.job_attempts
        SET status = $2, safe_error_code = $3, completed_at = $4
      WHERE id = $1 AND status = 'Running'`,
    [input.attemptId, input.attemptStatus, input.errorCode, input.occurredAt],
  );
  const retriedJob = await client.query<{ runtime_upgraded: boolean }>(
    `WITH current_job AS (
       SELECT id, resource_requirement->>'runtimeRevision' <> $3 AS runtime_upgraded
         FROM execution.jobs
        WHERE id = $1
        FOR UPDATE
     )
     UPDATE execution.jobs job
        SET status = 'Queued', retry_available_at = $2,
            lease_token = NULL, leased_until = NULL, completed_at = NULL,
            resource_requirement = CASE
              WHEN current_job.runtime_upgraded
              THEN jsonb_set(job.resource_requirement, '{runtimeRevision}', to_jsonb($3::text))
              ELSE job.resource_requirement
            END
       FROM current_job
      WHERE job.id = current_job.id
      RETURNING current_job.runtime_upgraded`,
    [input.jobId, input.retryAt, localExecutionRuntimeRevision],
  );
  const runtimeUpgraded = retriedJob.rows[0]?.runtime_upgraded ?? false;
  await transitionOperationRun({
    client,
    operationRunId: input.operationRunId,
    eventType: "OperationRetryScheduled",
    payload: {
      status: "Queued",
      phase: "Queued",
      reason: input.reason,
      attempt: input.nextAttempt,
    },
    occurredAt: input.occurredAt,
    update: client.query(
      `UPDATE execution.operation_runs
          SET status = 'Queued', phase = 'Queued', safe_error_code = NULL,
              status_reason = $2::jsonb, resource_version = resource_version + 1,
              execution_fingerprint = CASE WHEN $3 THEN NULL ELSE execution_fingerprint END
        WHERE id = $1 AND status = 'Running'`,
      [input.operationRunId, JSON.stringify(input.reason), runtimeUpgraded],
    ),
  });
}

async function completeFailure(
  client: PoolClient,
  claim: ExecutionClaim,
  errorCode: ExecutionFailureCode,
  phase: Extract<OperationRunPhase, "Inspection" | "Validation">,
  completedAt: Date,
  warnings: string[] = [],
  checkLease = true,
  statusReason?: OperationStatusReason,
) {
  await client.query("UPDATE execution.control_requests SET status='Superseded',applied_at=$2 WHERE job_id=$1 AND request_type='Hold' AND status='Pending'",[claim.jobId,completedAt]);
  const terminalErrorCode = checkLease
    ? await resolveFailureCode(client, claim, errorCode, completedAt)
    : errorCode;
  await client.query(
    `UPDATE execution.job_attempts
        SET status = 'Failed', safe_error_code = $2, completed_at = $3
      WHERE id = $1 AND status = 'Running'`,
    [claim.attemptId, terminalErrorCode, completedAt],
  );
  await client.query(
    `UPDATE execution.jobs SET status = 'Failed', completed_at = $2 WHERE id = $1`,
    [claim.jobId, completedAt],
  );
  const update = client.query(
    `UPDATE execution.operation_runs
        SET status = 'Failed', phase = $2, safe_error_code = $3,
            warnings = $5::jsonb, completed_at = $4, status_reason = $6::jsonb,
            resource_version = resource_version + 1
      WHERE id = $1`,
    [claim.operationRunId, phase, terminalErrorCode, completedAt, JSON.stringify(warnings),
      statusReason ? JSON.stringify(statusReason) : null],
  );
  if (statusReason) {
    await transitionOperationRun({
      client,
      operationRunId: claim.operationRunId,
      eventType: "OperationReconciled",
      payload: { status: "Failed", phase, reason: statusReason },
      occurredAt: completedAt,
      update,
    });
  } else {
    await transitionOperationRun({
      client,
      operationRunId: claim.operationRunId,
      eventType: "OperationFailed",
      payload: { status: "Failed", phase, warnings, error: { code: terminalErrorCode } },
      occurredAt: completedAt,
      update,
    });
  }
}

async function resolveFailureCode(
  client: PoolClient,
  claim: ExecutionClaim,
  requestedCode: ExecutionFailureCode,
  observedAt: Date,
): Promise<ExecutionFailureCode> {
  const current = await client.query<{ leased_until: Date; deadline_at: Date; created_at: Date; elapsed_retry_budget_ms: number; execution_deadline_at: Date | null }>(
    `SELECT job.leased_until,job.deadline_at,job.created_at,job.elapsed_retry_budget_ms,attempt.execution_deadline_at
       FROM execution.jobs job
       JOIN execution.job_attempts attempt ON attempt.job_id = job.id
      WHERE job.id = $1 AND job.operation_run_id = $2 AND job.status = 'Running'
        AND job.lease_token = $3 AND job.lease_generation = $4
        AND attempt.id = $5 AND attempt.status = 'Running'
        AND attempt.lease_generation = job.lease_generation
      FOR UPDATE OF job, attempt`,
    [claim.jobId, claim.operationRunId, claim.leaseToken, claim.leaseGeneration, claim.attemptId],
  );
  const lease = current.rows[0];
  if (!lease) throw new Error("stale_execution_result");
  if (observedAt >= lease.deadline_at) return "job_deadline_exceeded";
  if (!elapsedBudgetAvailable(lease.created_at,observedAt,lease.elapsed_retry_budget_ms)) return "elapsed_retry_budget_exhausted";
  if (lease.execution_deadline_at && observedAt >= lease.execution_deadline_at) return "attempt_execution_timed_out";
  return lease.leased_until >= observedAt ? requestedCode : "lease_expired";
}

async function assertActiveLease(
  client: PoolClient,
  claim: ExecutionClaim,
  observedAt: Date,
  allowHold = false,
): Promise<void> {
  const active = await client.query(
    `SELECT 1
       FROM execution.jobs job
       JOIN execution.job_attempts attempt ON attempt.job_id = job.id
      WHERE job.id = $1 AND job.operation_run_id = $2 AND job.status = 'Running'
        AND job.lease_token = $3 AND job.lease_generation = $4
        AND job.leased_until >= $5
        AND job.deadline_at > $5
        AND job.created_at + job.elapsed_retry_budget_ms * interval '1 millisecond' > $5
        AND (attempt.execution_deadline_at IS NULL OR attempt.execution_deadline_at > $5)
        AND (attempt.worker_client_identity_id IS NULL OR (job.leased_until >= clock_timestamp()
          AND job.deadline_at > clock_timestamp()
          AND job.created_at + job.elapsed_retry_budget_ms * interval '1 millisecond' > clock_timestamp()
          AND (attempt.execution_deadline_at IS NULL OR attempt.execution_deadline_at > clock_timestamp())))
        AND job.cancellation_requested_at IS NULL
        AND attempt.id = $6 AND attempt.status = 'Running'
        AND attempt.lease_generation = job.lease_generation
        AND NOT EXISTS (
          SELECT 1 FROM execution.control_requests control_request
           WHERE control_request.job_id = job.id
             AND (control_request.request_type = 'Cancellation' OR (NOT $7::boolean AND control_request.request_type = 'Hold'))
             AND control_request.status = 'Pending'
        )
      FOR UPDATE OF job, attempt`,
    [claim.jobId, claim.operationRunId, claim.leaseToken, claim.leaseGeneration,
      observedAt, claim.attemptId, allowHold],
  );
  if (!active.rowCount) throw new Error("stale_execution_result");
}

/** A stolen lease token without its bound Worker Identity is insufficient. */
async function assertWorkerAttempt(client: PoolClient, claim: ExecutionClaim,
  action?: import("./worker-security.js").WorkerAction): Promise<void> {
  if (claim.workerAuthorization && action) await authorizeWorker(client, claim.workerAuthorization, action);
  const bound = await client.query(`SELECT 1 FROM execution.job_attempts
    WHERE id=$1 AND (worker_client_identity_id IS NOT DISTINCT FROM $2::uuid)
      AND (worker_authorization_grant_id IS NOT DISTINCT FROM $3::uuid)
      AND ($4::text IS NULL OR worker_instance_id=$4)`, [claim.attemptId,
    claim.workerAuthorization?.clientIdentityId ?? null, claim.workerAuthorization?.authorizationGrantId ?? null,
    claim.workerAuthorization?.workerInstanceId ?? null]);
  if (!bound.rowCount) throw new Error("stale_execution_result");
}

async function checkpointCompatibility(client: PoolClient, jobId: string) {
  const result = await client.query(`SELECT op.id AS operation,op.input_artifact_id AS input,op.execution_fingerprint AS execution,
    descriptor.sha256 AS input_digest,decision.effective_settings AS settings,job.resource_requirement AS runtime,
    job.checkpoint_protocol AS protocol,job.replay_safety AS "replaySafety",binding.adapter_id AS adapter,
    binding.adapter_revision AS "adapterRevision",op.provider_revision_id AS provider,
    binding.constraints->'checkpoint' AS "currentProtocol"
    FROM execution.jobs job JOIN execution.operation_runs op ON op.id=job.operation_run_id
    JOIN execution.selection_decisions decision ON decision.operation_run_id=op.id
    JOIN providers.capability_bindings binding ON binding.id=decision.capability_binding_id
    JOIN artifacts.artifacts artifact ON artifact.id=op.input_artifact_id AND artifact.disposition='Available'
    JOIN artifacts.content_descriptors descriptor ON descriptor.id=artifact.content_descriptor_id WHERE job.id=$1`,[jobId]);
  const row = result.rows[0];
  if (!row || !isDeepStrictEqual(row.protocol,row.currentProtocol)) throw new ExecutionError("checkpoint_invalid");
  return row as { operation:string;input:string;execution:string;input_digest:string;settings:unknown;runtime:ResourceRequirement;
    protocol:unknown;replaySafety:string;adapter:string;adapterRevision:string;provider:string;currentProtocol:unknown };
}
