import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Pool } from "pg";
import { createLocalWorkerControl } from "../../src/infrastructure/worker-control.js";
import { provisionLocalWorker, rotateWorkerCredential } from "../../src/infrastructure/worker-security.js";
import { createPostgresAccessRepository } from "../../src/infrastructure/security.js";
import { createPostgresExecutionRepository } from "../../src/infrastructure/execution.js";
import { createFilePayloadStore } from "../../src/infrastructure/payload-storage.js";
import { createRedisExecutionDispatcher } from "../../src/infrastructure/execution-dispatcher.js";
import { createRedisClient } from "../../src/infrastructure/redis.js";
import { observeLocalWorkerCapabilitySnapshot, observeLocalWorkerAvailability } from "../../src/execution/worker-resources.js";
import { createExecutionWorker } from "../../src/execution/worker.js";
import { inspectPdfWithPypdf } from "../../src/execution/adapters/pdf-sandbox.js";
import { validateInspection } from "../../src/documents/contracts.js";
import type { CandidatePublication, ExecutionContext, WorkerClaim, WorkerSnapshot } from "../../src/execution/worker-control.js";

/** A separate real database/queue/storage, tiny synthetic PDF and installed process sandbox. */
export async function verifyWorkerControl(databaseUrl: string, redisUrl: string) {
  const admin = new Pool({ connectionString: databaseUrl });
  const database = `t123_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE "${database}"`);
  const url = new URL(databaseUrl); url.pathname = `/${database}`;
  const pool = new Pool({ connectionString: url.toString() });
  const redis = createRedisClient(redisUrl); await redis.connect();
  const root = await mkdtemp(join(tmpdir(), "t123-worker-control-"));
  const payloadStore = createFilePayloadStore(join(root, "payloads"));
  const repository = createPostgresExecutionRepository(pool, { checkpointStore: payloadStore, payloadExists: payloadStore.exists });
  const queue = `t123:${database}`;
  const dispatcher = createRedisExecutionDispatcher(redis, queue);
  const contexts: ExecutionContext[] = [];
  let succeeded = false;
  try {
    const migrations = new URL("../../src/infrastructure/migrations/", import.meta.url);
    await pool.query("CREATE TABLE public.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())");
    for (const name of (await readdir(migrations)).filter(name => name.endsWith(".sql")).sort()) {
      await pool.query(await readFile(new URL(name, migrations), "utf8"));
      await pool.query("INSERT INTO public.schema_migrations(name) VALUES($1)", [name.replace(/\.sql$/, "")]);
    }
    const instance = randomUUID(), fixtureCredential = randomUUID();
    const fixtureActions = ["OpenOwnerSession","StartOperationRun","GetOperationRun","RequestOperationCancellation","HoldOperation","ResumeOperation"] as const;
    await createPostgresAccessRepository(pool).bootstrapClientIdentity({ displayName: "Worker fixture", channelKind: "web", instanceId: instance,
      clientCredential: fixtureCredential, grantedActions: fixtureActions, policyActions: fixtureActions, channelActions: fixtureActions,
      now: new Date(), createId: randomUUID });
    const identity = (await pool.query<{ id: string }>("SELECT id FROM security.client_identities WHERE instance_id=$1", [instance])).rows[0]!.id;
    const pdfPath = join(root, "tiny.pdf");
    await promisify(execFile)("/opt/pypdf/bin/python", ["-c", "from pypdf import PdfWriter; import sys; w=PdfWriter(); w.add_blank_page(width=72,height=72); w.write(sys.argv[1])", pdfPath]);
    const pdf = await readFile(pdfPath), sha256 = createHash("sha256").update(pdf).digest("hex");
    await payloadStore.writeQuarantine("fixture", (async function* () { yield pdf; })(), pdf.byteLength);
    const key = await payloadStore.acceptQuarantine("fixture", sha256); await payloadStore.discardQuarantine("fixture");
    const artifactId = randomUUID(), descriptorId = randomUUID();
    await pool.query("INSERT INTO artifacts.payload_objects(sha256,storage_key,size_bytes,created_at) VALUES($1,$2,$3,now())", [sha256, key, pdf.byteLength]);
    await pool.query("INSERT INTO artifacts.content_descriptors(id,media_type,size_bytes,sha256,created_at) VALUES($1,'application/pdf',$2,$3,now())", [descriptorId, pdf.byteLength, sha256]);
    await pool.query("INSERT INTO artifacts.artifacts(id,content_descriptor_id,disposition,created_at) VALUES($1,$2,'Available',now())", [artifactId, descriptorId]);
    async function job() {
      const result = await repository.createOperationRun({ operationRunId: randomUUID(), jobId: randomUUID(), dispatchIntentId: randomUUID(),
        selectionDecisionId: randomUUID(), resultCache: { mode: "Bypass" }, clientIdentityId: identity, capability: "InspectPdf", inputArtifactId: artifactId,
        causality: { correlationId: randomUUID(), causationId: randomUUID() }, queuedEventId: randomUUID(), now: new Date() });
      return result.message;
    }
    async function worker(label: string, leaseDurationMilliseconds = 120_000) {
      const credential = await provisionLocalWorker(pool, label);
      const observed = await observeLocalWorkerCapabilitySnapshot({ workerInstanceId: credential.workerInstanceId, observedAt: new Date() });
      const { available, observedAt, ...snapshot } = observed;
      const control = await createLocalWorkerControl({ pool, repository, dispatcher, payloadStore, credential, scheduleEligibleJobs: false, leaseDurationMilliseconds });
      await control.register(snapshot);
      return { credential, control, snapshot };
    }
    async function claim(control: Awaited<ReturnType<typeof worker>>["control"], message: Awaited<ReturnType<typeof job>>) {
      await dispatcher.dispatch(message);
      const result = await control.claim({ timeoutSeconds: 1, availability: await observeLocalWorkerAvailability() });
      assert(result.received && result.execution, JSON.stringify(result));
      contexts.push(result.execution.context);
      return result.execution;
    }
    async function publication(claim: WorkerClaim, context: ExecutionContext): Promise<CandidatePublication> {
      const inputPath = await context.stageInput(claim.input.reference, "input.pdf");
      const rawEvidence = await inspectPdfWithPypdf({ inputPath, outputPath: join(context.workDirectory, "inspection.json"), usagePath: join(context.workDirectory, "usage.json") });
      const normalizedResult = validateInspection(rawEvidence)!; assert(normalizedResult);
      const bytes = Buffer.from(JSON.stringify(normalizedResult));
      return { candidateId: randomUUID(), rawEvidenceId: randomUUID(), outputManifestId: randomUUID(), outputArtifactId: randomUUID(), contentDescriptorId: randomUUID(),
        normalizedResult, rawEvidence, warnings: [], completedAt: new Date(), outputReference: await context.stageOutput(bytes),
        outputSha256: createHash("sha256").update(bytes).digest("hex"), outputSizeBytes: bytes.byteLength };
    }
    const first = await worker("control-first"), second = await worker("control-second");
    await assert.rejects(createLocalWorkerControl({ pool, repository, dispatcher, payloadStore,
      credential: { ...first.credential, workerInstanceId: second.credential.workerInstanceId } }), /worker_not_authorized/);
    await assert.rejects(first.control.register({ ...first.snapshot, runtimeRevision: "changed" }), /worker_snapshot_immutable/);
    const oneMessage = await job(), twoMessage = await job();
    const one = await claim(first.control, oneMessage), two = await claim(second.control, twoMessage);
    assert(!JSON.stringify(one.claim).includes(key));
    assert(!JSON.stringify(one.claim).includes(first.credential.credential));
    await assert.rejects(one.context.stageInput(two.claim.input.reference, "foreign.pdf"), /artifact_reference_invalid/);
    await assert.rejects(one.context.stageInput(artifactId, "arbitrary.pdf"), /artifact_reference_invalid/);
    await assert.rejects(one.context.stageInput(one.claim.input.reference, "../escape.pdf"), /invalid_staging_path/);
    await symlink(pdfPath, join(one.context.workDirectory, "linked.pdf"));
    await assert.rejects(one.context.stageOutput({ path: join(one.context.workDirectory, "linked.pdf") }), /invalid_staging_path/);
    await assert.rejects(one.context.stageOutput({ path: pdfPath }), /invalid_staging_path/);
    const fifoPath = join(one.context.workDirectory, "output.fifo");
    await promisify(execFile)("/usr/bin/mkfifo", [fifoPath]);
    await assert.rejects(one.context.stageOutput({ path: fifoPath }), /invalid_staging_file/);
    const regularPath = join(one.context.workDirectory, "regular-output");
    await writeFile(regularPath, "ordinary output file");
    assert.equal(typeof await one.context.stageOutput({ path: regularPath }), "string");
    const oversized = await open(join(one.context.workDirectory, "oversized"), "w");
    await oversized.truncate(one.claim.resourceAllocation.temporaryStorageBytes + 1); await oversized.close();
    await assert.rejects(one.context.stageOutput({ path: join(one.context.workDirectory, "oversized") }), /attempt_storage_limit/);
    await assert.rejects(one.context.checkpoint(), /checkpoint_not_supported/);
    const candidate = await publication(one.claim, one.context);
    await assert.rejects(two.context.publishCandidate(candidate), /candidate_reference_invalid/);
    await assert.rejects(one.context.publishCandidate({ ...candidate, outputSha256: "0".repeat(64) }), /candidate_reference_invalid/);
    const malformedBytes = Buffer.from("{}");
    await assert.rejects(one.context.publishCandidate({ ...candidate, normalizedResult: {} as CandidatePublication["normalizedResult"],
      outputReference: await one.context.stageOutput(malformedBytes), outputSha256: createHash("sha256").update(malformedBytes).digest("hex"),
      outputSizeBytes: malformedBytes.byteLength }), /candidate_validation_failed/);
    assert.equal((await pool.query("SELECT id FROM execution.output_manifests WHERE operation_run_id=$1", [one.claim.operationRunId])).rowCount, 0);
    // Same-transaction identity binding also rejects using a valid internal lease without its Worker principal.
    await assert.rejects(repository.heartbeat({ claim: { ...one.claim, inputStorageKey: key, inputBundleMembers: [] }, observedAt: new Date(), leasedUntil: new Date(Date.now()+120_000) }), /stale_execution_result/);
    await one.context.beginValidation({ startedAt: new Date() });
    // Deduplication must never adopt corrupt pre-existing bytes just because the quarantine is valid.
    const corruptKey = `objects/sha256/${candidate.outputSha256.slice(0, 2)}/${candidate.outputSha256}`;
    assert.equal((await pool.query("SELECT sha256 FROM artifacts.payload_objects WHERE sha256=$1", [candidate.outputSha256])).rowCount, 0);
    await payloadStore.write(corruptKey, (async function* () { yield Buffer.from("corrupt orphan fixture"); })());
    await assert.rejects(one.context.publishCandidate(candidate), /candidate_payload_integrity_mismatch/);
    assert.equal((await pool.query("SELECT id FROM execution.output_manifests WHERE operation_run_id=$1", [one.claim.operationRunId])).rowCount, 0);
    // This unreferenced object was created by this fixture, never shared or adopted.
    await payloadStore.delete(corruptKey);
    await one.context.publishCandidate(candidate);
    assert.equal((await repository.getOperationRun({ operationRunId: one.claim.operationRunId, clientIdentityId: identity }))!.status, "Succeeded");
    await assert.rejects(one.context.publishCandidate(candidate), /stale_execution_result/);
    // Grant withdrawal blocks both new claims and access on an already leased Attempt.
    await pool.query(`UPDATE security.authorization_grants SET revoked_at=now() WHERE client_identity_id=(
      SELECT id FROM security.client_identities WHERE instance_id=$1)`, [second.credential.workerInstanceId]);
    await assert.rejects(two.context.stageInput(two.claim.input.reference, "revoked.pdf"), /worker_not_authorized/);
    await assert.rejects(second.control.claim({ timeoutSeconds: 1, availability: await observeLocalWorkerAvailability() }), /worker_not_authorized/);
    // Credential rotation invalidates old secret without changing its Instance/Snapshot history.
    const rotated = await rotateWorkerCredential(pool, first.credential.workerInstanceId);
    await assert.rejects(first.control.claim({ timeoutSeconds: 1, availability: await observeLocalWorkerAvailability() }), /worker_not_authorized/);
    const rotatedControl = await createLocalWorkerControl({ pool, repository, dispatcher, payloadStore, credential: rotated, scheduleEligibleJobs: false });
    await rotatedControl.register(first.snapshot);
    const rotatedExecution = await claim(rotatedControl, await job());
    await rotatedExecution.context.failAttempt({ errorCode: "sandbox_unavailable", completedAt: new Date() });
    // Aggregate allowance is enforced even when an authenticated caller stages concurrently.
    const bounded = await worker("control-bounded"), boundedMessage = await job();
    await pool.query("UPDATE execution.jobs SET resource_requirement=jsonb_set(resource_requirement,'{temporaryStorageBytes}','128') WHERE id=$1", [boundedMessage.jobId]);
    const boundedExecution = await claim(bounded.control, boundedMessage);
    const parallel = await Promise.allSettled([boundedExecution.context.stageOutput(Buffer.alloc(80)), boundedExecution.context.stageOutput(Buffer.alloc(80))]);
    assert.equal(parallel.filter(value => value.status === "fulfilled").length, 1);
    assert.equal(parallel.filter(value => value.status === "rejected").length, 1);
    // Empty legitimate transcripts are allowed, but cannot create unbounded quarantine references.
    for (let staged = 1; staged < 32; staged++) await boundedExecution.context.stageOutput(Buffer.alloc(0));
    await assert.rejects(boundedExecution.context.stageOutput(Buffer.alloc(0)), /attempt_staging_limit/);
    await repository.requestCancellation({ operationRunId: boundedMessage.operationRunId, clientIdentityId: identity,
      controlRequestId: randomUUID(), reason: "fixture cancellation", requestedAt: new Date() });
    assert.equal(await boundedExecution.context.observeControl(), "Cancel");
    await assert.rejects(boundedExecution.context.stageOutput(Buffer.from("late")), /execution_cancelled/);
    assert.equal(await boundedExecution.context.heartbeat({ observedAt: new Date(0), leasedUntil: new Date(8640000000000000) }), "Cancel");
    const expiring = await worker("control-expiring");
    const abandonedMessage = await job(), abandoned = await claim(expiring.control, abandonedMessage);
    const lateCandidate = await publication(abandoned.claim, abandoned.context);
    await pool.query("UPDATE execution.jobs SET leased_until=clock_timestamp()-interval '1 second' WHERE id=$1", [abandoned.claim.jobId]);
    await assert.rejects(abandoned.context.heartbeat({ observedAt: new Date(0), leasedUntil: new Date(Date.now()+120_000) }), /stale_execution_result/);
    await repository.reconcile({ now: new Date(), limit: 100 });
    const restarted = await worker("control-expiring");
    assert.notEqual(restarted.credential.workerInstanceId, expiring.credential.workerInstanceId);
    // Skip retry delay only in this isolated fixture; recovery itself uses the real reconciler.
    await pool.query("UPDATE execution.jobs SET retry_available_at=now() WHERE id=$1", [abandoned.claim.jobId]);
    const recovered = await claim(restarted.control, abandonedMessage);
    assert(recovered.claim.leaseGeneration > abandoned.claim.leaseGeneration);
    await assert.rejects(abandoned.context.publishCandidate(lateCandidate), /stale_execution_result/);
    const recoveredCandidate = await publication(recovered.claim, recovered.context);
    await recovered.context.publishCandidate(recoveredCandidate);
    // Capability mismatch is checked before a lease; the immutable snapshot is never overwritten.
    const incompatible = await worker("control-incompatible");
    await assert.rejects(incompatible.control.register({ ...incompatible.snapshot, runtimeAssets: [] }), /worker_snapshot_immutable/);
    for (const missing of ["adapters", "runtimeAssets", "resourceClasses", "runtimeRevision"] as const) {
      const incompatibleCredential = await provisionLocalWorker(pool, `control-missing-${missing}`);
      const incompatibleControl = await createLocalWorkerControl({ pool, repository, dispatcher, payloadStore, credential: incompatibleCredential, scheduleEligibleJobs: false });
      const unsupported: WorkerSnapshot = { ...first.snapshot, workerInstanceId: incompatibleCredential.workerInstanceId,
        ...(missing === "runtimeRevision" ? { runtimeRevision: "unavailable-runtime" } : { [missing]: [] }) };
      await incompatibleControl.register(unsupported);
      const deferredMessage = await job(); await dispatcher.dispatch(deferredMessage);
      const deferred = await incompatibleControl.claim({ timeoutSeconds: 1, availability: await observeLocalWorkerAvailability() });
      assert.deepEqual(deferred, { received: true, execution: null });
      assert.equal((await pool.query("SELECT id FROM execution.job_attempts WHERE job_id=$1", [deferredMessage.jobId])).rowCount, 0);
    }
    // Actual small Worker drives Control → context → sandbox → validated atomic adoption.
    const real = await provisionLocalWorker(pool, "control-real-worker");
    const realControl = await createLocalWorkerControl({ pool, repository, dispatcher, payloadStore, credential: real, scheduleEligibleJobs: false });
    const realMessage = await job(); await dispatcher.dispatch(realMessage);
    const realWorker = createExecutionWorker({ control: realControl, inspectPdf: inspectPdfWithPypdf, clock: () => new Date(), createId: randomUUID,
      workerInstanceId: real.workerInstanceId, heartbeatIntervalMilliseconds: 50 });
    assert.equal(await realWorker.runOnce(1), true);
    assert.equal((await repository.getOperationRun({ operationRunId: realMessage.operationRunId, clientIdentityId: identity }))!.status, "Succeeded");
    const history = await pool.query<{ snapshots: string; attempts: string }>(`SELECT
      (SELECT count(*) FROM execution.worker_capability_snapshots WHERE worker_instance_id=$1)::text AS snapshots,
      (SELECT count(*) FROM execution.job_attempts WHERE worker_instance_id=$1)::text AS attempts`, [first.credential.workerInstanceId]);
    assert.deepEqual(history.rows[0], { snapshots: "1", attempts: "2" });
    const audits = (await pool.query<{ action: string; outcome: string; safe: string }>(`SELECT action,outcome,row_to_json(event)::text AS safe
      FROM control_plane.audit_events event WHERE action LIKE 'Worker%'`)).rows;
    assert(audits.some(row => row.outcome === "denied"));
    assert(audits.some(row => row.action === "WorkerPublishCandidate" && row.outcome === "allowed"));
    assert(!JSON.stringify(audits).includes(first.credential.credential));
    assert(!JSON.stringify(audits).includes(sha256));
    assert.equal((await pool.query(`SELECT id FROM security.authorization_grants WHERE granted_actions &&
      ARRAY['OpenOwnerSession','StartOperationRun','CreateOwnerActionRequest']::text[] AND client_identity_id IN (
        SELECT id FROM security.client_identities WHERE channel_kind='Worker')`)).rowCount, 0);
    const { verifyExecutionHold } = await import("./execution-hold.js");
    await verifyExecutionHold({pool,repository,payloadStore,root,identity,credential:fixtureCredential,artifactId,snapshot:first.snapshot,dispatcher,publication});
    succeeded = true;
  } finally {
    await Promise.allSettled(contexts.map(context => context.close()));
    await redis.del(queue); await redis.quit(); await pool.end();
    if (succeeded) { await admin.query(`DROP DATABASE "${database}"`); await rm(root, { recursive: true, force: true }); }
    else console.error(`Worker Control failure retained in database ${database}; scratch ${root}`);
    await admin.end();
  }
}
