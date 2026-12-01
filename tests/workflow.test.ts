import assert from "node:assert/strict";
import test from "node:test";

import {
  validateWorkflowDefinition,
  WorkflowValidationError,
  type WorkflowDefinitionPayload,
} from "../src/workflows/workflow.js";
import {
  createWorkflowService,
  WorkflowError,
  type WorkflowDefinitionView,
  type WorkflowRepository,
  type WorkflowRunView,
} from "../src/workflows/service.js";
import { createApiServer } from "../src/api/server.js";
import type { PlatformInterface } from "../src/control-plane/platform-interface.js";
import { createUuidV7 } from "../src/shared/identity.js";
import { ExecutionError } from "../src/execution/service.js";
import { unavailableDelegatedExperiments } from "./support/domain-services.js";

// Sample valid linear pipeline: PDF -> ExtractDigitalPdf -> DeriveMarkdown
const validLinearDefinition: WorkflowDefinitionPayload = {
  name: "pdf-to-markdown-pipeline",
  description: "Linear pipeline extracting document IR and deriving markdown from PDF",
  inputs: {
    inputPdf: { mediaType: "application/pdf" },
  },
  steps: [
    {
      id: "extract-digital",
      capability: "ExtractDigitalPdf",
      inputs: {
        inputArtifact: { from: "workflow_input", name: "inputPdf" },
      },
    },
    {
      id: "derive-markdown",
      capability: "DeriveMarkdown",
      inputs: {
        inputArtifact: { from: "step_output", stepId: "extract-digital", outputName: "documentIr" },
      },
      dependsOn: ["extract-digital"],
    },
  ],
  outputs: {
    documentIr: {
      fromStepId: "extract-digital",
      fromOutputName: "documentIr",
      mediaType: "application/vnd.ppp.document-ir+json",
    },
    markdown: {
      fromStepId: "derive-markdown",
      fromOutputName: "markdown",
      mediaType: "text/markdown; charset=utf-8",
    },
  },
};

test("validateWorkflowDefinition accepts a valid linear pipeline", () => {
  const result = validateWorkflowDefinition(validLinearDefinition);
  assert.equal(result.name, "pdf-to-markdown-pipeline");
  assert.equal(result.steps.length, 2);
  assert.equal(result.steps[0]!.id, "extract-digital");
  assert.equal(result.steps[1]!.id, "derive-markdown");
  assert.equal(Object.keys(result.outputs).length, 2);
});

test("validateWorkflowDefinition enforces the limited workflow envelope", () => {
  const noOutputs = structuredClone(validLinearDefinition);
  noOutputs.outputs = {};
  assert.throws(
    () => validateWorkflowDefinition(noOutputs),
    (error: unknown) => error instanceof WorkflowValidationError && error.code === "invalid_definition",
  );

  const correctionStep: WorkflowDefinitionPayload = {
    name: "unsupported-correction-step",
    inputs: {
      documentIr: { mediaType: "application/vnd.personal-platform.document-ir+json" },
    },
    steps: [{
      id: "correct-document",
      capability: "CorrectDocumentIr",
      inputs: {
        inputArtifact: { from: "workflow_input", name: "documentIr" },
      },
    }],
    outputs: {
      documentIr: { fromStepId: "correct-document", fromOutputName: "documentIr" },
    },
  };
  assert.throws(
    () => validateWorkflowDefinition(correctionStep),
    (error: unknown) => error instanceof WorkflowValidationError && error.code === "unsupported_capability",
  );
});

test("validateWorkflowDefinition stores executable topological step order", () => {
  const reversedDefinition: WorkflowDefinitionPayload = {
    ...validLinearDefinition,
    steps: [...validLinearDefinition.steps].reverse(),
  };

  const result = validateWorkflowDefinition(reversedDefinition);

  assert.deepEqual(result.steps.map((step) => step.id), ["extract-digital", "derive-markdown"]);
});

test("validateWorkflowDefinition rejects cyclic dependency graphs", () => {
  // Direct self-cycle
  const selfCycle: WorkflowDefinitionPayload = {
    name: "self-cycle",
    inputs: { inputPdf: { mediaType: "application/pdf" } },
    steps: [
      {
        id: "step-a",
        capability: "ExtractDigitalPdf",
        inputs: {
          inputArtifact: { from: "step_output", stepId: "step-a", outputName: "documentIr" },
        },
      },
    ],
    outputs: {
      doc: { fromStepId: "step-a", fromOutputName: "documentIr" },
    },
  };

  assert.throws(
    () => validateWorkflowDefinition(selfCycle),
    (err: unknown) => err instanceof WorkflowValidationError && err.code === "cyclic_workflow_graph",
  );

  // 2-step cycle: A -> B and B -> A
  const twoStepCycle: WorkflowDefinitionPayload = {
    name: "two-step-cycle",
    inputs: { inputPdf: { mediaType: "application/pdf" } },
    steps: [
      {
        id: "step-a",
        capability: "ExtractDigitalPdf",
        inputs: {
          inputArtifact: { from: "step_output", stepId: "step-b", outputName: "markdown" },
        },
      },
      {
        id: "step-b",
        capability: "DeriveMarkdown",
        inputs: {
          inputArtifact: { from: "step_output", stepId: "step-a", outputName: "documentIr" },
        },
      },
    ],
    outputs: {
      doc: { fromStepId: "step-b", fromOutputName: "markdown" },
    },
  };

  assert.throws(
    () => validateWorkflowDefinition(twoStepCycle),
    (err: unknown) => err instanceof WorkflowValidationError && err.code === "cyclic_workflow_graph",
  );
});

test("validateWorkflowDefinition rejects incompatible typed contracts", () => {
  // Feeding document-ir into InspectPdf which requires application/pdf
  const incompatibleSteps: WorkflowDefinitionPayload = {
    name: "incompatible-contract",
    inputs: { inputPdf: { mediaType: "application/pdf" } },
    steps: [
      {
        id: "step-extract",
        capability: "ExtractDigitalPdf",
        inputs: {
          inputArtifact: { from: "workflow_input", name: "inputPdf" },
        },
      },
      {
        id: "step-inspect",
        capability: "InspectPdf",
        inputs: {
          inputArtifact: { from: "step_output", stepId: "step-extract", outputName: "documentIr" },
        },
      },
    ],
    outputs: {
      inspection: { fromStepId: "step-inspect", fromOutputName: "inspection" },
    },
  };

  assert.throws(
    () => validateWorkflowDefinition(incompatibleSteps),
    (err: unknown) => err instanceof WorkflowValidationError && err.code === "incompatible_contract",
  );

  // Workflow input of type text/plain fed to ExtractDigitalPdf requiring application/pdf
  const incompatibleInput: WorkflowDefinitionPayload = {
    name: "incompatible-input",
    inputs: { inputText: { mediaType: "text/plain" } },
    steps: [
      {
        id: "step-extract",
        capability: "ExtractDigitalPdf",
        inputs: {
          inputArtifact: { from: "workflow_input", name: "inputText" },
        },
      },
    ],
    outputs: {
      doc: { fromStepId: "step-extract", fromOutputName: "documentIr" },
    },
  };

  assert.throws(
    () => validateWorkflowDefinition(incompatibleInput),
    (err: unknown) => err instanceof WorkflowValidationError && err.code === "incompatible_contract",
  );

  const extraInput = structuredClone(validLinearDefinition);
  extraInput.steps[0]!.inputs.untypedExtra = {
    from: "workflow_input",
    name: "inputPdf",
  };
  assert.throws(
    () => validateWorkflowDefinition(extraInput),
    (err: unknown) => err instanceof WorkflowValidationError && err.code === "incompatible_contract",
  );
});

test("validateWorkflowDefinition rejects unachievable workflow outputs", () => {
  // Output referencing non-existent step
  const badStepRef: WorkflowDefinitionPayload = {
    name: "bad-step-output",
    inputs: { inputPdf: { mediaType: "application/pdf" } },
    steps: [
      {
        id: "step-extract",
        capability: "ExtractDigitalPdf",
        inputs: {
          inputArtifact: { from: "workflow_input", name: "inputPdf" },
        },
      },
    ],
    outputs: {
      missing: { fromStepId: "non-existent-step", fromOutputName: "documentIr" },
    },
  };

  assert.throws(
    () => validateWorkflowDefinition(badStepRef),
    (err: unknown) => err instanceof WorkflowValidationError && err.code === "unachievable_workflow_output",
  );

  // Output referencing non-existent output from valid step
  const badOutputName: WorkflowDefinitionPayload = {
    name: "bad-output-name",
    inputs: { inputPdf: { mediaType: "application/pdf" } },
    steps: [
      {
        id: "step-extract",
        capability: "ExtractDigitalPdf",
        inputs: {
          inputArtifact: { from: "workflow_input", name: "inputPdf" },
        },
      },
    ],
    outputs: {
      nonExistent: { fromStepId: "step-extract", fromOutputName: "videoStream" },
    },
  };

  assert.throws(
    () => validateWorkflowDefinition(badOutputName),
    (err: unknown) => err instanceof WorkflowValidationError && err.code === "unachievable_workflow_output",
  );
});

test("WorkflowService creates run, binds explicit inputs, executes steps and creates Output Manifest", async () => {
  const definitions = new Map<string, WorkflowDefinitionView>();
  const runs = new Map<string, WorkflowRunView>();
  const stepGenMap = new Map<string, { id: string; stepId: string; stepInstanceId: string; generation: number; inputs: Record<string, string>; operationRunId?: string; outputs?: Record<string, string>; status?: string; statusReason?: { kind: string; code: string; message: string }; experimentId?: string; experimentCreated?: boolean; selectionId?: string }>();
  let genCounter = 0;

  const mockRepo: WorkflowRepository = {
    async publishDefinition(input) {
      const existing = definitions.get(input.id);
      const revision = existing ? existing.revision + 1 : 1;
      const view: WorkflowDefinitionView = {
        schemaVersion: "workflow-definition-v1",
        id: input.id,
        revision,
        revisionId: input.revisionId,
        displayName: input.displayName,
        state: "Active",
        definition: input.definition,
        createdAt: input.now.toISOString(),
      };
      definitions.set(input.id, view);
      return view;
    },

    async getDefinition(id) {
      return definitions.get(id) ?? null;
    },

    async getDefinitionByRevisionId(revId) {
      for (const def of definitions.values()) {
        if (def.revisionId === revId) return def;
      }
      return null;
    },

    async createWorkflowRun(input) {
      const def = await this.getDefinitionByRevisionId(input.definitionRevisionId);
      const genId = input.firstStepGeneration.id;
      stepGenMap.set(`${input.workflowRunId}:extract-digital:1`, {
        id: genId,
        stepId: "extract-digital",
        stepInstanceId: input.firstStepGeneration.stepInstanceId,
        generation: 1,
        inputs: input.firstStepGeneration.inputs,
        status: "Pending",
      });

      const runView: WorkflowRunView = {
        schemaVersion: "workflow-run-v1",
        id: input.workflowRunId,
        workflowDefinitionId: def!.id,
        workflowDefinitionRevision: def!.revision,
        workflowDefinitionRevisionId: def!.revisionId,
        status: "Pending",
        inputs: input.inputs,
        originContext: input.originContext,
        policies: input.policies,
        stepInstances: input.stepInstances.map((s) => ({
          stepId: s.stepId,
          stepIndex: s.stepIndex,
          generation: 1,
          status: s.stepIndex === 0 ? "Pending" : "Pending",
          boundInputs: s.stepIndex === 0 ? input.firstStepGeneration.inputs : {},
        })),
        createdAt: input.now.toISOString(),
        updatedAt: input.now.toISOString(),
      };
      runs.set(input.workflowRunId, runView);
      return runView;
    },

    async getWorkflowRun(id) {
      return runs.get(id) ?? null;
    },

    async assignStepOperationRun(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.operationRunId = input.operationRunId;
          gen.status = "Running";
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.operationRunId = input.operationRunId;
              step.status = "Running";
            }
          }
        }
      }
    },

    async completeStepGeneration(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.outputs = input.outputs;
          gen.status = "Succeeded";
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.status = "Succeeded";
              step.outputs = input.outputs;
            }
          }
        }
      }
    },

    async failStepGeneration(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.status = "Failed";
          gen.statusReason = input.statusReason;
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.status = "Failed";
              step.statusReason = input.statusReason;
            }
          }
        }
      }
    },

    async cancelStepGeneration(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.status = "Cancelled";
          gen.statusReason = input.statusReason;
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.status = "Cancelled";
              step.statusReason = input.statusReason;
            }
          }
        }
      }
    },

    async createNextStepGeneration(input) {
      for (const run of runs.values()) {
        const step = run.stepInstances.find((s) => `inst-${s.stepId}` === input.stepInstanceId || s.stepId === input.stepInstanceId);
        if (step) {
          step.generation = input.generation;
          step.status = input.status ?? "Pending";
          step.boundInputs = input.inputs;
          if (input.outputs) step.outputs = input.outputs;
          stepGenMap.set(`${run.id}:${step.stepId}:${input.generation}`, {
            id: input.id,
            stepId: step.stepId,
            stepInstanceId: input.stepInstanceId,
            generation: input.generation,
            inputs: input.inputs,
            ...(input.outputs ? { outputs: input.outputs } : {}),
            status: input.status ?? "Pending",
          });
        }
      }
    },

    async findStepGenerationId(workflowRunId: string, stepId: string, generation: number) {
      const gen = stepGenMap.get(`${workflowRunId}:${stepId}:${generation}`);
      return gen?.id ?? null;
    },

    async findStepInstanceId(_workflowRunId: string, stepId: string) {
      return `inst-${stepId}`;
    },

    async updateStepGeneration(input) {
      for (const candidate of stepGenMap.values()) {
        if (candidate.id !== input.stepGenerationId) continue;
        if (input.status !== undefined) candidate.status = input.status;
        if (input.outputs !== undefined) candidate.outputs = input.outputs;
        if (input.statusReason !== undefined) candidate.statusReason = input.statusReason;
        if (input.experimentId !== undefined) candidate.experimentId = input.experimentId;
        if (input.experimentCreated !== undefined) candidate.experimentCreated = input.experimentCreated;
      }
    },

    async getStepGeneration(workflowRunId, stepId, generation) {
      const gen = stepGenMap.get(`${workflowRunId}:${stepId}:${generation}`);
      if (!gen) return null;
      return {
        id: gen.id, stepId, generation, status: (gen.status ?? "Pending") as any,
        inputs: gen.inputs, outputs: gen.outputs ?? null, operationRunId: gen.operationRunId ?? null,
        experimentId: gen.experimentId ?? null, experimentCreated: gen.experimentCreated ?? false,
        selectionId: gen.selectionId ?? null,
      };
    },

    async updateWorkflowRunStatus(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      run.status = input.status;
      if (input.currentStepId) run.currentStepId = input.currentStepId;
      if (input.statusReason) run.statusReason = input.statusReason;
      run.updatedAt = input.now.toISOString();
    },

    async completeWorkflowRun(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      run.status = "Succeeded";
      run.outputManifest = {
        schemaVersion: "workflow-output-manifest-v1",
        id: input.manifestId,
        workflowRunId: input.workflowRunId,
        outputs: input.outputs,
        createdAt: input.now.toISOString(),
      };
      run.updatedAt = input.now.toISOString();
    },

    async listActiveWorkflowRuns() {
      return Array.from(runs.values())
        .filter((r) => ["Pending", "Running"].includes(r.status))
        .map((r) => r.id);
    },

    async createMemberStepInstances(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      for (const m of input.members) {
        run.stepInstances.push({
          stepId: m.stepId,
          stepIndex: m.stepIndex,
          generation: 1,
          status: "Pending",
          boundInputs: m.inputs,
          definitionStepId: m.definitionStepId,
          memberPosition: m.memberPosition,
        });
        stepGenMap.set(`${input.workflowRunId}:${m.stepId}:1`, {
          id: m.generationId,
          stepId: m.stepId,
          stepInstanceId: m.id,
          generation: 1,
          inputs: m.inputs,
          status: "Pending",
        });
      }
    },

    async markDownstreamGenerationsStale(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      for (const step of run.stepInstances) {
        if (input.stepIds.includes(step.stepId)) {
          step.status = "Stale" as any;
          const gen = stepGenMap.get(`${input.workflowRunId}:${step.stepId}:${step.generation}`);
          if (gen) gen.status = "Stale";
        }
      }
    },

    async requestHold(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      (run as any).holdRequested = true;
      if (input.atStepId) (run as any).holdAtStepId = input.atStepId;
    },

    async clearHold(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      delete (run as any).holdRequested;
      delete (run as any).holdAtStepId;
    },

    async clearOutputManifest(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      delete run.outputManifest;
    },

    async getStepGenerations(workflowRunId, stepId) {
      const results: Array<{
        id: string;
        generation: number;
        status: string;
        inputs: Record<string, string>;
        outputs: Record<string, string> | null;
        operationRunId: string | null;
      }> = [];
      for (const [key, gen] of stepGenMap.entries()) {
        if (key.startsWith(`${workflowRunId}:${stepId}:`)) {
          results.push({
            id: gen.id,
            generation: gen.generation,
            status: gen.status ?? "Pending",
            inputs: gen.inputs,
            outputs: gen.outputs ?? null,
            operationRunId: gen.operationRunId ?? null,
          });
        }
      }
      return results.sort((a, b) => a.generation - b.generation);
    },
  };

  // Mock execution service: simulates operation run lifecycle
  const operationRuns = new Map<string, { id: string; status: string; capability: string; artifactId: string; outputs?: Record<string, string>; outputManifest?: { outputs: Record<string, string[]> } }>();
  let crashAfterPersistOnce = false;
  let hidePersistedOperationOnce = false;

  const mockExecution = {
    async start(input: { commandId: string; operationRunId: string; capability: string; artifactId: string }) {
      assert.equal(operationRuns.has(input.operationRunId), false, "a step generation must not create a duplicate Operation Run");
      const op = {
        id: input.operationRunId,
        status: "Running",
        capability: input.capability,
        artifactId: input.artifactId,
      };
      operationRuns.set(op.id, op);
      if (crashAfterPersistOnce) {
        crashAfterPersistOnce = false;
        hidePersistedOperationOnce = true;
        throw new Error("simulated process loss after durable Operation Run creation");
      }
      return op as any;
    },

    async get(input: { operationRunId: string }) {
      if (hidePersistedOperationOnce) {
        hidePersistedOperationOnce = false;
        throw new ExecutionError("operation_run_not_found");
      }
      const op = operationRuns.get(input.operationRunId);
      if (!op) throw new ExecutionError("operation_run_not_found");
      return op as any;
    },
  } as any;

  const service = createWorkflowService({
    repository: mockRepo,
    executionService: mockExecution,
    artifactService: {
      async getAvailable(artifactId: string) {
        if (artifactId !== "art-pdf-1") throw new Error("artifact unavailable");
        return {
          id: artifactId,
          storageKey: "accepted/art-pdf-1",
          mediaType: "application/pdf",
          sizeBytes: 1,
        };
      },
    } as any,
    experimentService: unavailableDelegatedExperiments(),

    profileRevisionIsActive: async (_capability, profileRevisionId) => profileRevisionId !== "missing-profile",
    clock: () => new Date("2026-09-16T12:00:00Z"),
    createId: () => `uuid-${++genCounter}`,
  });

  // A process can disappear after the Operation Run transaction commits but before
  // the Workflow Step Generation is linked. Reconciliation must recover that exact
  // Operation Run rather than creating another one.
  await service.publishDefinition({
    commandId: "cmd-pub-crash",
    correlationId: "corr-crash",
    definition: validLinearDefinition,
  });
  crashAfterPersistOnce = true;
  await assert.rejects(service.start({
    workflowRunId: "uuid-crash-run",
    commandId: "cmd-run-crash",
    correlationId: "corr-crash",
    causationId: "cause-crash",
    clientIdentityId: "client-1",
    workflowDefinitionId: validLinearDefinition.id ?? "uuid-1",
    inputs: { inputPdf: "art-pdf-1" },
  }), /simulated process loss/);
  assert.equal(operationRuns.size, 1);
  await service.reconcile();
  assert.equal(operationRuns.size, 1, "restart reconciliation must not duplicate the durable Operation Run");

  definitions.clear();
  runs.clear();
  stepGenMap.clear();
  operationRuns.clear();
  genCounter = 0;

  // 1. Publish workflow definition
  const published = await service.publishDefinition({
    commandId: "cmd-pub-1",
    correlationId: "corr-1",
    definition: validLinearDefinition,
  });
  assert.equal(published.workflowDefinition.displayName, "pdf-to-markdown-pipeline");
  assert.equal(published.workflowDefinition.revision, 1);

  const missingProfileDefinition = structuredClone(validLinearDefinition);
  missingProfileDefinition.id = "definition-with-missing-profile";
  missingProfileDefinition.steps[0]!.profile = "missing-profile";
  const missingProfile = await service.publishDefinition({
    commandId: "cmd-pub-missing-profile",
    correlationId: "corr-missing-profile",
    definition: missingProfileDefinition,
  });
  await assert.rejects(
    service.start({
      workflowRunId: "uuid-missing-profile-run",
      commandId: "cmd-missing-profile-run",
      correlationId: "corr-missing-profile",
      causationId: "cause-missing-profile",
      clientIdentityId: "client-1",
      workflowDefinitionId: missingProfile.workflowDefinition.id,
      inputs: { inputPdf: "art-pdf-1" },
    }),
    (error: unknown) => error instanceof WorkflowError && error.code === "invalid_workflow_profile",
  );
  assert.equal(runs.has("uuid-missing-profile-run"), false);

  await assert.rejects(
    service.start({
      workflowRunId: "uuid-invalid-policy-run",
      commandId: "cmd-invalid-policy",
      correlationId: "corr-invalid-policy",
      causationId: "cause-invalid-policy",
      clientIdentityId: "client-1",
      workflowDefinitionId: published.workflowDefinition.id,
      inputs: { inputPdf: "art-pdf-1" },
      policies: { priority: "Urgent" },
    }),
    (error: unknown) => error instanceof WorkflowError && error.code === "invalid_workflow_policy",
  );

  // 2. Start workflow run
  const startedRun = await service.start({
    workflowRunId: "uuid-workflow-run",
    commandId: "cmd-run-1",
    correlationId: "corr-2",
    causationId: "cause-1",
    clientIdentityId: "client-1",
    workflowDefinitionId: published.workflowDefinition.id,
    inputs: { inputPdf: "art-pdf-1" },
  });

  assert.equal(startedRun.status, "Running");
  assert.equal(startedRun.currentStepId, "extract-digital");
  // Bound input explicitly to art-pdf-1 (never floating latest)
  assert.equal(startedRun.stepInstances[0]!.boundInputs.inputArtifact, "art-pdf-1");
  const step1OpId = startedRun.stepInstances[0]!.operationRunId!;
  assert.ok(step1OpId, "OperationRunId must be assigned to step 1");

  const replayedStart = await service.start({
    workflowRunId: "uuid-workflow-run",
    commandId: "cmd-run-1",
    correlationId: "corr-2",
    causationId: "cause-1",
    clientIdentityId: "client-1",
    workflowDefinitionId: published.workflowDefinition.id,
    inputs: { inputPdf: "art-pdf-1" },
  });
  assert.equal(replayedStart.id, startedRun.id);
  assert.equal(operationRuns.size, 1, "a replayed StartWorkflowRun must reuse the durable run");

  // Reconciling while step 1 is still Running leaves it Running
  const stepped1 = await service.get({ workflowRunId: startedRun.id, clientIdentityId: "client-1" });
  assert.equal(stepped1.status, "Running");
  assert.equal(stepped1.outputManifest, undefined);

  // Simulate Step 1 completion
  operationRuns.set(step1OpId, {
    id: step1OpId,
    status: "Succeeded",
    capability: "ExtractDigitalPdf",
    artifactId: "art-pdf-1",
    outputManifest: {
      outputs: {
        documentIr: ["art-ir-1"],
        markdown: ["art-md-extracted"],
      },
    },
    outputs: {
      documentIr: "art-ir-1",
      markdown: "art-md-extracted",
    },
  });

  // Step the workflow: step 1 succeeds, step 2 is triggered with step 1's explicit output
  const stepped2 = await service.get({ workflowRunId: startedRun.id, clientIdentityId: "client-1" });
  assert.equal(stepped2.status, "Running");
  assert.equal(stepped2.stepInstances[0]!.status, "Succeeded");
  assert.equal(stepped2.stepInstances[0]!.outputs?.documentIr, "art-ir-1");

  // Step 2 has bound input explicitly from Step 1's output
  assert.equal(stepped2.currentStepId, "derive-markdown");
  assert.equal(stepped2.stepInstances[1]!.status, "Running");
  assert.equal(stepped2.stepInstances[1]!.boundInputs.inputArtifact, "art-ir-1");
  const step2OpId = stepped2.stepInstances[1]!.operationRunId!;
  assert.ok(step2OpId, "OperationRunId must be assigned to step 2");

  // Simulate Step 2 completion
  operationRuns.set(step2OpId, {
    id: step2OpId,
    status: "Succeeded",
    capability: "DeriveMarkdown",
    artifactId: "art-ir-1",
    outputManifest: {
      outputs: {
        markdown: ["art-md-derived-final"],
      },
    },
    outputs: {
      markdown: "art-md-derived-final",
    },
  });

  // Step the workflow: all steps succeeded, WorkflowOutputManifest created!
  const finalRun = await service.get({ workflowRunId: startedRun.id, clientIdentityId: "client-1" });
  assert.equal(finalRun.status, "Succeeded");
  assert.ok(finalRun.outputManifest, "Output manifest must exist when all outputs are completed");
  assert.equal(finalRun.outputManifest.outputs.documentIr, "art-ir-1");
  assert.equal(finalRun.outputManifest.outputs.markdown, "art-md-derived-final");
});

test("Workflow HTTP API exposes definitions and runs with proper error mapping", async () => {
  const unused = async (): Promise<never> => { throw new Error("unexpected call"); };

  const definitions = new Map<string, WorkflowDefinitionView>();
  const runs = new Map<string, WorkflowRunView>();
  const mockPlatform: PlatformInterface = {
    openOwnerSession: unused,
    getClientCapabilities: unused,
    getPlatformStatus: unused,
    createIngestionSession: unused,
    fetchIngestionSource: unused,
    uploadIngestionPayload: unused,
    finalizeIngestion: unused,
    getIngestionRequest: unused,
    createDownloadGrant: unused,
    downloadArtifact: unused,
    getArtifact: unused,
    setArtifactPin: unused,
    previewArtifactRetention: unused,
    getArtifactDisplay: unused,
    updateArtifactDisplay: unused,
    requestArtifactDeletion: unused,
    restoreArtifact: unused,
    purgeArtifactNow: unused,
    attemptPdfRecovery: unused,
    getRecoveryAttempts: unused,
    getRecoveryAttempt: unused,
    getPartialRecoveryReport: unused,
    startOperationRun: unused,
    getOperationRun: unused,
    getOperationRunDiagnostics: unused,
    getOperationRunEvents: unused,
    requestOperationCancellation: unused,
    getProviderCatalog: unused,
    setOwnerDefault: unused,

    async publishWorkflowDefinition(input) {
      if (input.definition.name === "cyclic") {
        throw new WorkflowValidationError("cyclic_workflow_graph", "Cyclic workflow detected.");
      }
      const id = input.definitionId ?? createUuidV7();
      const view: WorkflowDefinitionView = {
        schemaVersion: "workflow-definition-v1",
        id,
        revision: 1,
        revisionId: createUuidV7(),
        displayName: input.displayName,
        state: "Active",
        definition: input.definition,
        createdAt: new Date().toISOString(),
      };
      definitions.set(view.id, view);
      return {
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: "cmd-1",
          correlationId: "corr-1",
          status: "Completed",
          resource: { type: "WorkflowDefinition", id: view.id, queryHref: `/workflow-definitions/${view.id}` },
        },
        workflowDefinition: view,
      };
    },

    async getWorkflowDefinition(input) {
      const def = definitions.get(input.definitionId);
      if (!def) throw new WorkflowError("workflow_definition_not_found");
      return def;
    },

    async startWorkflowRun(input) {
      const runId = createUuidV7();
      const run: WorkflowRunView & { commandReceipt: import("../src/execution/service.js").CommandReceipt } = {
        schemaVersion: "workflow-run-v1",
        id: runId,
        workflowDefinitionId: input.workflowDefinitionId,
        workflowDefinitionRevision: 1,
        workflowDefinitionRevisionId: createUuidV7(),
        status: "Running",
        inputs: input.inputs,
        originContext: { correlationId: "corr-1", causationId: "cause-1", clientIdentityId: "client-1" },
        policies: {},
        stepInstances: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: "cmd-run-1",
          correlationId: "corr-1",
          status: "Accepted",
          resource: { type: "WorkflowRun", id: runId, queryHref: `/workflow-runs/${runId}` },
        },
      };
      runs.set(runId, run);
      return run;
    },

    async getWorkflowRun(input) {
      const run = runs.get(input.workflowRunId);
      if (run) return run;
      throw new WorkflowError("workflow_run_not_found");
    },

    async cancelWorkflowRun(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) throw new WorkflowError("workflow_run_not_found");
      run.status = "Cancelled";
      return {
        ...run,
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: "cmd-cancel-1",
          correlationId: "corr-1",
          status: "Accepted",
          resource: { type: "WorkflowRun", id: run.id, queryHref: `/workflow-runs/${run.id}` },
        },
      };
    },

    async holdWorkflowRun(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) throw new WorkflowError("workflow_run_not_found");
      run.status = "Held";
      return {
        ...run,
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: "cmd-hold-1",
          correlationId: "corr-1",
          status: "Accepted",
          resource: { type: "WorkflowRun", id: run.id, queryHref: `/workflow-runs/${run.id}` },
        },
      };
    },

    async resumeWorkflowRun(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) throw new WorkflowError("workflow_run_not_found");
      run.status = "Running";
      return {
        ...run,
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: "cmd-resume-1",
          correlationId: "corr-1",
          status: "Accepted",
          resource: { type: "WorkflowRun", id: run.id, queryHref: `/workflow-runs/${run.id}` },
        },
      };
    },

    async rerunWorkflowStep(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) throw new WorkflowError("workflow_run_not_found");
      return {
        ...run,
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: "cmd-rerun-1",
          correlationId: "corr-1",
          status: "Accepted",
          resource: { type: "WorkflowRun", id: run.id, queryHref: `/workflow-runs/${run.id}` },
        },
      };
    },

    async restoreWorkflowStepResult(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) throw new WorkflowError("workflow_run_not_found");
      return {
        ...run,
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: "cmd-restore-1",
          correlationId: "corr-1",
          status: "Accepted",
          resource: { type: "WorkflowRun", id: run.id, queryHref: `/workflow-runs/${run.id}` },
        },
      };
    },
    createCollection: unused,
    getCollection: unused,
    listCollections: unused,
    addDocumentToCollection: unused,
    removeDocumentFromCollection: unused,
    rebuildCollectionIndex: unused,
    reconcileCollectionIndex: unused,
    searchCollection: unused,
    createExperiment: unused,
    getExperiment: unused,
    startExperiment: unused,
    cancelExperiment: unused,
    createManualReview: unused,
    getManualReview: unused,
    recordManualJudgment: unused,
    createResultSelection: unused,
    getResultSelections: unused,
    createPromotionProposal: unused,
    getPromotionProposal: unused,
    applyPromotion: unused,
    applyResultSelection: unused,
    getCorpusRevision: unused,
    registerCorpusCase: unused,
    createCorpusReport: unused,
    getCorpusReport: unused,
    publishCorpusReport: unused,
    recordCaseAdjudication: unused,
  };

  const server = createApiServer({
    platform: mockPlatform,
    queryHealth: async () => ({
      status: "ready",
      databaseMigration: "0024_branched_workflow",
      services: { api: "available", database: "available", cache: "available" },
    }),
  });

  const address = await new Promise<string>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (typeof addr === "object" && addr !== null) {
        resolve(`http://127.0.0.1:${addr.port}`);
      }
    });
  });

  try {
    // 1. Publish valid definition
    const pubRes = await fetch(`${address}/workflow-definitions`, {
      method: "POST",
      headers: {
        authorization: "Bearer valid-owner-session",
        "idempotency-key": "cmd-pub-api-1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        displayName: "api-pipeline",
        definition: validLinearDefinition,
      }),
    });
    assert.equal(pubRes.status, 201);
    const pubBody = await pubRes.json() as { workflowDefinition: WorkflowDefinitionView };
    assert.equal(pubBody.workflowDefinition.displayName, "api-pipeline");

    // 2. Reject cyclic definition with the documented validation status
    const cyclicRes = await fetch(`${address}/workflow-definitions`, {
      method: "POST",
      headers: {
        authorization: "Bearer valid-owner-session",
        "idempotency-key": "cmd-pub-cyclic-1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        displayName: "cyclic",
        definition: { ...validLinearDefinition, name: "cyclic" },
      }),
    });
    assert.equal(cyclicRes.status, 400);
    const cyclicBody = await cyclicRes.json() as { error: { code: string } };
    assert.equal(cyclicBody.error.code, "cyclic_workflow_graph");

    // 3. Get published definition
    const getDefRes = await fetch(`${address}/workflow-definitions/${pubBody.workflowDefinition.id}`, {
      headers: { authorization: "Bearer valid-owner-session" },
    });
    assert.equal(getDefRes.status, 200);

    // 4. Start workflow run
    const startRunRes = await fetch(`${address}/workflow-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer valid-owner-session",
        "idempotency-key": "cmd-start-run-1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        workflowDefinitionId: pubBody.workflowDefinition.id,
        inputs: { inputPdf: createUuidV7() },
      }),
    });
    assert.equal(startRunRes.status, 202);
    const runBody = await startRunRes.json() as { id: string; status: string };
    assert.equal(runBody.status, "Running");

    // 5. Get workflow run
    const getRunRes = await fetch(`${address}/workflow-runs/${runBody.id}`, {
      headers: { authorization: "Bearer valid-owner-session" },
    });
    assert.equal(getRunRes.status, 200);

    // 6. Get non-existent run returns 404
    const notFoundRunRes = await fetch(`${address}/workflow-runs/${createUuidV7()}`, {
      headers: { authorization: "Bearer valid-owner-session" },
    });
    assert.equal(notFoundRunRes.status, 404);
  } finally {
    server.close();
  }
});

test("validateWorkflowDefinition accepts and validates fan-out and fan-in step contracts", () => {
  const branchedDefinition: WorkflowDefinitionPayload = {
    name: "fan-out-workflow-definition",
    inputs: {
      inputBundle: { mediaType: "application/vnd.personal-platform.artifact-bundle+json" },
    },
    steps: [
      {
        id: "step-fanout",
        capability: "ExtractDigitalPdf",
        inputs: {
          inputArtifact: { from: "workflow_input", name: "inputBundle" },
        },
        fanOut: {
          overInput: "inputArtifact",
        },
      },
      {
        id: "step-fanin",
        capability: "DeriveMarkdown",
        inputs: {
          inputArtifact: { from: "step_output", stepId: "step-fanout", outputName: "documentIr" },
        },
        dependsOn: ["step-fanout"],
        fanOut: {
          overInput: "inputArtifact",
        },
        fanIn: {
          policy: "AllRequired",
        },
      },
    ],
    outputs: {
      markdownBundle: {
        fromStepId: "step-fanin",
        fromOutputName: "markdown",
        mediaType: "application/vnd.personal-platform.artifact-bundle+json",
      },
    },
  };

  const validated = validateWorkflowDefinition(branchedDefinition);
  assert.equal(validated.steps[0]!.fanOut?.overInput, "inputArtifact");
  assert.equal(validated.steps[1]!.fanIn?.policy, "AllRequired");

  // Rejects fanOut on non-existent input
  const invalidFoInput = structuredClone(branchedDefinition);
  invalidFoInput.steps[0]!.fanOut = { overInput: "missingInput" };
  assert.throws(
    () => validateWorkflowDefinition(invalidFoInput),
    (err: unknown) => err instanceof WorkflowValidationError && err.code === "invalid_definition",
  );

  // Rejects CollectSuccessful without successThreshold
  const invalidFiThreshold = structuredClone(branchedDefinition);
  invalidFiThreshold.steps[1]!.fanIn = { policy: "CollectSuccessful" as any };
  assert.throws(
    () => validateWorkflowDefinition(invalidFiThreshold),
    (err: unknown) => err instanceof WorkflowValidationError && err.code === "invalid_definition",
  );

  // Accepts CollectSuccessful with valid successThreshold
  const validCollect = structuredClone(branchedDefinition);
  validCollect.steps[1]!.fanIn = { policy: "CollectSuccessful", successThreshold: 2 };
  const validatedCollect = validateWorkflowDefinition(validCollect);
  assert.equal(validatedCollect.steps[1]!.fanIn?.successThreshold, 2);

  const fanInWithoutFanOut = structuredClone(branchedDefinition);
  delete fanInWithoutFanOut.steps[1]!.fanOut;
  assert.throws(
    () => validateWorkflowDefinition(fanInWithoutFanOut),
    (err: unknown) => err instanceof WorkflowValidationError && err.code === "invalid_definition",
  );

  const arbitraryBundleMediaType = structuredClone(branchedDefinition);
  arbitraryBundleMediaType.inputs.inputBundle!.mediaType = "application/vnd.example.not-a-real-bundle+json";
  assert.throws(
    () => validateWorkflowDefinition(arbitraryBundleMediaType),
    (err: unknown) => err instanceof WorkflowValidationError && err.code === "incompatible_contract",
  );
});

test("WorkflowService executes fan-out over bounded artifact bundle and aggregates via fan-in AllRequired", async () => {
  const definitions = new Map<string, WorkflowDefinitionView>();
  const runs = new Map<string, WorkflowRunView>();
  const stepGenMap = new Map<string, any>();
  let genCounter = 0;

  const repo: WorkflowRepository = {
    async publishDefinition(input) {
      const view: WorkflowDefinitionView = {
        schemaVersion: "workflow-definition-v1",
        id: input.id,
        revision: 1,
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
    async getDefinitionByRevisionId(revId) {
      for (const d of definitions.values()) if (d.revisionId === revId) return d;
      return null;
    },
    async createWorkflowRun(input) {
      const def = await this.getDefinitionByRevisionId(input.definitionRevisionId);
      const firstInst = input.stepInstances[0]!;
      stepGenMap.set(`${input.workflowRunId}:${firstInst.stepId}:1`, {
        id: input.firstStepGeneration.id,
        stepId: firstInst.stepId,
        stepInstanceId: input.firstStepGeneration.stepInstanceId,
        generation: 1,
        inputs: input.firstStepGeneration.inputs,
        status: "Pending",
      });
      const runView: WorkflowRunView = {
        schemaVersion: "workflow-run-v1",
        id: input.workflowRunId,
        workflowDefinitionId: def!.id,
        workflowDefinitionRevision: def!.revision,
        workflowDefinitionRevisionId: def!.revisionId,
        status: "Pending",
        inputs: input.inputs,
        originContext: input.originContext,
        policies: input.policies,
        stepInstances: input.stepInstances.map((s) => ({
          stepId: s.stepId,
          stepIndex: s.stepIndex,
          generation: 1,
          status: "Pending",
          boundInputs: s.id === input.firstStepGeneration.stepInstanceId ? input.firstStepGeneration.inputs : {},
          ...(s.definitionStepId ? { definitionStepId: s.definitionStepId } : {}),
          ...(s.memberPosition !== undefined ? { memberPosition: s.memberPosition } : {}),
        })),
        createdAt: input.now.toISOString(),
        updatedAt: input.now.toISOString(),
      };
      runs.set(input.workflowRunId, runView);
      return runView;
    },
    async getWorkflowRun(id) { return runs.get(id) ?? null; },
    async assignStepOperationRun(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.operationRunId = input.operationRunId;
          gen.status = "Running";
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.operationRunId = input.operationRunId;
              step.status = "Running";
            }
          }
        }
      }
    },
    async completeStepGeneration(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.outputs = input.outputs;
          gen.status = "Succeeded";
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.status = "Succeeded";
              step.outputs = input.outputs;
            }
          }
        }
      }
    },
    async failStepGeneration(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.status = "Failed";
          gen.statusReason = input.statusReason;
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.status = "Failed";
              step.statusReason = input.statusReason;
            }
          }
        }
      }
    },
    async cancelStepGeneration(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.status = "Cancelled";
          gen.statusReason = input.statusReason;
        }
      }
    },
    async createNextStepGeneration(input) {
      for (const run of runs.values()) {
        const step = run.stepInstances.find((s) => `inst-${s.stepId}` === input.stepInstanceId || s.stepId === input.stepInstanceId || (s as any).id === input.stepInstanceId);
        if (step) {
          step.generation = input.generation;
          step.status = input.status ?? "Pending";
          step.boundInputs = input.inputs;
          if (input.outputs) step.outputs = input.outputs;
          if (input.statusReason) step.statusReason = input.statusReason;
          stepGenMap.set(`${run.id}:${step.stepId}:${input.generation}`, {
            id: input.id,
            stepId: step.stepId,
            stepInstanceId: input.stepInstanceId,
            generation: input.generation,
            inputs: input.inputs,
            ...(input.outputs ? { outputs: input.outputs } : {}),
            status: input.status ?? "Pending",
            ...(input.statusReason ? { statusReason: input.statusReason } : {}),
          });
        }
      }
    },
    async findStepGenerationId(workflowRunId, stepId, generation) {
      return stepGenMap.get(`${workflowRunId}:${stepId}:${generation}`)?.id ?? null;
    },
    async findStepInstanceId(_workflowRunId, stepId) { return `inst-${stepId}`; },
    async updateStepGeneration(input) {
      const gen = stepGenMap.get(`${input.stepGenerationId}`);
      const row = gen ? [gen.id, gen.stepId, gen.generation, input.stepGenerationId] : undefined;
      void row;
      for (const candidate of stepGenMap.values()) {
        if (candidate.id !== input.stepGenerationId) continue;
        if (input.status !== undefined) candidate.status = input.status;
        if (input.outputs !== undefined) candidate.outputs = input.outputs;
        if (input.statusReason !== undefined) candidate.statusReason = input.statusReason;
        if (input.experimentId !== undefined) candidate.experimentId = input.experimentId;
        if (input.experimentCreated !== undefined) candidate.experimentCreated = input.experimentCreated;
      }
    },
    async getStepGeneration(workflowRunId, stepId, generation) {
      const gen = stepGenMap.get(`${workflowRunId}:${stepId}:${generation}`);
      if (!gen) return null;
      return {
        id: gen.id, stepId, generation, status: (gen.status ?? "Pending") as any,
        inputs: gen.inputs, outputs: gen.outputs ?? null, operationRunId: gen.operationRunId ?? null,
        experimentId: gen.experimentId ?? null, experimentCreated: gen.experimentCreated ?? false,
        selectionId: gen.selectionId ?? null,
      };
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
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      run.status = "Succeeded";
      run.outputManifest = {
        schemaVersion: "workflow-output-manifest-v1",
        id: input.manifestId,
        workflowRunId: input.workflowRunId,
        outputs: input.outputs,
        createdAt: input.now.toISOString(),
      };
      run.updatedAt = input.now.toISOString();
    },
    async listActiveWorkflowRuns() {
      return Array.from(runs.values()).filter((r) => ["Pending", "Running"].includes(r.status)).map((r) => r.id);
    },
    async createMemberStepInstances(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      for (const m of input.members) {
        run.stepInstances.push({
          stepId: m.stepId,
          stepIndex: m.stepIndex,
          generation: 1,
          status: "Pending",
          boundInputs: m.inputs,
          definitionStepId: m.definitionStepId,
          memberPosition: m.memberPosition,
        });
        stepGenMap.set(`${input.workflowRunId}:${m.stepId}:1`, {
          id: m.generationId,
          stepId: m.stepId,
          stepInstanceId: m.id,
          generation: 1,
          inputs: m.inputs,
          status: "Pending",
        });
      }
    },
    async markDownstreamGenerationsStale(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      for (const step of run.stepInstances) {
        if (input.stepIds.includes(step.stepId) || (step.definitionStepId && input.stepIds.includes(step.definitionStepId))) {
          step.status = "Stale";
          const gen = stepGenMap.get(`${input.workflowRunId}:${step.stepId}:${step.generation}`);
          if (gen) gen.status = "Stale";
        }
      }
    },
    async requestHold(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      run.holdRequested = true;
      if (input.atStepId) run.holdAtStepId = input.atStepId;
    },
    async clearHold(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      delete run.holdRequested;
      delete run.holdAtStepId;
    },
    async clearOutputManifest(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      delete run.outputManifest;
    },
    async getStepGenerations(workflowRunId, stepId) {
      const res: any[] = [];
      for (const [k, v] of stepGenMap.entries()) {
        if (k.startsWith(`${workflowRunId}:${stepId}:`)) {
          res.push({
            id: v.id,
            generation: v.generation,
            status: v.status ?? "Pending",
            inputs: v.inputs,
            outputs: v.outputs ?? null,
            operationRunId: v.operationRunId ?? null,
          });
        }
      }
      return res.sort((a, b) => b.generation - a.generation);
    },
  };

  const opRuns = new Map<string, any>();
  const execution = {
    async start(input: any) {
      const op = {
        id: input.operationRunId,
        status: "Running",
        capability: input.capability,
        artifactId: input.artifactId,
        outputs: input.capability === "ExtractDigitalPdf"
          ? {
              documentIr: `art-ir-for-${input.artifactId}`,
              markdown: `art-md-for-${input.artifactId}`,
            }
          : { markdown: `art-md-for-${input.artifactId}` },
      };
      opRuns.set(op.id, op);
      return op;
    },
    async get(input: any) {
      const op = opRuns.get(input.operationRunId);
      if (!op) throw new ExecutionError("operation_run_not_found");
      return op;
    },
    async hasValidCachedResult() { return true; },
  } as any;

  const bundleMembersMap = new Map<string, any[]>();
  bundleMembersMap.set("bundle-input-1", [
    { memberArtifactId: "art-pdf-1", position: 1, kind: "Member" },
    { memberArtifactId: "art-pdf-2", position: 2, kind: "Member" },
    { memberArtifactId: "art-pdf-3", position: 3, kind: "Member" },
  ]);

  let bundleCreatedCount = 0;
  const artifact = {
    async getAvailable(id: string) {
      const mediaType = id.startsWith("bundle-")
        ? "application/vnd.personal-platform.artifact-bundle+json"
        : id.startsWith("art-ir-")
          ? "application/vnd.ppp.document-ir+json"
          : id.startsWith("art-md-")
            ? "text/markdown; charset=utf-8"
            : "application/pdf";
      return { id, storageKey: `storage/${id}`, mediaType, sizeBytes: 100 };
    },
    async getBundleMembers(id: string) {
      return bundleMembersMap.get(id) ?? [];
    },
    async createBundle(input: any) {
      const bId = `bundle-out-${++bundleCreatedCount}`;
      bundleMembersMap.set(bId, input.members);
      return { id: bId, mediaType: input.mediaType, members: input.members };
    },
  } as any;

  const service = createWorkflowService({
    repository: repo,
    executionService: execution,
    artifactService: artifact,
    experimentService: unavailableDelegatedExperiments(),

    profileRevisionIsActive: async () => true,
    clock: () => new Date("2026-09-16T12:00:00Z"),
    createId: () => `uuid-${++genCounter}`,
  });

  const branchedDef: WorkflowDefinitionPayload = {
    name: "fan-out-workflow-definition",
    inputs: {
      inputBundle: { mediaType: "application/vnd.personal-platform.artifact-bundle+json" },
    },
    steps: [
      {
        id: "step-fanout",
        capability: "ExtractDigitalPdf",
        inputs: {
          inputArtifact: { from: "workflow_input", name: "inputBundle" },
        },
        fanOut: {
          overInput: "inputArtifact",
        },
      },
      {
        id: "step-fanin",
        capability: "DeriveMarkdown",
        inputs: {
          inputArtifact: { from: "step_output", stepId: "step-fanout", outputName: "documentIr" },
        },
        dependsOn: ["step-fanout"],
        fanOut: {
          overInput: "inputArtifact",
        },
        fanIn: {
          policy: "AllRequired",
        },
      },
    ],
    outputs: {
      markdownBundle: {
        fromStepId: "step-fanin",
        fromOutputName: "markdown",
        mediaType: "application/vnd.personal-platform.artifact-bundle+json",
      },
    },
  };

  const pub = await service.publishDefinition({
    commandId: "cmd-pub-fanout",
    correlationId: "corr-fo-1",
    definition: branchedDef,
  });

  const started = await service.start({
    workflowRunId: "run-fanout-1",
    commandId: "cmd-start-fo",
    correlationId: "corr-fo-1",
    causationId: "cause-fo-1",
    clientIdentityId: "client-1",
    workflowDefinitionId: pub.workflowDefinition.id,
    inputs: { inputBundle: "bundle-input-1" },
  });

  assert.equal(started.status, "Running");

  // Simulate a process restart twice: first after fan-out member Operation Runs
  // were persisted, then after the downstream fan-in members were persisted.
  for (let pass = 0; pass < 2; pass++) {
    for (const operationRun of opRuns.values()) operationRun.status = "Succeeded";
    await service.reconcile();
  }
  const completed = await service.get({ workflowRunId: "run-fanout-1", clientIdentityId: "client-1" });
  assert.equal(completed.status, "Succeeded");
  assert.ok(completed.outputManifest);
  assert.ok(completed.outputManifest.outputs.markdownBundle);
  const operationRunCount = opRuns.size;
  await service.reconcile();
  assert.equal(opRuns.size, operationRunCount, "restart reconciliation must not duplicate branched Operation Runs");

  // Check that member step instances were created and pinned
  const memberSteps = completed.stepInstances.filter((s) => s.definitionStepId === "step-fanout");
  assert.equal(memberSteps.length, 3);
  assert.deepEqual(memberSteps.map((m) => m.memberPosition), [1, 2, 3]);
  assert.equal(memberSteps[0]!.boundInputs.inputArtifact, "art-pdf-1");
  assert.equal(memberSteps[1]!.boundInputs.inputArtifact, "art-pdf-2");
  assert.equal(memberSteps[2]!.boundInputs.inputArtifact, "art-pdf-3");
  assert.equal(memberSteps.every((m) => m.status === "Succeeded"), true);

  const restored = await service.restorePreviousResult({
    workflowRunId: "run-fanout-1",
    commandId: "cmd-restore-fanout",
    correlationId: "corr-restore-fanout",
    clientIdentityId: "client-1",
    stepId: "step-fanout",
    targetGeneration: 1,
  });
  assert.equal(restored.stepInstances.find((step) => step.stepId === "step-fanout")?.generation, 2);
});

test("WorkflowService fan-in CollectSuccessful respects successThreshold on partial success and failure", async () => {
  const definitions = new Map<string, WorkflowDefinitionView>();
  const runs = new Map<string, WorkflowRunView>();
  const stepGenMap = new Map<string, any>();
  let genCounter = 0;

  function makeRepo(): WorkflowRepository {
    return {
      async publishDefinition(input) {
        const view: WorkflowDefinitionView = {
          schemaVersion: "workflow-definition-v1",
          id: input.id,
          revision: 1,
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
      async getDefinitionByRevisionId(revId) {
        for (const d of definitions.values()) if (d.revisionId === revId) return d;
        return null;
      },
      async createWorkflowRun(input) {
        const def = await this.getDefinitionByRevisionId(input.definitionRevisionId);
        const firstInst = input.stepInstances[0]!;
        stepGenMap.set(`${input.workflowRunId}:${firstInst.stepId}:1`, {
          id: input.firstStepGeneration.id,
          stepId: firstInst.stepId,
          stepInstanceId: input.firstStepGeneration.stepInstanceId,
          generation: 1,
          inputs: input.firstStepGeneration.inputs,
          status: "Pending",
        });
        const runView: WorkflowRunView = {
          schemaVersion: "workflow-run-v1",
          id: input.workflowRunId,
          workflowDefinitionId: def!.id,
          workflowDefinitionRevision: def!.revision,
          workflowDefinitionRevisionId: def!.revisionId,
          status: "Pending",
          inputs: input.inputs,
          originContext: input.originContext,
          policies: input.policies,
          stepInstances: input.stepInstances.map((s) => ({
            stepId: s.stepId,
            stepIndex: s.stepIndex,
            generation: 1,
            status: "Pending",
            boundInputs: s.id === input.firstStepGeneration.stepInstanceId ? input.firstStepGeneration.inputs : {},
            ...(s.definitionStepId ? { definitionStepId: s.definitionStepId } : {}),
            ...(s.memberPosition !== undefined ? { memberPosition: s.memberPosition } : {}),
          })),
          createdAt: input.now.toISOString(),
          updatedAt: input.now.toISOString(),
        };
        runs.set(input.workflowRunId, runView);
        return runView;
      },
      async getWorkflowRun(id) { return runs.get(id) ?? null; },
      async assignStepOperationRun(input) {
        for (const gen of stepGenMap.values()) {
          if (gen.id === input.stepGenerationId) {
            gen.operationRunId = input.operationRunId;
            gen.status = "Running";
            for (const run of runs.values()) {
              const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
              if (step) {
                step.operationRunId = input.operationRunId;
                step.status = "Running";
              }
            }
          }
        }
      },
      async completeStepGeneration(input) {
        for (const gen of stepGenMap.values()) {
          if (gen.id === input.stepGenerationId) {
            gen.outputs = input.outputs;
            gen.status = "Succeeded";
            for (const run of runs.values()) {
              const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
              if (step) {
                step.status = "Succeeded";
                step.outputs = input.outputs;
              }
            }
          }
        }
      },
      async failStepGeneration(input) {
        for (const gen of stepGenMap.values()) {
          if (gen.id === input.stepGenerationId) {
            gen.status = "Failed";
            gen.statusReason = input.statusReason;
            for (const run of runs.values()) {
              const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
              if (step) {
                step.status = "Failed";
                step.statusReason = input.statusReason;
              }
            }
          }
        }
      },
      async cancelStepGeneration(input) {
        for (const gen of stepGenMap.values()) {
          if (gen.id === input.stepGenerationId) {
            gen.status = "Cancelled";
            gen.statusReason = input.statusReason;
          }
        }
      },
      async createNextStepGeneration(input) {
        for (const run of runs.values()) {
          const step = run.stepInstances.find((s) => `inst-${s.stepId}` === input.stepInstanceId || s.stepId === input.stepInstanceId);
          if (step) {
            step.generation = input.generation;
            step.status = input.status ?? "Pending";
            step.boundInputs = input.inputs;
            if (input.outputs) step.outputs = input.outputs;
            if (input.statusReason) step.statusReason = input.statusReason;
            stepGenMap.set(`${run.id}:${step.stepId}:${input.generation}`, {
              id: input.id,
              stepId: step.stepId,
              stepInstanceId: input.stepInstanceId,
              generation: input.generation,
              inputs: input.inputs,
              ...(input.outputs ? { outputs: input.outputs } : {}),
              status: input.status ?? "Pending",
              ...(input.statusReason ? { statusReason: input.statusReason } : {}),
            });
          }
        }
      },
      async findStepGenerationId(workflowRunId, stepId, generation) {
        return stepGenMap.get(`${workflowRunId}:${stepId}:${generation}`)?.id ?? null;
      },
      async findStepInstanceId(_workflowRunId, stepId) { return `inst-${stepId}`; },
    async updateStepGeneration(input) {
      const gen = stepGenMap.get(`${input.stepGenerationId}`);
      const row = gen ? [gen.id, gen.stepId, gen.generation, input.stepGenerationId] : undefined;
      void row;
      for (const candidate of stepGenMap.values()) {
        if (candidate.id !== input.stepGenerationId) continue;
        if (input.status !== undefined) candidate.status = input.status;
        if (input.outputs !== undefined) candidate.outputs = input.outputs;
        if (input.statusReason !== undefined) candidate.statusReason = input.statusReason;
        if (input.experimentId !== undefined) candidate.experimentId = input.experimentId;
        if (input.experimentCreated !== undefined) candidate.experimentCreated = input.experimentCreated;
      }
    },
    async getStepGeneration(workflowRunId, stepId, generation) {
      const gen = stepGenMap.get(`${workflowRunId}:${stepId}:${generation}`);
      if (!gen) return null;
      return {
        id: gen.id, stepId, generation, status: (gen.status ?? "Pending") as any,
        inputs: gen.inputs, outputs: gen.outputs ?? null, operationRunId: gen.operationRunId ?? null,
        experimentId: gen.experimentId ?? null, experimentCreated: gen.experimentCreated ?? false,
        selectionId: gen.selectionId ?? null,
      };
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
        const run = runs.get(input.workflowRunId);
        if (!run) return;
        run.status = "Succeeded";
        run.outputManifest = {
          schemaVersion: "workflow-output-manifest-v1",
          id: input.manifestId,
          workflowRunId: input.workflowRunId,
          outputs: input.outputs,
          createdAt: input.now.toISOString(),
        };
        run.updatedAt = input.now.toISOString();
      },
      async listActiveWorkflowRuns() {
        return Array.from(runs.values()).filter((r) => ["Pending", "Running"].includes(r.status)).map((r) => r.id);
      },
      async createMemberStepInstances(input) {
        const run = runs.get(input.workflowRunId);
        if (!run) return;
        for (const m of input.members) {
          run.stepInstances.push({
            stepId: m.stepId,
            stepIndex: m.stepIndex,
            generation: 1,
            status: "Pending",
            boundInputs: m.inputs,
            definitionStepId: m.definitionStepId,
            memberPosition: m.memberPosition,
          });
          stepGenMap.set(`${input.workflowRunId}:${m.stepId}:1`, {
            id: m.generationId,
            stepId: m.stepId,
            stepInstanceId: m.id,
            generation: 1,
            inputs: m.inputs,
            status: "Pending",
          });
        }
      },
      async markDownstreamGenerationsStale(input) {
        const run = runs.get(input.workflowRunId);
        if (!run) return;
        for (const step of run.stepInstances) {
          if (input.stepIds.includes(step.stepId) || (step.definitionStepId && input.stepIds.includes(step.definitionStepId))) {
            step.status = "Stale";
            const gen = stepGenMap.get(`${input.workflowRunId}:${step.stepId}:${step.generation}`);
            if (gen) gen.status = "Stale";
          }
        }
      },
      async requestHold(input) {
        const run = runs.get(input.workflowRunId);
        if (!run) return;
        run.holdRequested = true;
        if (input.atStepId) run.holdAtStepId = input.atStepId;
      },
      async clearHold(input) {
        const run = runs.get(input.workflowRunId);
        if (!run) return;
        delete run.holdRequested;
        delete run.holdAtStepId;
      },
      async clearOutputManifest(input) {
        const run = runs.get(input.workflowRunId);
        if (!run) return;
        delete run.outputManifest;
      },
      async getStepGenerations(workflowRunId, stepId) {
        const res: any[] = [];
        for (const [k, v] of stepGenMap.entries()) {
          if (k.startsWith(`${workflowRunId}:${stepId}:`)) {
            res.push({
              id: v.id,
              generation: v.generation,
              status: v.status ?? "Pending",
              inputs: v.inputs,
              outputs: v.outputs ?? null,
              operationRunId: v.operationRunId ?? null,
            });
          }
        }
        return res.sort((a, b) => b.generation - a.generation);
      },
    };
  }

  const opRuns = new Map<string, any>();
  const execution = {
    async start(input: any) {
      if (input.artifactId === "art-pdf-2") {
        const op = {
          id: input.operationRunId,
          status: "Failed",
          capability: input.capability,
          artifactId: input.artifactId,
          error: { code: "member_extract_failed", message: "Corrupted PDF member" },
        };
        opRuns.set(op.id, op);
        return op;
      }
      const op = {
        id: input.operationRunId,
        status: "Succeeded",
        capability: input.capability,
        artifactId: input.artifactId,
        outputs: input.capability === "ExtractDigitalPdf"
          ? {
              documentIr: `art-ir-for-${input.artifactId}`,
              markdown: `art-md-for-${input.artifactId}`,
            }
          : { markdown: `art-md-for-${input.artifactId}` },
      };
      opRuns.set(op.id, op);
      return op;
    },
    async get(input: any) {
      const op = opRuns.get(input.operationRunId);
      if (!op) throw new ExecutionError("operation_run_not_found");
      return op;
    },
  } as any;

  const bundleMembersMap = new Map<string, any[]>();
  bundleMembersMap.set("bundle-input-2", [
    { memberArtifactId: "art-pdf-1", position: 1, kind: "Member" },
    { memberArtifactId: "art-pdf-2", position: 2, kind: "Member" },
    { memberArtifactId: "art-pdf-3", position: 3, kind: "Member" },
  ]);

  let bundleCreatedCount = 0;
  const artifact = {
    async getAvailable(id: string) {
      return { id, storageKey: `storage/${id}`, mediaType: id.startsWith("bundle-") ? "application/vnd.personal-platform.artifact-bundle+json" : "application/pdf", sizeBytes: 100 };
    },
    async getBundleMembers(id: string) {
      return bundleMembersMap.get(id) ?? [];
    },
    async createBundle(input: any) {
      const bId = `bundle-out-${++bundleCreatedCount}`;
      bundleMembersMap.set(bId, input.members);
      return { id: bId, mediaType: input.mediaType, members: input.members };
    },
  } as any;

  // Case A: Threshold = 2 (2 of 3 succeed -> Succeeded)
  const serviceA = createWorkflowService({
    repository: makeRepo(),
    executionService: execution,
    artifactService: artifact,
    experimentService: unavailableDelegatedExperiments(),

    profileRevisionIsActive: async () => true,
    clock: () => new Date("2026-09-16T12:00:00Z"),
    createId: () => `uuid-${++genCounter}`,
  });

  const defThreshold2: WorkflowDefinitionPayload = {
    name: "collect-successful-pass",
    inputs: { inputBundle: { mediaType: "application/vnd.personal-platform.artifact-bundle+json" } },
    steps: [
      {
        id: "step-fanout",
        capability: "ExtractDigitalPdf",
        inputs: { inputArtifact: { from: "workflow_input", name: "inputBundle" } },
        fanOut: { overInput: "inputArtifact" },
        fanIn: { policy: "CollectSuccessful", successThreshold: 2 },
      },
      {
        id: "step-fanin",
        capability: "DeriveMarkdown",
        inputs: { inputArtifact: { from: "step_output", stepId: "step-fanout", outputName: "documentIr" } },
        dependsOn: ["step-fanout"],
        fanOut: { overInput: "inputArtifact" },
        fanIn: { policy: "AllRequired" },
      },
    ],
    outputs: {
      markdownBundle: { fromStepId: "step-fanin", fromOutputName: "markdown", mediaType: "application/vnd.personal-platform.artifact-bundle+json" },
    },
  };

  const pubA = await serviceA.publishDefinition({ commandId: "cmd-p-a", correlationId: "corr-1", definition: defThreshold2 });
  const runA = await serviceA.start({
    workflowRunId: "run-cs-pass",
    commandId: "cmd-s-a",
    correlationId: "corr-1",
    causationId: "cause-1",
    clientIdentityId: "client-1",
    workflowDefinitionId: pubA.workflowDefinition.id,
    inputs: { inputBundle: "bundle-input-2" },
  });

  assert.equal(runA.status, "Succeeded");
  assert.ok(runA.outputManifest);

  // Case B: Threshold = 3 (only 2 succeed -> fan_in_threshold_not_met -> Failed)
  const serviceB = createWorkflowService({
    repository: makeRepo(),
    executionService: execution,
    artifactService: artifact,
    experimentService: unavailableDelegatedExperiments(),

    profileRevisionIsActive: async () => true,
    clock: () => new Date("2026-09-16T12:00:00Z"),
    createId: () => `uuid-${++genCounter}`,
  });

  const defThreshold3: WorkflowDefinitionPayload = {
    ...defThreshold2,
    name: "collect-successful-fail",
    steps: [
      {
        ...defThreshold2.steps[0]!,
        fanIn: { policy: "CollectSuccessful", successThreshold: 3 },
      },
      defThreshold2.steps[1]!,
    ],
  };

  const pubB = await serviceB.publishDefinition({ commandId: "cmd-p-b", correlationId: "corr-2", definition: defThreshold3 });
  const runB = await serviceB.start({
    workflowRunId: "run-cs-fail",
    commandId: "cmd-s-b",
    correlationId: "corr-2",
    causationId: "cause-2",
    clientIdentityId: "client-1",
    workflowDefinitionId: pubB.workflowDefinition.id,
    inputs: { inputBundle: "bundle-input-2" },
  });

  assert.equal(runB.status, "Failed");
  assert.equal(runB.statusReason?.code, "fan_in_threshold_not_met");
  assert.equal(runB.outputManifest, undefined);
});

test("WorkflowService step rerun creates Generation G+1, marks downstream Stale, and preserves independent branches", async () => {
  const definitions = new Map<string, WorkflowDefinitionView>();
  const runs = new Map<string, WorkflowRunView>();
  const stepGenMap = new Map<string, any>();
  let genCounter = 0;

  const repo: WorkflowRepository = {
    async publishDefinition(input) {
      const view: WorkflowDefinitionView = {
        schemaVersion: "workflow-definition-v1",
        id: input.id,
        revision: 1,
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
    async getDefinitionByRevisionId(revId) {
      for (const d of definitions.values()) if (d.revisionId === revId) return d;
      return null;
    },
    async createWorkflowRun(input) {
      const def = await this.getDefinitionByRevisionId(input.definitionRevisionId);
      const firstInst = input.stepInstances[0]!;
      stepGenMap.set(`${input.workflowRunId}:${firstInst.stepId}:1`, {
        id: input.firstStepGeneration.id,
        stepId: firstInst.stepId,
        stepInstanceId: input.firstStepGeneration.stepInstanceId,
        generation: 1,
        inputs: input.firstStepGeneration.inputs,
        status: "Pending",
      });
      const runView: WorkflowRunView = {
        schemaVersion: "workflow-run-v1",
        id: input.workflowRunId,
        workflowDefinitionId: def!.id,
        workflowDefinitionRevision: def!.revision,
        workflowDefinitionRevisionId: def!.revisionId,
        status: "Pending",
        inputs: input.inputs,
        originContext: input.originContext,
        policies: input.policies,
        stepInstances: input.stepInstances.map((s) => ({
          stepId: s.stepId,
          stepIndex: s.stepIndex,
          generation: 1,
          status: "Pending",
          boundInputs: s.id === input.firstStepGeneration.stepInstanceId ? input.firstStepGeneration.inputs : {},
        })),
        createdAt: input.now.toISOString(),
        updatedAt: input.now.toISOString(),
      };
      runs.set(input.workflowRunId, runView);
      return runView;
    },
    async getWorkflowRun(id) { return runs.get(id) ?? null; },
    async assignStepOperationRun(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.operationRunId = input.operationRunId;
          gen.status = "Running";
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.operationRunId = input.operationRunId;
              step.status = "Running";
            }
          }
        }
      }
    },
    async completeStepGeneration(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.outputs = input.outputs;
          gen.status = "Succeeded";
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.status = "Succeeded";
              step.outputs = input.outputs;
            }
          }
        }
      }
    },
    async failStepGeneration(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.status = "Failed";
          gen.statusReason = input.statusReason;
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.status = "Failed";
              step.statusReason = input.statusReason;
            }
          }
        }
      }
    },
    async cancelStepGeneration(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.status = "Cancelled";
          gen.statusReason = input.statusReason;
        }
      }
    },
    async createNextStepGeneration(input) {
      for (const run of runs.values()) {
        const step = run.stepInstances.find((s) => `inst-${s.stepId}` === input.stepInstanceId || s.stepId === input.stepInstanceId);
        if (step) {
          step.generation = input.generation;
          step.status = input.status ?? "Pending";
          step.boundInputs = input.inputs;
          if (input.outputs) step.outputs = input.outputs;
          if (input.statusReason) step.statusReason = input.statusReason;
          stepGenMap.set(`${run.id}:${step.stepId}:${input.generation}`, {
            id: input.id,
            stepId: step.stepId,
            stepInstanceId: input.stepInstanceId,
            generation: input.generation,
            inputs: input.inputs,
            ...(input.outputs ? { outputs: input.outputs } : {}),
            status: input.status ?? "Pending",
            ...(input.statusReason ? { statusReason: input.statusReason } : {}),
          });
        }
      }
    },
    async findStepGenerationId(workflowRunId, stepId, generation) {
      return stepGenMap.get(`${workflowRunId}:${stepId}:${generation}`)?.id ?? null;
    },
    async findStepInstanceId(_workflowRunId, stepId) { return `inst-${stepId}`; },
    async updateStepGeneration(input) {
      const gen = stepGenMap.get(`${input.stepGenerationId}`);
      const row = gen ? [gen.id, gen.stepId, gen.generation, input.stepGenerationId] : undefined;
      void row;
      for (const candidate of stepGenMap.values()) {
        if (candidate.id !== input.stepGenerationId) continue;
        if (input.status !== undefined) candidate.status = input.status;
        if (input.outputs !== undefined) candidate.outputs = input.outputs;
        if (input.statusReason !== undefined) candidate.statusReason = input.statusReason;
        if (input.experimentId !== undefined) candidate.experimentId = input.experimentId;
        if (input.experimentCreated !== undefined) candidate.experimentCreated = input.experimentCreated;
      }
    },
    async getStepGeneration(workflowRunId, stepId, generation) {
      const gen = stepGenMap.get(`${workflowRunId}:${stepId}:${generation}`);
      if (!gen) return null;
      return {
        id: gen.id, stepId, generation, status: (gen.status ?? "Pending") as any,
        inputs: gen.inputs, outputs: gen.outputs ?? null, operationRunId: gen.operationRunId ?? null,
        experimentId: gen.experimentId ?? null, experimentCreated: gen.experimentCreated ?? false,
        selectionId: gen.selectionId ?? null,
      };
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
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      run.status = "Succeeded";
      run.outputManifest = {
        schemaVersion: "workflow-output-manifest-v1",
        id: input.manifestId,
        workflowRunId: input.workflowRunId,
        outputs: input.outputs,
        createdAt: input.now.toISOString(),
      };
      run.updatedAt = input.now.toISOString();
    },
    async listActiveWorkflowRuns() {
      return Array.from(runs.values()).filter((r) => ["Pending", "Running"].includes(r.status)).map((r) => r.id);
    },
    async createMemberStepInstances(_input) {},
    async markDownstreamGenerationsStale(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      for (const step of run.stepInstances) {
        if (input.stepIds.includes(step.stepId)) {
          step.status = "Stale";
          const gen = stepGenMap.get(`${input.workflowRunId}:${step.stepId}:${step.generation}`);
          if (gen) gen.status = "Stale";
        }
      }
    },
    async requestHold(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      run.holdRequested = true;
      if (input.atStepId) run.holdAtStepId = input.atStepId;
    },
    async clearHold(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      delete run.holdRequested;
      delete run.holdAtStepId;
    },
    async clearOutputManifest(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      delete run.outputManifest;
    },
    async getStepGenerations(workflowRunId, stepId) {
      const res: any[] = [];
      for (const [k, v] of stepGenMap.entries()) {
        if (k.startsWith(`${workflowRunId}:${stepId}:`)) {
          res.push({
            id: v.id,
            generation: v.generation,
            status: v.status ?? "Pending",
            inputs: v.inputs,
            outputs: v.outputs ?? null,
            operationRunId: v.operationRunId ?? null,
          });
        }
      }
      return res.sort((a, b) => b.generation - a.generation);
    },
  };

  const opRuns = new Map<string, any>();
  const execution = {
    async start(input: any) {
      const op = {
        id: input.operationRunId,
        status: "Succeeded",
        capability: input.capability,
        artifactId: input.artifactId,
        outputs: input.capability === "ExtractDigitalPdf"
          ? { documentIr: `art-ir-for-${input.artifactId}` }
          : { markdown: `art-md-for-${input.artifactId}` },
      };
      opRuns.set(op.id, op);
      return op;
    },
    async get(input: any) {
      const op = opRuns.get(input.operationRunId);
      if (!op) throw new ExecutionError("operation_run_not_found");
      return op;
    },
  } as any;

  const artifact = {
    async getAvailable(id: string) {
      return { id, storageKey: `storage/${id}`, mediaType: "application/pdf", sizeBytes: 100 };
    },
    async getBundleMembers() { return []; },
    async createBundle() { return { id: "bundle-dummy" }; },
  } as any;

  const service = createWorkflowService({
    repository: repo,
    executionService: execution,
    artifactService: artifact,
    experimentService: unavailableDelegatedExperiments(),

    profileRevisionIsActive: async () => true,
    clock: () => new Date("2026-09-16T12:00:00Z"),
    createId: () => `uuid-${++genCounter}`,
  });

  // Workflow Definition: step-a -> step-b (branch 1) -> step-d (downstream)
  //                  -> step-c (branch 2 independent)
  const branchedDefinition: WorkflowDefinitionPayload = {
    name: "diamond-workflow-definition",
    inputs: { inputPdf: { mediaType: "application/pdf" } },
    steps: [
      {
        id: "step-a",
        capability: "ExtractDigitalPdf",
        inputs: { inputArtifact: { from: "workflow_input", name: "inputPdf" } },
      },
      {
        id: "step-b",
        capability: "DeriveMarkdown",
        inputs: { inputArtifact: { from: "step_output", stepId: "step-a", outputName: "documentIr" } },
        dependsOn: ["step-a"],
      },
      {
        id: "step-c",
        capability: "ExtractDigitalPdf",
        inputs: { inputArtifact: { from: "workflow_input", name: "inputPdf" } },
      },
      {
        id: "step-d",
        capability: "DeriveMarkdown",
        inputs: { inputArtifact: { from: "step_output", stepId: "step-a", outputName: "documentIr" } },
        dependsOn: ["step-b"],
      },
    ],
    outputs: {
      outBranch1: { fromStepId: "step-d", fromOutputName: "markdown" },
      outBranch2: { fromStepId: "step-c", fromOutputName: "documentIr" },
    },
  };

  const pub = await service.publishDefinition({
    commandId: "cmd-pub-diamond",
    correlationId: "corr-diamond",
    definition: branchedDefinition,
  });

  const run = await service.start({
    workflowRunId: "run-diamond-1",
    commandId: "cmd-start-diamond",
    correlationId: "corr-diamond",
    causationId: "cause-diamond",
    clientIdentityId: "client-1",
    workflowDefinitionId: pub.workflowDefinition.id,
    inputs: { inputPdf: "art-pdf-root" },
  });

  assert.equal(run.status, "Succeeded");

  const stepA = run.stepInstances.find((s) => s.stepId === "step-a")!;
  const stepB = run.stepInstances.find((s) => s.stepId === "step-b")!;
  const stepC = run.stepInstances.find((s) => s.stepId === "step-c")!;
  const stepD = run.stepInstances.find((s) => s.stepId === "step-d")!;

  assert.equal(stepA.generation, 1);
  assert.equal(stepB.generation, 1);
  assert.equal(stepC.generation, 1);
  assert.equal(stepD.generation, 1);

  // Rerun step-b: must advance step-b to gen 2, mark downstream step-d Stale,
  // and leave independent branch step-c and upstream step-a in generation 1 untouched!
  const rerunResult = await service.rerunStep({
    commandId: "cmd-rerun-b",
    correlationId: "corr-rerun",
    clientIdentityId: "client-1",
    workflowRunId: run.id,
    stepId: "step-b",
  });

  assert.equal(rerunResult.status, "Succeeded");

  const updatedA = rerunResult.stepInstances.find((s) => s.stepId === "step-a")!;
  const updatedB = rerunResult.stepInstances.find((s) => s.stepId === "step-b")!;
  const updatedC = rerunResult.stepInstances.find((s) => s.stepId === "step-c")!;
  const updatedD = rerunResult.stepInstances.find((s) => s.stepId === "step-d")!;

  assert.equal(updatedA.generation, 1, "Upstream step-a must remain in Generation 1");
  assert.equal(updatedC.generation, 1, "Independent branch step-c must remain in Generation 1");
  assert.equal(updatedB.generation, 2, "Rerun step-b must advance to Generation 2");
  assert.equal(updatedD.generation, 2, "Downstream step-d must be rerun in Generation 2");
});

test("WorkflowService restorePreviousResult uses Result Cache to create G+1 Succeeded without running execution", async () => {
  const definitions = new Map<string, WorkflowDefinitionView>();
  const runs = new Map<string, WorkflowRunView>();
  const stepGenMap = new Map<string, any>();
  let genCounter = 0;

  const repo: WorkflowRepository = {
    async publishDefinition(input) {
      const view: WorkflowDefinitionView = {
        schemaVersion: "workflow-definition-v1",
        id: input.id,
        revision: 1,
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
    async getDefinitionByRevisionId(revId) {
      for (const d of definitions.values()) if (d.revisionId === revId) return d;
      return null;
    },
    async createWorkflowRun(input) {
      const def = await this.getDefinitionByRevisionId(input.definitionRevisionId);
      const firstInst = input.stepInstances[0]!;
      stepGenMap.set(`${input.workflowRunId}:${firstInst.stepId}:1`, {
        id: input.firstStepGeneration.id,
        stepId: firstInst.stepId,
        stepInstanceId: input.firstStepGeneration.stepInstanceId,
        generation: 1,
        inputs: input.firstStepGeneration.inputs,
        status: "Pending",
      });
      const runView: WorkflowRunView = {
        schemaVersion: "workflow-run-v1",
        id: input.workflowRunId,
        workflowDefinitionId: def!.id,
        workflowDefinitionRevision: def!.revision,
        workflowDefinitionRevisionId: def!.revisionId,
        status: "Pending",
        inputs: input.inputs,
        originContext: input.originContext,
        policies: input.policies,
        stepInstances: input.stepInstances.map((s) => ({
          stepId: s.stepId,
          stepIndex: s.stepIndex,
          generation: 1,
          status: "Pending",
          boundInputs: s.id === input.firstStepGeneration.stepInstanceId ? input.firstStepGeneration.inputs : {},
        })),
        createdAt: input.now.toISOString(),
        updatedAt: input.now.toISOString(),
      };
      runs.set(input.workflowRunId, runView);
      return runView;
    },
    async getWorkflowRun(id) { return runs.get(id) ?? null; },
    async assignStepOperationRun(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.operationRunId = input.operationRunId;
          gen.status = "Running";
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.operationRunId = input.operationRunId;
              step.status = "Running";
            }
          }
        }
      }
    },
    async completeStepGeneration(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.outputs = input.outputs;
          gen.status = "Succeeded";
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.status = "Succeeded";
              step.outputs = input.outputs;
            }
          }
        }
      }
    },
    async failStepGeneration(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.status = "Failed";
          gen.statusReason = input.statusReason;
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.status = "Failed";
              step.statusReason = input.statusReason;
            }
          }
        }
      }
    },
    async cancelStepGeneration(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.status = "Cancelled";
          gen.statusReason = input.statusReason;
        }
      }
    },
    async createNextStepGeneration(input) {
      for (const run of runs.values()) {
        const step = run.stepInstances.find((s) => `inst-${s.stepId}` === input.stepInstanceId || s.stepId === input.stepInstanceId);
        if (step) {
          step.generation = input.generation;
          step.status = input.status ?? "Pending";
          step.boundInputs = input.inputs;
          if (input.outputs) step.outputs = input.outputs;
          if (input.statusReason) step.statusReason = input.statusReason;
          stepGenMap.set(`${run.id}:${step.stepId}:${input.generation}`, {
            id: input.id,
            stepId: step.stepId,
            stepInstanceId: input.stepInstanceId,
            generation: input.generation,
            inputs: input.inputs,
            ...(input.outputs ? { outputs: input.outputs } : {}),
            status: input.status ?? "Pending",
            ...(input.statusReason ? { statusReason: input.statusReason } : {}),
          });
        }
      }
    },
    async findStepGenerationId(workflowRunId, stepId, generation) {
      return stepGenMap.get(`${workflowRunId}:${stepId}:${generation}`)?.id ?? null;
    },
    async findStepInstanceId(_workflowRunId, stepId) { return `inst-${stepId}`; },
    async updateStepGeneration(input) {
      const gen = stepGenMap.get(`${input.stepGenerationId}`);
      const row = gen ? [gen.id, gen.stepId, gen.generation, input.stepGenerationId] : undefined;
      void row;
      for (const candidate of stepGenMap.values()) {
        if (candidate.id !== input.stepGenerationId) continue;
        if (input.status !== undefined) candidate.status = input.status;
        if (input.outputs !== undefined) candidate.outputs = input.outputs;
        if (input.statusReason !== undefined) candidate.statusReason = input.statusReason;
        if (input.experimentId !== undefined) candidate.experimentId = input.experimentId;
        if (input.experimentCreated !== undefined) candidate.experimentCreated = input.experimentCreated;
      }
    },
    async getStepGeneration(workflowRunId, stepId, generation) {
      const gen = stepGenMap.get(`${workflowRunId}:${stepId}:${generation}`);
      if (!gen) return null;
      return {
        id: gen.id, stepId, generation, status: (gen.status ?? "Pending") as any,
        inputs: gen.inputs, outputs: gen.outputs ?? null, operationRunId: gen.operationRunId ?? null,
        experimentId: gen.experimentId ?? null, experimentCreated: gen.experimentCreated ?? false,
        selectionId: gen.selectionId ?? null,
      };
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
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      run.status = "Succeeded";
      run.outputManifest = {
        schemaVersion: "workflow-output-manifest-v1",
        id: input.manifestId,
        workflowRunId: input.workflowRunId,
        outputs: input.outputs,
        createdAt: input.now.toISOString(),
      };
      run.updatedAt = input.now.toISOString();
    },
    async listActiveWorkflowRuns() {
      return Array.from(runs.values()).filter((r) => ["Pending", "Running"].includes(r.status)).map((r) => r.id);
    },
    async createMemberStepInstances(_input) {},
    async markDownstreamGenerationsStale(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      for (const step of run.stepInstances) {
        if (input.stepIds.includes(step.stepId)) {
          step.status = "Stale";
          const gen = stepGenMap.get(`${input.workflowRunId}:${step.stepId}:${step.generation}`);
          if (gen) gen.status = "Stale";
        }
      }
    },
    async requestHold(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      run.holdRequested = true;
      if (input.atStepId) run.holdAtStepId = input.atStepId;
    },
    async clearHold(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      delete run.holdRequested;
      delete run.holdAtStepId;
    },
    async clearOutputManifest(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      delete run.outputManifest;
    },
    async getStepGenerations(workflowRunId, stepId) {
      const res: any[] = [];
      for (const [k, v] of stepGenMap.entries()) {
        if (k.startsWith(`${workflowRunId}:${stepId}:`)) {
          res.push({
            id: v.id,
            generation: v.generation,
            status: v.status ?? "Pending",
            inputs: v.inputs,
            outputs: v.outputs ?? null,
            operationRunId: v.operationRunId ?? null,
          });
        }
      }
      return res.sort((a, b) => b.generation - a.generation);
    },
  };

  let executionStartCount = 0;
  let cacheEntryValid = false;
  const opRuns = new Map<string, any>();
  const execution = {
    async start(input: any) {
      executionStartCount++;
      const op = {
        id: input.operationRunId,
        status: "Succeeded",
        capability: input.capability,
        artifactId: input.artifactId,
        outputs: input.capability === "ExtractDigitalPdf"
          ? { documentIr: `art-ir-gen1` }
          : { markdown: `art-md-gen1` },
      };
      opRuns.set(op.id, op);
      return op;
    },
    async get(input: any) {
      const op = opRuns.get(input.operationRunId);
      if (!op) throw new ExecutionError("operation_run_not_found");
      return op;
    },
    async hasValidCachedResult(input: any) {
      const op = opRuns.get(input.operationRunId);
      return cacheEntryValid
        && op?.status === "Succeeded"
        && Object.entries(input.expectedOutputs).every(([port, artifactId]) => op.outputs?.[port] === artifactId);
    },
  } as any;

  const artifact = {
    async getAvailable(id: string) {
      const mediaType = id.includes("ir")
        ? "application/vnd.ppp.document-ir+json"
        : id.includes("md")
          ? "text/markdown; charset=utf-8"
          : "application/pdf";
      return { id, storageKey: `storage/${id}`, mediaType, sizeBytes: 100 };
    },
    async getBundleMembers() { return []; },
    async createBundle() { return { id: "bundle-dummy" }; },
  } as any;

  const service = createWorkflowService({
    repository: repo,
    executionService: execution,
    artifactService: artifact,
    experimentService: unavailableDelegatedExperiments(),

    profileRevisionIsActive: async () => true,
    clock: () => new Date("2026-09-16T12:00:00Z"),
    createId: () => `uuid-${++genCounter}`,
  });

  const pub = await service.publishDefinition({
    commandId: "cmd-pub-linear",
    correlationId: "corr-1",
    definition: validLinearDefinition,
  });

  const run = await service.start({
    workflowRunId: "run-restore-test",
    commandId: "cmd-start-rest",
    correlationId: "corr-1",
    causationId: "cause-1",
    clientIdentityId: "client-1",
    workflowDefinitionId: pub.workflowDefinition.id,
    inputs: { inputPdf: "art-pdf-1" },
  });

  assert.equal(run.status, "Succeeded");
  assert.equal(executionStartCount, 2); // 2 steps executed

  await assert.rejects(
    service.restorePreviousResult({
      commandId: "cmd-restore-invalid-cache",
      correlationId: "corr-restore-invalid",
      clientIdentityId: "client-1",
      workflowRunId: run.id,
      stepId: "extract-digital",
    }),
    (error: unknown) => error instanceof WorkflowError && error.code === "invalid_result_cache",
  );

  // Now restore step-1 (extract-digital) from a verified Result Cache entry.
  cacheEntryValid = true;
  const restoreResult = await service.restorePreviousResult({
    commandId: "cmd-restore-step1",
    correlationId: "corr-restore",
    clientIdentityId: "client-1",
    workflowRunId: run.id,
    stepId: "extract-digital",
  });

  assert.equal(restoreResult.status, "Succeeded");
  const stepExtract = restoreResult.stepInstances.find((s) => s.stepId === "extract-digital")!;
  assert.equal(stepExtract.generation, 2);
  assert.equal(stepExtract.status, "Succeeded");
  assert.equal(stepExtract.outputs?.documentIr, "art-ir-gen1");
  // Execution service start count should only have increased by 1 (for downstream step-2 re-execution),
  // NOT for step-1 which was restored from cache!
  assert.equal(executionStartCount, 3);
});

test("WorkflowService enforces checkpoint hold and resume", async () => {
  const definitions = new Map<string, WorkflowDefinitionView>();
  const runs = new Map<string, WorkflowRunView>();
  const stepGenMap = new Map<string, any>();
  let genCounter = 0;
  let keepDerivationRunning = false;
  let afterStepCompleted: (() => Promise<void>) | undefined;

  const repo: WorkflowRepository = {
    async publishDefinition(input) {
      const view: WorkflowDefinitionView = {
        schemaVersion: "workflow-definition-v1",
        id: input.id,
        revision: 1,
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
    async getDefinitionByRevisionId(revId) {
      for (const d of definitions.values()) if (d.revisionId === revId) return d;
      return null;
    },
    async createWorkflowRun(input) {
      const def = await this.getDefinitionByRevisionId(input.definitionRevisionId);
      const firstInst = input.stepInstances[0]!;
      stepGenMap.set(`${input.workflowRunId}:${firstInst.stepId}:1`, {
        id: input.firstStepGeneration.id,
        stepId: firstInst.stepId,
        stepInstanceId: input.firstStepGeneration.stepInstanceId,
        generation: 1,
        inputs: input.firstStepGeneration.inputs,
        status: "Pending",
      });
      const runView: WorkflowRunView = {
        schemaVersion: "workflow-run-v1",
        id: input.workflowRunId,
        workflowDefinitionId: def!.id,
        workflowDefinitionRevision: def!.revision,
        workflowDefinitionRevisionId: def!.revisionId,
        status: "Pending",
        inputs: input.inputs,
        originContext: input.originContext,
        policies: input.policies,
        stepInstances: input.stepInstances.map((s) => ({
          stepId: s.stepId,
          stepIndex: s.stepIndex,
          generation: 1,
          status: "Pending",
          boundInputs: s.id === input.firstStepGeneration.stepInstanceId ? input.firstStepGeneration.inputs : {},
        })),
        createdAt: input.now.toISOString(),
        updatedAt: input.now.toISOString(),
      };
      runs.set(input.workflowRunId, runView);
      return runView;
    },
    async getWorkflowRun(id) { return structuredClone(runs.get(id) ?? null); },
    async assignStepOperationRun(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.operationRunId = input.operationRunId;
          gen.status = "Running";
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.operationRunId = input.operationRunId;
              step.status = "Running";
            }
          }
        }
      }
    },
    async completeStepGeneration(input) {
      for (const gen of stepGenMap.values()) {
        if (gen.id === input.stepGenerationId) {
          gen.outputs = input.outputs;
          gen.status = "Succeeded";
          for (const run of runs.values()) {
            const step = run.stepInstances.find((s) => s.stepId === gen.stepId);
            if (step) {
              step.status = "Succeeded";
              step.outputs = input.outputs;
            }
          }
        }
      }
      const callback = afterStepCompleted;
      afterStepCompleted = undefined;
      await callback?.();
    },
    async failStepGeneration(_input) {},
    async cancelStepGeneration(_input) {},
    async createNextStepGeneration(input) {
      for (const run of runs.values()) {
        const step = run.stepInstances.find((s) => `inst-${s.stepId}` === input.stepInstanceId || s.stepId === input.stepInstanceId);
        if (step) {
          step.generation = input.generation;
          step.status = input.status ?? "Pending";
          step.boundInputs = input.inputs;
          if (input.outputs) step.outputs = input.outputs;
          stepGenMap.set(`${run.id}:${step.stepId}:${input.generation}`, {
            id: input.id,
            stepId: step.stepId,
            stepInstanceId: input.stepInstanceId,
            generation: input.generation,
            inputs: input.inputs,
            ...(input.outputs ? { outputs: input.outputs } : {}),
            status: input.status ?? "Pending",
          });
        }
      }
    },
    async findStepGenerationId(workflowRunId, stepId, generation) {
      return stepGenMap.get(`${workflowRunId}:${stepId}:${generation}`)?.id ?? null;
    },
    async findStepInstanceId(_workflowRunId, stepId) { return `inst-${stepId}`; },
    async updateStepGeneration(input) {
      const gen = stepGenMap.get(`${input.stepGenerationId}`);
      const row = gen ? [gen.id, gen.stepId, gen.generation, input.stepGenerationId] : undefined;
      void row;
      for (const candidate of stepGenMap.values()) {
        if (candidate.id !== input.stepGenerationId) continue;
        if (input.status !== undefined) candidate.status = input.status;
        if (input.outputs !== undefined) candidate.outputs = input.outputs;
        if (input.statusReason !== undefined) candidate.statusReason = input.statusReason;
        if (input.experimentId !== undefined) candidate.experimentId = input.experimentId;
        if (input.experimentCreated !== undefined) candidate.experimentCreated = input.experimentCreated;
      }
    },
    async getStepGeneration(workflowRunId, stepId, generation) {
      const gen = stepGenMap.get(`${workflowRunId}:${stepId}:${generation}`);
      if (!gen) return null;
      return {
        id: gen.id, stepId, generation, status: (gen.status ?? "Pending") as any,
        inputs: gen.inputs, outputs: gen.outputs ?? null, operationRunId: gen.operationRunId ?? null,
        experimentId: gen.experimentId ?? null, experimentCreated: gen.experimentCreated ?? false,
        selectionId: gen.selectionId ?? null,
      };
    },
    async updateWorkflowRunStatus(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      run.status = input.status;
      if (input.currentStepId) run.currentStepId = input.currentStepId;
      if (input.statusReason) run.statusReason = input.statusReason;
      run.updatedAt = input.now.toISOString();
    },
    async completeWorkflowRun(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      run.status = "Succeeded";
      run.outputManifest = {
        schemaVersion: "workflow-output-manifest-v1",
        id: input.manifestId,
        workflowRunId: input.workflowRunId,
        outputs: input.outputs,
        createdAt: input.now.toISOString(),
      };
      run.updatedAt = input.now.toISOString();
    },
    async listActiveWorkflowRuns() { return []; },
    async createMemberStepInstances() {},
    async markDownstreamGenerationsStale() {},
    async requestHold(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      run.holdRequested = true;
      if (input.atStepId) run.holdAtStepId = input.atStepId;
    },
    async clearHold(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      delete run.holdRequested;
      delete run.holdAtStepId;
    },
    async clearOutputManifest(input) {
      const run = runs.get(input.workflowRunId);
      if (!run) return;
      delete run.outputManifest;
    },
    async getStepGenerations(workflowRunId, stepId) {
      const res: any[] = [];
      for (const [k, v] of stepGenMap.entries()) {
        if (k.startsWith(`${workflowRunId}:${stepId}:`)) {
          res.push({
            id: v.id,
            generation: v.generation,
            status: v.status ?? "Pending",
            inputs: v.inputs,
            outputs: v.outputs ?? null,
            operationRunId: v.operationRunId ?? null,
          });
        }
      }
      return res.sort((a, b) => b.generation - a.generation);
    },
  };

  const opRuns = new Map<string, any>();
  const execution = {
    async start(input: any) {
      const op = {
        id: input.operationRunId,
        status: input.capability === "ExtractDigitalPdf" || keepDerivationRunning ? "Running" : "Succeeded",
        capability: input.capability,
        artifactId: input.artifactId,
        outputs: input.capability === "ExtractDigitalPdf"
          ? { documentIr: "art-ir-1" }
          : { markdown: "art-md-1" },
      };
      opRuns.set(op.id, op);
      return op;
    },
    async get(input: any) {
      const op = opRuns.get(input.operationRunId);
      if (op && op.status === "Running" && !(keepDerivationRunning && op.capability === "DeriveMarkdown")) {
        op.status = "Succeeded";
      }
      return op;
    },
  } as any;

  const artifact = {
    async getAvailable(id: string) {
      return { id, storageKey: `storage/${id}`, mediaType: "application/pdf", sizeBytes: 100 };
    },
    async getBundleMembers() { return []; },
    async createBundle() { return { id: "bundle-dummy" }; },
  } as any;

  const service = createWorkflowService({
    repository: repo,
    executionService: execution,
    artifactService: artifact,
    experimentService: unavailableDelegatedExperiments(),

    profileRevisionIsActive: async () => true,
    clock: () => new Date("2026-09-16T12:00:00Z"),
    createId: () => `uuid-${++genCounter}`,
  });

  const checkpointDef: WorkflowDefinitionPayload = {
    ...validLinearDefinition,
    name: "checkpoint-workflow-definition",
    steps: [
      {
        ...validLinearDefinition.steps[0]!,
        checkpoint: true,
      },
      validLinearDefinition.steps[1]!,
    ],
  };

  const pub = await service.publishDefinition({
    commandId: "cmd-p-cp",
    correlationId: "corr-1",
    definition: checkpointDef,
  });

  // Request hold at checkpoint step
  const run = await service.start({
    workflowRunId: "run-hold-test",
    commandId: "cmd-start-hold",
    correlationId: "corr-1",
    causationId: "cause-1",
    clientIdentityId: "client-1",
    workflowDefinitionId: pub.workflowDefinition.id,
    inputs: { inputPdf: "art-pdf-1" },
  });

  // Since step-1 has checkpoint: true, explicit hold request at checkpoint is permitted:
  await service.hold({
    commandId: "cmd-hold-req",
    correlationId: "corr-hold",
    clientIdentityId: "client-1",
    workflowRunId: run.id,
    atStepId: "extract-digital",
  });

  const heldRun = await service.get({ clientIdentityId: "client-1", workflowRunId: run.id });
  assert.equal(heldRun.holdRequested, true);

  // Reject hold on non-checkpoint step
  await assert.rejects(
    service.hold({
      commandId: "cmd-hold-bad",
      correlationId: "corr-hold-bad",
      clientIdentityId: "client-1",
      workflowRunId: run.id,
      atStepId: "derive-markdown",
    }),
    (err: unknown) => err instanceof WorkflowError && err.code === "invalid_checkpoint",
  );

  // Resume clears hold and finishes workflow
  const resumedRun = await service.resume({
    commandId: "cmd-resume-req",
    correlationId: "corr-resume",
    clientIdentityId: "client-1",
    workflowRunId: run.id,
  });

  assert.equal(resumedRun.status, "Succeeded");
  assert.equal(resumedRun.holdRequested, undefined);
  assert.ok(resumedRun.outputManifest);

  // Default hold must wait for the next checkpoint, not revisit the one
  // already passed while the next operation remains running.
  keepDerivationRunning = true;
  const twoCheckpoints = await service.publishDefinition({
    commandId: "cmd-two-checkpoints", correlationId: "corr-two",
    definition: { ...checkpointDef, name: "two-checkpoints",
      steps: checkpointDef.steps.map((step) => ({ ...step, checkpoint: true })) },
  });
  const laterRun = await service.start({
    workflowRunId: "run-later-checkpoint", commandId: "cmd-start-later", correlationId: "corr-two",
    causationId: "cause-two", clientIdentityId: "client-1",
    workflowDefinitionId: twoCheckpoints.workflowDefinition.id, inputs: { inputPdf: "art-pdf-1" },
  });
  const runningLater = await service.get({ clientIdentityId: "client-1", workflowRunId: laterRun.id });
  assert.equal(runningLater.currentStepId, "derive-markdown");
  const pendingHold = await service.hold({
    workflowRunId: laterRun.id, clientIdentityId: "client-1", commandId: "cmd-hold-later", correlationId: "corr-two",
  });
  assert.equal(pendingHold.status, "Running");
  keepDerivationRunning = false;
  const heldLater = await service.get({ clientIdentityId: "client-1", workflowRunId: laterRun.id });
  assert.equal(heldLater.status, "Held");
  assert.equal(heldLater.currentStepId, "derive-markdown");

  // A concurrent hold arrives after the checkpoint generation completes but
  // before its caller advances the run. Repository reads return snapshots,
  // matching PostgreSQL rather than sharing mutable objects with the service.
  const lastCheckpoint = await service.publishDefinition({
    commandId: "cmd-p-last", correlationId: "corr-last",
    definition: {
      ...checkpointDef, name: "last-checkpoint",
      steps: [checkpointDef.steps[0]!],
      outputs: { documentIr: { fromStepId: "extract-digital", fromOutputName: "documentIr",
        mediaType: "application/vnd.personal-platform.document-ir+json" } },
    },
  });
  const racingRun = await service.start({
    workflowRunId: "run-racing-hold", commandId: "cmd-start-racing", correlationId: "corr-racing",
    causationId: "cause-racing", clientIdentityId: "client-1",
    workflowDefinitionId: lastCheckpoint.workflowDefinition.id, inputs: { inputPdf: "art-pdf-1" },
  });
  afterStepCompleted = async () => {
    const accepted = await service.hold({
      workflowRunId: racingRun.id, clientIdentityId: "client-1", atStepId: "extract-digital",
      commandId: "cmd-racing-hold", correlationId: "corr-racing",
    });
    assert.equal(accepted.status, "Held");
  };
  const heldAfterCompletion = await service.get({ clientIdentityId: "client-1", workflowRunId: racingRun.id });
  assert.equal(heldAfterCompletion.status, "Held");
  assert.equal(heldAfterCompletion.outputManifest, undefined);
  const resumedAfterCompletion = await service.resume({
    workflowRunId: racingRun.id, clientIdentityId: "client-1",
    commandId: "cmd-racing-resume", correlationId: "corr-racing",
  });
  assert.equal(resumedAfterCompletion.status, "Succeeded");
});

test("Workflow HTTP API exposes cancellation, hold, resume, rerun, and restore endpoints", async () => {
  const runs = new Map<string, any>();
  const runId = createUuidV7();
  runs.set(runId, {
    id: runId,
    status: "Running",
    workflowDefinitionId: createUuidV7(),
    stepInstances: [
      { stepId: "step-1", generation: 1, status: "Succeeded" },
    ],
  });

  const mockPlatform: PlatformInterface = {
    openOwnerSession: async () => { throw new Error("unused"); },
    applyResultSelection: async () => { throw new Error("unused"); },
    getClientCapabilities: async () => { throw new Error("unused"); },
    getPlatformStatus: async () => { throw new Error("unused"); },
    createIngestionSession: async () => { throw new Error("unused"); },
    fetchIngestionSource: async () => { throw new Error("unused"); },
    uploadIngestionPayload: async () => { throw new Error("unused"); },
    finalizeIngestion: async () => { throw new Error("unused"); },
    getIngestionRequest: async () => { throw new Error("unused"); },
    createDownloadGrant: async () => { throw new Error("unused"); },
    downloadArtifact: async () => { throw new Error("unused"); },
    getArtifact: async () => { throw new Error("unused"); },
    setArtifactPin: async () => { throw new Error("unused"); },
    previewArtifactRetention: async () => { throw new Error("unused"); },
    getArtifactDisplay: async () => { throw new Error("unused"); },
    updateArtifactDisplay: async () => { throw new Error("unused"); },
    requestArtifactDeletion: async () => { throw new Error("unused"); },
    restoreArtifact: async () => { throw new Error("unused"); },
    purgeArtifactNow: async () => { throw new Error("unused"); },
    startOperationRun: async () => { throw new Error("unused"); },
    getOperationRun: async () => { throw new Error("unused"); },
    getOperationRunDiagnostics: async () => { throw new Error("unused"); },
    getOperationRunEvents: async () => { throw new Error("unused"); },
    requestOperationCancellation: async () => { throw new Error("unused"); },
    getProviderCatalog: async () => { throw new Error("unused"); },
    setOwnerDefault: async () => { throw new Error("unused"); },
    attemptPdfRecovery: async () => { throw new Error("unused"); },
    getRecoveryAttempts: async () => { throw new Error("unused"); },
    getRecoveryAttempt: async () => { throw new Error("unused"); },
    getPartialRecoveryReport: async () => { throw new Error("unused"); },
    publishWorkflowDefinition: async () => { throw new Error("unused"); },
    getWorkflowDefinition: async () => { throw new Error("unused"); },
    startWorkflowRun: async () => { throw new Error("unused"); },
    getWorkflowRun: async ({ workflowRunId }) => {
      const r = runs.get(workflowRunId);
      if (!r) throw new WorkflowError("workflow_run_not_found");
      return r;
    },
    cancelWorkflowRun: async ({ workflowRunId }) => {
      const r = runs.get(workflowRunId);
      if (!r) throw new WorkflowError("workflow_run_not_found");
      r.status = "Cancelled";
      return { ...r, commandReceipt: { schemaVersion: "command-receipt-v1", commandId: "c1", correlationId: "corr", status: "Accepted", resource: { type: "WorkflowRun", id: r.id, queryHref: `/workflow-runs/${r.id}` } } };
    },
    holdWorkflowRun: async ({ workflowRunId, atStepId }) => {
      const r = runs.get(workflowRunId);
      if (!r) throw new WorkflowError("workflow_run_not_found");
      if (atStepId === "non-checkpoint") throw new WorkflowError("invalid_checkpoint", "Not a checkpoint.");
      r.status = "Held";
      return { ...r, commandReceipt: { schemaVersion: "command-receipt-v1", commandId: "h1", correlationId: "corr", status: "Accepted", resource: { type: "WorkflowRun", id: r.id, queryHref: `/workflow-runs/${r.id}` } } };
    },
    resumeWorkflowRun: async ({ workflowRunId }) => {
      const r = runs.get(workflowRunId);
      if (!r) throw new WorkflowError("workflow_run_not_found");
      r.status = "Running";
      return { ...r, commandReceipt: { schemaVersion: "command-receipt-v1", commandId: "res1", correlationId: "corr", status: "Accepted", resource: { type: "WorkflowRun", id: r.id, queryHref: `/workflow-runs/${r.id}` } } };
    },
    rerunWorkflowStep: async ({ workflowRunId, stepId }) => {
      const r = runs.get(workflowRunId);
      if (!r) throw new WorkflowError("workflow_run_not_found");
      if (stepId === "running-step") throw new WorkflowError("step_already_running", "Step is currently running.");
      if (stepId !== "step-1") throw new WorkflowError("step_not_found");
      return { ...r, commandReceipt: { schemaVersion: "command-receipt-v1", commandId: "rr1", correlationId: "corr", status: "Accepted", resource: { type: "WorkflowRun", id: r.id, queryHref: `/workflow-runs/${r.id}` } } };
    },
    restoreWorkflowStepResult: async ({ workflowRunId, stepId, targetGeneration }) => {
      const r = runs.get(workflowRunId);
      if (!r) throw new WorkflowError("workflow_run_not_found");
      if (stepId === "running-step") throw new WorkflowError("step_already_running", "Step is currently running.");
      if (stepId === "bad-cache") throw new WorkflowError("invalid_result_cache", "Artifact missing in cache.");
      if (stepId !== "step-1") throw new WorkflowError("step_not_found");
      return { ...r, commandReceipt: { schemaVersion: "command-receipt-v1", commandId: "rst1", correlationId: "corr", status: "Accepted", resource: { type: "WorkflowRun", id: r.id, queryHref: `/workflow-runs/${r.id}` } } };
    },
    createCollection: async () => { throw new Error("unused"); },
    getCollection: async () => { throw new Error("unused"); },
    listCollections: async () => { throw new Error("unused"); },
    addDocumentToCollection: async () => { throw new Error("unused"); },
    removeDocumentFromCollection: async () => { throw new Error("unused"); },
    rebuildCollectionIndex: async () => { throw new Error("unused"); },
    reconcileCollectionIndex: async () => { throw new Error("unused"); },
    searchCollection: async () => { throw new Error("unused"); },
    createExperiment: async () => { throw new Error("unused"); },
    getExperiment: async () => { throw new Error("unused"); },
    startExperiment: async () => { throw new Error("unused"); },
    cancelExperiment: async () => { throw new Error("unused"); },
    createManualReview: async () => { throw new Error("unused"); },
    getManualReview: async () => { throw new Error("unused"); },
    recordManualJudgment: async () => { throw new Error("unused"); },
    createResultSelection: async () => { throw new Error("unused"); },
    getResultSelections: async () => { throw new Error("unused"); },
    createPromotionProposal: async () => { throw new Error("unused"); },
    getPromotionProposal: async () => { throw new Error("unused"); },
    applyPromotion: async () => { throw new Error("unused"); },
    getCorpusRevision: async () => { throw new Error("unused"); },
    registerCorpusCase: async () => { throw new Error("unused"); },
    createCorpusReport: async () => { throw new Error("unused"); },
    getCorpusReport: async () => { throw new Error("unused"); },
    publishCorpusReport: async () => { throw new Error("unused"); },
    recordCaseAdjudication: async () => { throw new Error("unused"); },
  };

  const server = createApiServer({
    platform: mockPlatform,
    queryHealth: async () => ({
      status: "ready",
      databaseMigration: "0024_branched_workflow",
      services: { api: "available", database: "available", cache: "available" },
    }),
  });

  const address = await new Promise<string>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (typeof addr === "object" && addr !== null) {
        resolve(`http://127.0.0.1:${addr.port}`);
      }
    });
  });

  try {
    // 1. Hold
    const holdRes = await fetch(`${address}/workflow-runs/${runId}/hold`, {
      method: "POST",
      headers: { authorization: "Bearer valid", "idempotency-key": "cmd-h1" },
    });
    assert.equal(holdRes.status, 200);
    const holdBody = await holdRes.json() as { status: string };
    assert.equal(holdBody.status, "Held");

    // 1b. Hold on non-checkpoint returns 400 invalid_checkpoint
    const badHoldRes = await fetch(`${address}/workflow-runs/${runId}/hold`, {
      method: "POST",
      headers: { authorization: "Bearer valid", "content-type": "application/json", "idempotency-key": "cmd-h-bad" },
      body: JSON.stringify({ atStepId: "non-checkpoint" }),
    });
    assert.equal(badHoldRes.status, 400);

    // 2. Resume
    const resumeRes = await fetch(`${address}/workflow-runs/${runId}/resume`, {
      method: "POST",
      headers: { authorization: "Bearer valid", "idempotency-key": "cmd-res1" },
    });
    assert.equal(resumeRes.status, 200);
    const resumeBody = await resumeRes.json() as { status: string };
    assert.equal(resumeBody.status, "Running");

    // 3. Rerun step
    const rerunRes = await fetch(`${address}/workflow-runs/${runId}/steps/step-1/rerun`, {
      method: "POST",
      headers: { authorization: "Bearer valid", "idempotency-key": "cmd-rr1" },
    });
    assert.equal(rerunRes.status, 200);

    // 3b. Rerun on already running step returns 409 step_already_running
    const runningRerunRes = await fetch(`${address}/workflow-runs/${runId}/steps/running-step/rerun`, {
      method: "POST",
      headers: { authorization: "Bearer valid", "idempotency-key": "cmd-rr-run" },
    });
    assert.equal(runningRerunRes.status, 409);

    // 4. Restore step
    const restoreRes = await fetch(`${address}/workflow-runs/${runId}/steps/step-1/restore`, {
      method: "POST",
      headers: { authorization: "Bearer valid", "idempotency-key": "cmd-rst1" },
    });
    assert.equal(restoreRes.status, 200);

    // 4b. Restore with explicit valid targetGeneration
    const restoreGenRes = await fetch(`${address}/workflow-runs/${runId}/steps/step-1/restore`, {
      method: "POST",
      headers: { authorization: "Bearer valid", "content-type": "application/json", "idempotency-key": "cmd-rst-gen" },
      body: JSON.stringify({ targetGeneration: 2 }),
    });
    assert.equal(restoreGenRes.status, 200);

    // 4c. Restore with invalid targetGeneration returns 400
    const badTargetGenRes = await fetch(`${address}/workflow-runs/${runId}/steps/step-1/restore`, {
      method: "POST",
      headers: { authorization: "Bearer valid", "content-type": "application/json", "idempotency-key": "cmd-rst-bad-gen" },
      body: JSON.stringify({ targetGeneration: -1 }),
    });
    assert.equal(badTargetGenRes.status, 400);

    // 4d. Restore on already running step returns 409
    const runningRestoreRes = await fetch(`${address}/workflow-runs/${runId}/steps/running-step/restore`, {
      method: "POST",
      headers: { authorization: "Bearer valid", "idempotency-key": "cmd-rst-running" },
    });
    assert.equal(runningRestoreRes.status, 409);

    // 4e. Restore on invalid result cache returns 422
    const badCacheRestoreRes = await fetch(`${address}/workflow-runs/${runId}/steps/bad-cache/restore`, {
      method: "POST",
      headers: { authorization: "Bearer valid", "idempotency-key": "cmd-rst-bad-cache" },
    });
    assert.equal(badCacheRestoreRes.status, 422);

    // 5. Cancel
    const cancelRes = await fetch(`${address}/workflow-runs/${runId}/cancel`, {
      method: "POST",
      headers: { authorization: "Bearer valid", "idempotency-key": "cmd-c1" },
    });
    assert.equal(cancelRes.status, 200);
    const cancelBody = await cancelRes.json() as { status: string };
    assert.equal(cancelBody.status, "Cancelled");

    // 6. Unknown step on rerun returns 404
    const badStepRes = await fetch(`${address}/workflow-runs/${runId}/steps/unknown-step/rerun`, {
      method: "POST",
      headers: { authorization: "Bearer valid", "idempotency-key": "cmd-rr2" },
    });
    assert.equal(badStepRes.status, 404);
  } finally {
    server.close();
  }
});
