import { createApiServer } from "../../src/api/server.js";
import { createAccessService } from "../../src/security/service.js";
import { createPostgresAccessRepository } from "../../src/infrastructure/security.js";
import { createPostgresControlPlaneRepository } from "../../src/infrastructure/control-plane.js";
import { createPlatformInterface } from "../../src/control-plane/platform-interface.js";
import { createExecutionService } from "../../src/execution/service.js";
import { unavailableDomainServices } from "../support/domain-services.js";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";
import type { createFilePayloadStore } from "../../src/infrastructure/payload-storage.js";
import type { ExecutionContext, WorkerClaim, WorkerSnapshot } from "../../src/execution/worker-control.js";
import type { CandidatePublication } from "../../src/execution/worker-control.js";
import type { DispatchMessage, ExecutionRepository } from "../../src/execution/service.js";
import { createLocalWorkerControl } from "../../src/infrastructure/worker-control.js";
import { provisionLocalWorker } from "../../src/infrastructure/worker-security.js";
import { observeLocalWorkerAvailability } from "../../src/execution/worker-resources.js";

/** Tiny real process protocol in the existing isolated DB/Redis/storage topology. No production model claims resumability. */
export async function verifyExecutionHold(input: {
  pool: Pool; repository: ExecutionRepository; payloadStore: ReturnType<typeof createFilePayloadStore>; root: string;
  identity: string; credential: string; artifactId: string; snapshot: WorkerSnapshot;
  dispatcher: import("../../src/execution/service.js").ExecutionDispatcher;
  publication: (claim: WorkerClaim, context: ExecutionContext) => Promise<CandidatePublication>;
}) {
  const { pool,repository,payloadStore,dispatcher,identity,artifactId } = input;
  const provider = randomUUID(), revision = randomUUID(), binding = randomUUID();
  const protocol = { schemaId:"test-counter-state",version:1,maximumBytes:1024,adapterRevision:"test-counter-v1",
    payloadSchema:{type:"object",additionalProperties:false,required:["next","sum"],properties:{
      next:{type:"integer",minimum:1,maximum:11},sum:{type:"integer",minimum:0,maximum:55}}} };
  await pool.query("INSERT INTO providers.adapters(id,display_name,revision,implementation) VALUES('test-counter','Test only counter','test-counter-v1','test process')");
  await pool.query("INSERT INTO providers.providers(id,display_name,administrative_state,health) VALUES($1,'Test only counter','Enabled','Healthy')",[provider]);
  await pool.query("INSERT INTO providers.provider_revisions(id,provider_id,revision,state,configuration) VALUES($1,$2,'test-counter-v1','Active','{\"local\":true}')",[revision,provider]);
  await pool.query(`INSERT INTO providers.capability_bindings(id,provider_revision_id,capability_id,adapter_id,adapter_revision,constraints)
    VALUES($1,$2,'InspectPdf','test-counter','test-counter-v1',$3::jsonb)`,[binding,revision,JSON.stringify({mediaTypes:["application/pdf"],resourceClass:"light.cpu",checkpoint:protocol})]);
  await pool.query("INSERT INTO providers.provider_operational_availability(provider_revision_id,capacity_available,resources_available,observed_at) VALUES($1,true,true,now())",[revision]);
  await pool.query("INSERT INTO providers.catalog_snapshots(id,revision,snapshot,created_at) VALUES($1,$2,$3::jsonb,now())",
    [randomUUID(),`t124-${revision}`,JSON.stringify({providers:[{revisionId:revision}]})]);
  const contexts: ExecutionContext[] = [];
  const processes: ReturnType<typeof fork>[] = [];
  const fixtureActions = ["OpenOwnerSession","StartOperationRun","GetOperationRun","RequestOperationCancellation","HoldOperation","ResumeOperation"] as const;
  const access = createAccessService({repository:createPostgresAccessRepository(pool),catalogActions:fixtureActions,
    clock:()=>new Date(),createId:randomUUID,deriveSessionToken:()=>randomUUID()});
  const queryStatus = async (): Promise<never> => { throw new Error("unrelated health query"); };
  const platform = createPlatformInterface({...unavailableDomainServices(),access,queryStatus,
    repository:createPostgresControlPlaneRepository(pool),clock:()=>new Date(),createId:randomUUID,
    execution:createExecutionService({repository,dispatcher,clock:()=>new Date(),createId:randomUUID})});
  const session = await platform.openOwnerSession({clientCredential:input.credential,idempotencyKey:randomUUID(),context:{causeChain:[randomUUID()]}});
  const server = createApiServer({platform,queryHealth:queryStatus}); server.listen(0,"127.0.0.1"); await once(server,"listening");
  const origin = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
  async function job() {
    return (await repository.createOperationRun({operationRunId:randomUUID(),jobId:randomUUID(),dispatchIntentId:randomUUID(),
      selectionDecisionId:randomUUID(),resultCache:{mode:"Bypass"},clientIdentityId:identity,capability:"InspectPdf",inputArtifactId:artifactId,
      runOverride:{providerRevisionId:revision,settings:{}},causality:{correlationId:randomUUID(),causationId:randomUUID()},queuedEventId:randomUUID(),now:new Date()})).message;
  }
  async function view(message: DispatchMessage) { return (await repository.getOperationRun({operationRunId:message.operationRunId,clientIdentityId:identity}))!; }
  async function control(message: DispatchMessage, type: "Hold" | "Resume", expectedVersion?: number, now = new Date(), id = randomUUID()) {
    return repository.requestControl!({operationRunId:message.operationRunId,clientIdentityId:identity,controlRequestId:id,
      type,expectedVersion:expectedVersion ?? (await view(message)).resourceVersion,reason:"test Owner control",now});
  }
  async function claim(message: DispatchMessage) {
    const credential = await provisionLocalWorker(pool,"t124-counter");
    const control = await createLocalWorkerControl({pool,repository,dispatcher,payloadStore,credential,scheduleEligibleJobs:false});
    await control.register({...input.snapshot,workerInstanceId:credential.workerInstanceId,
      adapters:[...input.snapshot.adapters,{id:"test-counter",revision:"test-counter-v1"}]});
    // The admission check uses live cgroup availability. Brief CPU pressure can
    // legitimately defer a claim while this fixture is exercising Hold.
    const deadline = performance.now() + 5_000;
    for (;;) {
      await dispatcher.dispatch(message);
      const claimed = await control.claim({timeoutSeconds:1,availability:await observeLocalWorkerAvailability()});
      if (claimed.received && claimed.execution) {
        contexts.push(claimed.execution.context);
        return claimed.execution;
      }
      const operation = await view(message);
      assert(claimed.received && operation.status === "Queued"
        && operation.statusReason?.code === "cpu_capacity" && performance.now() < deadline,
        JSON.stringify({received:claimed.received,status:operation.status,reason:operation.statusReason?.code}));
    }
  }
  async function processor(context: ExecutionContext) {
    const child = fork(new URL("../support/checkpoint-counter.js",import.meta.url),[],{stdio:["ignore","ignore","inherit","ipc"]});
    processes.push(child);
    async function send(message: object): Promise<any> {
      const response = once(child,"message");
      child.send(message); return (await response)[0];
    }
    const bytes = await context.restoreCheckpoint!();
    const initial = await send({type:"start",...(bytes ? {payload:Buffer.from(bytes).toString("base64")} : {})});
    return {child,initial,send,async hold() {
      assert.equal(await context.observeControl(),"Hold");
      const cp = await send({type:"hold"});
      const id = await context.checkpoint({schemaId:protocol.schemaId,version:protocol.version,payload:Buffer.from(cp.payload,"base64")});
      const exit = once(child,"exit"); child.send({type:"stop"}); await exit;
      return id;
    }};
  }
  async function held() {
    const message = await job(), execution = await claim(message), process = await processor(execution.context);
    await process.send({type:"step"}); await process.send({type:"step"});
    const late = await input.publication(execution.claim,execution.context);
    await control(message,"Hold");
    await assert.rejects(execution.context.checkpoint({schemaId:protocol.schemaId,version:2,payload:Buffer.from("{}")}),/checkpoint_invalid/);
    await assert.rejects(execution.context.checkpoint({schemaId:protocol.schemaId,version:1,payload:Buffer.from("not json")}),/checkpoint_invalid/);
    assert.equal((await view(message)).executionControl?.state,"HoldRequested");
    await assert.rejects(execution.context.checkpoint({schemaId:protocol.schemaId,version:1,payload:Buffer.from('{"next":"bad","sum":0}')}),/checkpoint_invalid/);
    const id = await process.hold();
    await assert.rejects(execution.context.publishCandidate(late),/stale_execution_result/);
    return {message,execution,id};
  }
  try {
    // Actual HTTP → authorization → persisted Command → Execution, with no processing side effect.
    const unsupported = await repository.createOperationRun({operationRunId:randomUUID(),jobId:randomUUID(),dispatchIntentId:randomUUID(),
      selectionDecisionId:randomUUID(),resultCache:{mode:"Bypass"},clientIdentityId:identity,capability:"OcrScannedPdf",inputArtifactId:artifactId,
      causality:{correlationId:randomUUID(),causationId:randomUUID()},queuedEventId:randomUUID(),now:new Date()});
    const requestKey = randomUUID();
    const requestHold = (token = session.sessionToken,reason = "Hold unsupported processor") => fetch(`${origin}/operation-runs/${unsupported.view.id}/hold-requests`,{
      method:"POST",headers:{authorization:`Bearer ${token}`,"idempotency-key":requestKey,"content-type":"application/json"},
      body:JSON.stringify({expectedVersion:unsupported.view.resourceVersion,reason})});
    const rejected = await requestHold(); assert.equal(rejected.status,409);
    const body = await rejected.json(); assert.equal(body.problem?.code ?? body.error?.code,"PauseUnsupported");
    const replayed = await requestHold(); assert.equal(replayed.status,409); assert.deepEqual(await replayed.json(),body);
    const changed = await requestHold(session.sessionToken,"Changed request"); assert.equal(changed.status,409);
    const invalidSession = await requestHold("invalid-session"); assert([401,403].includes(invalidSession.status));
    assert.equal((await view(unsupported.message)).resourceVersion,unsupported.view.resourceVersion);
    assert.equal((await pool.query("SELECT id FROM execution.control_requests WHERE job_id=$1",[unsupported.message.jobId])).rowCount,0);
    assert.equal((await view(unsupported.message)).executionControl?.pauseSupport,"PauseUnsupported");
    await pool.query("UPDATE security.authorization_grants SET granted_actions=array_remove(granted_actions,'HoldOperation') WHERE client_identity_id=$1",[identity]);
    const revoked = await requestHold(); assert.equal(revoked.status,403);
    await pool.query("UPDATE security.authorization_grants SET granted_actions=granted_actions || ARRAY['HoldOperation'] WHERE client_identity_id=$1",[identity]);

    const first = await held();
    assert.equal((await view(first.message)).executionControl?.state,"Held");
    assert.equal((await pool.query("SELECT id FROM execution.candidate_results WHERE operation_run_id=$1",[first.message.operationRunId])).rowCount,0);
    const cp = (await pool.query("SELECT * FROM execution.checkpoints WHERE id=$1",[first.id])).rows[0];
    assert(!cp.storage_key.includes(first.execution.claim.attemptId));
    const bytes = await readFile(join(input.root,"payloads",cp.storage_key));
    assert.deepEqual(JSON.parse(bytes.toString()),{next:3,sum:3});
    await first.execution.context.close();
    await assert.rejects(first.execution.context.checkpoint({schemaId:protocol.schemaId,version:1,payload:bytes}),/execution_context_closed/);
    const heldVersion = (await view(first.message)).resourceVersion;
    await assert.rejects(control(first.message,"Resume",heldVersion-1),/operation_control_conflict/);
    await writeFile(join(input.root,"payloads",cp.storage_key),"corrupt");
    await assert.rejects(control(first.message,"Resume"),/checkpoint_invalid/);
    assert.equal((await view(first.message)).resourceVersion,heldVersion);
    // Missing bytes and incompatible metadata are separately rejected and never dispatch work.
    // Real storage missing file, restored from retained bytes afterwards.
    const { rename } = await import("node:fs/promises");
    await rename(join(input.root,"payloads",cp.storage_key),join(input.root,"missing-checkpoint"));
    await assert.rejects(control(first.message,"Resume"),/checkpoint_invalid/);
    await writeFile(join(input.root,"payloads",cp.storage_key),bytes);
    const oldRequirement = (await pool.query("SELECT resource_requirement FROM execution.jobs WHERE id=$1",[first.message.jobId])).rows[0].resource_requirement;
    await pool.query("UPDATE execution.jobs SET resource_requirement=jsonb_set(resource_requirement,'{runtimeRevision}', '\"changed\"') WHERE id=$1",[first.message.jobId]);
    await assert.rejects(control(first.message,"Resume"),/checkpoint_invalid/);
    await pool.query("UPDATE execution.jobs SET resource_requirement=$2::jsonb WHERE id=$1",[first.message.jobId,JSON.stringify(oldRequirement)]);
    await pool.query("UPDATE execution.checkpoints SET schema_version=2 WHERE id=$1",[first.id]);
    await assert.rejects(control(first.message,"Resume"),/checkpoint_invalid/);
    await pool.query("UPDATE execution.checkpoints SET schema_version=1 WHERE id=$1",[first.id]);
    const resumeId = randomUUID();
    await control(first.message,"Resume",heldVersion,new Date(),resumeId);
    await control(first.message,"Resume",heldVersion,new Date(),resumeId); // domain commit replay
    const resumed = await claim(first.message);
    await assert.rejects(resumed.context.stageInput(resumed.claim.input.reference,"skip-restore.pdf"),/checkpoint_invalid/);
    const resumedProcess = await processor(resumed.context);
    assert(resumed.claim.leaseGeneration > first.execution.claim.leaseGeneration);
    assert.deepEqual({next:resumedProcess.initial.next,sum:resumedProcess.initial.sum},{next:3,sum:3});
    const result = await resumedProcess.send({type:"finish"}); assert.equal(result.sum,55);
    const candidate = await input.publication(resumed.claim,resumed.context);
    await resumed.context.publishCandidate(candidate);
    assert.equal((await view(first.message)).status,"Succeeded");
    const attempts = (await pool.query("SELECT status,resumed_from_checkpoint_id FROM execution.job_attempts WHERE job_id=$1 ORDER BY lease_generation",[first.message.jobId])).rows;
    assert.deepEqual(attempts.map(a=>a.status),["Held","Succeeded"]);
    assert.equal(attempts[1].resumed_from_checkpoint_id,first.id);

    // Cancellation dominates Hold while the process is still active; it cannot persist or publish afterward.
    const cancelling = await job(), active = await claim(cancelling), proc = await processor(active.context);
    const late = await input.publication(active.claim,active.context);
    await control(cancelling,"Hold");
    await repository.requestCancellation({operationRunId:cancelling.operationRunId,clientIdentityId:identity,controlRequestId:randomUUID(),reason:"cancel during hold",requestedAt:new Date()});
    assert.equal(await active.context.observeControl(),"Cancel");
    await assert.rejects(active.context.checkpoint({schemaId:protocol.schemaId,version:1,payload:Buffer.from('{"next":1,"sum":0}')}),/stale_execution_result/);
    await active.context.heartbeat({observedAt:new Date(),leasedUntil:new Date(Date.now()+120000)});
    await assert.rejects(active.context.publishCandidate(late),/stale_execution_result/);
    proc.child.kill();
    assert.equal((await view(cancelling)).status,"Cancelled");

    // Two real concurrent transactions race checkpoint-save against Cancellation.
    const racing = await job(), raced = await claim(racing);
    await control(racing,"Hold");
    await Promise.allSettled([
      raced.context.checkpoint({schemaId:protocol.schemaId,version:1,payload:Buffer.from('{"next":1,"sum":0}')}),
      repository.requestCancellation({operationRunId:racing.operationRunId,clientIdentityId:identity,controlRequestId:randomUUID(),reason:"race",requestedAt:new Date()})
    ]);
    if ((await view(racing)).status !== "Cancelled") await raced.context.heartbeat({observedAt:new Date(),leasedUntil:new Date(Date.now()+120000)});
    assert.equal((await view(racing)).status,"Cancelled");
    assert.equal((await pool.query("SELECT id FROM execution.output_manifests WHERE operation_run_id=$1",[racing.operationRunId])).rowCount,0);

    // Cancel a Held Job immediately, and cancel after Resume has queued but before the next lease.
    for (const queued of [false,true]) {
      const h = await held(); if (queued) await control(h.message,"Resume");
      await repository.requestCancellation({operationRunId:h.message.operationRunId,clientIdentityId:identity,controlRequestId:randomUUID(),reason:"cancel held/resume",requestedAt:new Date()});
      assert.equal((await view(h.message)).status,"Cancelled");
      await assert.rejects(control(h.message,"Resume"),/operation_control_conflict/);
    }
    // Resume rechecks bytes under the new lease, even if corruption occurs after accepting the command.
    const corrupted = await held(); await control(corrupted.message,"Resume");
    const next = await claim(corrupted.message);
    const key = (await pool.query("SELECT storage_key FROM execution.checkpoints WHERE id=$1",[corrupted.id])).rows[0].storage_key;
    const saved = await readFile(join(input.root,"payloads",key));
    await writeFile(join(input.root,"payloads",key),"late corruption");
    await assert.rejects(next.context.restoreCheckpoint!(),/checkpoint_invalid/);
    await writeFile(join(input.root,"payloads",key),saved);
    await pool.query("UPDATE execution.jobs SET leased_until=clock_timestamp()-interval '1 second' WHERE id=$1",[corrupted.message.jobId]);
    await assert.rejects(next.context.restoreCheckpoint!(),/stale_execution_result/);
    await repository.reconcile({now:new Date(),limit:100});
    const retry = await claim(corrupted.message);
    assert.deepEqual(JSON.parse(Buffer.from(await retry.context.restoreCheckpoint!() as Uint8Array).toString()),{next:3,sum:3});
    await retry.context.failAttempt({errorCode:"candidate_validation_failed",completedAt:new Date()});

    const stale = await held(); await control(stale.message,"Resume");
    const live = await claim(stale.message), resumedCounter = await processor(live.context);
    await control(stale.message,"Hold"); const latest = await resumedCounter.hold();
    await pool.query("UPDATE execution.jobs SET resume_checkpoint_id=$2 WHERE id=$1",[stale.message.jobId,stale.id]);
    await assert.rejects(control(stale.message,"Resume"),/checkpoint_invalid/);
    await pool.query("UPDATE execution.jobs SET resume_checkpoint_id=$2 WHERE id=$1",[stale.message.jobId,latest]);
    await repository.requestCancellation({operationRunId:stale.message.operationRunId,clientIdentityId:identity,controlRequestId:randomUUID(),reason:"finished stale checkpoint test",requestedAt:new Date()});

    // An unstarted lease expires at Lease Start Timeout even though its TTL is still valid.
    const unstarted = await job(), leaseNow = new Date();
    await pool.query(`UPDATE execution.jobs SET status='Leased',lease_token=$2,leased_until=$3,lease_issued_at=$4,lease_start_timeout_ms=1000 WHERE id=$1`,
      [unstarted.jobId,randomUUID(),new Date(leaseNow.getTime()+100000),new Date(leaseNow.getTime()-2000)]);
    await repository.reconcile({now:leaseNow,limit:100});
    assert.equal((await pool.query("SELECT status FROM execution.jobs WHERE id=$1",[unstarted.jobId])).rows[0].status,"Queued");

    // Controlled instants exercise exact budget/deadline boundaries without long waits.
    const budget = await held();
    const created = (await pool.query("SELECT created_at FROM execution.jobs WHERE id=$1",[budget.message.jobId])).rows[0].created_at as Date;
    await pool.query("UPDATE execution.jobs SET elapsed_retry_budget_ms=1000 WHERE id=$1",[budget.message.jobId]);
    await assert.rejects(control(budget.message,"Resume",undefined,new Date(created.getTime()+1000)),/execution_budget_exhausted/);
    await repository.reconcile({now:new Date(created.getTime()+1000),limit:100});
    assert.equal((await view(budget.message)).status,"Failed");
    const deadline = await job(), running = await claim(deadline);
    const terminalAt = new Date(Date.now()+10000);
    await pool.query("UPDATE execution.job_attempts SET execution_deadline_at=$2 WHERE id=$1",[running.claim.attemptId,terminalAt]);
    await pool.query("UPDATE execution.jobs SET replay_safety='Unsafe' WHERE id=$1",[deadline.jobId]);
    await repository.reconcile({now:terminalAt,limit:100});
    assert.equal((await view(deadline)).error?.code,"attempt_execution_timed_out");
    assert(!JSON.stringify(await view(first.message)).includes(cp.storage_key));
  } finally {
    await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    for (const child of processes) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.allSettled(contexts.map(c=>c.close()));
  }
}
