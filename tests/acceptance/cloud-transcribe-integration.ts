import { createLocalWorkerControl } from "../../src/infrastructure/worker-control.js";
import { provisionLocalWorker } from "../../src/infrastructure/worker-security.js";
import { createPostgresHealth } from "../../src/infrastructure/postgres.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Pool } from "pg";
import { createExecutionWorker } from "../../src/execution/worker.js";
import { runCloudTranscription, cleanupCloudTranscription, reconcileCloudTranscription } from "../../src/execution/adapters/cloud-transcribe.js";
import { cloudTranscribeModels, cloudTranscribeAdapterId, cloudTranscribeAdapterRevision, transcriptionOverride } from "../../src/execution/cloud-transcribe-models.js";
import { createPostgresCloudTranscribeStore } from "../../src/infrastructure/cloud-transcribe.js";
import { createPostgresExecutionRepository } from "../../src/infrastructure/execution.js";
import { createPostgresAccessRepository } from "../../src/infrastructure/security.js";
import { createFilePayloadStore } from "../../src/infrastructure/payload-storage.js";
import { createRedisExecutionDispatcher } from "../../src/infrastructure/execution-dispatcher.js";
import { createRedisClient } from "../../src/infrastructure/redis.js";
import { createUuidV7 } from "../../src/shared/identity.js";
/** Isolated real DB/Redis/storage/Worker + bounded local HTTP provider fixtures; never paid APIs. */
export async function verifyCloudTranscriptionIntegration(databaseUrl: string, redisUrl: string): Promise<void> {
  const admin = new Pool({ connectionString: databaseUrl });
  const db = `t100_cloud_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE "${db}"`);
  const url = new URL(databaseUrl);
  url.pathname = `/${db}`;
  const pool = new Pool({ connectionString: url.toString() });
  const redis = createRedisClient(redisUrl);
  await redis.connect();
  const root = await mkdtemp(join(tmpdir(), "t100-cloud-integration-"));
  const queue = `t100:cloud:${db}`;
  let networkCalls = 0;
  const fileId = randomUUID(), jobId = randomUUID();
  let sonioxReference = "";
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request)
      chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    networkCalls++;
    assert.equal(request.headers.authorization, "Bearer fixture-only");
    let result: unknown;
    if (request.method === "DELETE") {
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.url?.startsWith("/usage-logs"))
      result = { usage_logs: [{ client_reference_id: sonioxReference, model: "stt-async-v5", cost_usd: "0.0001" }] };
    else if (request.url === "/files")
      result = { id: fileId };
    else if (request.url === "/transcriptions") {
      const payload = JSON.parse(body);
      sonioxReference = payload.client_reference_id;
      result = { id: jobId };
    }
    else if (request.url?.endsWith("/transcript"))
      result = { id: jobId, text: "مرحبا بالصوت" };
    else if (request.url?.startsWith("/transcriptions/"))
      result = { id: jobId, model: "stt-async-v5", file_id:fileId, client_reference_id:sonioxReference, status: "completed" };
    else {
      const payload = JSON.parse(body);
      assert(cloudTranscribeModels.some(m => m.id === payload.model));
      assert.equal(payload.input_audio.format, "wav");
      assert.equal(typeof payload.input_audio.data, "string");
      assert.equal(payload.audio, undefined);
      result = { text: "مرحبا بالصوت", usage: { cost: .0001 } };
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(result));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const fixtureOrigin = `http://127.0.0.1:${(server.address() as {
    port: number;
  }).port}`;
  try {
    const migrations = new URL("../../src/infrastructure/migrations/", import.meta.url);
    await pool.query("CREATE TABLE public.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())");
    const migrationFiles=(await readdir(migrations)).filter(name=>name.endsWith(".sql")).sort();
    for(const name of migrationFiles){
      await pool.query(await readFile(new URL(name,migrations),"utf8"));
      await pool.query("INSERT INTO public.schema_migrations(name) VALUES($1)",[name.replace(/\.sql$/, "")]);
    }
    const health=await createPostgresHealth(pool).check();
    assert.deepEqual(health,{status:"available",migration:migrationFiles.at(-1)!.replace(/\.sql$/, "")});
    const bootstrap = createPostgresAccessRepository(pool), instance = randomUUID();
    const actions = ["OpenOwnerSession", "StartOperationRun", "GetOperationRun", "ApproveDisclosurePlan"] as const;
    await bootstrap.bootstrapClientIdentity({ displayName: "Cloud fixture Owner", channelKind: "web", instanceId: instance,
      clientCredential: "fixture-only", grantedActions: actions, policyActions: actions, channelActions: actions, now: new Date(), createId: createUuidV7 });
    const identity = (await pool.query<{
      id: string;
    }>("SELECT id FROM security.client_identities WHERE instance_id=$1", [instance])).rows[0]!.id;
    const audio = Buffer.alloc(32044);
    audio.write("RIFF");
    audio.writeUInt32LE(audio.length - 8, 4);
    audio.write("WAVEfmt ", 8);
    audio.writeUInt32LE(16, 16);
    audio.writeUInt16LE(1, 20);
    audio.writeUInt16LE(1, 22);
    audio.writeUInt32LE(16000, 24);
    audio.writeUInt32LE(32000, 28);
    audio.writeUInt16LE(2, 32);
    audio.writeUInt16LE(16, 34);
    audio.write("data", 36);
    audio.writeUInt32LE(32000, 40);
    const sha = createHash("sha256").update(audio).digest("hex"), payloadStore = createFilePayloadStore(root), artifactId = randomUUID(), descriptorId = randomUUID();
    await payloadStore.writeQuarantine("fixture", Readable.from([audio]), audio.length);
    const key = await payloadStore.acceptQuarantine("fixture", sha);
    await payloadStore.discardQuarantine("fixture");
    await pool.query("INSERT INTO artifacts.payload_objects(sha256,storage_key,size_bytes,created_at) VALUES($1,$2,$3,now())", [sha, key, audio.length]);
    await pool.query("INSERT INTO artifacts.content_descriptors(id,media_type,size_bytes,sha256,created_at) VALUES($1,'audio/wav',$2,$3,now())", [descriptorId, audio.length, sha]);
    await pool.query("INSERT INTO artifacts.artifacts(id,content_descriptor_id,disposition,created_at) VALUES($1,$2,'Available',now())", [artifactId, descriptorId]);
    const repository = createPostgresExecutionRepository(pool, { payloadExists: payloadStore.exists }), store = createPostgresCloudTranscribeStore(pool);
    const dispatcher = createRedisExecutionDispatcher(redis, queue);
    let simulateTimeout = false;
    const fixtureFetch: typeof fetch = async (url,options) => {const parsed=new URL(String(url));return fetch(fixtureOrigin+parsed.pathname.replace(/^\/api\/v1|^\/v1/, "")+parsed.search,options);};
    const credential = await provisionLocalWorker(pool, `cloud-${db}`);
    const control = await createLocalWorkerControl({ pool, repository, dispatcher, payloadStore, credential });
    const worker = createExecutionWorker({ control, inspectPdf: async () => assert.fail("cloud cannot use PDF processor"),
      transcribeAudio: async () => assert.fail("cloud cannot fall back to local"),
      runCloudTranscription: input => runCloudTranscription({ ...input, store, resolveSecret: () => "fixture-only", fetchImpl: async (url, options) => {
          const parsed = new URL(String(url));
          if (parsed.pathname.endsWith("/transcript"))
            assert(!(await store.pendingCleanup()).includes(input.claim.operationRunId), "terminal status alone cannot authorize concurrent cleanup");
          assert(["openrouter.ai", "api.soniox.com"].includes(parsed.hostname));
          assert.equal(options?.redirect, "error");
        if(simulateTimeout && parsed.hostname === "api.soniox.com" && /^\/v1\/transcriptions\/[^/]+$/.test(parsed.pathname)) {
          assert(!(await store.pendingReconciliation()).includes(input.claim.operationRunId),"active submission must not be reconciled");
          throw new Error("fixture connection interrupted after durable job ID");
        }
          return fetch(fixtureOrigin + parsed.pathname.replace(/^\/api\/v1|^\/v1/, "") + parsed.search, options);
        } }), additionalAdapters: [{ id: cloudTranscribeAdapterId, revision: cloudTranscribeAdapterRevision }],
      clock: () => new Date(), createId: createUuidV7, workerInstanceId: credential.workerInstanceId, heartbeatIntervalMilliseconds: 50 });
    const defaultsBefore = (await pool.query("SELECT * FROM providers.platform_defaults WHERE capability_id='Transcribe'")).rows;
    for (const [index, model] of [...cloudTranscribeModels, cloudTranscribeModels[3]].entries()) {
      simulateTimeout = index === cloudTranscribeModels.length;
      const operationRunId = randomUUID();
      const created = await repository.createOperationRun({ operationRunId, jobId: randomUUID(), dispatchIntentId: randomUUID(), selectionDecisionId: randomUUID(),
        resultCache: { mode: "Use", outputManifestId: randomUUID() }, clientIdentityId: identity, capability: "Transcribe", inputArtifactId: artifactId,
        causality: { correlationId: randomUUID(), causationId: randomUUID() }, queuedEventId: randomUUID(), now: new Date(),
        runOverride: transcriptionOverride({ capability: "Transcribe", transcription: { mode: "cloud", ...(model === cloudTranscribeModels[0] ? {} : { modelId: model.id }) } })! });
      assert.equal(created.view.status, "AwaitingApproval");
      assert.equal(created.view.disclosurePlan?.metadata.modelId, model.id);
      assert.equal((await pool.query("SELECT id FROM execution.jobs WHERE operation_run_id=$1", [operationRunId])).rowCount, 0);
      const beforeCalls = networkCalls;
      await assert.rejects(repository.approveDisclosure!({ operationRunId, clientIdentityId: identity, nonce: randomUUID(), expectedVersion: created.view.resourceVersion,
        jobId: randomUUID(), dispatchIntentId: randomUUID(), eventId: randomUUID(), now: new Date() }), /disclosure_approval_conflict/);
      assert.equal(networkCalls, beforeCalls);
      const approved = await repository.approveDisclosure!({ operationRunId, clientIdentityId: identity, nonce: created.view.disclosurePlan!.nonce, expectedVersion: created.view.resourceVersion,
        jobId: randomUUID(), dispatchIntentId: randomUUID(), eventId: randomUUID(), now: new Date() });
      // Cold concurrent runtime probes may defer an unclaimed Job. Never repeat a claimed request.
      for (let probe = 0; probe < 3; probe++) {
        await dispatcher.dispatch(approved.message);
        assert.equal(await worker.runOnce(1), true);
        const observed = await repository.getOperationRun({ operationRunId, clientIdentityId: identity });
        if (observed?.status !== "Queued" || observed.attemptCount !== 0)
          break;
      }
      const view = await repository.getOperationRun({ operationRunId, clientIdentityId: identity });
      if(simulateTimeout) {
        assert.equal(view?.status,"Failed",JSON.stringify(view));
        assert.equal(view.error?.message, "The audio transcription could not be completed safely.");
        // Crash-state fixture: Worker died after recording IDs, before store.fail; the
        // local lease reconciler has since made the Operation Run terminal.
        await pool.query("UPDATE execution.cloud_transcribe_submissions SET state='Submitted',failure_evidence=NULL WHERE operation_run_id=$1",[operationRunId]);
        assert((await store.pendingReconciliation()).includes(operationRunId));
        assert.equal((await store.get(operationRunId))?.state,"Failed");
        await reconcileCloudTranscription({store,operationRunId,resolveSecret:()=>"fixture-only",fetchImpl:fixtureFetch});
        assert.equal((await repository.getOperationRun({operationRunId,clientIdentityId:identity}))?.status,"Failed");
        const retained=await store.get(operationRunId);assert(retained?.evidenceRetained && retained.jobDeleted && retained.fileDeleted);
        assert(!(await store.pendingReconciliation()).includes(operationRunId));
        continue;
      }
      assert.equal(view?.status, "Succeeded", JSON.stringify(view));
      assert(view.result?.schemaVersion === "transcribe-v1");
      assert.equal(view.result.model, model.id);
      assert.equal(view.result.cloud?.actualCostUsd, .0001);
      assert.equal(view.result.transcript, "مرحبا بالصوت");
      assert.equal(view.outputManifest?.outputs.transcript?.length, 1);
      const attempts = await pool.query("SELECT sandbox_network FROM execution.job_attempts WHERE job_id=$1", [approved.message.jobId]);
      assert.equal(attempts.rows[0]?.sandbox_network, "Brokered");
      const auditRows = await pool.query("SELECT event_type,details FROM execution.external_audit WHERE operation_run_id=$1", [operationRunId]);
      assert(auditRows.rows.some(row => row.details.phase === "Requested"));
      assert(auditRows.rows.some(row => row.details.phase === "Response" && row.details.httpStatus === 200));
      assert(!JSON.stringify(auditRows.rows).includes("fixture-only"));
      await assert.rejects(store.request(operationRunId, undefined, "Send", async () => assert.fail("completed operation cannot send")), /cloud_disclosure_revoked/);
      assert((await pool.query("SELECT id FROM execution.external_audit WHERE operation_run_id=$1 AND event_type='DisclosureBlocked'", [operationRunId])).rowCount! > 0);
      const submission = await store.get(operationRunId);
      assert.equal(submission?.state, "Completed");
      if (model.channel === "soniox") {
        assert(submission?.jobDeleted && submission.fileDeleted);
        const cleanup = (await pool.query("SELECT cleanup_outcomes FROM execution.cloud_transcribe_submissions WHERE operation_run_id=$1", [operationRunId])).rows[0].cleanup_outcomes;
        assert.equal(cleanup.job.httpStatus, 204);
        assert.equal(cleanup.file.status, "Deleted");
      }
    }
    const cleanupId=(await pool.query("SELECT operation_run_id FROM execution.cloud_transcribe_submissions WHERE remote_job_id IS NOT NULL AND state='Completed' LIMIT 1")).rows[0].operation_run_id;
    await pool.query("UPDATE execution.cloud_transcribe_submissions SET job_deleted_at=NULL,file_deleted_at=NULL,cleanup_outcomes='{}' WHERE operation_run_id=$1",[cleanupId]);
    await assert.rejects(cleanupCloudTranscription({store,operationRunId:cleanupId,resolveSecret:()=>"fixture-only",fetchImpl:async(url)=>String(url).includes("/transcriptions/")?new Response(null,{status:404}):new Response("retained cleanup failure",{status:503})}),/cloud_cleanup_failed/);
    const cleanup=(await pool.query("SELECT cleanup_outcomes FROM execution.cloud_transcribe_submissions WHERE operation_run_id=$1",[cleanupId])).rows[0].cleanup_outcomes;
    assert.equal(cleanup.job.httpStatus,404);assert.equal(cleanup.job.status,"AlreadyAbsent");assert.equal(cleanup.file,undefined);
    const failedDelete=await pool.query("SELECT details FROM execution.external_audit WHERE operation_run_id=$1 AND event_type='DeleteFailed'",[cleanupId]);
    assert(failedDelete.rows.some(row=>row.details.httpStatus===503&&row.details.bodyOmitted===true&&row.details.errorBody===undefined));
    await cleanupCloudTranscription({store,operationRunId:cleanupId,resolveSecret:()=>"fixture-only",fetchImpl:async()=>new Response(null,{status:204})});
    assert.deepEqual((await pool.query("SELECT * FROM providers.platform_defaults WHERE capability_id='Transcribe'")).rows, defaultsBefore);
  }
  finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await redis.del(queue);
    await redis.quit();
    await pool.end();
    await admin.query(`DROP DATABASE "${db}"`);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  }
}
