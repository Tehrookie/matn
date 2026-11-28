import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { createPostgresExperimentRepository } from "../../src/infrastructure/experiments.js";
import { createPostgresWorkflowRepository } from "../../src/infrastructure/workflows.js";
import { createPostgresArtifactRepository } from "../../src/infrastructure/artifacts.js";
import { createFilePayloadStore } from "../../src/infrastructure/payload-storage.js";
import { createArtifactService } from "../../src/artifacts/service.js";
import { createRedisClient } from "../../src/infrastructure/redis.js";

async function consumer(input: Record<string, unknown>, fault?: string, verify?: () => Promise<void>, queue?: string, beforeOperation?: () => Promise<void>) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./module-delivery-consumer.js", import.meta.url))], {
    env: { ...process.env, DELIVERY_INPUT: JSON.stringify(input),
      ...(fault ? { DELIVERY_FAULT: fault } : {}), ...(queue ? { DELIVERY_QUEUE: queue } : {}),
      ...(beforeOperation ? { DELIVERY_GUARD_BEFORE_OPERATION: "1" } : {}) },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stderr = "", verified = false, failure: unknown;
  child.stderr!.on("data", data => { stderr += data; });
  child.stdout!.resume();
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => { failure = new Error(`Delivery consumer timed out: ${fault}: ${stderr}`); child.kill("SIGKILL"); }, 60_000);
    child.once("error", reject);
    child.on("message", async message => {
      if (beforeOperation && typeof message === "object" && message !== null
        && "point" in message && message.point === "before-operation-guard") {
        try {
          assert.deepEqual(message, { point: "before-operation-guard" });
          await beforeOperation();
          child.send({ point: "operation-guarded" });
        } catch (error) { failure = error; child.kill("SIGKILL"); }
        return;
      }
      try {
        assert.deepEqual(message, { point: fault });
        await verify?.();
        verified = true;
      } catch (error) { failure = error; }
      finally { child.kill("SIGKILL"); }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(deadline);
      if (failure) { reject(failure); return; }
      try {
        if (fault) { assert(verified, `Consumer exited before ${fault}: ${stderr}`); assert.equal(signal, "SIGKILL"); }
        else assert.equal(code, 0, stderr);
        resolve();
      } catch (error) { reject(error); }
    });
  });
}

export async function verifyModuleDelivery(input: { baseUrl: string; cookie: string; artifactId: string }) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const redis = createRedisClient(process.env.REDIS_URL!);
  await redis.connect();
  const experiments = createPostgresExperimentRepository(pool);
  const workflows = createPostgresWorkflowRepository(pool);
  const payloadStore = createFilePayloadStore(process.env.PAYLOAD_STORAGE_ROOT!);
  const artifacts = createArtifactService({ repository: createPostgresArtifactRepository(pool), payloadStore,
    clock: () => new Date(), createId: randomUUID, createToken: () => randomUUID() });
  const json = async (path: string, body?: unknown, key = randomUUID()) => {
    const response = await fetch(`${input.baseUrl}/api${path}`, { method: body === undefined ? "GET" : "POST",
      headers: { cookie: input.cookie, "content-type": "application/json", "idempotency-key": key },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const value = await response.json();
    assert(response.ok, `${path}: ${response.status} ${JSON.stringify(value)}`);
    return value;
  };
  try {
    const catalog = await json("/provider-catalog?capability=ExtractDigitalPdf");
    const provider = catalog.defaults.platform.providerRevisionId;
    const manifest = {
      schemaVersion: "experiment-manifest-v1", name: "delivery fault fixture", evaluationTarget: "ExtractDigitalPdf",
      catalogSnapshotId: catalog.catalogSnapshot.id, seed: 122, repetitionCount: 1,
      inputSet: { revision: "delivery-v1", cases: [{ caseId: "tiny", name: "Tiny PDF", inputArtifactId: input.artifactId, slices: {} }] },
      variants: [{ variantId: "extract", name: "Inspect", capability: "ExtractDigitalPdf", providerRevisionId: provider, role: "Baseline" }],
      evaluationContract: { contractRevision: "delivery-v1", evaluationMethod: "automated", eligibilityGates: [], metrics: [{ metricId: "durationMilliseconds", name: "Elapsed time", direction: "lower_is_better", unit: "ms", aggregationMethod: "mean" }] },
      selectionPolicy: { policyRevision: "delivery-v1", noImplicitOverallScore: true, rankedObjectives: [{ metricId: "durationMilliseconds", direction: "minimize" }] },
      resourceProtocol: { protocolRevision: "delivery-v1", concurrencyLimit: 1, mode: "warm", environment: {} },
      budget: { maxTrials: 1 }, reusePolicy: { allowResultCacheReuse: false, exactFingerprintOnly: true },
    };
    // Fail after storing the comparison but before its schedule commits. The
    // same identities must remain retryable, with no half-published intent.
    const template = await json("/experiments", { manifest });
    const templateRecord = (await experiments.getExperiment(template.id))!;
    const templateTrial = (await experiments.getTrials(template.id))[0]!;
    const rollbackId = randomUUID(), rollbackTrialId = randomUUID();
    await pool.query(`CREATE FUNCTION experiments.delivery_fault() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.experiment_id = '${rollbackId}'::uuid THEN RAISE EXCEPTION 'delivery_transaction_probe'; END IF; RETURN NEW; END $$`);
    await pool.query("CREATE TRIGGER delivery_fault BEFORE INSERT ON experiments.trials FOR EACH ROW EXECUTE FUNCTION experiments.delivery_fault()");
    try {
      await assert.rejects(() => experiments.createExperimentWithTrials({ ...templateRecord, id: rollbackId },
        [{ ...templateTrial, id: rollbackTrialId, experimentId: rollbackId }]), /delivery_transaction_probe/);
      assert.equal(await experiments.getExperiment(rollbackId), null);
      assert.equal((await experiments.getTrials(rollbackId)).length, 0);
    } finally {
      await pool.query("DROP TRIGGER delivery_fault ON experiments.trials");
      await pool.query("DROP FUNCTION experiments.delivery_fault()");
    }
    await experiments.createExperimentWithTrials({ ...templateRecord, id: rollbackId },
      [{ ...templateTrial, id: rollbackTrialId, experimentId: rollbackId }]);
    assert.equal((await experiments.getTrials(rollbackId))[0]!.id, rollbackTrialId);
    // These Owner fixtures remain Planned and cannot be started by polling.
    let completed: any;
    for (const fault of ["before-operation", "after-operation", "before-trial-outcome", "after-trial-outcome"]) {
      const key = randomUUID();
      const created = await json("/experiments", { manifest }, key);
      const id = created.id;
      const record = (await experiments.getExperiment(id))!;
      const clientIdentityId = record.clientIdentityId!;
      const [trial] = await experiments.getTrials(id);
      assert(trial);
      // Exercise the effect/receipt split independently of the consumer kill.
      const cleared = await pool.query("UPDATE control_plane.command_receipts SET result = NULL WHERE command_type = 'CreateExperiment' AND idempotency_key = $1", [key]);
      assert.equal(cleared.rowCount, 1);
      assert.equal((await json("/experiments", { manifest }, key)).id, id);
      assert.equal((await experiments.getTrials(id))[0]!.id, trial.id);
      const queue = fault === "after-operation" ? `delivery-lost:${id}` : undefined;
      await consumer({ kind: "experiment", id, clientIdentityId }, fault, async () => {
        const current = (await experiments.getTrials(id))[0]!;
        assert.equal(current.id, trial.id);
        assert.equal((await experiments.getExperiment(id))!.status, "Running");
        assert.equal(current.status, fault === "after-trial-outcome" ? "Succeeded" : "Running");
        const competing = await experiments.acquireRunner();
        assert.equal(competing, null, "another process cannot drive the same comparison while the consumer lives");
        if (queue) {
          const messages = await redis.lRange(queue, 0, -1);
          assert.equal(messages.length, 1);
          assert.equal(JSON.parse(messages[0]!).operationRunId, trial.id);
          assert.equal(await redis.lRem(queue, 0, messages[0]!), 1, "lose the sole Redis notification after PostgreSQL commit");
          assert.equal(current.operationRunId, undefined, "crash before the Trial acknowledges the saved Operation");
        }
      }, queue);
      await consumer({ kind: "experiment", id, clientIdentityId });
      completed = await json(`/experiments/${id}`);
      assert.equal(completed.status, "Completed");
      assert.equal(completed.trials.length, 1);
      assert.equal(completed.trials[0].id, trial.id);
      assert.equal(completed.trials[0].operationRunId, trial.id);
      assert.equal(completed.trials[0].status, "Succeeded");
      const before = await pool.query(`SELECT j.id, j.lease_generation, op.correlation_id, op.causation_id, m.outputs FROM execution.jobs j
        JOIN execution.operation_runs op ON op.id = j.operation_run_id
        JOIN execution.output_manifests m ON m.operation_run_id = op.id WHERE op.experiment_id = $1`, [id]);
      assert.equal(before.rows.length, 1);
      const job = before.rows[0]!;
      assert.equal(job.lease_generation, 1);
      await redis.lPush("execution:jobs", [JSON.stringify({ jobId: job.id, operationRunId: trial.id }), JSON.stringify({ jobId: job.id, operationRunId: trial.id })]);
      await consumer({ kind: "experiment", id, clientIdentityId });
      const after = await pool.query("SELECT lease_generation FROM execution.jobs WHERE id = $1", [job.id]);
      assert.equal(after.rows[0].lease_generation, 1);
      assert.equal((await experiments.getTrials(id))[0]!.operationRunId, trial.id);
      console.log(`delivery probe: ${fault}: SIGKILL/restart, stable Trial/Operation/Job/Artifact lineage`);
    }
    const acknowledgedTrial = (await experiments.getTrials(completed.id))[0]!;
    await experiments.updateTrial(acknowledgedTrial.id, { status: "Running", operationRunId: randomUUID() });
    assert.deepEqual((await experiments.getTrials(completed.id))[0], acknowledgedTrial, "old Trial observations cannot undo a saved outcome or relink its Operation");
    const clientIdentityId = (await experiments.getExperiment(completed.id))!.clientIdentityId!;
    const trial = completed.trials[0];
    const artifactId = trial.executionOutcome.outputArtifacts.find((output: { port: string }) => output.port === "documentIr").artifactId;
    const selectionKey = randomUUID();
    const selectionBody = { variantId: "extract", trialId: trial.id, artifactId, targetPurpose: "delivery proof", reason: "Explicit Owner decision" };
    const selection = await json(`/experiments/${completed.id}/selections`, selectionBody, selectionKey);
    await pool.query("UPDATE control_plane.command_receipts SET result = NULL WHERE command_type = 'CreateResultSelection' AND idempotency_key = $1", [selectionKey]);
    const selections = await Promise.all([json(`/experiments/${completed.id}/selections`, selectionBody, selectionKey), json(`/experiments/${completed.id}/selections`, selectionBody, selectionKey)]);
    assert(selections.every(value => value.id === selection.id && value.createdAt === selection.createdAt));
    assert.equal((await experiments.getResultSelections(completed.id)).length, 1);

    // Real fan-in consumer dies before/after acknowledging its saved bundles.
    // Build already-completed member state from the real ExtractDigitalPdf outputs above.
    const sourceBundle = await artifacts.createBundle({ members: [{ memberArtifactId: input.artifactId, position: 1 }] });
    const definition = { name: "Delivery fan-in", inputs: { pdfs: { mediaType: "application/vnd.personal-platform.artifact-bundle+json" } },
      steps: [{ id: "extract", capability: "ExtractDigitalPdf" as const, inputs: { inputArtifact: { from: "workflow_input" as const, name: "pdfs" } },
        fanOut: { overInput: "inputArtifact" }, fanIn: { policy: "AllRequired" as const } }],
      outputs: { inspections: { fromStepId: "extract", fromOutputName: "documentIr", mediaType: "application/vnd.personal-platform.artifact-bundle+json" } } };
    const published = await workflows.publishDefinition({ id: randomUUID(), revisionId: randomUUID(), commandId: randomUUID(), displayName: "Delivery fan-in", definition, now: new Date() });
    for (const fault of ["before-fan-in-ack", "after-fan-in-ack"]) {
      const id = randomUUID(), parentId = randomUUID(), parentGenerationId = randomUUID();
      // An inert Held fixture prevents the API poller from racing the fault
      // setup. Its member outputs below come from the real completed Operation.
      const setup = await pool.connect();
      try {
        await setup.query("BEGIN");
        await setup.query(`INSERT INTO workflows.workflow_runs
          (id, workflow_definition_revision_id, client_identity_id, status, hold_requested, inputs, origin_context, policies, created_at, updated_at)
          VALUES ($1,$2,$3,'Held',true,$4,$5,'{}',now(),now())`,
          [id, published.revisionId, clientIdentityId, { pdfs: sourceBundle.id }, { clientIdentityId, correlationId: id, causationId: id }]);
        await setup.query("INSERT INTO workflows.workflow_step_instances (id,workflow_run_id,step_id,step_index,definition_step_id,created_at) VALUES ($1,$2,'extract',0,'extract',now())", [parentId,id]);
        await setup.query("INSERT INTO workflows.workflow_step_generations (id,workflow_step_instance_id,generation,status,inputs,created_at) VALUES ($1,$2,1,'Pending',$3,now())", [parentGenerationId,parentId,{ inputArtifact: sourceBundle.id }]);
        await setup.query("COMMIT");
      } catch (error) { await setup.query("ROLLBACK"); throw error; }
      finally { setup.release(); }
      await workflows.createMemberStepInstances({ workflowRunId: id, now: new Date(), members: [{ id: randomUUID(), stepId: "extract:1", stepIndex: 0,
        definitionStepId: "extract", memberPosition: 1, generationId: randomUUID(), inputs: { inputArtifact: input.artifactId } }] });
      const memberId = await workflows.findStepGenerationId(id, "extract:1", 1);
      await workflows.assignStepOperationRun({ stepGenerationId: memberId!, operationRunId: trial.operationRunId, now: new Date() });
      await workflows.completeStepGeneration({ stepGenerationId: memberId!, outputs: Object.fromEntries(trial.executionOutcome.outputArtifacts.map((output: { port: string; artifactId: string }) => [output.port, output.artifactId])), now: new Date() });
      let savedBundle: string;
      await consumer({ kind: "workflow", id, clientIdentityId, parentGenerationId }, fault, async () => {
        const digest = createHash("sha256").update(JSON.stringify(["workflow-fan-in-v1", parentGenerationId, "documentIr"])).digest().subarray(0, 16);
        digest[6] = (digest[6]! & 15) | 128; digest[8] = (digest[8]! & 63) | 128;
        const hex = digest.toString("hex");
        savedBundle = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
        const bundle = await artifacts.getAvailable(savedBundle);
        assert.equal(createHash("sha256").update(await (await import("node:fs/promises")).readFile(`${process.env.PAYLOAD_STORAGE_ROOT}/${bundle.storageKey}`)).digest("hex"), bundle.sha256);
        assert.equal((await artifacts.getBundleMembers(savedBundle))[0]!.memberArtifactId, artifactId);
      });
      await consumer({ kind: "workflow", id, clientIdentityId, parentGenerationId });
      await consumer({ kind: "workflow", id, clientIdentityId, parentGenerationId });
      const final = (await workflows.getWorkflowRun(id))!;
      assert.equal(final.status, "Succeeded");
      assert.equal(final.stepInstances.find(step => step.stepId === "extract")!.outputs!.documentIr, savedBundle!);
      assert.equal(final.stepInstances.length, 2);
      assert.equal((await workflows.getStepGenerations(id, "extract")).length, 1);
      const old = await workflows.getStepGeneration(id, "extract", 1);
      await workflows.createNextStepGeneration({ id: randomUUID(), stepInstanceId: parentId, generation: 2, inputs: {}, now: new Date() });
      assert.equal(await workflows.completeStepGeneration({ stepGenerationId: parentGenerationId, outputs: { documentIr: randomUUID() }, now: new Date() }), false);
      assert.equal(await workflows.assignStepOperationRun({ stepGenerationId: parentGenerationId, operationRunId: trial.operationRunId, now: new Date() }), false);
      assert.equal(await workflows.updateStepGeneration({ stepGenerationId: parentGenerationId, status: "Running", now: new Date() }), false);
      await workflows.updateWorkflowRunStatus({ workflowRunId: id, status: "Running", now: new Date(), expectedStepGenerationId: parentGenerationId });
      assert.equal((await workflows.getWorkflowRun(id))!.status, "Succeeded");
      assert.deepEqual(await workflows.getStepGeneration(id, "extract", 1), old);
      console.log(`delivery probe: ${fault}: SIGKILL/restart, stable fan-in bundle and old generation rejection`);
    }
    // Cancellation is another module transition. Keep the queued fixture's
    // notification private, kill after saving its parent's cancellation, and let
    // a fresh production reconciler deliver the missing child cancellation.
    for (const kind of ["experiment", "workflow"] as const) {
      let id: string;
      if (kind === "experiment") id = (await json("/experiments", { manifest })).id;
      else {
        id = randomUUID();
        const parentId = randomUUID();
        const setup = await pool.connect();
        try {
          await setup.query("BEGIN");
          await setup.query(`INSERT INTO workflows.workflow_runs
            (id,workflow_definition_revision_id,client_identity_id,status,hold_requested,inputs,origin_context,policies,created_at,updated_at)
            VALUES ($1,$2,$3,'Held',true,$4,$5,'{}',now(),now())`,
            [id,published.revisionId,clientIdentityId,{ pdfs: sourceBundle.id },{ clientIdentityId, correlationId:id, causationId:id }]);
          await setup.query("INSERT INTO workflows.workflow_step_instances (id,workflow_run_id,step_id,step_index,definition_step_id,created_at) VALUES ($1,$2,'extract',0,'extract',now())", [parentId,id]);
          await setup.query("INSERT INTO workflows.workflow_step_generations (id,workflow_step_instance_id,generation,status,inputs,created_at) VALUES ($1,$2,1,'Pending',$3,now())", [randomUUID(),parentId,{ inputArtifact:sourceBundle.id }]);
          await setup.query("COMMIT");
        } catch(error) { await setup.query("ROLLBACK"); throw error; } finally { setup.release(); }
      }
      const queue = `delivery-cancel:${id}`;
      const guard = await pool.connect();
      let guarded = false;
      try {
        const acquireGuard = async () => {
          await guard.query("SELECT pg_advisory_lock(hashtext('execution-admission-local'))");
          guarded = true;
        };
        // A Workflow becomes visible to the API reconciler when its consumer
        // releases Held, so block admission before starting that consumer.
        // Experiment claim itself needs admission; keep its rendezvous after
        // claim and before enqueue to avoid blocking the parent claim.
        if (kind === "workflow") await acquireGuard();
        await consumer({ kind, id, clientIdentityId }, "after-operation", undefined, queue,
          kind === "experiment" ? acquireGuard : undefined);
        const operations = await pool.query("SELECT id FROM execution.operation_runs WHERE status='Queued' AND (experiment_id=$1 OR causation_id=$1)", [id]);
        assert.equal(operations.rows.length, 1);
        const opId = operations.rows[0].id;
        await guard.query("BEGIN");
        await guard.query("SELECT id FROM execution.operation_runs WHERE id=$1 FOR UPDATE", [opId]);
        await consumer({ kind:`cancel-${kind}`, id, clientIdentityId }, `after-${kind}-cancel-intent`, async () => {
          const state = kind === "experiment" ? await experiments.getExperiment(id) : await workflows.getWorkflowRun(id);
          assert.equal(state!.status, "Cancelled");
          assert.equal((await pool.query("SELECT status FROM execution.operation_runs WHERE id=$1", [opId])).rows[0].status, "Queued");
        });
        await guard.query("COMMIT");
        await consumer({ kind:`reconcile-${kind}s`, id, clientIdentityId });
        assert.equal((await pool.query("SELECT status FROM execution.operation_runs WHERE id=$1", [opId])).rows[0].status, "Cancelled");
        // A pre-cancel observation can arrive late, after all known children were
        // acknowledged. The durable parent tombstone must still catch this ID.
        const lateId = randomUUID();
        await consumer({ kind:"late-operation", id, clientIdentityId, operationRunId:lateId, artifactId:input.artifactId,
          ...(kind === "experiment" ? { experimentId:id } : {}) }, undefined, undefined, queue);
        await consumer({ kind:`reconcile-${kind}s`, id, clientIdentityId });
        assert.equal((await pool.query("SELECT status FROM execution.operation_runs WHERE id=$1", [lateId])).rows[0].status, "Cancelled");
        assert.equal((await pool.query("SELECT count(*)::int n FROM execution.job_attempts a JOIN execution.jobs j ON j.id=a.job_id WHERE j.operation_run_id=ANY($1::uuid[])", [[opId,lateId]])).rows[0].n, 0);
        console.log(`delivery probe: ${kind} cancellation: SIGKILL after parent commit and late child reconciliation; no execution`);
      } finally {
        await guard.query("ROLLBACK");
        if (guarded) await guard.query("SELECT pg_advisory_unlock(hashtext('execution-admission-local'))");
        guard.release();
      }
    }
  } finally { await redis.quit(); await pool.end(); }
}
