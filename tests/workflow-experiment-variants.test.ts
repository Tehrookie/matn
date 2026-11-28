import assert from "node:assert/strict";
import test from "node:test";
import { createExperimentService } from "../src/experiments/service.js";
import { validateExperimentManifest, generateBalancedSchedule } from "../src/experiments/manifest.js";
import { createInMemoryExperimentRepository } from "../src/infrastructure/experiments.js";
import { validateWorkflowDefinition } from "../src/workflows/workflow.js";
import type { ExperimentManifest, WorkflowExperimentVariant } from "../src/experiments/types.js";
import type { WorkflowTrialObservation } from "../src/workflows/service.js";
import { createUuidV7 } from "../src/shared/identity.js";

const snapshot = "11111111-1111-4111-8111-111111111111";
function variant(id = "a"): WorkflowExperimentVariant {
  return { kind: "Workflow", variantId: id, name: id, capability: "ExtractDigitalPdf", workflow: {
    definitionId: snapshot, revision: 1, revisionId: snapshot,
    definition: validateWorkflowDefinition({ name: "Extract then derive", inputs: { pdf: { mediaType: "application/pdf" } },
      steps: [{ id: "extract", capability: "ExtractDigitalPdf", inputs: { inputArtifact: { from: "workflow_input", name: "pdf" } },
        runOverride: { providerRevisionId: "extract-v1", settings: {} } },
      { id: "derive", capability: "DeriveMarkdown", inputs: { inputArtifact: { from: "step_output", stepId: "extract", outputName: "documentIr" } },
        runOverride: { providerRevisionId: "derive-v1", settings: {} } }],
      outputs: { documentIr: { fromStepId: "extract", fromOutputName: "documentIr" }, markdown: { fromStepId: "derive", fromOutputName: "markdown" } },
    }),
    inputBindings: { pdf: "inputArtifact" }, catalogSnapshotIds: { extract: snapshot, derive: snapshot },
    evaluationOutput: "markdown", policies: { priority: "Normal", timeoutMs: 60_000 },
  } };
}
function manifest(variants = [variant(), variant("b")]): ExperimentManifest {
  return { schemaVersion: "experiment-manifest-v1", name: "Pipeline contract", evaluationTarget: "ExtractDigitalPdf",
    catalogSnapshotId: snapshot, seed: 128, repetitionCount: 2,
    inputSet: { revision: "one-pdf-v1", cases: [{ caseId: "one", name: "One PDF", inputArtifactId: "pdf", slices: {}, groundTruth: { text: "hello" } }] },
    variants, evaluationContract: { contractRevision: "text-v1", evaluationMethod: "automated",
      eligibilityGates: [{ gateId: "exec", name: "Executed", predicate: "execution_succeeded" }],
      metrics: [{ metricId: "cer", name: "Text error", unit: "ratio", direction: "lower_is_better", aggregationMethod: "mean" }] },
    selectionPolicy: { policyRevision: "select-v1", rankedObjectives: [{ metricId: "cer", direction: "minimize" }], noImplicitOverallScore: true },
    resourceProtocol: { protocolRevision: "serialized-v1", environment: {}, mode: "warm", concurrencyLimit: 1 },
    budget: { maxTrials: 4 }, reusePolicy: { allowResultCacheReuse: false, exactFingerprintOnly: true } };
}

test("Workflow Variant validates DAG, fixed bindings and evaluability before scheduling; fingerprints all pinned execution inputs", () => {
  const original = manifest();
  const validated = validateExperimentManifest(original);
  const schedule = generateBalancedSchedule(validated.inputSet.cases, validated.variants, 2, 128);
  assert.deepEqual(schedule.map(slot => slot.variantId), [schedule[0]!.variantId, schedule[1]!.variantId, schedule[1]!.variantId, schedule[0]!.variantId]);
  for (const mutate of [
    (v: WorkflowExperimentVariant) => { v.workflow.revisionId = "another-revision"; },
    (v: WorkflowExperimentVariant) => { v.workflow.definition.steps[0]!.runOverride!.providerRevisionId = "another-provider"; },
    (v: WorkflowExperimentVariant) => { v.workflow.catalogSnapshotIds.extract = "22222222-2222-4222-8222-222222222222"; },
    (v: WorkflowExperimentVariant) => { v.workflow.policies.timeoutMs = 20_000; },
    (v: WorkflowExperimentVariant) => { v.workflow.evaluationOutput = "documentIr"; },
  ]) {
    const changed = structuredClone(original); mutate(changed.variants[0] as WorkflowExperimentVariant);
    assert.notEqual(validateExperimentManifest(changed).manifestFingerprint, validated.manifestFingerprint);
  }
  for (const mutate of [
    (v: WorkflowExperimentVariant) => { v.workflow.definition.steps[0]!.inputs.inputArtifact = { from: "step_output", stepId: "derive", outputName: "markdown" }; },
    (v: WorkflowExperimentVariant) => { v.workflow.inputBindings = {}; },
    (v: WorkflowExperimentVariant) => { v.workflow.evaluationOutput = "absent"; },
    (v: WorkflowExperimentVariant) => { v.workflow.definition.steps[0]!.kind = "Experiment"; },
    (v: WorkflowExperimentVariant) => { v.workflow.definition.steps[0]!.runOverride!.settings = { script: "loop" }; },
    (v: WorkflowExperimentVariant) => { v.workflow.definition.steps[0]!.profile = "dynamic"; },
  ]) {
    const invalid = structuredClone(original); mutate(invalid.variants[0] as WorkflowExperimentVariant);
    assert.throws(() => validateExperimentManifest(invalid));
  }
  const comparison = manifest();
  const outer = { name: "Pipeline comparison gate", inputs: { pdf: { mediaType: "application/pdf" } },
    steps: [{ id: "compare", kind: "Experiment", inputs: { inputArtifact: { from: "workflow_input", name: "pdf" } }, experiment: { manifest: comparison } },
      { id: "gate", kind: "ResultSelectionGate", inputs: { experiment: { from: "step_output", stepId: "compare", outputName: "experiment" } },
        resultSelectionGate: { mediaType: "text/markdown; charset=utf-8" } }],
    outputs: { markdown: { fromStepId: "gate", fromOutputName: "selectedArtifact" } } };
  assert.doesNotThrow(() => validateWorkflowDefinition(outer));
  (comparison.variants[0] as WorkflowExperimentVariant).workflow.definition.steps[0]!.kind = "Experiment";
  assert.throws(() => validateWorkflowDefinition(outer), /Capability steps only/);
  const invalid = manifest(); invalid.evaluationContract.metrics[0]!.metricId = "peakMemoryBytes";
  assert.throws(() => validateExperimentManifest(invalid), /not available/);
});

function harness() {
  const repository = createInMemoryExperimentRepository();
  const runs = new Set<string>();
  let interrupt = false;
  let status: WorkflowTrialObservation["status"] = "Succeeded";
  const workflows = {
    getDefinition: async ({ definitionId, revision }: { definitionId: string; revision?: number }) => ({ id: definitionId, revision, revisionId: snapshot, definition: variant().workflow.definition }),
    startExperimentTrial: async ({ workflowRunId }: { workflowRunId: string }) => {
      runs.add(workflowRunId);
      if (interrupt) { interrupt = false; throw new Error("transport lost after Workflow committed"); }
    },
    observeExperimentTrial: async ({ workflowRunId }: { workflowRunId: string }): Promise<WorkflowTrialObservation> => ({
      workflowRunId, status, reason: { code: "workflow_held", message: "Owner held Workflow" },
      ...(["Succeeded", "Failed", "Cancelled"].includes(status) ? { executionOutcome: {
        status: status as "Succeeded" | "Failed" | "Cancelled", workflowRunId, durationMilliseconds: 1,
        partial: status === "Failed", outputArtifacts: [{ port: "markdown", artifactId: `md-${workflowRunId}` }],
      } } : {}),
    }),
    cancel: async () => { status = "Cancelled"; },
  };
  const operation = (id: string) => ({ id, status, result: { extractedText: "hello", markdownArtifactId: `md-${id}` } });
  const executionService = {
    start: async ({ operationRunId }: { operationRunId: string }) => { runs.add(operationRunId); return operation(operationRunId); },
    get: async ({ operationRunId }: { operationRunId: string }) => operation(operationRunId),
  };
  const service = createExperimentService({ repository, workflowService: workflows as any, executionService: executionService as any,
    createId: createUuidV7, clock: () => new Date(), extractTextFromArtifact: async () => "hello" });
  return { service, repository, runs, interrupt: () => { interrupt = true; }, setStatus: (value: typeof status) => { status = value; } };
}

test("Workflow Trial replays committed intent after lost response without duplicate Run or Trial; selection pins output", async () => {
  const h = harness(); const created = await h.service.create({ clientIdentityId: "owner", manifest: manifest() });
  h.interrupt();
  await assert.rejects(h.service.start({ clientIdentityId: "owner", experimentId: created.id }), /transport lost/);
  const interrupted = await h.service.get({ experimentId: created.id });
  assert.equal(interrupted.trials[0]!.workflowRunId, interrupted.trials[0]!.id);
  assert.equal(await h.service.reconcile(), 1);
  const done = await h.service.get({ experimentId: created.id });
  assert.equal(done.status, "Completed"); assert.equal(done.trials.length, 4); assert.equal(h.runs.size, 4);
  assert(done.trials.every(trial => trial.workflowRunId && !trial.operationRunId && trial.evaluationOutcome?.metrics.cer === 0));
  const trial = done.trials[0]!;
  const selection = await h.service.createResultSelection({ experimentId: done.id, clientIdentityId: "owner", authority: { clientIdentityId: "owner" },
    trialId: trial.id, variantId: trial.variantId, artifactId: `md-${trial.workflowRunId}`, workflowOutputName: "markdown", targetPurpose: "review", reason: "Correct output" });
  assert.deepEqual(selection.workflowOutput, { workflowRunId: trial.workflowRunId, outputName: "markdown" });
  await assert.rejects(h.service.createResultSelection({ experimentId: done.id, clientIdentityId: "owner", authority: { clientIdentityId: "owner" },
    trialId: trial.id, variantId: trial.variantId, artifactId: `md-${trial.workflowRunId}`, workflowOutputName: "documentIr", targetPurpose: "review", reason: "Wrong output" }));
});

test("Workflow partial failure remains explicit and ineligible; held Trial parks without score and cancels its Workflow", async () => {
  const h = harness(); h.setStatus("Failed");
  const m = manifest([variant()]); m.repetitionCount = 1;
  const created = await h.service.create({ clientIdentityId: "owner", manifest: m });
  const done = await h.service.start({ clientIdentityId: "owner", experimentId: created.id });
  assert.equal(done.trials[0]!.executionOutcome?.partial, true);
  assert.equal(done.trials[0]!.evaluationOutcome?.metrics.cer, null);
  assert.equal(done.trials[0]!.eligibilityOutcome?.status, "Disqualified");
  h.setStatus("AwaitingApproval");
  const parked = await h.service.create({ clientIdentityId: "owner", manifest: m });
  const approval = await h.service.start({ clientIdentityId: "owner", experimentId: parked.id });
  assert.equal(approval.status, "AwaitingApproval");
  assert.equal(approval.trials[0]!.executionOutcome, undefined);
  h.setStatus("Succeeded");
  const resumed = await h.service.start({ clientIdentityId: "owner", experimentId: parked.id });
  assert.equal(resumed.trials[0]!.workflowRunId, approval.trials[0]!.workflowRunId);
  assert.equal(resumed.trials[0]!.status, "Succeeded");
  h.setStatus("Held");
  const waiting = await h.service.create({ clientIdentityId: "owner", manifest: m });
  const held = await h.service.start({ clientIdentityId: "owner", experimentId: waiting.id });
  assert.equal(held.status, "Held"); assert.equal(held.coverage.executedTrials, 0);
  assert.equal(held.trials[0]!.executionOutcome, undefined);
  assert.equal(held.trials[0]!.waitingReason?.code, "workflow_held");
  const cancelled = await h.service.cancel({ clientIdentityId: "owner", experimentId: waiting.id });
  assert.equal(cancelled.trials[0]!.status, "Cancelled");
});


test("parked Workflow and mixed comparison Trials retain their budget slots across resume", async () => {
  for (const status of ["Held", "AwaitingApproval"] as const) {
    const h = harness(); h.setStatus(status);
    const m = manifest(); m.budget = { maxTrials: 1 };
    const created = await h.service.create({ clientIdentityId: "owner", manifest: m });
    const held = await h.service.start({ clientIdentityId: "owner", experimentId: created.id });
    assert.equal(h.runs.size, 1, "Parking must not release a whole-Workflow Trial budget slot");
    assert.equal(held.trials.filter(trial => trial.status === "Skipped").length, 3);
    const first = held.trials.find(trial => trial.workflowRunId)!;
    h.setStatus("Succeeded");
    const resumed = await h.service.start({ clientIdentityId: "owner", experimentId: created.id });
    assert.equal(h.runs.size, 1);
    assert.equal(resumed.trials.find(trial => trial.id === first.id)!.workflowRunId, first.workflowRunId);
    assert.equal(resumed.trials.filter(trial => trial.status === "Succeeded").length, 1);
    assert.equal(resumed.trials.filter(trial => trial.status === "Skipped").length, 3);
  }
  const h = harness(); h.setStatus("AwaitingApproval");
  const m = manifest(); m.repetitionCount = 1; m.budget = { maxTrials: 1 };
  const firstVariantId = generateBalancedSchedule(m.inputSet.cases, m.variants, 1, m.seed)[0]!.variantId;
  m.variants = m.variants.map(item => item.variantId === firstVariantId
    ? { variantId: item.variantId, name: item.name, capability: item.capability, providerRevisionId: "operation-provider" }
    : item);
  const created = await h.service.create({ clientIdentityId: "owner", manifest: m });
  const parked = await h.service.start({ clientIdentityId: "owner", experimentId: created.id });
  assert.equal(h.runs.size, 1, "A parked Operation cannot evade the budget in a mixed comparison");
  assert.equal(parked.trials.filter(trial => trial.status === "Skipped").length, 1);
  h.setStatus("Succeeded");
  const resumed = await h.service.start({ clientIdentityId: "owner", experimentId: created.id });
  assert.equal(h.runs.size, 1);
  assert.equal(resumed.trials.filter(trial => trial.status === "Succeeded").length, 1);
});
