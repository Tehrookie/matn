import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ExecutionOutcome, WorkflowExperimentVariant } from "../experiments/types.js";
import {
  ExecutionError,
  type OperationRunView,
  type createExecutionService,
} from "../execution/service.js";
import { ArtifactError, type createArtifactService } from "../artifacts/service.js";
import type { PlatformAction } from "../security/access.js";
import type { ExperimentOrigin, ExperimentView, ResultSelectionRecord } from "../experiments/types.js";
import {
  areMediaTypesCompatible,
  validateWorkflowDefinition,
  CAPABILITY_CONTRACTS,
  EXPERIMENT_STEP_INPUT_PORT,
  EXPERIMENT_STEP_OUTPUT_PORT,
  RESULT_SELECTION_GATE_INPUT_PORT,
  RESULT_SELECTION_GATE_OUTPUT_PORT,
  stepKindOf,
  stepPortContract,
  type WorkflowDefinitionPayload,
  type WorkflowStepDefinition,
  type WorkflowStepKind,
} from "./workflow.js";

export class WorkflowError extends Error {
  constructor(
    public readonly code:
      | "workflow_definition_not_found"
      | "invalid_workflow_definition"
      | "workflow_run_not_found"
      | "missing_required_input"
      | "input_artifact_not_found"
      | "input_artifact_incompatible"
      | "invalid_workflow_policy"
      | "invalid_workflow_profile"
      | "workflow_execution_failed"
      | "invalid_cancellation_reason"
      | "workflow_run_held"
      | "invalid_checkpoint"
      | "invalid_workflow_state"
      | "step_not_found"
      | "step_already_running"
      | "invalid_restore_target"
      | "invalid_result_cache"
      | "invalid_fan_out_bundle"
      | "fan_in_threshold_not_met"
      | "experiment_delegation_unavailable"
      | "experiment_delegation_failed"
      | "invalid_result_selection_gate"
      | "result_selection_mismatch"
      | "result_selection_unchanged"
      | "result_selection_artifact_unavailable",
    message?: string,
  ) {
    super(message ?? code);
    this.name = "WorkflowError";
  }
}

export interface WorkflowDefinitionView {
  schemaVersion: "workflow-definition-v1";
  id: string;
  revision: number;
  revisionId: string;
  displayName: string;
  description?: string;
  state: "Active" | "Retired";
  definition: WorkflowDefinitionPayload;
  createdAt: string;
}

export type WorkflowStepInstanceStatus =
  | "Pending"
  | "Running"
  | "AwaitingApproval"
  | "AwaitingSelection"
  | "Succeeded"
  | "Failed"
  | "Cancelled"
  | "Stale";

export interface WorkflowStepInstanceView {
  stepId: string;
  stepIndex: number;
  definitionStepId?: string;
  memberPosition?: number;
  generation: number;
  status: WorkflowStepInstanceStatus;
  operationRunId?: string;
  /**
   * The delegated Experiment identity of an Experiment Step. The Workflow holds only
   * this reference: the Experiment owns its Trials and Operation Runs.
   */
  experimentId?: string;
  /**
   * The single Result Selection identity pinned by a Result Selection Gate
   * generation. The gate never follows a newer selection implicitly.
   */
  selectionId?: string;
  boundInputs: Record<string, string>;
  outputs?: Record<string, string>;
  statusReason?: {
    kind: string;
    code: string;
    message: string;
  };
}

export interface WorkflowOutputManifestView {
  schemaVersion: "workflow-output-manifest-v1";
  id: string;
  workflowRunId: string;
  outputs: Record<string, string>;
  createdAt: string;
}

export interface WorkflowRunView {
  schemaVersion: "workflow-run-v1";
  id: string;
  workflowDefinitionId: string;
  workflowDefinitionRevision: number;
  workflowDefinitionRevisionId: string;
  status: "Pending" | "Running" | "Held" | "Succeeded" | "Failed" | "Cancelled";
  currentStepId?: string;
  holdRequested?: boolean;
  holdAtStepId?: string;
  statusReason?: {
    kind: string;
    code: string;
    message: string;
  };
  progress?: {
    stepId: string;
    phase: string;
    completed?: number;
    total?: number;
    unit?: string;
    updatedAt: string;
  };
  inputs: Record<string, string>;
  originContext: {
    correlationId: string;
    causationId: string;
    clientIdentityId: string;
  };
  policies: Record<string, unknown>;
  stepInstances: WorkflowStepInstanceView[];
  outputManifest?: WorkflowOutputManifestView;
  error?: {
    code: string;
    message: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowTrialContext {
  experimentId: string;
  catalogSnapshotIds: Record<string, string>;
}

export interface WorkflowTrialObservation {
  workflowRunId: string;
  status: WorkflowRunView["status"] | "AwaitingApproval";
  reason?: { code: string; message: string } | undefined;
  executionOutcome?: ExecutionOutcome | undefined;
}

export interface CommandReceipt {
  schemaVersion: "command-receipt-v1";
  commandId: string;
  correlationId: string;
  status: "Accepted" | "Rejected" | "Completed";
  resource: {
    type: string;
    id: string;
    queryHref: string;
  };
}

export interface PublishWorkflowDefinitionReceipt {
  commandReceipt: CommandReceipt;
  workflowDefinition: WorkflowDefinitionView;
}

export interface StartWorkflowRunReceipt extends WorkflowRunView {
  commandReceipt: CommandReceipt;
}

export interface CancelWorkflowRunReceipt extends WorkflowRunView {
  commandReceipt: CommandReceipt;
}

export interface HoldWorkflowRunReceipt extends WorkflowRunView {
  commandReceipt: CommandReceipt;
}

export interface ResumeWorkflowRunReceipt extends WorkflowRunView {
  commandReceipt: CommandReceipt;
}

export interface RerunWorkflowStepReceipt extends WorkflowRunView {
  commandReceipt: CommandReceipt;
}

export interface RestoreWorkflowStepResultReceipt extends WorkflowRunView {
  commandReceipt: CommandReceipt;
}

export interface ApplyResultSelectionReceipt extends WorkflowRunView {
  /**
   * The exact Result Selection identity pinned by the new gate generation, so the
   * Owner can see which decision the continuation is running under.
   */
  appliedSelection: {
    selectionId: string;
    experimentId: string;
    variantId: string;
    caseId: string | null;
    artifactId: string;
    targetPurpose: string;
    reason: string;
    generation: number;
  };
  commandReceipt: CommandReceipt;
}

export interface WorkflowStepGenerationRecord {
  id: string;
  stepId: string;
  generation: number;
  status: WorkflowStepInstanceStatus;
  inputs: Record<string, string>;
  outputs: Record<string, string> | null;
  operationRunId: string | null;
  experimentId: string | null;
  /** True once the delegated Experiment identity has been created in Experiments. */
  experimentCreated: boolean;
  selectionId: string | null;
}

/**
 * The narrow Experiments seam a Workflow needs in order to delegate a comparison
 * and to resolve one pinned Result Selection. The Workflow never starts a Trial or
 * an Operation Run of a delegated Experiment.
 */
export interface DelegatedExperimentInterface {
  create(input: {
    id?: string;
    clientIdentityId: string;
    manifest: unknown;
    origin?: ExperimentOrigin;
  }): Promise<ExperimentView>;
  get(input: { experimentId: string }): Promise<ExperimentView>;
  getResultSelection(input: { selectionId: string }): Promise<ResultSelectionRecord>;
}

export interface WorkflowRepository {
  publishDefinition(input: {
    id: string;
    displayName: string;
    description?: string;
    definition: WorkflowDefinitionPayload;
    revisionId: string;
    commandId: string;
    now: Date;
  }): Promise<WorkflowDefinitionView>;
  getDefinition(id: string, revision?: number): Promise<WorkflowDefinitionView | null>;
  getDefinitionByRevisionId(revisionId: string): Promise<WorkflowDefinitionView | null>;
  createWorkflowRun(input: {
    workflowRunId: string;
    definitionRevisionId: string;
    clientIdentityId: string;
    inputs: Record<string, string>;
    originContext: WorkflowRunView["originContext"];
    policies: Record<string, unknown>;
    stepInstances: Array<{ id: string; stepId: string; stepIndex: number; definitionStepId?: string; memberPosition?: number }>;
    firstStepGeneration: { id: string; stepInstanceId: string; inputs: Record<string, string> };
    now: Date;
  }): Promise<WorkflowRunView>;
  getWorkflowRun(id: string, clientIdentityId?: string): Promise<WorkflowRunView | null>;
  assignStepOperationRun(input: { stepGenerationId: string; operationRunId: string; now: Date }): Promise<boolean | void>;
  completeStepGeneration(input: { stepGenerationId: string; outputs: Record<string, string>; now: Date }): Promise<boolean | void>;
  failStepGeneration(input: {
    stepGenerationId: string;
    statusReason: { kind: string; code: string; message: string };
    now: Date;
  }): Promise<boolean | void>;
  cancelStepGeneration(input: {
    stepGenerationId: string;
    statusReason: { kind: string; code: string; message: string };
    now: Date;
  }): Promise<boolean | void>;
  createNextStepGeneration(input: {
    id: string;
    stepInstanceId: string;
    generation: number;
    inputs: Record<string, string>;
    status?: WorkflowStepInstanceStatus;
    outputs?: Record<string, string>;
    statusReason?: { kind: string; code: string; message: string };
    experimentId?: string;
    experimentCreated?: boolean;
    selectionId?: string;
    now: Date;
  }): Promise<void>;
  /** Commit the Owner's selection and dependent invalidation in one transaction. */
  applyResultSelectionTransition?(input: {
    workflowRunId: string;
    stepInstanceId: string;
    stepId: string;
    expectedGeneration: number;
    nextGeneration: number;
    generationId: string;
    selectionId: string;
    experimentId: string;
    artifactId: string;
    downstreamStepIds: string[];
    statusReason: { kind: string; code: string; message: string };
    now: Date;
  }): Promise<void>;
  /** Durable cancellation work left by superseded step generations. */
  listStaleOperationRunIds?(workflowRunId: string, activeIds?: readonly string[]): Promise<string[]>;
  /**
   * Appends or updates the durable state of the current generation without opening a
   * new one. Used by steps that wait on an Owner decision rather than an Operation Run.
   */
  updateStepGeneration(input: {
    stepGenerationId: string;
    status?: WorkflowStepInstanceStatus;
    outputs?: Record<string, string>;
    statusReason?: { kind: string; code: string; message: string };
    experimentId?: string;
    experimentCreated?: boolean;
    now: Date;
  }): Promise<boolean | void>;
  findStepGenerationId(workflowRunId: string, stepId: string, generation: number): Promise<string | null>;
  getStepGeneration(workflowRunId: string, stepId: string, generation: number): Promise<WorkflowStepGenerationRecord | null>;
  findStepInstanceId(workflowRunId: string, stepId: string): Promise<string>;
  updateWorkflowRunStatus(input: {
    workflowRunId: string;
    status: WorkflowRunView["status"];
    currentStepId?: string;
    statusReason?: { kind: string; code: string; message: string };
    error?: { code: string; message: string };
    expectedStepGenerationId?: string;
    now: Date;
  }): Promise<void>;
  completeWorkflowRun(input: {
    workflowRunId: string;
    manifestId: string;
    outputs: Record<string, string>;
    expectedSteps?: Array<{ stepId: string; generation: number; status: WorkflowStepInstanceStatus }>;
    now: Date;
  }): Promise<boolean | void>;
  listActiveWorkflowRuns(cancelledIds?: readonly string[]): Promise<string[]>;
  createMemberStepInstances(input: {
    workflowRunId: string;
    members: Array<{
      id: string;
      stepId: string;
      stepIndex: number;
      definitionStepId: string;
      memberPosition: number;
      generationId: string;
      inputs: Record<string, string>;
    }>;
    now: Date;
  }): Promise<void>;
  markDownstreamGenerationsStale(input: {
    workflowRunId: string;
    stepIds: string[];
    now: Date;
  }): Promise<void>;
  requestHold(input: {
    workflowRunId: string;
    atStepId?: string;
    now: Date;
  }): Promise<boolean | void>;
  clearHold(input: {
    workflowRunId: string;
    now: Date;
  }): Promise<void>;
  clearOutputManifest(input: {
    workflowRunId: string;
    now: Date;
  }): Promise<void>;
  getStepGenerations(workflowRunId: string, stepId: string): Promise<Array<{
    id: string;
    generation: number;
    status: string;
    inputs: Record<string, string>;
    outputs: Record<string, string> | null;
    operationRunId: string | null;
    statusReason?: { kind: string; code: string; message: string } | undefined;
    experimentId?: string | null;
    selectionId?: string | null;
  }>>;
}

export interface WorkflowServiceDependencies {
  repository: WorkflowRepository;
  executionService: ReturnType<typeof createExecutionService>;
  artifactService: ReturnType<typeof createArtifactService>;
  experimentService: DelegatedExperimentInterface;
  profileRevisionIsActive: (capability: string, profileRevisionId: string) => Promise<boolean>;
  clock: () => Date;
  createId: () => string;
}

function getStepDependencies(step: WorkflowStepDefinition): string[] {
  const deps = new Set(step.dependsOn ?? []);
  for (const binding of Object.values(step.inputs)) {
    if (binding.from === "step_output" && binding.stepId) {
      deps.add(binding.stepId);
    }
  }
  return Array.from(deps);
}

function getTransitiveDownstreamStepIds(definition: WorkflowDefinitionPayload, fromStepId: string): string[] {
  const downstream = new Set<string>();
  const toCheck = [fromStepId];
  while (toCheck.length > 0) {
    const current = toCheck.pop()!;
    for (const step of definition.steps) {
      if (step.id === current) continue;
      const deps = getStepDependencies(step);
      if (deps.includes(current) && !downstream.has(step.id)) {
        downstream.add(step.id);
        toCheck.push(step.id);
      }
    }
  }
  return Array.from(downstream);
}

export function createWorkflowService(dependencies: WorkflowServiceDependencies) {
  async function cancelAffectedRunningSteps(
    run: WorkflowRunView,
    affectedDefinitionStepIds: readonly string[],
    reason: string,
  ): Promise<void> {
    const affected = new Set(affectedDefinitionStepIds);
    for (const instance of run.stepInstances) {
      if (instance.status !== "Running" || !instance.operationRunId) continue;
      const definitionStepId = instance.definitionStepId ?? instance.stepId;
      if (!affected.has(definitionStepId)) continue;
      try {
        await dependencies.executionService.cancel({
          clientIdentityId: run.originContext.clientIdentityId,
          operationRunId: instance.operationRunId,
          reason,
        });
      } catch (error) {
        if (!(error instanceof ExecutionError) || error.code !== "operation_run_terminal") throw error;
      }
    }
  }

  async function advanceAfterCompletedStep(
    run: WorkflowRunView,
    definitionStep: WorkflowStepDefinition,
  ): Promise<WorkflowRunView> {
    const current = await dependencies.repository.getWorkflowRun(run.id);
    const previous = run.stepInstances.find((step) => step.stepId === definitionStep.id);
    const latest = current?.stepInstances.find((step) => step.stepId === definitionStep.id);
    if (previous && latest && (latest.generation !== previous.generation || latest.status !== "Succeeded")) {
      return current!;
    }
    const isHoldTarget = current?.holdRequested && (
      current.holdAtStepId ? current.holdAtStepId === definitionStep.id : definitionStep.checkpoint === true
    );
    if (isHoldTarget) {
      const expectedStepGenerationId = previous
        ? await dependencies.repository.findStepGenerationId(run.id, previous.stepId, previous.generation)
        : null;
      await dependencies.repository.updateWorkflowRunStatus({
        workflowRunId: run.id,
        status: "Held",
        currentStepId: definitionStep.id,
        ...(expectedStepGenerationId ? { expectedStepGenerationId } : {}),
        statusReason: {
          kind: "Hold",
          code: "held_at_checkpoint",
          message: `Workflow run held at checkpoint step '${definitionStep.id}'.`,
        },
        now: dependencies.clock(),
      });
      return (await dependencies.repository.getWorkflowRun(run.id))!;
    }
    return stepWorkflow(run.id);
  }

  async function completeFanInStep(input: {
    run: WorkflowRunView;
    definitionStep: WorkflowStepDefinition;
    bundleArtifactId: string;
    succeededMembers: WorkflowStepInstanceView[];
    statusReason: { kind: string; code: string; message: string };
  }): Promise<WorkflowRunView> {
    const parentInst = input.run.stepInstances.find((step) => step.stepId === input.definitionStep.id)!;
    // Commit the generation before publishing its bundles. The generation/port
    // pair is the durable fan-in identity, even after a process dies mid-consume.
    await dependencies.repository.createNextStepGeneration({
      id: dependencies.createId(),
      stepInstanceId: await getStepInstId(input.run.id, input.definitionStep.id),
      generation: parentInst.generation,
      inputs: { [input.definitionStep.fanOut!.overInput]: input.bundleArtifactId },
      now: dependencies.clock(),
    });
    const existingGenId = await getStepGenId(input.run.id, input.definitionStep.id, parentInst.generation);
    const spec = stepPortContract(input.definitionStep);
    const bundledOutputs: Record<string, string> = {};
    for (const outPortName of Object.keys(spec?.outputs ?? {})) {
      const bundleMembers = input.succeededMembers.map((member) => {
        const memberArtifactId = member.outputs?.[outPortName];
        if (!memberArtifactId || member.memberPosition === undefined) {
          throw new WorkflowError(
            "workflow_execution_failed",
            `Fan-in member '${member.stepId}' did not produce required output '${outPortName}'.`,
          );
        }
        return { memberArtifactId, position: member.memberPosition, kind: "Member" };
      });
      const bundle = await dependencies.artifactService.createBundle({
        bundleArtifactId: fanInBundleId(existingGenId, outPortName),
        mediaType: "application/vnd.personal-platform.artifact-bundle+json",
        members: bundleMembers,
      });
      bundledOutputs[outPortName] = bundle.id;
    }

    const completed = await dependencies.repository.completeStepGeneration({
      stepGenerationId: existingGenId,
      outputs: bundledOutputs,
      now: dependencies.clock(),
    });
    if (completed === false) return (await dependencies.repository.getWorkflowRun(input.run.id))!;

    return advanceAfterCompletedStep(input.run, input.definitionStep);
  }

  function bindStepInputs(
    run: WorkflowRunView,
    definitionStep: WorkflowStepDefinition,
  ): Record<string, string> {
    const boundInputs: Record<string, string> = {};
    for (const [port, binding] of Object.entries(definitionStep.inputs)) {
      const value = binding.from === "workflow_input"
        ? run.inputs[binding.name!]
        : run.stepInstances.find((step) => step.stepId === binding.stepId)?.outputs?.[binding.outputName!];
      if (!value) {
        throw new WorkflowError(
          "workflow_execution_failed",
          `Step '${definitionStep.id}' could not bind input '${port}' to an explicit value.`,
        );
      }
      boundInputs[port] = value;
    }
    return boundInputs;
  }

  /**
   * Opens the current generation of a step, or supersedes a `Stale` one with `G + 1`
   * and a fresh input binding. Both the Experiment step and the Result Selection Gate
   * wait on an Owner decision rather than an Operation Run, so neither needs the
   * execution bound-inputs block of a Capability step.
   */
  async function openOrSupersedeGeneration(input: {
    run: WorkflowRunView;
    definitionStep: WorkflowStepDefinition;
    stepInstance: WorkflowStepInstanceView;
    extra?: { experimentId?: string };
  }): Promise<{ run: WorkflowRunView; stepInstance: WorkflowStepInstanceView; generationId: string }> {
    const boundInputs = bindStepInputs(input.run, input.definitionStep);
    const nextGeneration = input.stepInstance.status === "Stale"
      ? input.stepInstance.generation + 1
      : input.stepInstance.generation;
    const existingGenerationId = await dependencies.repository.findStepGenerationId(
      input.run.id, input.definitionStep.id, nextGeneration,
    );
    if (!existingGenerationId) {
      await dependencies.repository.createNextStepGeneration({
        id: dependencies.createId(),
        stepInstanceId: await getStepInstId(input.run.id, input.definitionStep.id),
        generation: nextGeneration,
        inputs: boundInputs,
        ...(input.extra ?? {}),
        now: dependencies.clock(),
      });
    }
    const run = (await dependencies.repository.getWorkflowRun(input.run.id))!;
    const stepInstance = run.stepInstances.find((step) => step.stepId === input.definitionStep.id)!;
    return {
      run,
      stepInstance,
      generationId: await getStepGenId(run.id, input.definitionStep.id, stepInstance.generation),
    };
  }

  /**
   * A Result Selection releases a real Artifact, so it must still be available and
   * must still match the media type the gate declared before the Workflow continues.
   */
  async function requireReleasedArtifact(input: {
    selectionId: string;
    expectedMediaType: string;
  }): Promise<string> {
    const selection = await dependencies.experimentService.getResultSelection({ selectionId: input.selectionId });
    const artifact = await dependencies.artifactService.getAvailable(selection.artifactId);
    if (!artifact) {
      throw new WorkflowError(
        "result_selection_artifact_unavailable",
        `The Artifact of Result Selection '${input.selectionId}' is no longer available.`,
      );
    }
    if (!areMediaTypesCompatible(input.expectedMediaType, artifact.mediaType)) {
      throw new WorkflowError(
        "result_selection_artifact_unavailable",
        `The Artifact of Result Selection '${input.selectionId}' has media type '${artifact.mediaType}', which the gate declared as '${input.expectedMediaType}'.`,
      );
    }
    return selection.artifactId;
  }

  /**
   * An Experiment Step delegates the comparison to an independent Experiment and
   * waits for it. It creates no Trial and no Operation Run: the Experiments module
   * owns both, drives them through its own reconciliation, and reports the resulting
   * state back through its Read Model.
   */
  async function stepExperimentDefinitionStep(input: {
    run: WorkflowRunView;
    definitionStep: WorkflowStepDefinition;
  }): Promise<WorkflowRunView> {
    const { definitionStep } = input;
    const stepInstance = input.run.stepInstances.find((step) => step.stepId === definitionStep.id);
    if (!stepInstance) throw new WorkflowError("workflow_execution_failed", `Step instance '${definitionStep.id}' not found.`);

    const opened = (stepInstance.status === "Pending" || stepInstance.status === "Stale")
      ? await openOrSupersedeGeneration({ run: input.run, definitionStep, stepInstance })
      : { run: input.run, stepInstance, generationId: await getStepGenId(input.run.id, definitionStep.id, stepInstance.generation) };
    const { run, generationId } = opened;
    let generation = await dependencies.repository.getStepGeneration(run.id, definitionStep.id, opened.stepInstance.generation);

    // The delegated Experiment identity is reserved before the Experiment is created so
    // an interrupted reconciliation retries the same comparison instead of a new one.
    if (!generation?.experimentId) {
      const reserved = await dependencies.repository.updateStepGeneration({
        stepGenerationId: generationId,
        experimentId: generationId,
        now: dependencies.clock(),
      });
      if (reserved === false) return (await dependencies.repository.getWorkflowRun(run.id))!;
      generation = await dependencies.repository.getStepGeneration(run.id, definitionStep.id, opened.stepInstance.generation);
    }
    const experimentId = generation!.experimentId!;

    const experimentInputArtifactId = generation!.inputs[EXPERIMENT_STEP_INPUT_PORT];
    if (!experimentInputArtifactId) {
      throw new WorkflowError(
        "experiment_delegation_failed",
        `Step '${definitionStep.id}' did not bind an input Artifact for the delegated comparison.`,
      );
    }

    if (!generation!.experimentCreated) {
      const manifest = buildDelegatedManifest(definitionStep, experimentInputArtifactId);
      try {
        await dependencies.experimentService.create({
          id: experimentId,
          clientIdentityId: run.originContext.clientIdentityId,
          manifest,
          origin: { kind: "WorkflowStep", workflowRunId: run.id, stepId: definitionStep.id, stepGenerationId: generationId },
        });
      } catch (error) {
        // The Experiments module owns manifest validation, so its failure is reported
        // here as a step reason rather than escaping as an unrelated error. The
        // generation stays Running so reconciliation retries the same comparison.
        const reasonCode = typeof (error as { code?: unknown })?.code === "string"
          ? String((error as { code: string }).code)
          : "unknown_error";
        await dependencies.repository.updateStepGeneration({
          stepGenerationId: generationId,
          status: "Running",
          statusReason: {
            kind: "Experiment",
            code: "experiment_delegation_failed",
            message: `Delegated comparison '${experimentId}' could not be created (${reasonCode}).`,
          },
          now: dependencies.clock(),
        });
        await dependencies.repository.updateWorkflowRunStatus({
          workflowRunId: run.id,
          status: "Running",
          currentStepId: definitionStep.id,
          statusReason: {
            kind: "Experiment",
            code: "experiment_delegation_failed",
            message: `Delegated comparison '${experimentId}' could not be created (${reasonCode}).`,
          },
          now: dependencies.clock(),
        });
        return (await dependencies.repository.getWorkflowRun(run.id))!;
      }
      await dependencies.repository.updateStepGeneration({
        stepGenerationId: generationId,
        experimentCreated: true,
        now: dependencies.clock(),
      });
      generation = await dependencies.repository.getStepGeneration(run.id, definitionStep.id, opened.stepInstance.generation);
    }

    const experiment = await dependencies.experimentService.get({ experimentId });

    if (experiment.status === "Completed") {
      await dependencies.repository.completeStepGeneration({
        stepGenerationId: generationId,
        outputs: { [EXPERIMENT_STEP_OUTPUT_PORT]: experimentId },
        now: dependencies.clock(),
      });
      return advanceAfterCompletedStep(run, definitionStep);
    }

    if (experiment.status === "Cancelled" || experiment.status === "Failed") {
      const statusReason = {
        kind: "Experiment",
        code: `delegated_experiment_${experiment.status.toLowerCase()}`,
        message: `Delegated Experiment '${experimentId}' is ${experiment.status}.`,
      };
      await dependencies.repository.failStepGeneration({
        stepGenerationId: generationId,
        statusReason,
        now: dependencies.clock(),
      });
      await dependencies.repository.updateWorkflowRunStatus({
        workflowRunId: run.id,
        status: experiment.status === "Cancelled" ? "Cancelled" : "Failed",
        currentStepId: definitionStep.id,
        statusReason,
        ...(experiment.status === "Failed" ? { error: { code: "delegated_experiment_failed", message: statusReason.message } } : {}),
        now: dependencies.clock(),
      });
      return (await dependencies.repository.getWorkflowRun(run.id))!;
    }

    // `Planned`, `Running`, and `AwaitingApproval` are precise waiting reasons, never
    // a generic blocked state. An external Variant waiting for a matching Disclosure
    // Approval is reported as an approval wait, never as a failure.
    const awaitingApproval = experiment.status === "AwaitingApproval";
    const stepStatusReason = awaitingApproval
      ? {
        kind: "Approval",
        code: "disclosure_approval_pending",
        message: `Delegated Experiment '${experimentId}' cannot advance until a matching Disclosure Approval is recorded; its local Variants may still be completing.`,
      }
      : {
        kind: "Experiment",
        code: "delegated_experiment_running",
        message: `Delegated Experiment '${experimentId}' is ${experiment.status}.`,
      };
    await dependencies.repository.updateStepGeneration({
      stepGenerationId: generationId,
      status: awaitingApproval ? "AwaitingApproval" : "Running",
      statusReason: stepStatusReason,
      now: dependencies.clock(),
    });
    await dependencies.repository.updateWorkflowRunStatus({
      workflowRunId: run.id,
      status: "Running",
      currentStepId: definitionStep.id,
      statusReason: awaitingApproval
        ? {
          kind: "Approval",
          code: "disclosure_approval_pending",
          message: `Waiting for a matching Disclosure Approval of delegated Experiment '${experimentId}'.`,
        }
        : {
          kind: "RunningStep",
          code: "delegated_experiment_running",
          message: `Step ${definitionStep.id} delegates Experiment ${experimentId}.`,
        },
      now: dependencies.clock(),
    });
    return (await dependencies.repository.getWorkflowRun(run.id))!;
  }

  /**
   * A Result Selection Gate pins one specific Result Selection identity and releases
   * only that selection's Artifact. A newer selection in the same Experiment never
   * changes the Artifact a succeeded generation already released.
   */
  async function stepResultSelectionGate(input: {
    run: WorkflowRunView;
    definitionStep: WorkflowStepDefinition;
  }): Promise<WorkflowRunView> {
    const { definitionStep } = input;
    const stepInstance = input.run.stepInstances.find((step) => step.stepId === definitionStep.id);
    if (!stepInstance) throw new WorkflowError("workflow_execution_failed", `Step instance '${definitionStep.id}' not found.`);

    const boundExperimentId = input.run.stepInstances.find(
      (step) => step.stepId === definitionStep.inputs[RESULT_SELECTION_GATE_INPUT_PORT]?.stepId,
    )?.experimentId;

    const opened = (stepInstance.status === "Pending" || stepInstance.status === "Stale")
      ? await openOrSupersedeGeneration({
        run: input.run,
        definitionStep,
        stepInstance,
        ...(boundExperimentId ? { extra: { experimentId: boundExperimentId } } : {}),
      })
      : { run: input.run, stepInstance, generationId: await getStepGenId(input.run.id, definitionStep.id, stepInstance.generation) };
    const { run, generationId } = opened;
    const generation = await dependencies.repository.getStepGeneration(run.id, definitionStep.id, opened.stepInstance.generation);
    const pinnedSelectionId = generation?.selectionId ?? undefined;

    if (!pinnedSelectionId) {
      const boundExperiment = generation?.experimentId ?? generation?.inputs[RESULT_SELECTION_GATE_INPUT_PORT];
      await dependencies.repository.updateStepGeneration({
        stepGenerationId: generationId,
        status: "AwaitingSelection",
        statusReason: {
          kind: "Selection",
          code: "result_selection_required",
          message: `Step '${definitionStep.id}' waits for an explicit Result Selection of Experiment '${boundExperiment ?? "unknown"}'. It never follows the most recent selection implicitly.`,
        },
        now: dependencies.clock(),
      });
      await dependencies.repository.updateWorkflowRunStatus({
        workflowRunId: run.id,
        status: "Running",
        currentStepId: definitionStep.id,
        statusReason: {
          kind: "Selection",
          code: "result_selection_required",
          message: `Waiting for a Result Selection to apply at step '${definitionStep.id}'.`,
        },
        now: dependencies.clock(),
      });
      return (await dependencies.repository.getWorkflowRun(run.id))!;
    }

    const expectedExperimentId = generation!.experimentId
      ?? generation!.inputs[RESULT_SELECTION_GATE_INPUT_PORT];
    const selection = await dependencies.experimentService.getResultSelection({ selectionId: pinnedSelectionId });
    if (expectedExperimentId && selection.experimentId !== expectedExperimentId) {
      throw new WorkflowError(
        "result_selection_mismatch",
        `Result Selection '${pinnedSelectionId}' does not belong to Experiment '${expectedExperimentId}'.`,
      );
    }

    const releasedArtifactId = await requireReleasedArtifact({
      selectionId: pinnedSelectionId,
      expectedMediaType: definitionStep.resultSelectionGate!.mediaType,
    });
    await dependencies.repository.completeStepGeneration({
      stepGenerationId: generationId,
      outputs: { [RESULT_SELECTION_GATE_OUTPUT_PORT]: releasedArtifactId },
      now: dependencies.clock(),
    });
    return advanceAfterCompletedStep(run, definitionStep);
  }

  function buildDelegatedManifest(
    definitionStep: WorkflowStepDefinition,
    inputArtifactId: string,
  ): unknown {
    const manifest = definitionStep.experiment!.manifest;
    return {
      ...manifest,
      inputSet: {
        revision: manifest.inputSet.revision,
        cases: [{
          caseId: manifest.inputSet.cases[0]!.caseId,
          name: manifest.inputSet.cases[0]!.name,
          inputArtifactId,
          slices: { ...manifest.inputSet.cases[0]!.slices },
          ...(manifest.inputSet.cases[0]!.groundTruth
            ? { groundTruth: manifest.inputSet.cases[0]!.groundTruth }
            : {}),
        }],
      },
    };
  }

  async function stepWorkflow(workflowRunId: string, clientIdentityId?: string): Promise<WorkflowRunView> {
    let run = await dependencies.repository.getWorkflowRun(workflowRunId, clientIdentityId);
    if (!run) throw new WorkflowError("workflow_run_not_found");
    const trialContext = run.policies.experimentTrial as WorkflowTrialContext | undefined;
    if (trialContext && dependencies.experimentService && !["Succeeded", "Failed", "Cancelled"].includes(run.status)) {
      const experiment = await dependencies.experimentService.get({ experimentId: trialContext.experimentId });
      const trial = experiment.trials.find(candidate => candidate.workflowRunId === workflowRunId);
      if (experiment.status === "Cancelled" || trial?.status === "Cancelled") {
        await dependencies.repository.updateWorkflowRunStatus({ workflowRunId: run.id, status: "Cancelled",
          statusReason: { kind: "Cancellation", code: "experiment_cancelled", message: "Owning Experiment was cancelled." }, now: dependencies.clock() });
        run = (await dependencies.repository.getWorkflowRun(run.id))!;
      } else if (experiment.status !== "Running" || trial?.status !== "Running") {
        // Approval/resume may arrive while another Trial owns the measurement slot.
        // Only Experiments can release this finite Run to advance again.
        return run;
      }
    }
    if (run.status === "Cancelled") {
      const cancelledRun = run;
      const operations = await dependencies.executionService.moduleOperations?.() ?? [];
      const ids = new Set(operations.filter(op => op.causationId === cancelledRun.id && op.clientIdentityId === cancelledRun.originContext.clientIdentityId).map(op => op.operationRunId));
      for (const step of run.stepInstances) {
        if (step.operationRunId && ["Running", "AwaitingApproval"].includes(step.status)) ids.add(step.operationRunId);
      }
      for (const operationRunId of ids) {
        try { await dependencies.executionService.cancel({ clientIdentityId: run.originContext.clientIdentityId,
          operationRunId, reason: run.statusReason?.message ?? "Workflow was cancelled." }); }
        catch (error) { if (!(error instanceof ExecutionError) || error.code !== "operation_run_terminal") throw error; }
      }
      for (const step of run.stepInstances) {
        if (!["Pending", "Running", "AwaitingApproval", "AwaitingSelection"].includes(step.status)) continue;
        const id = await dependencies.repository.findStepGenerationId(run.id, step.stepId, step.generation);
        if (id) await dependencies.repository.cancelStepGeneration({ stepGenerationId: id,
          statusReason: { kind: "Cancellation", code: "operation_cancelled", message: "Workflow was cancelled." }, now: dependencies.clock() });
      }
      return (await dependencies.repository.getWorkflowRun(run.id))!;
    }
    const activeModuleOperations = await dependencies.executionService.moduleOperations?.();
    for (const operationRunId of await dependencies.repository.listStaleOperationRunIds?.(workflowRunId, activeModuleOperations?.map(op => op.operationRunId)) ?? []) {
      try {
        await dependencies.executionService.cancel({
          clientIdentityId: run.originContext.clientIdentityId,
          operationRunId,
          reason: "Workflow Step Generation was superseded by a newer Result Selection.",
        });
      } catch (error) {
        if (!(error instanceof ExecutionError) || error.code !== "operation_run_terminal" && error.code !== "operation_run_not_found") {
          console.error(`Could not cancel stale Operation Run ${operationRunId}:`, error);
        }
      }
    }
    if (["Succeeded", "Failed", "Cancelled"].includes(run.status)) return run;

    // Timeout enforcement
    if (typeof run.policies.timeoutMs === "number") {
      const elapsed = dependencies.clock().getTime() - new Date(run.createdAt).getTime();
      if (elapsed > run.policies.timeoutMs) {
        for (const stepInst of run.stepInstances) {
          if (stepInst.status === "Running" && stepInst.operationRunId) {
            try {
              await dependencies.executionService.cancel({
                clientIdentityId: run.originContext.clientIdentityId,
                operationRunId: stepInst.operationRunId,
                reason: `Workflow timed out after ${run.policies.timeoutMs}ms.`,
              });
            } catch { /* ignore */ }
            const genId = await dependencies.repository.findStepGenerationId(workflowRunId, stepInst.stepId, stepInst.generation);
            if (genId) {
              await dependencies.repository.cancelStepGeneration({
                stepGenerationId: genId,
                statusReason: { kind: "Timeout", code: "workflow_timeout", message: `Step timed out after ${run.policies.timeoutMs}ms.` },
                now: dependencies.clock(),
              });
            }
          }
        }
        await dependencies.repository.updateWorkflowRunStatus({
          workflowRunId,
          status: "Failed",
          statusReason: {
            kind: "Timeout",
            code: "workflow_timeout",
            message: `Workflow run timed out after ${run.policies.timeoutMs}ms.`,
          },
          error: {
            code: "workflow_timeout",
            message: `Workflow run timed out after ${run.policies.timeoutMs}ms.`,
          },
          now: dependencies.clock(),
        });
        return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
      }
    }

    if (run.status === "Held") {
      if (run.holdRequested) return run;
      await dependencies.repository.updateWorkflowRunStatus({
        workflowRunId,
        status: "Running",
        now: dependencies.clock(),
      });
      run = (await dependencies.repository.getWorkflowRun(workflowRunId))!;
    }

    const defView = await dependencies.repository.getDefinitionByRevisionId(run.workflowDefinitionRevisionId);
    if (!defView) throw new WorkflowError("workflow_definition_not_found");
    const { definition } = defView;

    let observedOperationRun: OperationRunView | undefined;

    for (let defStepIndex = 0; defStepIndex < definition.steps.length; defStepIndex++) {
      const defStep = definition.steps[defStepIndex]!;

      // Step instances matching this definition step
      const stepInstances = run.stepInstances.filter(
        (s) => s.definitionStepId === defStep.id || s.stepId === defStep.id || s.stepId.startsWith(defStep.id + ":"),
      );

      // Check if definition step has already succeeded
      const defAlreadySucceeded = stepInstances.some((s) => s.stepId === defStep.id && s.status === "Succeeded");
      if (defAlreadySucceeded) {
        // A hold can be accepted after generation completion and before run
        // advancement. Honor that checkpoint before skipping completed steps.
        if (run.currentStepId === defStep.id && run.holdRequested && (
          run.holdAtStepId ? run.holdAtStepId === defStep.id : defStep.checkpoint === true
        )) {
          await dependencies.repository.updateWorkflowRunStatus({
            workflowRunId, status: "Held", currentStepId: defStep.id,
            statusReason: { kind: "Hold", code: "held_at_checkpoint",
              message: `Workflow run held at checkpoint step '${defStep.id}'.` },
            now: dependencies.clock(),
          });
          return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
        }
        if (defStep.fanOut) {
          const anyActiveMembers = stepInstances.some(
            (s) => s.memberPosition !== undefined && ["Pending", "Running", "Stale"].includes(s.status),
          );
          if (!anyActiveMembers) continue;
        } else {
          continue;
        }
      }

      // Check dependencies
      const deps = getStepDependencies(defStep);
      const upstreamReady = deps.every((depId) => {
        const upInstances = run!.stepInstances.filter(
          (s) => s.definitionStepId === depId || s.stepId === depId || s.stepId.startsWith(depId + ":"),
        );
        const parentSucc = upInstances.find((s) => s.stepId === depId && s.status === "Succeeded");
        if (parentSucc) return true;
        if (upInstances.length === 0) return false;
        return upInstances.every((s) => s.status === "Succeeded");
      });

      if (!upstreamReady) continue;

      // Step is ready! Check checkpoint hold
      const shouldHold = run.holdRequested && (
        run.holdAtStepId ? run.holdAtStepId === defStep.id : defStep.checkpoint === true
      );
      if (shouldHold) {
        const anyRunning = stepInstances.some((s) => s.status === "Running");
        if (!anyRunning) {
          await dependencies.repository.updateWorkflowRunStatus({
            workflowRunId,
            status: "Held",
            currentStepId: defStep.id,
            statusReason: {
              kind: "Hold",
              code: "held_at_checkpoint",
              message: `Workflow run held at checkpoint step '${defStep.id}'.`,
            },
            now: dependencies.clock(),
          });
          return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
        }
      }

      if (defStep.fanOut) {
        // --- FAN-OUT STEP HANDLING ---
        const parentInst = run.stepInstances.find((s) => s.stepId === defStep.id);
        let memberInsts = stepInstances.filter((s) => s.memberPosition !== undefined);

        const binding = defStep.inputs[defStep.fanOut.overInput];
        if (!binding) throw new WorkflowError("workflow_execution_failed", `Fan-out binding for '${defStep.fanOut.overInput}' not found.`);
        let bundleArtifactId: string | undefined;
        if (binding.from === "workflow_input") {
          bundleArtifactId = run.inputs[binding.name!];
        } else {
          const srcInst = run.stepInstances.find((s) => s.stepId === binding.stepId);
          bundleArtifactId = srcInst?.outputs?.[binding.outputName!];
        }
        if (!bundleArtifactId) throw new WorkflowError("workflow_execution_failed", `Could not resolve bundle artifact for step '${defStep.id}'.`);

        const members = await dependencies.artifactService.getBundleMembers(bundleArtifactId);
        if (members.length < 1 || members.length > 16) {
          await dependencies.repository.updateWorkflowRunStatus({
            workflowRunId,
            status: "Failed",
            statusReason: {
              kind: "Failed",
              code: "invalid_fan_out_bundle",
              message: `Fan-out bundle must contain 1-16 members, found ${members.length}.`,
            },
            error: {
              code: "invalid_fan_out_bundle",
              message: `Fan-out bundle must contain 1-16 members, found ${members.length}.`,
            },
            now: dependencies.clock(),
          });
          return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
        }

        const nonFanOutInputs: Record<string, string> = {};
        for (const [port, b] of Object.entries(defStep.inputs)) {
          if (port === defStep.fanOut.overInput) continue;
          const aId = b.from === "workflow_input"
            ? run.inputs[b.name!]
            : run.stepInstances.find((s) => s.stepId === b.stepId)?.outputs?.[b.outputName!];
          if (aId) nonFanOutInputs[port] = aId;
        }

        const activeMemberPositions = new Set(members.map((member) => member.position));
        const missingMembers = members.filter(
          (member) => !memberInsts.some((instance) => instance.memberPosition === member.position),
        );
        if (missingMembers.length > 0) {
          const membersToCreate = missingMembers.map((m) => ({
            id: dependencies.createId(),
            stepId: `${defStep.id}:${m.position}`,
            stepIndex: defStepIndex,
            definitionStepId: defStep.id,
            memberPosition: m.position,
            generationId: dependencies.createId(),
            inputs: {
              ...nonFanOutInputs,
              [defStep.fanOut!.overInput]: m.memberArtifactId,
            },
          }));

          await dependencies.repository.createMemberStepInstances({
            workflowRunId,
            members: membersToCreate,
            now: dependencies.clock(),
          });

          run = (await dependencies.repository.getWorkflowRun(workflowRunId))!;
          memberInsts = run.stepInstances.filter(
            (s) => s.definitionStepId === defStep.id
              && s.memberPosition !== undefined
              && activeMemberPositions.has(s.memberPosition),
          );
        } else {
          memberInsts = memberInsts.filter(
            (instance) => instance.memberPosition !== undefined && activeMemberPositions.has(instance.memberPosition),
          );
        }

        let refreshed = false;
        for (const mInst of memberInsts) {
          const memberInfo = members.find((m) => m.position === mInst.memberPosition)!;
          const pinnedMemberId = mInst.boundInputs[defStep.fanOut.overInput];
          if (mInst.status === "Stale" || pinnedMemberId !== memberInfo.memberArtifactId) {
            const nextGen = mInst.generation + 1;
            const nextGenId = dependencies.createId();
            const memberInputs = {
              ...nonFanOutInputs,
              [defStep.fanOut.overInput]: memberInfo.memberArtifactId,
            };
            await dependencies.repository.createNextStepGeneration({
              id: nextGenId,
              stepInstanceId: await getStepInstId(workflowRunId, mInst.stepId),
              generation: nextGen,
              inputs: memberInputs,
              now: dependencies.clock(),
            });
            refreshed = true;
          }
        }
        if (parentInst && parentInst.status === "Stale") {
          const nextGen = parentInst.generation + 1;
          const nextGenId = dependencies.createId();
          await dependencies.repository.createNextStepGeneration({
            id: nextGenId,
            stepInstanceId: await getStepInstId(workflowRunId, parentInst.stepId),
            generation: nextGen,
            inputs: { [defStep.fanOut.overInput]: bundleArtifactId },
            now: dependencies.clock(),
          });
          refreshed = true;
        }
        if (refreshed) {
          run = (await dependencies.repository.getWorkflowRun(workflowRunId))!;
          memberInsts = run.stepInstances.filter(
            (s) => s.definitionStepId === defStep.id
              && s.memberPosition !== undefined
              && activeMemberPositions.has(s.memberPosition),
          );
        }

        // Process each member
        for (const mInst of memberInsts) {
          if (mInst.status === "Pending") {
            const mGenId = await dependencies.repository.findStepGenerationId(workflowRunId, mInst.stepId, mInst.generation);
            if (!mGenId) throw new WorkflowError("workflow_execution_failed", `Member generation not found for ${mInst.stepId}.`);
            const operationRunId = mGenId;
            let opRun;
            try {
              opRun = await dependencies.executionService.get({ clientIdentityId: run.originContext.clientIdentityId, operationRunId });
            } catch (e) {
              if (!(e instanceof ExecutionError) || e.code !== "operation_run_not_found") throw e;
            }
            if (!opRun) {
              try {
                opRun = await dependencies.executionService.start({
                  commandId: mGenId,
                  operationRunId,
                  clientIdentityId: run.originContext.clientIdentityId,
                  capability: defStep.capability!,
                  artifactId: mInst.boundInputs[defStep.fanOut.overInput]!,
                  causality: {
                    correlationId: run.originContext.correlationId,
                    causationId: workflowRunId,
                  },
                  ...(run.policies.priority === "Interactive" || run.policies.priority === "Normal" || run.policies.priority === "Background" ? { priority: run.policies.priority } : {}),
                  ...(defStep.profile ? { profileRevisionId: defStep.profile } : {}),
                  ...(defStep.runOverride ? { runOverride: { ...defStep.runOverride } } : {}),
                });
              } catch (startErr) {
                try {
                  opRun = await dependencies.executionService.get({ clientIdentityId: run.originContext.clientIdentityId, operationRunId });
                } catch {
                  throw startErr;
                }
              }
            }
            await dependencies.repository.assignStepOperationRun({ stepGenerationId: mGenId, operationRunId, now: dependencies.clock() });
            await dependencies.repository.updateWorkflowRunStatus({
              workflowRunId,
              status: "Running",
              currentStepId: mInst.stepId,
              statusReason: {
                kind: "RunningStep",
                code: `operation_${opRun.status.toLowerCase()}`,
                message: `Step ${mInst.stepId} is linked to operation ${operationRunId}.`,
              },
              now: dependencies.clock(),
            });
            observedOperationRun = opRun;

            if (opRun.status === "Succeeded") {
              const outputs: Record<string, string> = {};
              if (opRun.outputManifest?.outputs) {
                for (const [p, val] of Object.entries(opRun.outputManifest.outputs)) {
                  outputs[p] = Array.isArray(val) ? val[0]! : String(val);
                }
              } else if ((opRun as { outputs?: Record<string, unknown> }).outputs) {
                for (const [p, val] of Object.entries((opRun as { outputs?: Record<string, unknown> }).outputs ?? {})) {
                  outputs[p] = Array.isArray(val) ? String(val[0]) : String(val);
                }
              }
              if (mGenId) {
                await dependencies.repository.completeStepGeneration({ stepGenerationId: mGenId, outputs, now: dependencies.clock() });
              }
            } else if (opRun.status === "Failed") {
              if (mGenId) {
                await dependencies.repository.failStepGeneration({
                  stepGenerationId: mGenId,
                  statusReason: { kind: "Failed", code: opRun.error?.code ?? "operation_failed", message: opRun.error?.message ?? "Operation failed." },
                  now: dependencies.clock(),
                });
              }
            } else if (opRun.status === "Cancelled") {
              if (mGenId) {
                await dependencies.repository.cancelStepGeneration({
                  stepGenerationId: mGenId,
                  statusReason: { kind: "Cancellation", code: "operation_cancelled", message: "Operation was cancelled." },
                  now: dependencies.clock(),
                });
              }
            }
          } else if (mInst.status === "Running" && mInst.operationRunId) {
            const opRun = await dependencies.executionService.get({ clientIdentityId: run.originContext.clientIdentityId, operationRunId: mInst.operationRunId });
            observedOperationRun = opRun;
            const mGenId = await dependencies.repository.findStepGenerationId(workflowRunId, mInst.stepId, mInst.generation);
            if (opRun.status === "Succeeded") {
              const outputs: Record<string, string> = {};
              if (opRun.outputManifest?.outputs) {
                for (const [p, val] of Object.entries(opRun.outputManifest.outputs)) {
                  outputs[p] = Array.isArray(val) ? val[0]! : String(val);
                }
              } else if ((opRun as { outputs?: Record<string, unknown> }).outputs) {
                for (const [p, val] of Object.entries((opRun as { outputs?: Record<string, unknown> }).outputs ?? {})) {
                  outputs[p] = Array.isArray(val) ? String(val[0]) : String(val);
                }
              }
              if (mGenId) {
                await dependencies.repository.completeStepGeneration({ stepGenerationId: mGenId, outputs, now: dependencies.clock() });
              }
            } else if (opRun.status === "Failed") {
              if (mGenId) {
                await dependencies.repository.failStepGeneration({
                  stepGenerationId: mGenId,
                  statusReason: { kind: "Failed", code: opRun.error?.code ?? "operation_failed", message: opRun.error?.message ?? "Operation failed." },
                  now: dependencies.clock(),
                });
              }
            } else if (opRun.status === "Cancelled") {
              if (mGenId) {
                await dependencies.repository.cancelStepGeneration({
                  stepGenerationId: mGenId,
                  statusReason: { kind: "Cancellation", code: "operation_cancelled", message: "Operation was cancelled." },
                  now: dependencies.clock(),
                });
              }
            }
          }
        }

        const updatedMembers = (await dependencies.repository.getWorkflowRun(workflowRunId))!
          .stepInstances.filter((s) => s.definitionStepId === defStep.id
            && s.memberPosition !== undefined
            && activeMemberPositions.has(s.memberPosition));
        const anyPendingOrRunning = updatedMembers.some((s) => ["Pending", "Running"].includes(s.status));

        if (!anyPendingOrRunning && updatedMembers.length > 0) {
          const succeededMembers = updatedMembers.filter((s) => s.status === "Succeeded");
          const failedMembers = updatedMembers.filter((s) => s.status === "Failed");
          const fiPolicy = defStep.fanIn?.policy ?? "AllRequired";
          const threshold = defStep.fanIn?.successThreshold ?? updatedMembers.length;

          if (fiPolicy === "AllRequired") {
            if (succeededMembers.length === updatedMembers.length) {
              return completeFanInStep({
                run,
                definitionStep: defStep,
                bundleArtifactId,
                succeededMembers,
                statusReason: {
                  kind: "Completed",
                  code: "fan_in_all_required_succeeded",
                  message: "All fan-out members succeeded.",
                },
              });
            } else {
              await dependencies.repository.updateWorkflowRunStatus({
                workflowRunId,
                status: "Failed",
                statusReason: {
                  kind: "Failed",
                  code: "fan_in_all_required_failed",
                  message: `Step '${defStep.id}' fan-in failed: ${failedMembers.length} members failed under AllRequired policy.`,
                },
                error: {
                  code: "fan_in_all_required_failed",
                  message: `Step '${defStep.id}' fan-in failed: ${failedMembers.length} members failed under AllRequired policy.`,
                },
                now: dependencies.clock(),
              });
              return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
            }
          } else if (fiPolicy === "CollectSuccessful") {
            if (succeededMembers.length >= threshold) {
              return completeFanInStep({
                run,
                definitionStep: defStep,
                bundleArtifactId,
                succeededMembers,
                statusReason: {
                  kind: "Completed",
                  code: "fan_in_threshold_met",
                  message: `Step '${defStep.id}' fan-in collected ${succeededMembers.length} members (threshold ${threshold}).`,
                },
              });
            } else {
              await dependencies.repository.updateWorkflowRunStatus({
                workflowRunId,
                status: "Failed",
                statusReason: {
                  kind: "Failed",
                  code: "fan_in_threshold_not_met",
                  message: `Step '${defStep.id}' fan-in failed: only ${succeededMembers.length} succeeded, but threshold was ${threshold}.`,
                },
                error: {
                  code: "fan_in_threshold_not_met",
                  message: `Step '${defStep.id}' fan-in failed: only ${succeededMembers.length} succeeded, but threshold was ${threshold}.`,
                },
                now: dependencies.clock(),
              });
              return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
            }
          }
        }
      } else if (stepKindOf(defStep) === "Experiment") {
        // --- EXPERIMENT STEP HANDLING ---
        // The step delegates and observes; it never starts a Trial or Operation Run.
        return stepExperimentDefinitionStep({ run, definitionStep: defStep });
      } else if (stepKindOf(defStep) === "ResultSelectionGate") {
        // --- RESULT SELECTION GATE HANDLING ---
        // The gate releases only the Artifact of the selection it has pinned.
        return stepResultSelectionGate({ run, definitionStep: defStep });
      } else {
        // --- NORMAL SINGLE STEP HANDLING ---
        let stepInst = run.stepInstances.find((s) => s.stepId === defStep.id);
        if (!stepInst) throw new WorkflowError("workflow_execution_failed", `Step instance '${defStep.id}' not found.`);

        if (stepInst.status === "Pending" || stepInst.status === "Stale") {
          const boundInputs: Record<string, string> = {};
          for (const [port, binding] of Object.entries(defStep.inputs)) {
            const artifactId = binding.from === "workflow_input"
              ? run.inputs[binding.name!]
              : run.stepInstances.find((step) => step.stepId === binding.stepId)?.outputs?.[binding.outputName!];
            if (!artifactId) {
              throw new WorkflowError(
                "workflow_execution_failed",
                `Step '${defStep.id}' could not bind input '${port}' to an explicit Artifact ID.`,
              );
            }
            boundInputs[port] = artifactId;
          }

          let stepGenerationId: string | null = null;
          if (stepInst.status === "Stale") {
            const nextGen = stepInst.generation + 1;
            stepGenerationId = dependencies.createId();
            await dependencies.repository.createNextStepGeneration({
              id: stepGenerationId,
              stepInstanceId: await getStepInstId(workflowRunId, defStep.id),
              generation: nextGen,
              inputs: boundInputs,
              now: dependencies.clock(),
            });
            stepInst = {
              ...stepInst,
              generation: nextGen,
              boundInputs,
              status: "Pending",
            };
          } else {
            stepGenerationId = await dependencies.repository.findStepGenerationId(
              workflowRunId,
              defStep.id,
              stepInst.generation,
            );
            if (!stepGenerationId) {
              stepGenerationId = dependencies.createId();
              await dependencies.repository.createNextStepGeneration({
                id: stepGenerationId,
                stepInstanceId: await getStepInstId(workflowRunId, defStep.id),
                generation: stepInst.generation,
                inputs: boundInputs,
                now: dependencies.clock(),
              });
            }
          }

          // A concurrent reconciler may have inserted this generation first.
          stepGenerationId = await getStepGenId(workflowRunId, defStep.id, stepInst.generation);
          const operationRunId = stepGenerationId;
          let operationRun;
          try {
            operationRun = await dependencies.executionService.get({
              clientIdentityId: run.originContext.clientIdentityId,
              operationRunId,
            });
          } catch (error) {
            if (!(error instanceof ExecutionError) || error.code !== "operation_run_not_found") throw error;
          }

          if (!operationRun) {
            try {
              operationRun = await dependencies.executionService.start({
                commandId: operationRunId,
                operationRunId,
                clientIdentityId: run.originContext.clientIdentityId,
                capability: defStep.capability!,
                artifactId: boundInputs.inputArtifact!,
                causality: {
                  correlationId: run.originContext.correlationId,
                  causationId: workflowRunId,
                },
                ...(run.policies.priority === "Interactive"
                  || run.policies.priority === "Normal"
                  || run.policies.priority === "Background"
                  ? { priority: run.policies.priority }
                  : {}),
                ...(run.policies.experimentTrial ? {
                  experimentId: (run.policies.experimentTrial as WorkflowTrialContext).experimentId,
                  catalogSnapshotId: (run.policies.experimentTrial as WorkflowTrialContext).catalogSnapshotIds[defStep.id]!,
                  forceExecution: true,
                } : {}),
                ...(defStep.profile ? { profileRevisionId: defStep.profile } : {}),
                ...(defStep.runOverride ? { runOverride: { ...defStep.runOverride } } : {}),
              });
            } catch (startError) {
              try {
                operationRun = await dependencies.executionService.get({
                  clientIdentityId: run.originContext.clientIdentityId,
                  operationRunId,
                });
              } catch {
                throw startError;
              }
            }
          }

          const assigned = await dependencies.repository.assignStepOperationRun({
            stepGenerationId: operationRunId,
            operationRunId,
            now: dependencies.clock(),
          });
          if (assigned === false) return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
          await dependencies.repository.updateWorkflowRunStatus({
            workflowRunId,
            status: "Running",
            currentStepId: defStep.id,
            expectedStepGenerationId: operationRunId,
            statusReason: {
              kind: "RunningStep",
              code: `operation_${operationRun.status.toLowerCase()}`,
              message: `Step ${defStep.id} is linked to operation ${operationRunId}.`,
            },
            now: dependencies.clock(),
          });
          observedOperationRun = operationRun;

          if (operationRun.status === "Succeeded") {
            const stepOutputs: Record<string, string> = {};
            if (operationRun.outputManifest?.outputs) {
              for (const [portName, artifactIds] of Object.entries(operationRun.outputManifest.outputs)) {
                if (Array.isArray(artifactIds) && artifactIds.length > 0) {
                  stepOutputs[portName] = artifactIds[0]!;
                } else if (typeof artifactIds === "string") {
                  stepOutputs[portName] = artifactIds;
                }
              }
            } else if ((operationRun as { outputs?: Record<string, unknown> }).outputs) {
              for (const [portName, val] of Object.entries((operationRun as { outputs?: Record<string, unknown> }).outputs ?? {})) {
                stepOutputs[portName] = Array.isArray(val) ? String(val[0]) : String(val);
              }
            }

            const completed = await dependencies.repository.completeStepGeneration({
              stepGenerationId: operationRunId,
              outputs: stepOutputs,
              now: dependencies.clock(),
            });
            if (completed === false) return (await dependencies.repository.getWorkflowRun(workflowRunId))!;

            return advanceAfterCompletedStep(run, defStep);
          }
        } else if (stepInst.status === "Running" && stepInst.operationRunId) {
          const opRun = await dependencies.executionService.get({
            clientIdentityId: run.originContext.clientIdentityId,
            operationRunId: stepInst.operationRunId,
          });
          observedOperationRun = opRun;

          const stepGenId = await getStepGenId(workflowRunId, defStep.id, stepInst.generation);
          if (opRun.status === "Succeeded") {
            const stepOutputs: Record<string, string> = {};
            if (opRun.outputManifest?.outputs) {
              for (const [portName, artifactIds] of Object.entries(opRun.outputManifest.outputs)) {
                if (Array.isArray(artifactIds) && artifactIds.length > 0) {
                  stepOutputs[portName] = artifactIds[0]!;
                } else if (typeof artifactIds === "string") {
                  stepOutputs[portName] = artifactIds;
                }
              }
            } else if ((opRun as { outputs?: Record<string, unknown> }).outputs) {
              for (const [portName, val] of Object.entries((opRun as { outputs?: Record<string, unknown> }).outputs ?? {})) {
                stepOutputs[portName] = Array.isArray(val) ? String(val[0]) : String(val);
              }
            }

            const completed = await dependencies.repository.completeStepGeneration({
              stepGenerationId: stepGenId,
              outputs: stepOutputs,
              now: dependencies.clock(),
            });
            if (completed === false) return (await dependencies.repository.getWorkflowRun(workflowRunId))!;

            return advanceAfterCompletedStep(run, defStep);
          } else if (opRun.status === "Failed") {
            const failed = await dependencies.repository.failStepGeneration({
              stepGenerationId: stepGenId,
              statusReason: {
                kind: "Failed",
                code: opRun.error?.code ?? "operation_failed",
                message: opRun.error?.message ?? "Operation failed.",
              },
              now: dependencies.clock(),
            });
            if (failed === false) return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
            await dependencies.repository.updateWorkflowRunStatus({
              workflowRunId,
              status: "Failed",
              expectedStepGenerationId: stepGenId,
              statusReason: {
                kind: "Failed",
                code: opRun.error?.code ?? "operation_failed",
                message: `Step ${defStep.id} failed: ${opRun.error?.message ?? "unknown error"}.`,
              },
              ...(opRun.error ? { error: opRun.error } : {}),
              now: dependencies.clock(),
            });
            return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
          } else if (opRun.status === "Cancelled") {
            const cancelled = await dependencies.repository.cancelStepGeneration({
              stepGenerationId: stepGenId,
              statusReason: {
                kind: "Cancellation",
                code: "operation_cancelled",
                message: `Step ${defStep.id} was cancelled.`,
              },
              now: dependencies.clock(),
            });
            if (cancelled === false) return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
            await dependencies.repository.updateWorkflowRunStatus({
              workflowRunId,
              status: "Cancelled",
              expectedStepGenerationId: stepGenId,
              statusReason: {
                kind: "Cancellation",
                code: "operation_cancelled",
                message: `Step ${defStep.id} was cancelled.`,
              },
              now: dependencies.clock(),
            });
            return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
          } else {
            await dependencies.repository.updateWorkflowRunStatus({
              workflowRunId,
              status: "Running",
              currentStepId: defStep.id,
              expectedStepGenerationId: stepGenId,
              statusReason: {
                kind: "RunningStep",
                code: `operation_${opRun.status.toLowerCase()}`,
                message: `Step ${defStep.id} is ${opRun.status.toLowerCase()} in phase ${opRun.phase}.`,
              },
              now: dependencies.clock(),
            });
          }
        }
      }
    }

    run = (await dependencies.repository.getWorkflowRun(workflowRunId))!;

    // Check if all definition steps have succeeded
    const allDefsSucceeded = definition.steps.every((def) => {
      const insts = run.stepInstances.filter((s) => s.definitionStepId === def.id || s.stepId === def.id);
      const parentSucceeded = insts.some((s) => s.stepId === def.id && s.status === "Succeeded");
      if (parentSucceeded) return true;
      if (insts.length === 0) return false;
      return insts.every((s) => s.status === "Succeeded");
    });

    if (allDefsSucceeded && !run.outputManifest) {
      const manifestOutputs: Record<string, string> = {};
      for (const [outPortName, outPort] of Object.entries(definition.outputs)) {
        const stepInst = run.stepInstances.find((s) => s.stepId === outPort.fromStepId);
        const artifactId = stepInst?.outputs?.[outPort.fromOutputName];
        if (!artifactId) {
          await dependencies.repository.updateWorkflowRunStatus({
            workflowRunId,
            status: "Failed",
            statusReason: {
              kind: "Failed",
              code: "unresolved_workflow_output",
              message: `Output '${outPortName}' was not produced by step '${outPort.fromStepId}'.`,
            },
            error: {
              code: "unresolved_workflow_output",
              message: `Output '${outPortName}' was not produced by step '${outPort.fromStepId}'.`,
            },
            now: dependencies.clock(),
          });
          return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
        }
        manifestOutputs[outPortName] = artifactId;
      }

      const completed = await dependencies.repository.completeWorkflowRun({
        workflowRunId,
        manifestId: dependencies.createId(),
        outputs: manifestOutputs,
        expectedSteps: run.stepInstances.map((step) => ({
          stepId: step.stepId, generation: step.generation, status: step.status,
        })),
        now: dependencies.clock(),
      });
      if (completed === false) return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
      return (await dependencies.repository.getWorkflowRun(workflowRunId))!;
    }

    const refreshed = (await dependencies.repository.getWorkflowRun(workflowRunId))!;
    const activeStepInstance = refreshed.stepInstances.find((s) => s.status === "Running");
    if (!observedOperationRun || !["Queued", "Running"].includes(observedOperationRun.status) || !activeStepInstance) {
      return refreshed;
    }
    return {
      ...refreshed,
      progress: {
        stepId: activeStepInstance.stepId,
        phase: observedOperationRun.phase,
        ...(observedOperationRun.progress?.completed !== undefined
          ? { completed: observedOperationRun.progress.completed }
          : {}),
        ...(observedOperationRun.progress?.total !== undefined
          ? { total: observedOperationRun.progress.total }
          : {}),
        ...(observedOperationRun.progress?.unit ? { unit: observedOperationRun.progress.unit } : {}),
        updatedAt: observedOperationRun.progress?.updatedAt ?? refreshed.updatedAt,
      },
    };
  }

  async function getStepGenId(workflowRunId: string, stepId: string, generation: number): Promise<string> {
    const id = await dependencies.repository.findStepGenerationId(workflowRunId, stepId, generation);
    if (!id) throw new WorkflowError("workflow_execution_failed", "Workflow Step Generation was not found.");
    return id;
  }

  async function getStepInstId(workflowRunId: string, stepId: string): Promise<string> {
    return dependencies.repository.findStepInstanceId(workflowRunId, stepId);
  }

  return {
    /**
     * Applies one explicit Result Selection to a Result Selection Gate. The gate
     * appends a new generation that pins exactly this selection identity, marks the
     * previous consumer of the gate's released Artifact `Stale`, clears any completed
     * Output Manifest, and resumes the run. The Workflow never continues under the
     * Artifact of a newer selection that the Owner did not apply here.
     */
    async applyResultSelection(input: {
      workflowRunId: string;
      commandId: string;
      correlationId: string;
      clientIdentityId: string;
      stepId: string;
      selectionId: string;
      reason: string;
    }): Promise<ApplyResultSelectionReceipt> {
      const run = await dependencies.repository.getWorkflowRun(input.workflowRunId, input.clientIdentityId);
      if (!run) throw new WorkflowError("workflow_run_not_found");
      if (["Succeeded", "Failed", "Cancelled"].includes(run.status)) {
        throw new WorkflowError(
          "invalid_workflow_state",
          `Workflow run is in '${run.status}' state and cannot apply a Result Selection.`,
        );
      }

      const defView = await dependencies.repository.getDefinitionByRevisionId(run.workflowDefinitionRevisionId);
      if (!defView) throw new WorkflowError("workflow_definition_not_found");
      const { definition } = defView;

      const targetInstances = run.stepInstances.filter(
        (instance) => instance.stepId === input.stepId || instance.definitionStepId === input.stepId,
      );
      if (targetInstances.length === 0) {
        throw new WorkflowError("step_not_found", `Step '${input.stepId}' was not found in workflow run.`);
      }
      if (targetInstances.some((instance) => instance.status === "Running")) {
        throw new WorkflowError("step_already_running", `Step '${input.stepId}' is currently running.`);
      }

      const definitionStep = definition.steps.find((step) => step.id === input.stepId);
      if (!definitionStep || stepKindOf(definitionStep) !== "ResultSelectionGate") {
        throw new WorkflowError(
          "invalid_result_selection_gate",
          `Step '${input.stepId}' is not a Result Selection Gate.`,
        );
      }
      if (typeof input.reason !== "string" || input.reason.trim().length === 0) {
        throw new WorkflowError(
          "invalid_result_selection_gate",
          "Applying a Result Selection requires an explicit non-empty reason.",
        );
      }

      const instance = targetInstances[0]!;
      // The gate is bound to one delegated Experiment by the DAG, not by whatever the
      // gate's own generation happens to have recorded yet.
      const gateBinding = definitionStep.inputs[RESULT_SELECTION_GATE_INPUT_PORT];
      const upstreamExperimentId = gateBinding?.from === "step_output"
        ? run.stepInstances.find((candidate) => candidate.stepId === gateBinding.stepId)?.experimentId
        : undefined;
      if (!upstreamExperimentId) {
        throw new WorkflowError(
          "invalid_workflow_state",
          `The delegated Experiment of step '${input.stepId}' has not been created yet.`,
        );
      }

      const latestGeneration = await dependencies.repository.getStepGeneration(
        input.workflowRunId, instance.stepId, instance.generation,
      );

      const selection = await dependencies.experimentService.getResultSelection({ selectionId: input.selectionId });
      if (selection.experimentId !== upstreamExperimentId) {
        throw new WorkflowError(
          "result_selection_mismatch",
          `Result Selection '${input.selectionId}' belongs to Experiment '${selection.experimentId}', not to the delegated Experiment '${upstreamExperimentId}'.`,
        );
      }
      if (latestGeneration?.selectionId === selection.id) {
        throw new WorkflowError(
          "result_selection_unchanged",
          `Result Selection '${input.selectionId}' is already pinned by generation ${instance.generation}.`,
        );
      }

      await requireReleasedArtifact({
        selectionId: selection.id,
        expectedMediaType: definitionStep.resultSelectionGate!.mediaType,
      });

      const definitionStepId = instance.definitionStepId ?? instance.stepId;
      const downstreamStepIds = getTransitiveDownstreamStepIds(definition, definitionStepId);
      // The first application opens the gate's first real generation; every later
      // application supersedes it with G + 1, so history is appended, never rewritten.
      const nextGeneration = latestGeneration ? instance.generation + 1 : instance.generation;
      const statusReason = {
        kind: "Selection",
        code: "result_selection_applied",
        message: `Result Selection '${selection.id}' applied at generation ${nextGeneration}: ${input.reason.trim()}`,
      };
      const now = dependencies.clock();
      const stepInstanceId = await getStepInstId(input.workflowRunId, instance.stepId);
      const generationId = dependencies.createId();
      if (dependencies.repository.applyResultSelectionTransition) {
        await dependencies.repository.applyResultSelectionTransition({
          workflowRunId: input.workflowRunId, stepInstanceId,
          stepId: input.stepId,
          expectedGeneration: instance.generation, nextGeneration, generationId,
          selectionId: selection.id, experimentId: upstreamExperimentId,
          artifactId: selection.artifactId, downstreamStepIds, statusReason, now,
        });
      } else {
        // Domain test repositories do not emulate PostgreSQL transactions.
        await dependencies.repository.markDownstreamGenerationsStale({
          workflowRunId: input.workflowRunId, stepIds: downstreamStepIds, now,
        });
        await dependencies.repository.clearOutputManifest({ workflowRunId: input.workflowRunId, now });
        await dependencies.repository.createNextStepGeneration({
          id: generationId, stepInstanceId, generation: nextGeneration,
          status: "Succeeded", inputs: { [RESULT_SELECTION_GATE_INPUT_PORT]: upstreamExperimentId },
          experimentId: upstreamExperimentId,
          outputs: { [RESULT_SELECTION_GATE_OUTPUT_PORT]: selection.artifactId },
          statusReason, selectionId: selection.id, now,
        });
        await dependencies.repository.updateWorkflowRunStatus({
          workflowRunId: input.workflowRunId, status: "Running",
          currentStepId: input.stepId, statusReason, now,
        });
      }

      const stepped = await stepWorkflow(input.workflowRunId, input.clientIdentityId);
      return {
        ...stepped,
        appliedSelection: {
          selectionId: selection.id,
          experimentId: selection.experimentId,
          variantId: selection.variantId,
          caseId: selection.caseId ?? null,
          artifactId: selection.artifactId,
          targetPurpose: selection.targetPurpose,
          reason: input.reason.trim(),
          generation: nextGeneration,
        },
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: input.commandId,
          correlationId: input.correlationId,
          status: "Accepted",
          resource: {
            type: "WorkflowRun",
            id: stepped.id,
            queryHref: `/workflow-runs/${stepped.id}`,
          },
        },
      };
    },

    async publishDefinition(input: {
      commandId: string;
      correlationId: string;
      definition: unknown;
    }): Promise<PublishWorkflowDefinitionReceipt> {
      const validated = validateWorkflowDefinition(input.definition);
      const definitionId = validated.id ?? dependencies.createId();
      const revisionId = dependencies.createId();
      const now = dependencies.clock();

      const published = await dependencies.repository.publishDefinition({
        id: definitionId,
        displayName: validated.name,
        ...(validated.description ? { description: validated.description } : {}),
        definition: validated,
        revisionId,
        commandId: input.commandId,
        now,
      });

      return {
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: input.commandId,
          correlationId: input.correlationId,
          status: "Completed",
          resource: {
            type: "WorkflowDefinition",
            id: published.id,
            queryHref: `/workflow-definitions/${published.id}`,
          },
        },
        workflowDefinition: published,
      };
    },

    /** Internal Experiments seam: validates a pinned finite DAG and reserves one Run identity. */
    async startExperimentTrial(input: {
      workflowRunId: string;
      clientIdentityId: string;
      experimentId: string;
      variant: WorkflowExperimentVariant;
      inputArtifactId: string;
    }): Promise<void> {
      const pinned = input.variant.workflow;
      const definition = await this.getDefinition({ definitionId: pinned.definitionId, revision: pinned.revision });
      if (definition.revisionId !== pinned.revisionId || !isDeepStrictEqual(definition.definition, pinned.definition)) {
        throw new WorkflowError("invalid_workflow_definition", "Workflow Trial must use the exact pinned published revision.");
      }
      const inputs = Object.fromEntries(Object.keys(pinned.inputBindings).map(port => [port, input.inputArtifactId]));
      const context = { experimentId: input.experimentId, catalogSnapshotIds: pinned.catalogSnapshotIds };
      const existing = await dependencies.repository.getWorkflowRun(input.workflowRunId);
      if (existing && (existing.originContext.clientIdentityId !== input.clientIdentityId
        || existing.originContext.causationId !== input.experimentId
        || existing.workflowDefinitionRevisionId !== pinned.revisionId
        || !isDeepStrictEqual(existing.inputs, inputs) || !isDeepStrictEqual(existing.policies.experimentTrial, context))) {
        throw new WorkflowError("invalid_workflow_state", "Workflow Trial identity is bound to another execution.");
      }
      await this.start({ workflowRunId: input.workflowRunId, commandId: input.workflowRunId,
        correlationId: input.experimentId, causationId: input.experimentId, clientIdentityId: input.clientIdentityId,
        workflowDefinitionId: pinned.definitionId, revision: pinned.revision, inputs,
        policies: pinned.policies, experimentTrial: context });
    },

    /** Workflows owns step inspection and exposes only declared outputs and Outcome. */
    async observeExperimentTrial(input: { workflowRunId: string; clientIdentityId: string }): Promise<WorkflowTrialObservation> {
      const run = await this.get(input);
      const definition = await this.getDefinition({ definitionId: run.workflowDefinitionId, revision: run.workflowDefinitionRevision });
      const awaitingApproval = run.stepInstances.some(step => step.status === "AwaitingApproval");
      const status = awaitingApproval ? "AwaitingApproval" : run.status;
      if (!["Succeeded", "Failed", "Cancelled"].includes(status)) {
        return { workflowRunId: run.id, status, reason: run.statusReason };
      }
      const outputArtifacts = Object.entries(run.outputManifest?.outputs ?? Object.fromEntries(
        Object.entries(definition.definition.outputs).flatMap(([port, binding]) => {
          const step = run.stepInstances.find(step => step.stepId === binding.fromStepId && step.status === "Succeeded");
          const artifactId = step?.outputs?.[binding.fromOutputName];
          return artifactId ? [[port, artifactId]] : [];
        }),
      )).map(([port, artifactId]) => ({ port, artifactId }));
      return { workflowRunId: run.id, status, reason: run.statusReason, executionOutcome: {
        workflowRunId: run.id, status: status as "Succeeded" | "Failed" | "Cancelled",
        durationMilliseconds: Math.max(0, Date.parse(run.updatedAt) - Date.parse(run.createdAt)),
        partial: status !== "Succeeded" && outputArtifacts.length > 0, outputArtifacts,
        ...(run.error ? { errorCode: run.error.code, errorMessage: run.error.message } : {}),
      } };
    },

    async getDefinition(input: {
      definitionId: string;
      revision?: number;
    }): Promise<WorkflowDefinitionView> {
      const def = await dependencies.repository.getDefinition(input.definitionId, input.revision);
      if (!def) throw new WorkflowError("workflow_definition_not_found");
      return def;
    },

    async start(input: {
      workflowRunId: string;
      commandId: string;
      correlationId: string;
      causationId: string;
      clientIdentityId: string;
      authorizationGrantId?: string;
      authorizationPolicyId?: string;
      effectiveAllowedActions?: PlatformAction[];
      workflowDefinitionId: string;
      experimentTrial?: WorkflowTrialContext;
      revision?: number;
      inputs: Record<string, string>;
      policies?: Record<string, unknown>;
    }): Promise<StartWorkflowRunReceipt> {
      const existing = await dependencies.repository.getWorkflowRun(input.workflowRunId, input.clientIdentityId);
      if (existing) {
        const reconciled = await stepWorkflow(input.workflowRunId, input.clientIdentityId);
        return {
          ...reconciled,
          commandReceipt: {
            schemaVersion: "command-receipt-v1",
            commandId: input.commandId,
            correlationId: input.correlationId,
            status: "Accepted",
            resource: {
              type: "WorkflowRun",
              id: reconciled.id,
              queryHref: `/workflow-runs/${reconciled.id}`,
            },
          },
        };
      }
      const defView = await dependencies.repository.getDefinition(input.workflowDefinitionId, input.revision);
      if (!defView) throw new WorkflowError("workflow_definition_not_found");
      const { definition } = defView;
      const requestedPriority = input.policies?.priority;
      if (requestedPriority !== undefined
        && requestedPriority !== "Interactive"
        && requestedPriority !== "Normal"
        && requestedPriority !== "Background") {
        throw new WorkflowError("invalid_workflow_policy", "Workflow priority must be Interactive, Normal, or Background.");
      }
      const effectivePriority = requestedPriority ?? "Normal";
      for (const step of definition.steps) {
        if (step.profile && !await dependencies.profileRevisionIsActive(step.capability!, step.profile)) {
          throw new WorkflowError(
            "invalid_workflow_profile",
            `Profile Revision '${step.profile}' is not active for capability '${step.capability}'.`,
          );
        }
      }

      for (const [inputName, portDef] of Object.entries(definition.inputs)) {
        const artifactId = input.inputs[inputName];
        if (!artifactId) {
          throw new WorkflowError("missing_required_input", `Workflow input '${inputName}' is required.`);
        }
        let artifact;
        try {
          artifact = await dependencies.artifactService.getAvailable(artifactId);
        } catch (error) {
          if (!(error instanceof ArtifactError) || error.code !== "artifact_not_available") throw error;
        }
        if (!artifact) {
          throw new WorkflowError("input_artifact_not_found", `Artifact '${artifactId}' is not available.`);
        }
        const artifactMediaType = artifact.mediaType.split(";")[0]!.trim().toLowerCase();
        const expectedMediaType = portDef.mediaType.split(";")[0]!.trim().toLowerCase();
        if (!areMediaTypesCompatible(expectedMediaType, artifactMediaType)) {
          throw new WorkflowError(
            "input_artifact_incompatible",
            `Artifact '${artifactId}' mediaType '${artifactMediaType}' does not match input port '${inputName}' required '${expectedMediaType}'.`,
          );
        }
      }

      const workflowRunId = input.workflowRunId;
      const now = dependencies.clock();

      const stepInstances = definition.steps.map((step, idx) => ({
        id: dependencies.createId(),
        stepId: step.id,
        stepIndex: idx,
      }));

      const firstStepDef = definition.steps[0]!;
      const firstStepBoundInputs: Record<string, string> = {};
      for (const [port, binding] of Object.entries(firstStepDef.inputs)) {
        if (binding.from === "workflow_input" && binding.name) {
          firstStepBoundInputs[port] = input.inputs[binding.name]!;
        }
      }

      await dependencies.repository.createWorkflowRun({
        workflowRunId,
        definitionRevisionId: defView.revisionId,
        clientIdentityId: input.clientIdentityId,
        inputs: input.inputs,
        originContext: {
          correlationId: input.correlationId,
          causationId: input.causationId,
          clientIdentityId: input.clientIdentityId,
        },
        policies: {
          ...(input.policies ?? {}),
          priority: effectivePriority,
          experimentTrial: input.experimentTrial ?? null,
          authorizationSnapshot: {
            ...(input.authorizationGrantId ? { grantId: input.authorizationGrantId } : {}),
            ...(input.authorizationPolicyId ? { policyId: input.authorizationPolicyId } : {}),
            allowedActions: [...(input.effectiveAllowedActions ?? [])].sort(),
          },
          profileRevisionIds: Object.fromEntries(
            definition.steps.flatMap((step) => step.profile ? [[step.id, step.profile]] : []),
          ),
        },
        stepInstances,
        firstStepGeneration: {
          id: dependencies.createId(),
          stepInstanceId: stepInstances[0]!.id,
          inputs: firstStepBoundInputs,
        },
        now,
      });

      const stepped = await stepWorkflow(workflowRunId);

      return {
        ...stepped,
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: input.commandId,
          correlationId: input.correlationId,
          status: "Accepted",
          resource: {
            type: "WorkflowRun",
            id: stepped.id,
            queryHref: `/workflow-runs/${stepped.id}`,
          },
        },
      };
    },

    async get(input: {
      workflowRunId: string;
      clientIdentityId: string;
    }): Promise<WorkflowRunView> {
      const stepped = await stepWorkflow(input.workflowRunId, input.clientIdentityId);
      return stepped;
    },

    async reconcile(limit = 100, options: { strict?: boolean } = {}): Promise<number> {
      const operations = await dependencies.executionService.moduleOperations?.() ?? [];
      const activeIds = await dependencies.repository.listActiveWorkflowRuns(operations.map(op => op.causationId));
      let count = 0;
      for (const runId of activeIds.slice(0, limit)) {
        try {
          await stepWorkflow(runId);
          count++;
        } catch (error) {
          if (options.strict) throw error;
          console.error(`Workflow reconciliation failed for run ${runId}:`, error);
        }
      }
      return count;
    },

    async cancel(input: {
      workflowRunId: string;
      commandId: string;
      correlationId: string;
      clientIdentityId: string;
      reason?: string;
    }): Promise<CancelWorkflowRunReceipt> {
      const run = await dependencies.repository.getWorkflowRun(input.workflowRunId, input.clientIdentityId);
      if (!run) throw new WorkflowError("workflow_run_not_found");

      if (!["Succeeded", "Failed", "Cancelled"].includes(run.status)) {
        await dependencies.repository.updateWorkflowRunStatus({ workflowRunId: run.id, status: "Cancelled",
          statusReason: { kind: "Cancellation", code: "operation_cancelled", message: input.reason ?? "Workflow run was cancelled by owner." }, now: dependencies.clock() });
      }

      const refreshed = await stepWorkflow(input.workflowRunId, input.clientIdentityId);
      return {
        ...refreshed,
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: input.commandId,
          correlationId: input.correlationId,
          status: "Completed",
          resource: {
            type: "WorkflowRun",
            id: refreshed.id,
            queryHref: `/workflow-runs/${refreshed.id}`,
          },
        },
      };
    },

    async hold(input: {
      workflowRunId: string;
      commandId: string;
      correlationId: string;
      clientIdentityId: string;
      atStepId?: string;
      reason?: string;
    }): Promise<HoldWorkflowRunReceipt> {
      const run = await dependencies.repository.getWorkflowRun(input.workflowRunId, input.clientIdentityId);
      if (!run) throw new WorkflowError("workflow_run_not_found");

      if (["Succeeded", "Failed", "Cancelled"].includes(run.status)) {
        throw new WorkflowError("invalid_workflow_state", `Workflow is in '${run.status}' state and cannot be held.`);
      }

      const defView = await dependencies.repository.getDefinitionByRevisionId(run.workflowDefinitionRevisionId);
      if (!defView) throw new WorkflowError("workflow_definition_not_found");
      const { definition } = defView;

      if (input.atStepId) {
        const targetStep = definition.steps.find((s) => s.id === input.atStepId);
        if (!targetStep || !targetStep.checkpoint) {
          throw new WorkflowError("invalid_checkpoint", `Step '${input.atStepId}' is not a declared checkpoint.`);
        }
        const targetInstances = run.stepInstances.filter((s) => s.stepId === input.atStepId || s.definitionStepId === input.atStepId);
        const alreadySucceeded = targetInstances.some((s) => s.status === "Succeeded");
        if (alreadySucceeded && run.currentStepId !== input.atStepId) {
          throw new WorkflowError("invalid_checkpoint", `Step '${input.atStepId}' has already completed.`);
        }
      } else {
        const hasCheckpoint = definition.steps.some((s) => s.checkpoint);
        if (!hasCheckpoint) {
          throw new WorkflowError("invalid_checkpoint", "Workflow definition contains no declared checkpoints.");
        }
        const hasPendingCheckpoint = definition.steps.some((s) => {
          if (!s.checkpoint) return false;
          const inst = run.stepInstances.find((si) => si.stepId === s.id);
          return !inst || inst.status !== "Succeeded";
        });
        if (!hasPendingCheckpoint) {
          throw new WorkflowError("invalid_checkpoint", "No pending checkpoint step available to hold.");
        }
      }

      const accepted = await dependencies.repository.requestHold({
        workflowRunId: input.workflowRunId,
        ...(input.atStepId ? { atStepId: input.atStepId } : {}),
        now: dependencies.clock(),
      });

      if (accepted === false) {
        throw new WorkflowError("invalid_workflow_state", "Workflow completed before the hold could be accepted.");
      }
      const stepped = await stepWorkflow(input.workflowRunId, input.clientIdentityId);
      return {
        ...stepped,
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: input.commandId,
          correlationId: input.correlationId,
          status: "Accepted",
          resource: {
            type: "WorkflowRun",
            id: stepped.id,
            queryHref: `/workflow-runs/${stepped.id}`,
          },
        },
      };
    },

    async resume(input: {
      workflowRunId: string;
      commandId: string;
      correlationId: string;
      clientIdentityId: string;
    }): Promise<ResumeWorkflowRunReceipt> {
      const run = await dependencies.repository.getWorkflowRun(input.workflowRunId, input.clientIdentityId);
      if (!run) throw new WorkflowError("workflow_run_not_found");
      if (run.status !== "Held") {
        throw new WorkflowError("invalid_workflow_state", `Workflow is in '${run.status}' state, not 'Held'.`);
      }

      await dependencies.repository.clearHold({
        workflowRunId: input.workflowRunId,
        now: dependencies.clock(),
      });
      await dependencies.repository.updateWorkflowRunStatus({
        workflowRunId: input.workflowRunId,
        status: "Running",
        statusReason: {
          kind: "Resumed",
          code: "workflow_resumed",
          message: "Workflow resumed from checkpoint.",
        },
        now: dependencies.clock(),
      });

      const stepped = await stepWorkflow(input.workflowRunId, input.clientIdentityId);
      return {
        ...stepped,
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: input.commandId,
          correlationId: input.correlationId,
          status: "Accepted",
          resource: {
            type: "WorkflowRun",
            id: stepped.id,
            queryHref: `/workflow-runs/${stepped.id}`,
          },
        },
      };
    },

    async rerunStep(input: {
      workflowRunId: string;
      commandId: string;
      correlationId: string;
      clientIdentityId: string;
      stepId: string;
    }): Promise<RerunWorkflowStepReceipt> {
      const run = await dependencies.repository.getWorkflowRun(input.workflowRunId, input.clientIdentityId);
      if (!run) throw new WorkflowError("workflow_run_not_found");
      if (run.policies.experimentTrial) throw new WorkflowError("invalid_workflow_state", "Experiment Trial Workflows are immutable comparisons; create a new Experiment to rerun.");

      const defView = await dependencies.repository.getDefinitionByRevisionId(run.workflowDefinitionRevisionId);
      if (!defView) throw new WorkflowError("workflow_definition_not_found");
      const { definition } = defView;

      // Find step instance(s) matching stepId
      const targetInstances = run.stepInstances.filter(
        (s) => s.stepId === input.stepId || s.definitionStepId === input.stepId,
      );
      if (targetInstances.length === 0) {
        throw new WorkflowError("step_not_found", `Step '${input.stepId}' was not found in workflow run.`);
      }

      const anyRunning = targetInstances.some((s) => s.status === "Running");
      if (anyRunning) {
        throw new WorkflowError("step_already_running", `Step '${input.stepId}' is currently running.`);
      }

      const isMember = targetInstances.length === 1 && targetInstances[0]!.memberPosition !== undefined;
      const parentInst = isMember ? run.stepInstances.find((s) => s.stepId === targetInstances[0]!.definitionStepId) : undefined;
      if (parentInst && parentInst.status === "Running") {
        throw new WorkflowError("step_already_running", `Parent step '${parentInst.stepId}' is currently running.`);
      }

      // Identify definition step id for DAG traversal
      const defStepId = targetInstances[0]!.definitionStepId ?? targetInstances[0]!.stepId;
      const downstreamStepIds = getTransitiveDownstreamStepIds(definition, defStepId);

      await cancelAffectedRunningSteps(
        run,
        downstreamStepIds,
        `Cancelled because workflow step '${input.stepId}' is being rerun.`,
      );

      // Mark downstream generations Stale
      await dependencies.repository.markDownstreamGenerationsStale({
        workflowRunId: input.workflowRunId,
        stepIds: downstreamStepIds,
        now: dependencies.clock(),
      });

      // Clear output manifest if existed
      await dependencies.repository.clearOutputManifest({
        workflowRunId: input.workflowRunId,
        now: dependencies.clock(),
      });

      // Increment generation for target step instance(s)
      for (const inst of targetInstances) {
        const nextGen = inst.generation + 1;
        const nextGenId = dependencies.createId();
        await dependencies.repository.createNextStepGeneration({
          id: nextGenId,
          stepInstanceId: await getStepInstId(input.workflowRunId, inst.stepId),
          generation: nextGen,
          inputs: inst.boundInputs,
          now: dependencies.clock(),
        });
      }

      if (isMember && parentInst) {
        const nextParentGen = parentInst.generation + 1;
        const nextParentGenId = dependencies.createId();
        await dependencies.repository.createNextStepGeneration({
          id: nextParentGenId,
          stepInstanceId: await getStepInstId(input.workflowRunId, parentInst.stepId),
          generation: nextParentGen,
          status: "Pending",
          inputs: parentInst.boundInputs,
          now: dependencies.clock(),
        });
      }

      await dependencies.repository.updateWorkflowRunStatus({
        workflowRunId: input.workflowRunId,
        status: "Running",
        currentStepId: input.stepId,
        statusReason: {
          kind: "Rerun",
          code: "step_rerun_requested",
          message: `Step '${input.stepId}' rerun requested at new generation.`,
        },
        now: dependencies.clock(),
      });

      const stepped = await stepWorkflow(input.workflowRunId, input.clientIdentityId);
      return {
        ...stepped,
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: input.commandId,
          correlationId: input.correlationId,
          status: "Accepted",
          resource: {
            type: "WorkflowRun",
            id: stepped.id,
            queryHref: `/workflow-runs/${stepped.id}`,
          },
        },
      };
    },

    async restorePreviousResult(input: {
      workflowRunId: string;
      commandId: string;
      correlationId: string;
      clientIdentityId: string;
      stepId: string;
      targetGeneration?: number;
    }): Promise<RestoreWorkflowStepResultReceipt> {
      const run = await dependencies.repository.getWorkflowRun(input.workflowRunId, input.clientIdentityId);
      if (!run) throw new WorkflowError("workflow_run_not_found");
      if (run.policies.experimentTrial) throw new WorkflowError("invalid_workflow_state", "Experiment Trial Workflows are immutable comparisons; create a new Experiment to rerun.");

      const defView = await dependencies.repository.getDefinitionByRevisionId(run.workflowDefinitionRevisionId);
      if (!defView) throw new WorkflowError("workflow_definition_not_found");
      const { definition } = defView;

      const targetInstances = run.stepInstances.filter(
        (s) => s.stepId === input.stepId || s.definitionStepId === input.stepId,
      );
      if (targetInstances.length === 0) {
        throw new WorkflowError("step_not_found", `Step '${input.stepId}' was not found in workflow run.`);
      }

      const anyRunning = targetInstances.some((s) => s.status === "Running");
      if (anyRunning) {
        throw new WorkflowError("step_already_running", `Step '${input.stepId}' is currently running.`);
      }

      const inst = targetInstances[0]!;
      const generations = await dependencies.repository.getStepGenerations(input.workflowRunId, inst.stepId);
      const latestGen = generations[0];
      if (!latestGen) throw new WorkflowError("step_not_found", `No generations found for step '${input.stepId}'.`);

      let targetGen: typeof generations[0] | undefined;
      if (input.targetGeneration !== undefined) {
        targetGen = generations.find((g) => g.generation === input.targetGeneration);
      } else {
        // Find most recent succeeded generation before the current latest
        targetGen = generations.find((g) => g.generation < latestGen.generation && g.status === "Succeeded");
        if (!targetGen) {
          // If latest is not Succeeded, find any Succeeded generation
          targetGen = generations.find((g) => g.status === "Succeeded");
        }
      }

      if (!targetGen || targetGen.status !== "Succeeded" || !targetGen.outputs) {
        throw new WorkflowError("invalid_restore_target", `No valid succeeded generation found to restore for step '${input.stepId}'.`);
      }

      const stepDefId = inst.definitionStepId ?? inst.stepId;
      const defStep = definition.steps.find((s) => s.id === stepDefId);
      const capSpec = defStep ? stepPortContract(defStep) : undefined;

      // Artifact availability alone is insufficient: an executable generation's
      // fingerprint must still resolve to a valid cache entry containing the exact
      // outputs. A fan-out parent is an internal aggregate, so prove each bundled
      // member came from a still-valid cached member generation instead.
      if (defStep?.fanOut && inst.memberPosition === undefined) {
        for (const bundleArtifactId of Object.values(targetGen.outputs)) {
          const bundleMembers = await dependencies.artifactService.getBundleMembers(bundleArtifactId);
          if (bundleMembers.length === 0) {
            throw new WorkflowError("invalid_result_cache", `Generation ${targetGen.generation} has an empty or invalid Artifact Bundle.`);
          }
          for (const member of bundleMembers) {
            const memberInst = run.stepInstances.find((candidate) =>
              candidate.definitionStepId === stepDefId
              && candidate.memberPosition === member.position,
            );
            if (!memberInst) {
              throw new WorkflowError("invalid_result_cache", `Artifact Bundle member position ${member.position} is not part of the workflow run.`);
            }
            const memberGenerations = await dependencies.repository.getStepGenerations(run.id, memberInst.stepId);
            const cachedGeneration = memberGenerations.find((generation) =>
              generation.status === "Succeeded"
              && generation.operationRunId !== null
              && generation.outputs !== null
              && Object.values(generation.outputs).includes(member.memberArtifactId),
            );
            if (!cachedGeneration?.operationRunId || !cachedGeneration.outputs
              || !await dependencies.executionService.hasValidCachedResult({
                clientIdentityId: run.originContext.clientIdentityId,
                operationRunId: cachedGeneration.operationRunId,
                expectedOutputs: cachedGeneration.outputs,
              })) {
              throw new WorkflowError("invalid_result_cache", `Artifact Bundle member '${member.memberArtifactId}' no longer has a valid Result Cache entry.`);
            }
          }
        }
      } else if (!targetGen.operationRunId || !await dependencies.executionService.hasValidCachedResult({
        clientIdentityId: run.originContext.clientIdentityId,
        operationRunId: targetGen.operationRunId,
        expectedOutputs: targetGen.outputs,
      })) {
        throw new WorkflowError("invalid_result_cache", `Generation ${targetGen.generation} no longer has a valid Result Cache entry.`);
      }

      // Validate cached artifacts are still available and match capability contracts.

      for (const [port, artifactId] of Object.entries(targetGen.outputs)) {
        let available;
        try {
          available = await dependencies.artifactService.getAvailable(artifactId);
        } catch { /* ignore */ }
        if (!available) {
          throw new WorkflowError("invalid_result_cache", `Artifact '${artifactId}' is no longer available in Result Cache.`);
        }
        if (capSpec?.outputs?.[port]) {
          const expectedMediaType = capSpec.outputs[port]!;
          if (!areMediaTypesCompatible(expectedMediaType, available.mediaType) && available.mediaType !== "application/vnd.personal-platform.artifact-bundle+json") {
            throw new WorkflowError("invalid_result_cache", `Artifact '${artifactId}' media type '${available.mediaType}' does not match expected output port '${port}' contract.`);
          }
        }
        if (available.mediaType === "application/vnd.personal-platform.artifact-bundle+json") {
          const members = await dependencies.artifactService.getBundleMembers(artifactId);
          for (const m of members) {
            let mAvail;
            try {
              mAvail = await dependencies.artifactService.getAvailable(m.memberArtifactId);
            } catch { /* ignore */ }
            if (!mAvail) {
              throw new WorkflowError("invalid_result_cache", `Bundle member artifact '${m.memberArtifactId}' is no longer available in Result Cache.`);
            }
          }
        }
      }

      // Mark downstream generations Stale
      const downstreamStepIds = getTransitiveDownstreamStepIds(definition, stepDefId);
      await cancelAffectedRunningSteps(
        run,
        downstreamStepIds,
        `Cancelled because workflow step '${input.stepId}' is being restored.`,
      );
      await dependencies.repository.markDownstreamGenerationsStale({
        workflowRunId: input.workflowRunId,
        stepIds: downstreamStepIds,
        now: dependencies.clock(),
      });

      // If restoring a fan-out member instance, advance parent instance to Pending so fan-in re-evaluates
      if (inst.memberPosition !== undefined && inst.definitionStepId) {
        const parentInst = run.stepInstances.find((s) => s.stepId === inst.definitionStepId);
        if (parentInst) {
          const nextParentGen = parentInst.generation + 1;
          const nextParentGenId = dependencies.createId();
          await dependencies.repository.createNextStepGeneration({
            id: nextParentGenId,
            stepInstanceId: await getStepInstId(input.workflowRunId, parentInst.stepId),
            generation: nextParentGen,
            status: "Pending",
            inputs: parentInst.boundInputs,
            now: dependencies.clock(),
          });
        }
      }

      // Create new generation (history is NOT rewritten)
      const nextGen = latestGen.generation + 1;
      const nextGenId = dependencies.createId();
      await dependencies.repository.createNextStepGeneration({
        id: nextGenId,
        stepInstanceId: await getStepInstId(input.workflowRunId, inst.stepId),
        generation: nextGen,
        status: "Succeeded",
        inputs: targetGen.inputs,
        outputs: targetGen.outputs,
        statusReason: {
          kind: "Restored",
          code: "result_restored_from_cache",
          message: `Restored outputs from generation ${targetGen.generation}.`,
        },
        now: dependencies.clock(),
      });

      await dependencies.repository.clearOutputManifest({
        workflowRunId: input.workflowRunId,
        now: dependencies.clock(),
      });

      await dependencies.repository.updateWorkflowRunStatus({
        workflowRunId: input.workflowRunId,
        status: "Running",
        currentStepId: input.stepId,
        statusReason: {
          kind: "Restored",
          code: "result_restored_from_cache",
          message: `Restored step '${input.stepId}' from generation ${targetGen.generation} cache.`,
        },
        now: dependencies.clock(),
      });

      const stepped = await stepWorkflow(input.workflowRunId, input.clientIdentityId);
      return {
        ...stepped,
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: input.commandId,
          correlationId: input.correlationId,
          status: "Accepted",
          resource: {
            type: "WorkflowRun",
            id: stepped.id,
            queryHref: `/workflow-runs/${stepped.id}`,
          },
        },
      };
    },
  };
}

function fanInBundleId(generationId: string, port: string): string {
  const bytes = createHash("sha256").update(JSON.stringify(["workflow-fan-in-v1", generationId, port])).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
