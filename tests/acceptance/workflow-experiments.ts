import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import type { ExperimentManifest, WorkflowExperimentVariant, ExperimentView } from "../../src/experiments/types.js";
import type { WorkflowDefinitionView } from "../../src/workflows/service.js";

/** Uses the same real API SIGKILL as the existing recovery journey, at a durable Trial boundary. */
export async function prepareWorkflowExperiment(input: { baseUrl: string; sessionCookie: string; artifactId: string }) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const guard = await pool.connect();
  const headers = { cookie: input.sessionCookie, "content-type": "application/json" };
  const request = async (path: string, body?: unknown) => {
    const response = await fetch(`${input.baseUrl}/api${path}`, { headers: { ...headers, "idempotency-key": randomUUID() },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
    assert(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
    return response.json();
  };
  const catalogs: Record<string, any> = Object.fromEntries(await Promise.all(["ExtractDigitalPdf", "DeriveMarkdown", "InspectPdf"].map(async capability =>
    [capability, await request(`/provider-catalog?capability=${capability}`)])));
  const defaultsBefore = JSON.stringify(Object.fromEntries(Object.entries(catalogs).map(([key, value]) => [key, value.defaults])));
  const variants: WorkflowExperimentVariant[] = [];
  for (const name of ["pipeline-a", "pipeline-b"]) {
    const steps = [
      ...(name === "pipeline-b" ? [{ id: "inspect", capability: "InspectPdf", inputs: { inputArtifact: { from: "workflow_input", name: "pdf" } },
        runOverride: { providerRevisionId: catalogs.InspectPdf.defaults.platform.providerRevisionId, settings: {} } }] : []),
      { id: "extract", capability: "ExtractDigitalPdf", inputs: { inputArtifact: { from: "workflow_input", name: "pdf" } },
        ...(name === "pipeline-b" ? { dependsOn: ["inspect"] } : {}),
        runOverride: { providerRevisionId: catalogs.ExtractDigitalPdf.defaults.platform.providerRevisionId, settings: {} } },
      { id: "derive", capability: "DeriveMarkdown", inputs: { inputArtifact: { from: "step_output", stepId: "extract", outputName: "documentIr" } },
        runOverride: { providerRevisionId: catalogs.DeriveMarkdown.defaults.platform.providerRevisionId, settings: {} } },
    ];
    const published: { workflowDefinition: WorkflowDefinitionView } = await request("/workflow-definitions", {
      displayName: name, definition: { name, inputs: { pdf: { mediaType: "application/pdf" } }, steps,
        outputs: { documentIr: { fromStepId: "extract", fromOutputName: "documentIr" }, markdown: { fromStepId: "derive", fromOutputName: "markdown" } } },
    });
    const definition = published.workflowDefinition;
    variants.push({ kind: "Workflow", variantId: name, name, capability: "ExtractDigitalPdf", workflow: {
      definitionId: definition.id, revision: definition.revision, revisionId: definition.revisionId, definition: definition.definition,
      inputBindings: { pdf: "inputArtifact" }, evaluationOutput: "markdown", policies: { priority: "Normal", timeoutMs: 120_000 },
      catalogSnapshotIds: Object.fromEntries(definition.definition.steps.map(step => [step.id, catalogs[step.capability!]!.catalogSnapshot.id])),
    } });
  }
  const manifest: ExperimentManifest = { schemaVersion: "experiment-manifest-v1", name: "Workflow pipeline contract recovery",
    evaluationTarget: "ExtractDigitalPdf", catalogSnapshotId: catalogs.ExtractDigitalPdf.catalogSnapshot.id,
    seed: 128, repetitionCount: 2, variants,
    inputSet: { revision: "one-local-pdf-v1", cases: [{ caseId: "pdf", name: "Same PDF", inputArtifactId: input.artifactId, slices: {} }] },
    evaluationContract: { contractRevision: "pipeline-text-v1", evaluationMethod: "automated",
      eligibilityGates: [{ gateId: "success", name: "Succeeded", predicate: "execution_succeeded" }, { gateId: "output", name: "Output", predicate: "has_output" }],
      metrics: [{ metricId: "characterCount", name: "Published text", unit: "characters", direction: "higher_is_better", aggregationMethod: "mean" }] },
    selectionPolicy: { policyRevision: "explicit-selection-v1", noImplicitOverallScore: true, rankedObjectives: [{ metricId: "characterCount", direction: "maximize" }] },
    resourceProtocol: { protocolRevision: "serial-local-v1", environment: {}, mode: "warm", concurrencyLimit: 1 },
    budget: { maxTrials: 4, maxWallMilliseconds: 300_000 }, reusePolicy: { allowResultCacheReuse: false, exactFingerprintOnly: true } };
  const created: ExperimentView = await request("/experiments", manifest);
  const first = created.trials[0]!;
  // This trigger blocks a Run status write AFTER both the Run and its first Operation
  // have committed. API SIGKILL loses the response; restart must replay those identities.
  const fixture = `pipeline_${created.id.replace(/-/g, "")}`;
  await guard.query("SELECT pg_advisory_lock(hashtext($1))", [fixture]);
  await pool.query(`CREATE FUNCTION workflows.${fixture}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.id = '${first.id}'::uuid THEN PERFORM pg_advisory_xact_lock(hashtext('${fixture}')); END IF; RETURN NEW; END $$`);
  await pool.query(`CREATE TRIGGER ${fixture} BEFORE UPDATE ON workflows.workflow_runs FOR EACH ROW EXECUTE FUNCTION workflows.${fixture}()`);
  const pendingStart = request(`/experiments/${created.id}/start`, {}).catch(() => undefined);
  let firstOperationId: string | undefined;
  const deadline = Date.now() + 60_000;
  while (!firstOperationId && Date.now() < deadline) {
    const result = await pool.query<{ id: string }>("SELECT id FROM execution.operation_runs WHERE experiment_id=$1 ORDER BY created_at LIMIT 1", [created.id]);
    firstOperationId = result.rows[0]?.id;
    if (!firstOperationId) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert(firstOperationId, "A real Workflow-owned Operation must commit before API process loss");
  let released = false;
  let ended = false;
  const release = async () => {
    if (released) return;
    released = true;
    await guard.query("SELECT pg_advisory_unlock(hashtext($1))", [fixture]);
    guard.release();
    await pool.query(`DROP TRIGGER ${fixture} ON workflows.workflow_runs`);
    await pool.query(`DROP FUNCTION workflows.${fixture}()`);
  };
  return { async complete() {
    await release(); await pendingStart;
    try {
      let done: ExperimentView = await request(`/experiments/${created.id}`);
      const deadline = Date.now() + 180_000;
      while (done.status !== "Completed" && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 200)); done = await request(`/experiments/${created.id}`);
      }
      assert.equal(done.status, "Completed"); assert.equal(done.trials.length, 4);
      assert.deepEqual(done.trials.map(trial => trial.id), created.trials.map(trial => trial.id));
      for (const trial of done.trials) {
        assert.equal(trial.workflowRunId, trial.id); assert.equal(trial.operationRunId, undefined);
        assert.equal(trial.status, "Succeeded", JSON.stringify(trial.executionOutcome));
        assert.equal(trial.eligibilityOutcome?.status, "Eligible"); assert(trial.evaluationOutcome!.metrics.characterCount! > 0);
      }
      const operations = await pool.query<{ id: string; result_source: string; count: string }>(`SELECT op.id, op.result_source,
        count(*) OVER ()::text AS count FROM execution.operation_runs op WHERE op.experiment_id=$1`, [created.id]);
      assert.equal(operations.rows.length, 10, "2 repetitions of 2-step and 3-step pipelines; no duplicate operations");
      assert(operations.rows.some(row => row.id === firstOperationId));
      assert(operations.rows.every(row => row.result_source === "Execution"), "Every Trial must force real execution");
      const runs = await pool.query("SELECT id FROM workflows.workflow_runs WHERE policies->'experimentTrial'->>'experimentId'=$1", [created.id]);
      assert.equal(runs.rowCount, 4);
      const trial = done.trials[0]!;
      const output = trial.executionOutcome!.outputArtifacts!.find(output => output.port === "markdown")!;
      const selection = await request(`/experiments/${done.id}/selections`, { trialId: trial.id, variantId: trial.variantId,
        artifactId: output.artifactId, workflowOutputName: "markdown", targetPurpose: "Workflow continuation", reason: "Chosen published Markdown from the complete local pipeline" });
      assert.deepEqual(selection.workflowOutput, { workflowRunId: trial.workflowRunId, outputName: "markdown" });
      const reread: ExperimentView = await request(`/experiments/${done.id}`);
      assert.deepEqual(reread.selections[0]!.workflowOutput, selection.workflowOutput);
      const defaultsAfter = Object.fromEntries(await Promise.all(Object.keys(catalogs).map(async key => [key, (await request(`/provider-catalog?capability=${key}`)).defaults])));
      assert.equal(JSON.stringify(defaultsAfter), defaultsBefore, "Result Selection must not change Defaults");
      // A second real Experiment has a deliberate local deadline fault only at DeriveMarkdown.
      const partial: ExperimentView = await request("/experiments", { ...manifest, name: "Workflow partial failure", repetitionCount: 1, variants: [variants[0]!] });
      const failureFixture = `partial_${partial.id.replace(/-/g, "")}`;
      await pool.query(`CREATE FUNCTION execution.${failureFixture}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF EXISTS(SELECT 1 FROM execution.operation_runs WHERE id=NEW.operation_run_id AND experiment_id='${partial.id}'::uuid AND capability_id='DeriveMarkdown')
        THEN NEW.deadline_at := now() - interval '1 second'; END IF; RETURN NEW; END $$`);
      await pool.query(`CREATE TRIGGER ${failureFixture} BEFORE INSERT ON execution.jobs FOR EACH ROW EXECUTE FUNCTION execution.${failureFixture}()`);
      let failed: ExperimentView;
      try { failed = await request(`/experiments/${partial.id}/start`, {}); }
      finally { await pool.query(`DROP TRIGGER ${failureFixture} ON execution.jobs`); await pool.query(`DROP FUNCTION execution.${failureFixture}()`); }
      assert.equal(failed.trials[0]!.status, "Failed"); assert.equal(failed.trials[0]!.executionOutcome?.partial, true);
      assert(failed.trials[0]!.executionOutcome?.outputArtifacts?.some(output => output.port === "documentIr"));
      assert.equal(failed.trials[0]!.evaluationOutcome?.metrics.characterCount, null);
      assert.notEqual(failed.trials[0]!.eligibilityOutcome?.status, "Eligible");
      return { experimentId: done.id, manifestFingerprint: done.manifestFingerprint, trialIds: done.trials.map(trial => trial.id),
        workflowRunIds: runs.rows.map(row => row.id), operationCount: operations.rowCount, recoveredOperationRunId: firstOperationId,
        selectionId: selection.id, workflowOutput: selection.workflowOutput, partialExperimentId: failed.id, partialTrial: failed.trials[0] };
    } finally { ended = true; await pool.end(); }
  }, async abort() { await release(); if (!ended) { ended = true; await pool.end(); } } };
}
