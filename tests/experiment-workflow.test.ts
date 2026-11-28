import assert from "node:assert/strict";
import test from "node:test";

import {
  validateWorkflowDefinition,
  WorkflowValidationError,
  EXPERIMENT_REFERENCE_MEDIA_TYPE,
  type WorkflowDefinitionPayload,
  type WorkflowExperimentStepConfig,
} from "../src/workflows/workflow.js";
import {
  createWorkflowService,
  WorkflowError,
  type WorkflowDefinitionView,
  type WorkflowRepository,
  type WorkflowRunView,
  type WorkflowStepGenerationRecord,
  type WorkflowStepInstanceStatus,
  type DelegatedExperimentInterface,
} from "../src/workflows/service.js";
import { createUuidV7 } from "../src/shared/identity.js";
import { ExecutionError } from "../src/execution/service.js";
import { ExperimentError } from "../src/experiments/errors.js";
import { ExperimentValidationError } from "../src/experiments/manifest.js";
import type {
  ExperimentOrigin,
  ExperimentView,
  ExperimentStatus,
  ResultSelectionRecord,
} from "../src/experiments/types.js";

const DOCUMENT_IR_MEDIA_TYPE = "application/vnd.ppp.document-ir+json";
const INPUT_PDF_ID = "art-input-1";

function experimentManifest(overrides: {
  name?: string;
  evaluationTarget?: string;
  variants?: WorkflowExperimentStepConfig["manifest"]["variants"];
  cases?: WorkflowExperimentStepConfig["manifest"]["inputSet"]["cases"];
} = {}): WorkflowExperimentStepConfig["manifest"] {
  return {
    schemaVersion: "experiment-manifest-v1",
    name: overrides.name ?? "azure-local-comparison",
    evaluationTarget: overrides.evaluationTarget ?? "ExtractDigitalPdf",
    catalogSnapshotId: "11111111-1111-4111-8111-111111111111",
    seed: 7,
    repetitionCount: 1,
    inputSet: {
      revision: "input-rev-1",
      cases: overrides.cases ?? [{
        caseId: "case-invoice",
        name: "Invoice",
        inputArtifactId: "replaced-at-delegation",
        slices: { documentType: "invoice" },
      }],
    },
    variants: overrides.variants ?? [
      { variantId: "variant-local", name: "Local digital PDF", capability: "ExtractDigitalPdf", providerRevisionId: "prov-local-v1", role: "Baseline" },
      { variantId: "variant-azure", name: "Azure Read", capability: "ExtractDigitalPdf", providerRevisionId: "prov-azure-v1", role: "Challenger" },
    ],
    evaluationContract: {
      contractRevision: "eval-rev-1",
      evaluationMethod: "automated",
      eligibilityGates: [{ gateId: "gate-ok", name: "Execution succeeded", predicate: "execution_succeeded" }],
      metrics: [{ metricId: "durationMilliseconds", name: "Latency", unit: "ms", direction: "lower_is_better", aggregationMethod: "median" }],
    },
    selectionPolicy: {
      policyRevision: "policy-rev-1",
      noImplicitOverallScore: true,
      rankedObjectives: [{ metricId: "durationMilliseconds", direction: "minimize" }],
    },
    resourceProtocol: { protocolRevision: "proto-rev-1", environment: {}, mode: "warm", concurrencyLimit: 1 },
    budget: { maxWallMilliseconds: 60_000 },
    reusePolicy: { allowResultCacheReuse: false, exactFingerprintOnly: true },
  };
}

function comparisonDefinition(overrides: {
  manifest?: WorkflowExperimentStepConfig["manifest"];
  gateMediaType?: string;
  bindGateTo?: string;
  outputs?: Record<string, { fromStepId: string; fromOutputName: string; mediaType?: string }>;
} = {}): WorkflowDefinitionPayload {
  return {
    name: "azure-local-comparison-workflow",
    inputs: { sourcePdf: { mediaType: "application/pdf" } },
    steps: [
      {
        id: "compare",
        kind: "Experiment",
        inputs: { inputArtifact: { from: "workflow_input", name: "sourcePdf" } },
        experiment: { manifest: overrides.manifest ?? experimentManifest() },
      },
      {
        id: "gate",
        kind: "ResultSelectionGate",
        inputs: {
          experiment: {
            from: "step_output",
            stepId: overrides.bindGateTo ?? "compare",
            outputName: "experiment",
          },
        },
        resultSelectionGate: { mediaType: overrides.gateMediaType ?? DOCUMENT_IR_MEDIA_TYPE },
      },
      {
        id: "derive",
        capability: "DeriveMarkdown",
        inputs: { inputArtifact: { from: "step_output", stepId: "gate", outputName: "selectedArtifact" } },
      },
    ],
    outputs: overrides.outputs ?? {
      markdown: { fromStepId: "derive", fromOutputName: "markdown" },
    },
  };
}

interface GenerationRow {
  runId: string;
  stepId: string;
  id: string;
  stepInstanceId: string;
  generation: number;
  status: WorkflowStepInstanceStatus;
  inputs: Record<string, string>;
  outputs: Record<string, string> | null;
  operationRunId: string | null;
  experimentId: string | null;
  experimentCreated: boolean;
  selectionId: string | null;
  statusReason?: { kind: string; code: string; message: string };
}

/**
 * An in-memory stand-in for the PostgreSQL `workflows` schema. It reproduces the
 * append-only generation history, the `Stale` invalidation, and the read model that
 * the Platform Interface and the review UI depend on.
 */
function createInMemoryWorkflowRepository() {
  const definitions = new Map<string, WorkflowDefinitionView>();
  const runs = new Map<string, WorkflowRunView>();
  const instances = new Map<string, Map<string, { id: string; stepId: string; stepIndex: number; definitionStepId: string; memberPosition?: number }>>();
  const generations: GenerationRow[] = [];

  const key = (runId: string, stepId: string) => `${runId}:${stepId}`;
  const rowsOf = (runId: string, stepId: string) =>
    generations.filter((row) => row.runId === runId && row.stepId === stepId);
  const latestOf = (runId: string, stepId: string) =>
    rowsOf(runId, stepId).reduce<GenerationRow | undefined>(
      (latest, row) => (latest === undefined || row.generation > latest.generation ? row : latest),
      undefined,
    );
  const mutate = (stepGenerationId: string, change: (row: GenerationRow) => void) => {
    const row = generations.find((candidate) => candidate.id === stepGenerationId);
    if (row) change(row);
  };

  async function readRun(runId: string, clientIdentityId?: string): Promise<WorkflowRunView | null> {
    const run = runs.get(runId);
    if (!run) return null;
    if (clientIdentityId && run.originContext.clientIdentityId !== clientIdentityId) return null;
    const runInstances = instances.get(runId)!;
    const stepInstances = Array.from(runInstances.values())
      .map((instance) => {
        const latest = latestOf(runId, instance.stepId);
        return {
          stepId: instance.stepId,
          stepIndex: instance.stepIndex,
          definitionStepId: instance.definitionStepId,
          ...(instance.memberPosition !== undefined ? { memberPosition: instance.memberPosition } : {}),
          generation: latest?.generation ?? 1,
          status: latest?.status ?? ("Pending" as WorkflowStepInstanceStatus),
          ...(latest?.operationRunId ? { operationRunId: latest.operationRunId } : {}),
          ...(latest?.experimentId ? { experimentId: latest.experimentId } : {}),
          ...(latest?.selectionId ? { selectionId: latest.selectionId } : {}),
          boundInputs: latest?.inputs ?? {},
          ...(latest?.outputs ? { outputs: latest.outputs } : {}),
          ...(latest?.statusReason ? { statusReason: latest.statusReason } : {}),
        };
      })
      .sort((a, b) => a.stepIndex - b.stepIndex || a.stepId.localeCompare(b.stepId));
    return { ...run, stepInstances };
  }

  const repository: WorkflowRepository = {
    async publishDefinition(input) {
      const existing = definitions.get(input.id);
      const view: WorkflowDefinitionView = {
        schemaVersion: "workflow-definition-v1",
        id: input.id,
        revision: existing ? existing.revision + 1 : 1,
        revisionId: input.revisionId,
        displayName: input.displayName,
        state: "Active",
        definition: input.definition,
        createdAt: input.now.toISOString(),
      };
      definitions.set(input.id, view);
      return view;
    },
    async getDefinition(id) { return definitions.get(id) ?? null; },
    async getDefinitionByRevisionId(revisionId) {
      for (const definition of definitions.values()) if (definition.revisionId === revisionId) return definition;
      return null;
    },
    async createWorkflowRun(input) {
      const definition = (await this.getDefinitionByRevisionId(input.definitionRevisionId))!;
      runs.set(input.workflowRunId, {
        schemaVersion: "workflow-run-v1",
        id: input.workflowRunId,
        workflowDefinitionId: definition.id,
        workflowDefinitionRevision: definition.revision,
        workflowDefinitionRevisionId: definition.revisionId,
        status: "Pending",
        inputs: input.inputs,
        originContext: input.originContext,
        policies: input.policies,
        stepInstances: [],
        createdAt: input.now.toISOString(),
        updatedAt: input.now.toISOString(),
      });
      const runInstances = new Map<string, { id: string; stepId: string; stepIndex: number; definitionStepId: string; memberPosition?: number }>();
      for (const instance of input.stepInstances) {
        runInstances.set(instance.stepId, {
          id: instance.id,
          stepId: instance.stepId,
          stepIndex: instance.stepIndex,
          definitionStepId: instance.definitionStepId ?? instance.stepId,
          ...(instance.memberPosition !== undefined ? { memberPosition: instance.memberPosition } : {}),
        });
      }
      instances.set(input.workflowRunId, runInstances);
      generations.push({
        runId: input.workflowRunId,
        stepId: input.stepInstances[0]!.stepId,
        id: input.firstStepGeneration.id,
        stepInstanceId: input.firstStepGeneration.stepInstanceId,
        generation: 1,
        status: "Pending",
        inputs: input.firstStepGeneration.inputs,
        outputs: null,
        operationRunId: null,
        experimentId: null,
        experimentCreated: false,
        selectionId: null,
      });
      return (await readRun(input.workflowRunId))!;
    },
    async getWorkflowRun(runId, clientIdentityId) { return readRun(runId, clientIdentityId); },
    async assignStepOperationRun(input) {
      mutate(input.stepGenerationId, (row) => {
        row.operationRunId = input.operationRunId;
        row.status = "Running";
      });
    },
    async completeStepGeneration(input) {
      mutate(input.stepGenerationId, (row) => {
        row.status = "Succeeded";
        row.outputs = input.outputs;
      });
    },
    async failStepGeneration(input) {
      mutate(input.stepGenerationId, (row) => {
        row.status = "Failed";
        row.statusReason = input.statusReason;
      });
    },
    async cancelStepGeneration(input) {
      mutate(input.stepGenerationId, (row) => {
        row.status = "Cancelled";
        row.statusReason = input.statusReason;
      });
    },
    async createNextStepGeneration(input) {
      const entry = Array.from(instances.entries()).find(([, value]) =>
        Array.from(value.values()).some((instance) => instance.id === input.stepInstanceId));
      if (!entry) throw new Error(`step instance not found: ${input.stepInstanceId}`);
      const [runId, runInstances] = entry;
      const stepId = Array.from(runInstances.values()).find((instance) => instance.id === input.stepInstanceId)!.stepId;
      if (rowsOf(runId, stepId).some((row) => row.generation === input.generation)) return;
      generations.push({
        runId,
        stepId,
        id: input.id,
        stepInstanceId: input.stepInstanceId,
        generation: input.generation,
        status: input.status ?? "Pending",
        inputs: input.inputs,
        outputs: input.outputs ?? null,
        operationRunId: null,
        experimentId: input.experimentId ?? null,
        experimentCreated: input.experimentCreated ?? false,
        selectionId: input.selectionId ?? null,
        ...(input.statusReason ? { statusReason: input.statusReason } : {}),
      });
    },
    async updateStepGeneration(input) {
      mutate(input.stepGenerationId, (row) => {
        if (input.status !== undefined) row.status = input.status;
        if (input.outputs !== undefined) row.outputs = input.outputs;
        if (input.statusReason !== undefined) row.statusReason = input.statusReason;
        if (input.experimentId !== undefined) row.experimentId = input.experimentId;
        if (input.experimentCreated !== undefined) row.experimentCreated = input.experimentCreated;
      });
    },
    async findStepGenerationId(runId, stepId, generation) {
      return rowsOf(runId, stepId).find((row) => row.generation === generation)?.id ?? null;
    },
    async getStepGeneration(runId, stepId, generation): Promise<WorkflowStepGenerationRecord | null> {
      const row = rowsOf(runId, stepId).find((candidate) => candidate.generation === generation);
      return row
        ? {
          id: row.id,
          stepId,
          generation: row.generation,
          status: row.status,
          inputs: row.inputs,
          outputs: row.outputs,
          operationRunId: row.operationRunId,
          experimentId: row.experimentId,
          experimentCreated: row.experimentCreated,
          selectionId: row.selectionId,
        }
        : null;
    },
    async findStepInstanceId(runId, stepId) {
      return instances.get(runId)!.get(stepId)!.id;
    },
    async updateWorkflowRunStatus(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      run.status = input.status;
      if (input.currentStepId) run.currentStepId = input.currentStepId;
      if (input.statusReason) run.statusReason = input.statusReason;
      if (input.error) run.error = input.error;
      run.updatedAt = input.now.toISOString();
    },
    async completeWorkflowRun(input) {
      const run = runs.get(input.workflowRunId)!;
      run.status = "Succeeded";
      run.outputManifest = {
        schemaVersion: "workflow-output-manifest-v1",
        id: input.manifestId,
        workflowRunId: input.workflowRunId,
        outputs: input.outputs,
        createdAt: input.now.toISOString(),
      };
    },
    async listActiveWorkflowRuns() {
      return Array.from(runs.values())
        .filter((run) => ["Pending", "Running", "Held"].includes(run.status))
        .map((run) => run.id);
    },
    async listStaleOperationRunIds(runId) {
      return generations.filter((row) => row.runId === runId && row.status === "Stale" && row.operationRunId)
        .map((row) => row.operationRunId!);
    },
    async createMemberStepInstances() { /* not exercised by these step kinds */ },
    async markDownstreamGenerationsStale(input) {
      for (const row of generations) {
        if (input.stepIds.includes(row.stepId) && row.status !== "Stale") row.status = "Stale";
      }
    },
    async requestHold() { /* not exercised by these step kinds */ },
    async clearHold() { /* not exercised by these step kinds */ },
    async clearOutputManifest(input) {
      const run = runs.get(input.workflowRunId);
      if (run) delete run.outputManifest;
    },
    async getStepGenerations(runId, stepId) {
      return rowsOf(runId, stepId)
        .slice()
        .sort((a, b) => b.generation - a.generation)
        .map((row) => ({
          id: row.id,
          generation: row.generation,
          status: row.status,
          inputs: row.inputs,
          outputs: row.outputs,
          operationRunId: row.operationRunId,
          ...(row.statusReason ? { statusReason: row.statusReason } : {}),
          experimentId: row.experimentId,
          selectionId: row.selectionId,
        }));
    },
  };

  return { repository, generations, readRun };
}

function fakeExperiments() {
  const states = new Map<string, { status: ExperimentStatus; manifest: unknown; origin?: ExperimentOrigin }>();
  const selections = new Map<string, ResultSelectionRecord>();
  const createCalls: Array<{ id?: string; clientIdentityId: string; manifest: unknown; origin?: ExperimentOrigin }> = [];

  const service: DelegatedExperimentInterface & {
    createCalls: typeof createCalls;
    setStatus: (experimentId: string, status: ExperimentStatus) => void;
    addSelection: (selection: ResultSelectionRecord) => void;
    removeSelection: (selectionId: string) => void;
    isArtifactAvailable: (artifactId: string) => boolean;
  } = {
    createCalls,
    async create(input) {
      createCalls.push(input);
      if (input.id && states.has(input.id)) return makeView(input.id);
      const experimentId = input.id ?? createUuidV7();
      states.set(experimentId, {
        status: "Planned",
        manifest: input.manifest,
        ...(input.origin ? { origin: input.origin } : {}),
      });
      return makeView(experimentId);
    },
    async get({ experimentId }) { return makeView(experimentId); },
    async getResultSelection({ selectionId }) {
      const selection = selections.get(selectionId);
      if (!selection) throw new ExperimentError("result_selection_not_found", "Result Selection was not found.");
      return selection;
    },
    setStatus(experimentId, status) { states.get(experimentId)!.status = status; },
    addSelection(selection) { selections.set(selection.id, selection); },
    removeSelection(selectionId) { selections.delete(selectionId); },
    isArtifactAvailable: () => true,
  };

  function makeView(experimentId: string): ExperimentView {
    const state = states.get(experimentId)!;
    return {
      schemaVersion: "experiment-v1",
      id: experimentId,
      name: "delegated",
      status: state.status,
      manifest: state.manifest,
      manifestFingerprint: "fingerprint",
      coverage: {
        totalPlannedTrials: 2, executedTrials: 0, succeededTrials: 0, failedTrials: 0,
        coveragePercentage: 0, byVariant: {}, byCase: {}, bySlice: {},
      },
      sliceSummaries: [],
      paretoFront: [],
      trials: [],
      selections: [],
      createdAt: "2026-09-28T00:00:00.000Z",
    } as unknown as ExperimentView;
  }

  return service;
}

function makeSelection(input: {
  id: string;
  experimentId: string;
  artifactId: string;
  variantId?: string;
  createdAt?: string;
}): ResultSelectionRecord {
  return {
    id: input.id,
    experimentId: input.experimentId,
    trialId: "trial-1",
    variantId: input.variantId ?? "variant-azure",
    caseId: "case-invoice",
    artifactId: input.artifactId,
    targetPurpose: "default-extraction",
    selectedBy: "owner-1",
    authority: { clientIdentityId: "owner-1" },
    reason: "Better structure fidelity on the invoice corpus.",
    createdAt: input.createdAt ?? "2026-09-28T01:00:00.000Z",
  };
}

function makeHarness(overrides: { artifacts?: Set<string>; queuedArtifacts?: Set<string> } = {}) {
  const availableArtifacts = overrides.artifacts ?? new Set([INPUT_PDF_ID, "art-selected-1", "art-selected-2"]);
  // Artifacts listed here leave the downstream consumer in flight, which is the
  // realistic state in which the Owner reviews results and applies a new selection.
  const queuedArtifacts = overrides.queuedArtifacts ?? new Set<string>();
  const store = createInMemoryWorkflowRepository();
  const experiments = fakeExperiments();
  // Only Capability steps may reach Execution. The derived Markdown name records the
  // exact Artifact the gate released, which proves what a re-executed consumer used.
  const executionCalls: Array<{ capability: string; artifactId: string }> = [];
  const cancelledOperationRuns: string[] = [];
  const runningOperations = new Map<string, unknown>();

  const operationView = (operationRunId: string, artifactId: string) =>
    queuedArtifacts.has(artifactId)
      ? { id: operationRunId, status: "Queued", outputManifest: { outputs: {} } }
      : {
        id: operationRunId,
        status: "Succeeded",
        outputManifest: { outputs: { markdown: [`art-derived-from-${artifactId}`] } },
      };

  const service = createWorkflowService({
    repository: store.repository,
    executionService: {
      start: async (input: { operationRunId: string; capability: string; artifactId: string }) => {
        executionCalls.push({ capability: input.capability, artifactId: input.artifactId });
        runningOperations.set(input.operationRunId, operationView(input.operationRunId, input.artifactId));
        return runningOperations.get(input.operationRunId);
      },
      get: async (input: { operationRunId: string }) => {
        if (!runningOperations.has(input.operationRunId)) {
          throw new ExecutionError("operation_run_not_found");
        }
        return runningOperations.get(input.operationRunId);
      },
      cancel: async (input: { operationRunId: string }) => {
        cancelledOperationRuns.push(input.operationRunId);
        return {};
      },
    } as never,
    artifactService: {
      getAvailable: async (artifactId: string) =>
        availableArtifacts.has(artifactId)
          ? {
            id: artifactId,
            mediaType: artifactId === INPUT_PDF_ID ? "application/pdf" : DOCUMENT_IR_MEDIA_TYPE,
            disposition: "Available",
          }
          : null,
      getBundleMembers: async () => [],
      createBundle: async () => { throw new Error("unused"); },
    } as never,
    experimentService: experiments,
    profileRevisionIsActive: async () => true,
    clock: () => new Date("2026-09-28T00:00:00.000Z"),
    createId: () => createUuidV7(),
  });

  return { service, store, experiments, executionCalls, cancelledOperationRuns, availableArtifacts };
}

async function startComparisonWorkflow(
  harness: ReturnType<typeof makeHarness>,
  workflowRunId = createUuidV7(),
) {
  const published = await harness.service.publishDefinition({
    commandId: "cmd-publish",
    correlationId: "corr-1",
    definition: comparisonDefinition(),
  });
  const started = await harness.service.start({
    workflowRunId,
    commandId: "cmd-start",
    correlationId: "corr-1",
    causationId: "cause-1",
    clientIdentityId: "owner-1",
    workflowDefinitionId: published.workflowDefinition.id,
    inputs: { sourcePdf: INPUT_PDF_ID },
  });
  return { workflowRunId, published, started };
}

test("an Experiment Step definition pins a manifest and a Result Selection Gate consumes its Experiment reference", () => {
  const validated = validateWorkflowDefinition(comparisonDefinition());
  assert.deepEqual(validated.steps.map((step) => step.id), ["compare", "gate", "derive"]);
  assert.equal(validated.steps[0]!.kind, "Experiment");
  assert.equal(validated.steps[0]!.capability, undefined);
  assert.equal(validated.steps[1]!.kind, "ResultSelectionGate");
  assert.equal(validated.steps[2]!.kind, "Capability");
  assert.equal(validated.steps[2]!.capability, "DeriveMarkdown");
});

test("a Result Selection Gate declared after its consumer is not hoisted in front of it", () => {
  // The declared order is the execution order. A second gate that depends only on the
  // comparison is topologically ready as soon as the gate is, so a FIFO topological
  // sort would pull it ahead of the consumer of the first gate and the Run would wait
  // at a gate whose output nothing needs yet, never starting its consumer.
  const base = comparisonDefinition();
  const validated = validateWorkflowDefinition({
    ...base,
    steps: [
      ...base.steps.slice(0, 2),
      base.steps[2]!,
      {
        id: "publish-gate",
        kind: "ResultSelectionGate",
        inputs: { experiment: { from: "step_output", stepId: "compare", outputName: "experiment" } },
        resultSelectionGate: { mediaType: DOCUMENT_IR_MEDIA_TYPE },
      },
    ],
  });
  assert.deepEqual(validated.steps.map((step) => step.id),
    ["compare", "gate", "derive", "publish-gate"],
    "an order that already satisfies the graph is left untouched");
});

test("a step is still moved when a dependency forces it", () => {
  const base = comparisonDefinition();
  // Declared backwards: `derive` consumes `gate`, so the sort must move it after it.
  const reordered = validateWorkflowDefinition({
    ...base,
    steps: [base.steps[2]!, base.steps[0]!, base.steps[1]!],
  });
  assert.deepEqual(reordered.steps.map((step) => step.id), ["compare", "gate", "derive"],
    "a violated dependency still forces the step to move");
});

test("an Experiment Step definition rejects a comparison it cannot make or a gate it cannot satisfy", () => {
  assert.throws(
    () => validateWorkflowDefinition(comparisonDefinition({
      manifest: experimentManifest({ variants: experimentManifest().variants.slice(0, 1) }),
    })),
    (error: unknown) => error instanceof WorkflowValidationError && error.code === "invalid_experiment_manifest",
    "a single Variant is not a comparison",
  );
  assert.throws(
    () => validateWorkflowDefinition(comparisonDefinition({
      manifest: experimentManifest({
        cases: [
          { caseId: "a", name: "A", inputArtifactId: "x", slices: {} },
          { caseId: "b", name: "B", inputArtifactId: "y", slices: {} },
        ],
      }),
    })),
    (error: unknown) => error instanceof WorkflowValidationError && error.code === "invalid_experiment_manifest",
    "the Workflow binds exactly one input Artifact",
  );
  assert.throws(
    () => validateWorkflowDefinition({
      ...comparisonDefinition(),
      inputs: {
        sourcePdf: { mediaType: "application/pdf" },
        sourceExperiment: { mediaType: EXPERIMENT_REFERENCE_MEDIA_TYPE },
      },
      steps: [
        { id: "compare", kind: "Experiment",
          inputs: { inputArtifact: { from: "workflow_input", name: "sourcePdf" } },
          experiment: { manifest: experimentManifest() } },
        { id: "gate", kind: "ResultSelectionGate",
          inputs: { experiment: { from: "workflow_input", name: "sourceExperiment" } },
          resultSelectionGate: { mediaType: DOCUMENT_IR_MEDIA_TYPE } },
        { id: "derive", capability: "DeriveMarkdown",
          inputs: { inputArtifact: { from: "step_output", stepId: "gate", outputName: "selectedArtifact" } } },
      ],
    }),
    (error: unknown) => error instanceof WorkflowValidationError && error.code === "invalid_result_selection_gate",
    "a gate may only consume an Experiment Step",
  );
  assert.throws(
    () => validateWorkflowDefinition({
      name: "gate-with-wrong-media-type",
      inputs: { sourcePdf: { mediaType: "application/pdf" } },
      steps: [
        { id: "compare", kind: "Experiment",
          inputs: { inputArtifact: { from: "workflow_input", name: "sourcePdf" } },
          experiment: { manifest: experimentManifest() } },
        { id: "gate", kind: "ResultSelectionGate",
          inputs: { experiment: { from: "step_output", stepId: "compare", outputName: "experiment" } },
          resultSelectionGate: { mediaType: "application/pdf" } },
      ],
      outputs: { released: { fromStepId: "gate", fromOutputName: "selectedArtifact" } },
    }),
    (error: unknown) => error instanceof WorkflowValidationError && error.code === "invalid_result_selection_gate",
    "the gate may only release a declared output of the Evaluation Target",
  );
  assert.throws(
    () => validateWorkflowDefinition(comparisonDefinition({
      outputs: { experiment: { fromStepId: "compare", fromOutputName: "experiment" } },
    })),
    (error: unknown) => error instanceof WorkflowValidationError && error.code === "unachievable_workflow_output",
    "an Experiment identity is not a publishable Artifact",
  );
  assert.throws(
    () => validateWorkflowDefinition({
      ...comparisonDefinition(),
      steps: [
        { id: "compare", kind: "Experiment", capability: "ExtractDigitalPdf", inputs: {
          inputArtifact: { from: "workflow_input", name: "sourcePdf" },
        }, experiment: { manifest: experimentManifest() } },
        { id: "gate", kind: "ResultSelectionGate", inputs: {
          experiment: { from: "step_output", stepId: "compare", outputName: "experiment" },
        }, resultSelectionGate: { mediaType: DOCUMENT_IR_MEDIA_TYPE } },
        { id: "derive", capability: "DeriveMarkdown",
          inputs: { inputArtifact: { from: "step_output", stepId: "gate", outputName: "selectedArtifact" } } },
      ],
    }),
    (error: unknown) => error instanceof WorkflowValidationError && error.code === "unsupported_step_kind",
    "an Experiment Step may not declare a Capability",
  );
});

test("an Experiment Step delegates the comparison and owns no Trial or Operation Run", async () => {
  const harness = makeHarness();
  const { workflowRunId } = await startComparisonWorkflow(harness);

  const step = (await harness.service.get({ workflowRunId, clientIdentityId: "owner-1" }))
    .stepInstances.find((instance) => instance.stepId === "compare")!;

  assert.equal(harness.experiments.createCalls.length, 1);
  const createCall = harness.experiments.createCalls[0]!;
  assert.equal(createCall.origin?.kind, "WorkflowStep");
  assert.deepEqual(
    createCall.origin?.kind === "WorkflowStep"
      ? { workflowRunId, stepId: "compare" }
      : null,
    { workflowRunId, stepId: "compare" },
  );
  const manifest = createCall.manifest as { inputSet: { cases: Array<{ inputArtifactId: string }> } };
  assert.equal(
    manifest.inputSet.cases[0]!.inputArtifactId,
    INPUT_PDF_ID,
    "the delegated comparison runs against the Artifact bound to the step input",
  );

  assert.equal(step.experimentId, createCall.id);
  assert.equal(step.operationRunId, undefined, "an Experiment Step owns no Operation Run");
  assert.deepEqual(harness.executionCalls, [], "delegating a comparison starts no execution");
  assert.equal(step.status, "Running");
  assert.equal(step.statusReason?.code, "delegated_experiment_running");
});

test("a delegated Experiment waiting on a matching Disclosure Approval is an approval wait, not a failure", async () => {
  const harness = makeHarness();
  const { workflowRunId } = await startComparisonWorkflow(harness);
  const experimentId = harness.experiments.createCalls[0]!.id!;

  harness.experiments.setStatus(experimentId, "AwaitingApproval");
  const run = await harness.service.get({ workflowRunId, clientIdentityId: "owner-1" });
  const step = run.stepInstances.find((instance) => instance.stepId === "compare")!;

  assert.equal(step.status, "AwaitingApproval");
  assert.equal(step.statusReason?.kind, "Approval");
  assert.equal(step.statusReason?.code, "disclosure_approval_pending");
  assert.equal(run.status, "Running");
  assert.equal(run.statusReason?.code, "disclosure_approval_pending");
  assert.equal(run.outputManifest, undefined);

  harness.experiments.setStatus(experimentId, "Completed");
  const completed = await harness.service.get({ workflowRunId, clientIdentityId: "owner-1" });
  assert.equal(
    completed.stepInstances.find((instance) => instance.stepId === "compare")?.status,
    "Succeeded",
  );
  assert.equal(
    completed.stepInstances.find((instance) => instance.stepId === "compare")?.outputs?.experiment,
    experimentId,
  );
});

test("a Result Selection Gate waits for an explicit selection and never follows a newer one implicitly", async () => {
  const harness = makeHarness();
  const { workflowRunId } = await startComparisonWorkflow(harness);
  const experimentId = harness.experiments.createCalls[0]!.id!;
  harness.experiments.setStatus(experimentId, "Completed");

  const waiting = await harness.service.get({ workflowRunId, clientIdentityId: "owner-1" });
  const gate = waiting.stepInstances.find((instance) => instance.stepId === "gate")!;
  assert.equal(gate.status, "AwaitingSelection");
  assert.equal(gate.statusReason?.kind, "Selection");
  assert.equal(gate.statusReason?.code, "result_selection_required");
  assert.equal(gate.selectionId, undefined);
  assert.equal(gate.outputs, undefined);
  assert.equal(gate.experimentId, experimentId,
    "a waiting gate records the Experiment it is bound to, so only its selections apply");
  assert.equal(gate.statusReason?.message.includes(experimentId), true);
  assert.equal(waiting.status, "Running");
  assert.equal(
    waiting.stepInstances.find((instance) => instance.stepId === "derive")?.status,
    "Pending",
    "the consumer does not run before a selection is applied",
  );

  harness.experiments.addSelection(makeSelection({ id: "selection-1", experimentId, artifactId: "art-selected-1" }));
  harness.experiments.addSelection(makeSelection({
    id: "selection-2", experimentId, artifactId: "art-selected-2", createdAt: "2026-09-28T02:00:00.000Z",
  }));

  const applied = await harness.service.applyResultSelection({
    workflowRunId,
    commandId: "cmd-apply-1",
    correlationId: "corr-1",
    clientIdentityId: "owner-1",
    stepId: "gate",
    selectionId: "selection-1",
    reason: "Local extraction is sufficient for the comparison scope.",
  });

  assert.equal(applied.appliedSelection.selectionId, "selection-1");
  assert.equal(applied.appliedSelection.generation, 2);
  const appliedGate = applied.stepInstances.find((instance) => instance.stepId === "gate")!;
  assert.equal(appliedGate.status, "Succeeded");
  assert.equal(appliedGate.selectionId, "selection-1");
  assert.equal(appliedGate.outputs?.selectedArtifact, "art-selected-1");
  assert.equal(appliedGate.operationRunId, undefined, "a gate never runs an Operation Run");
  assert.equal(applied.status, "Succeeded");
  assert.equal(
    applied.outputManifest?.outputs.markdown,
    "art-derived-from-art-selected-1",
    "the consumer runs on the released Artifact",
  );
  assert.deepEqual(harness.executionCalls, [
    { capability: "DeriveMarkdown", artifactId: "art-selected-1" },
  ]);

  // A newer selection exists in the Experiment, but the pinned generation keeps
  // releasing the Artifact the Owner applied.
  const reread = await harness.service.get({ workflowRunId, clientIdentityId: "owner-1" });
  const rereadGate = reread.stepInstances.find((instance) => instance.stepId === "gate")!;
  assert.equal(rereadGate.selectionId, "selection-1");
  assert.equal(rereadGate.outputs?.selectedArtifact, "art-selected-1");
  assert.equal(reread.outputManifest?.outputs.markdown, "art-derived-from-art-selected-1");
});

test("Apply New Selection creates a new gate generation and marks the previous consumer Stale", async () => {
  // The downstream consumer stays in flight, which is when the Owner reviews results
  // and applies a different decision before the run can reach a terminal state.
  const harness = makeHarness({ queuedArtifacts: new Set(["art-selected-1", "art-selected-2"]) });
  const { workflowRunId } = await startComparisonWorkflow(harness);
  const experimentId = harness.experiments.createCalls[0]!.id!;
  harness.experiments.setStatus(experimentId, "Completed");
  harness.experiments.addSelection(makeSelection({ id: "selection-1", experimentId, artifactId: "art-selected-1" }));
  harness.experiments.addSelection(makeSelection({
    id: "selection-2", experimentId, artifactId: "art-selected-2", createdAt: "2026-09-28T02:00:00.000Z",
  }));

  const first = await harness.service.applyResultSelection({
    workflowRunId, commandId: "cmd-apply-1", correlationId: "corr-1", clientIdentityId: "owner-1",
    stepId: "gate", selectionId: "selection-1", reason: "First decision.",
  });
  assert.equal(first.appliedSelection.generation, 1);
  assert.equal(first.outputManifest, undefined);

  // The consumer of the first released Artifact is still running under generation 1.
  const derivedFirst = first.stepInstances.find((instance) => instance.stepId === "derive")!;
  assert.equal(derivedFirst.status, "Running");
  assert.equal(derivedFirst.generation, 1);
  assert.equal(derivedFirst.boundInputs.inputArtifact, "art-selected-1");

  const second = await harness.service.applyResultSelection({
    workflowRunId, commandId: "cmd-apply-2", correlationId: "corr-1", clientIdentityId: "owner-1",
    stepId: "gate", selectionId: "selection-2", reason: "Azure layout output is the better fit.",
  });

  assert.equal(second.appliedSelection.selectionId, "selection-2");
  assert.equal(second.appliedSelection.generation, 2);
  const gateAfter = second.stepInstances.find((instance) => instance.stepId === "gate")!;
  assert.equal(gateAfter.generation, 2);
  assert.equal(gateAfter.selectionId, "selection-2");
  assert.equal(gateAfter.outputs?.selectedArtifact, "art-selected-2");

  const derivedAfter = second.stepInstances.find((instance) => instance.stepId === "derive")!;
  assert.equal(derivedAfter.status, "Running", "the previous consumer of the gate is re-executed");
  assert.equal(derivedAfter.generation, 2, "under a new generation, not by rewriting history");
  assert.equal(derivedAfter.boundInputs.inputArtifact, "art-selected-2");
  assert.equal(
    harness.cancelledOperationRuns.length,
    1,
    "the in-flight consumer is asked to stop after its generation becomes Stale",
  );
  assert.deepEqual(harness.executionCalls, [
    { capability: "DeriveMarkdown", artifactId: "art-selected-1" },
    { capability: "DeriveMarkdown", artifactId: "art-selected-2" },
  ], "the previous consumer of the gate re-executes on the newly released Artifact");

  // The previous consumer generation is marked Stale and kept in history, rather than
  // being rewritten or dropped.
  const consumerHistory = await harness.store.repository.getStepGenerations(workflowRunId, "derive");
  assert.deepEqual(consumerHistory.map((row) => row.generation), [2, 1]);
  assert.equal(consumerHistory[0]!.status, "Running");
  assert.equal(consumerHistory[1]!.status, "Stale", "the previous consumer is marked Stale");
  assert.equal(consumerHistory[1]!.inputs.inputArtifact, "art-selected-1",
    "the Stale generation keeps the Artifact it had consumed");
  assert(consumerHistory[1]!.operationRunId, "the Stale generation keeps its Operation Run");
  assert.notEqual(consumerHistory[0]!.operationRunId, consumerHistory[1]!.operationRunId,
    "history is appended, not rewritten: the new generation runs a new Operation Run");
  harness.cancelledOperationRuns.length = 0;
  await harness.service.get({ workflowRunId, clientIdentityId: "owner-1" });
  assert.deepEqual(harness.cancelledOperationRuns, [consumerHistory[1]!.operationRunId],
    "reconciliation retries cancellation of a stale Operation Run after an interrupted apply");

  const gateHistory = await harness.store.repository.getStepGenerations(workflowRunId, "gate");
  assert.deepEqual(gateHistory.map((row) => row.selectionId), ["selection-2", "selection-1"]);
  assert.equal(gateHistory[1]!.status, "Succeeded");
  assert.equal(gateHistory[1]!.outputs?.selectedArtifact, "art-selected-1");
  assert.equal(gateHistory[0]!.outputs?.selectedArtifact, "art-selected-2");
  assert.deepEqual(
    gateHistory.map((row) => row.experimentId),
    [experimentId, experimentId],
    "every gate generation records the Experiment it is bound to",
  );
});

test("a terminal Workflow Run is not reopened by a new Result Selection", async () => {
  const harness = makeHarness();
  const { workflowRunId } = await startComparisonWorkflow(harness);
  const experimentId = harness.experiments.createCalls[0]!.id!;
  harness.experiments.setStatus(experimentId, "Completed");
  harness.experiments.addSelection(makeSelection({ id: "selection-1", experimentId, artifactId: "art-selected-1" }));
  harness.experiments.addSelection(makeSelection({
    id: "selection-2", experimentId, artifactId: "art-selected-2", createdAt: "2026-09-28T02:00:00.000Z",
  }));

  const first = await harness.service.applyResultSelection({
    workflowRunId, commandId: "cmd-apply-1", correlationId: "corr-1", clientIdentityId: "owner-1",
    stepId: "gate", selectionId: "selection-1", reason: "First decision.",
  });
  assert.equal(first.status, "Succeeded");
  assert.equal(first.outputManifest?.outputs.markdown, "art-derived-from-art-selected-1");

  // A completed run keeps its history. Continuing under another selection requires a
  // derived Workflow Run rather than rewriting a terminal one.
  await assert.rejects(
    () => harness.service.applyResultSelection({
      workflowRunId, commandId: "cmd-apply-2", correlationId: "corr-1", clientIdentityId: "owner-1",
      stepId: "gate", selectionId: "selection-2", reason: "A later decision.",
    }),
    (error: unknown) => error instanceof WorkflowError && error.code === "invalid_workflow_state",
  );
  const unchanged = await harness.store.readRun(workflowRunId);
  assert.equal(
    unchanged?.stepInstances.find((instance) => instance.stepId === "gate")?.outputs?.selectedArtifact,
    "art-selected-1",
  );
});

test("Apply New Selection rejects a selection from another Experiment, a missing reason, a repeat, and an unavailable Artifact", async () => {
  const harness = makeHarness({ queuedArtifacts: new Set(["art-selected-1"]) });
  const { workflowRunId } = await startComparisonWorkflow(harness);
  const experimentId = harness.experiments.createCalls[0]!.id!;
  harness.experiments.setStatus(experimentId, "Completed");
  harness.experiments.addSelection(makeSelection({ id: "selection-1", experimentId, artifactId: "art-selected-1" }));
  harness.experiments.addSelection(makeSelection({ id: "foreign", experimentId: "other-experiment", artifactId: "art-selected-2" }));
  harness.experiments.addSelection(makeSelection({ id: "lost", experimentId, artifactId: "art-deleted" }));

  const apply = (selectionId: string, reason: string) => harness.service.applyResultSelection({
    workflowRunId, commandId: `cmd-${selectionId}-${reason.length}`, correlationId: "corr-1",
    clientIdentityId: "owner-1", stepId: "gate", selectionId, reason,
  });

  await assert.rejects(
    () => apply("foreign", "A decision from another comparison."),
    (error: unknown) => error instanceof WorkflowError && error.code === "result_selection_mismatch",
  );
  await assert.rejects(
    () => apply("selection-1", "   "),
    (error: unknown) => error instanceof WorkflowError && error.code === "invalid_result_selection_gate",
  );
  await assert.rejects(
    () => apply("lost", "The Artifact was already deleted."),
    (error: unknown) => error instanceof WorkflowError && error.code === "result_selection_artifact_unavailable",
  );
  await assert.rejects(
    () => apply("absent", "A valid decision."),
    (error: unknown) => error instanceof ExperimentError && error.code === "result_selection_not_found",
    "a missing selection is reported by the Experiments seam",
  );

  await apply("selection-1", "A valid decision.");
  await assert.rejects(
    () => apply("selection-1", "The same decision again."),
    (error: unknown) => error instanceof WorkflowError && error.code === "result_selection_unchanged",
  );
  await assert.rejects(
    () => harness.service.applyResultSelection({
      workflowRunId, commandId: "cmd-compare", correlationId: "corr-1", clientIdentityId: "owner-1",
      stepId: "compare", selectionId: "selection-1", reason: "Not a gate.",
    }),
    (error: unknown) => error instanceof WorkflowError && error.code === "invalid_result_selection_gate",
  );
  await assert.rejects(
    () => harness.service.applyResultSelection({
      workflowRunId, commandId: "cmd-derive", correlationId: "corr-1", clientIdentityId: "owner-1",
      stepId: "derive", selectionId: "selection-1", reason: "Still running.",
    }),
    (error: unknown) => error instanceof WorkflowError && error.code === "step_already_running",
  );
});

test("a rejected delegated manifest is reported as a step reason instead of escaping the Workflow", async () => {
  const harness = makeHarness();
  harness.experiments.create = async () => {
    throw new ExperimentValidationError("Experiments support these evaluation targets only: OcrScannedPdf.");
  };

  const { workflowRunId } = await startComparisonWorkflow(harness);
  const visible = await harness.store.readRun(workflowRunId);
  assert.equal(visible?.status, "Running");
  assert.equal(visible?.statusReason?.code, "experiment_delegation_failed");

  const generation = (await harness.store.repository.getStepGenerations(
    (await harness.store.repository.listActiveWorkflowRuns())[0]!, "compare",
  ))[0]!;
  assert.notEqual(generation.status, "Failed",
    "a rejected delegation is not terminal, so a transient error is retried");
  assert.notEqual(generation.status, "Stale");
  assert.equal(generation.statusReason?.kind, "Experiment");
  assert.equal(generation.statusReason?.code, "experiment_delegation_failed");
  assert.match(generation.statusReason!.message, /invalid_experiment_manifest/);
  assert.deepEqual(harness.executionCalls, [], "a failed delegation starts no execution");
});

test("a Result Selection Gate is not an execution boundary and produces no Operation Run", async () => {
  const harness = makeHarness();
  const { workflowRunId } = await startComparisonWorkflow(harness);
  const experimentId = harness.experiments.createCalls[0]!.id!;
  harness.experiments.setStatus(experimentId, "Completed");
  harness.experiments.addSelection(makeSelection({ id: "selection-1", experimentId, artifactId: "art-selected-1" }));

  await harness.service.applyResultSelection({
    workflowRunId, commandId: "cmd-apply", correlationId: "corr-1", clientIdentityId: "owner-1",
    stepId: "gate", selectionId: "selection-1", reason: "Explicit decision.",
  });

  const gateHistory = await harness.store.repository.getStepGenerations(workflowRunId, "gate");
  assert(gateHistory.every((row) => row.operationRunId === null),
    "a Result Selection Gate never owns an Operation Run");
  assert.deepEqual(harness.executionCalls, [
    { capability: "DeriveMarkdown", artifactId: "art-selected-1" },
  ]);
});
