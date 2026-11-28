import { validateWorkflowVariant } from "../experiments/workflow-variant.js";
import { DOCUMENT_CAPABILITY_CONTRACTS } from "../documents/contracts.js";
import { MEDIA_CAPABILITY_CONTRACTS } from "../media/contracts.js";
import type { ExecutionCapability } from "../execution/service.js";
import {
  isSupportedExperimentEvaluationTarget,
  SUPPORTED_EXPERIMENT_EVALUATION_TARGETS,
} from "../experiments/types.js";
import type { ExperimentManifest } from "../experiments/types.js";

export class WorkflowValidationError extends Error {
  constructor(
    public readonly code:
      | "invalid_definition"
      | "cyclic_workflow_graph"
      | "incompatible_contract"
      | "unachievable_workflow_output"
      | "unresolved_input_binding"
      | "unresolved_step_output"
      | "unsupported_capability"
      | "unsupported_step_kind"
      | "invalid_experiment_manifest"
      | "invalid_result_selection_gate",
    message: string,
  ) {
    super(message);
    this.name = "WorkflowValidationError";
  }
}

export interface CapabilityContractSpec {
  inputs: Record<string, string>; // inputName -> mediaType
  outputs: Record<string, string>; // outputName -> mediaType
}

export const CAPABILITY_CONTRACTS: Partial<Record<ExecutionCapability, CapabilityContractSpec>> = {
  ...DOCUMENT_CAPABILITY_CONTRACTS,
  ...MEDIA_CAPABILITY_CONTRACTS,
};

export interface WorkflowInputPort {
  mediaType: string;
}

export interface WorkflowStepInputBinding {
  from: "workflow_input" | "step_output";
  name?: string;
  stepId?: string;
  outputName?: string;
}

export interface WorkflowFanOutConfig {
  overInput: string;
}

export interface WorkflowFanInConfig {
  policy: "AllRequired" | "CollectSuccessful";
  successThreshold?: number;
}

/**
 * A Workflow Step has exactly one kind. `Capability` steps run one execution
 * Capability. `Experiment` steps delegate a comparison to an independent Experiment
 * and own none of its Trials or Operation Runs. `ResultSelectionGate` steps pin one
 * specific Result Selection and release only that selection's Artifact.
 */
export type WorkflowStepKind = "Capability" | "Experiment" | "ResultSelectionGate";

export const EXPERIMENT_REFERENCE_MEDIA_TYPE = "application/vnd.ppp.experiment-reference+json";

export const EXPERIMENT_STEP_INPUT_PORT = "inputArtifact";
export const EXPERIMENT_STEP_OUTPUT_PORT = "experiment";
export const RESULT_SELECTION_GATE_INPUT_PORT = "experiment";
export const RESULT_SELECTION_GATE_OUTPUT_PORT = "selectedArtifact";

/**
 * The pinned manifest of a delegated comparison. `inputSet.cases` must contain
 * exactly one case whose `inputArtifactId` is replaced by the Artifact bound to the
 * step's input port, so the comparison context stays fixed by the Workflow Definition.
 * The Experiments module remains the authority: it validates the whole manifest when
 * the delegated comparison is created.
 */
export interface WorkflowExperimentStepConfig {
  manifest: ExperimentManifest;
}

export interface WorkflowResultSelectionGateConfig {
  /**
   * The media type of the Artifact released by the gate. It must be one of the
   * declared output media types of the delegated Experiment's evaluation target.
   */
  mediaType: string;
}

export interface WorkflowStepDefinition {
  id: string;
  kind?: WorkflowStepKind;
  capability?: ExecutionCapability;
  inputs: Record<string, WorkflowStepInputBinding>;
  dependsOn?: string[];
  profile?: string;
  runOverride?: {
    providerRevisionId: string;
    settings: Record<string, unknown>;
  };
  fanOut?: WorkflowFanOutConfig;
  fanIn?: WorkflowFanInConfig;
  checkpoint?: boolean;
  experiment?: WorkflowExperimentStepConfig;
  resultSelectionGate?: WorkflowResultSelectionGateConfig;
}

export function stepKindOf(step: WorkflowStepDefinition): WorkflowStepKind {
  return step.kind ?? "Capability";
}

export interface WorkflowStepPortContract {
  inputs: Record<string, string>;
  outputs: Record<string, string>;
}

export function stepPortContract(step: WorkflowStepDefinition): WorkflowStepPortContract {
  if (stepKindOf(step) === "Experiment") {
    return {
      inputs: { [EXPERIMENT_STEP_INPUT_PORT]: "application/pdf" },
      outputs: { [EXPERIMENT_STEP_OUTPUT_PORT]: EXPERIMENT_REFERENCE_MEDIA_TYPE },
    };
  }
  if (stepKindOf(step) === "ResultSelectionGate") {
    return {
      inputs: { [RESULT_SELECTION_GATE_INPUT_PORT]: EXPERIMENT_REFERENCE_MEDIA_TYPE },
      outputs: { [RESULT_SELECTION_GATE_OUTPUT_PORT]: step.resultSelectionGate!.mediaType },
    };
  }
  return CAPABILITY_CONTRACTS[step.capability!]!;
}

export interface WorkflowOutputPort {
  fromStepId: string;
  fromOutputName: string;
  mediaType?: string;
}

export interface WorkflowDefinitionPayload {
  id?: string;
  name: string;
  description?: string;
  inputs: Record<string, WorkflowInputPort>;
  steps: WorkflowStepDefinition[];
  outputs: Record<string, WorkflowOutputPort>;
}

export const WORKFLOW_DEFINITION_LIMITS = {
  maximumInputs: 16,
  maximumSteps: 16,
  maximumOutputs: 16,
} as const;

export function normalizeMediaType(mediaType: string): string {
  const base = mediaType.split(";")[0]!.trim().toLowerCase();
  if (base === "application/vnd.personal-platform.document-ir+json" || base === "application/vnd.ppp.document-ir+json") {
    return "application/vnd.ppp.document-ir+json";
  }
  if (base === "application/vnd.personal-platform.pdf-inspection+json" || base === "application/vnd.ppp.pdf-inspection+json") {
    return "application/vnd.ppp.pdf-inspection+json";
  }
  return base;
}

export function areMediaTypesCompatible(expected: string, actual: string): boolean {
  const normExpected = normalizeMediaType(expected);
  const normActual = normalizeMediaType(actual);
  if (normExpected === normActual) return true;

  if (
    (normExpected === "application/vnd.personal-platform.media-source-url+json" && normActual === "application/json") ||
    (normExpected === "application/json" && normActual === "application/vnd.personal-platform.media-source-url+json")
  ) {
    return true;
  }

  const isAudioOrVideo = (t: string) =>
    t.startsWith("video/") || t.startsWith("audio/") || t === "application/octet-stream";

  if (
    normExpected === "application/vnd.personal-platform.media-source-url+json"
    && (normActual === "application/vnd.personal-platform.media" || isAudioOrVideo(normActual))
  ) {
    return true;
  }

  if (normExpected === "application/vnd.personal-platform.media" && isAudioOrVideo(normActual)) return true;
  if (normActual === "application/vnd.personal-platform.media" && isAudioOrVideo(normExpected)) return true;

  return false;
}

export function isBundleMediaType(mediaType: string): boolean {
  const norm = normalizeMediaType(mediaType);
  return norm === "application/vnd.personal-platform.recovered-page-bundle+json"
    || norm === "application/vnd.personal-platform.artifact-bundle+json"
    || norm === "application/vnd.ppp.artifact-bundle+json";
}

function dependencyIds(step: WorkflowStepDefinition): Set<string> {
  const dependencies = new Set(step.dependsOn ?? []);
  for (const binding of Object.values(step.inputs)) {
    if (binding.from === "step_output" && binding.stepId) dependencies.add(binding.stepId);
  }
  return dependencies;
}

/**
 * An Experiment Step pins a complete manifest and may compare more than one Variant,
 * including an external Variant that waits for a matching Disclosure Approval while
 * local Variants complete. A Result Selection Gate consumes exactly one Experiment
 * Step and releases the Artifact of one pinned Result Selection.
 */
function validateExperimentAndGateSteps(
  steps: readonly WorkflowStepDefinition[],
  stepMap: Map<string, WorkflowStepDefinition>,
): void {
  const experimentSteps = steps.filter((step) => stepKindOf(step) === "Experiment");
  const gateSteps = steps.filter((step) => stepKindOf(step) === "ResultSelectionGate");

  for (const step of experimentSteps) {
    const manifest = step.experiment!.manifest;
    for (const variant of manifest.variants) {
      if (variant.kind === "Workflow") {
        try { validateWorkflowVariant(variant as unknown as Record<string, unknown>); }
        catch (error) { throw new WorkflowValidationError("invalid_experiment_manifest", (error as Error).message); }
      }
    }
    const caseCount = manifest.inputSet.cases.length;
    if (caseCount !== 1) {
      throw new WorkflowValidationError(
        "invalid_experiment_manifest",
        `Step '${step.id}' must pin exactly one input case, found ${caseCount}.`,
      );
    }
    if (manifest.variants.length < 2) {
      throw new WorkflowValidationError(
        "invalid_experiment_manifest",
        `Step '${step.id}' must pin at least two Variants to compare, found ${manifest.variants.length}.`,
      );
    }
    if (!isSupportedExperimentEvaluationTarget(manifest.evaluationTarget)) {
      throw new WorkflowValidationError(
        "invalid_experiment_manifest",
        `Step '${step.id}' evaluation target '${manifest.evaluationTarget}' is not supported. Experiments support ${SUPPORTED_EXPERIMENT_EVALUATION_TARGETS.join(", ")}.`,
      );
    }
    if (manifest.variants.some((variant) => variant.capability !== manifest.evaluationTarget)) {
      throw new WorkflowValidationError(
        "invalid_experiment_manifest",
        `Step '${step.id}' requires every Variant to declare the Evaluation Target capability '${manifest.evaluationTarget}'.`,
      );
    }
  }

  for (const step of gateSteps) {
    const binding = step.inputs[RESULT_SELECTION_GATE_INPUT_PORT];
    const sourceStep = binding?.from === "step_output" ? stepMap.get(binding.stepId!) : undefined;
    if (!sourceStep || stepKindOf(sourceStep) !== "Experiment") {
      throw new WorkflowValidationError(
        "invalid_result_selection_gate",
        `Step '${step.id}' must bind its input to the 'experiment' output of an Experiment Step.`,
      );
    }
    const manifest = sourceStep.experiment!.manifest;
    const targetOutputTypes = manifest.variants.flatMap(variant => variant.kind === "Workflow"
      ? Object.values(variant.workflow.definition.outputs).map(output => {
        const source = variant.workflow.definition.steps.find(item => item.id === output.fromStepId)!;
        return stepPortContract(source).outputs[output.fromOutputName]!;
      })
      : Object.values(CAPABILITY_CONTRACTS[manifest.evaluationTarget as ExecutionCapability]?.outputs ?? {}));
    if (!targetOutputTypes.some(mediaType => areMediaTypesCompatible(mediaType, step.resultSelectionGate!.mediaType))) {
      throw new WorkflowValidationError(
        "invalid_result_selection_gate",
        `Step '${step.id}' resultSelectionGate media type '${step.resultSelectionGate!.mediaType}' is not a declared output of Evaluation Target '${sourceStep.experiment!.manifest.evaluationTarget}'.`,
      );
    }
  }
}

export function validateWorkflowDefinition(raw: unknown): WorkflowDefinitionPayload {
  if (typeof raw !== "object" || raw === null) {
    throw new WorkflowValidationError("invalid_definition", "Workflow definition must be an object.");
  }

  const candidate = raw as Record<string, unknown>;
  const name = candidate.name;
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new WorkflowValidationError("invalid_definition", "Workflow definition requires a non-empty name.");
  }

  const description = typeof candidate.description === "string" ? candidate.description.trim() : undefined;
  const id = typeof candidate.id === "string" && candidate.id.trim().length > 0 ? candidate.id.trim() : undefined;

  // Validate inputs
  if (typeof candidate.inputs !== "object" || candidate.inputs === null || Array.isArray(candidate.inputs)) {
    throw new WorkflowValidationError("invalid_definition", "Workflow definition requires an inputs map.");
  }
  const inputEntries = Object.entries(candidate.inputs as Record<string, unknown>);
  if (inputEntries.length < 1 || inputEntries.length > WORKFLOW_DEFINITION_LIMITS.maximumInputs) {
    throw new WorkflowValidationError(
      "invalid_definition",
      `Workflow definition requires 1-${WORKFLOW_DEFINITION_LIMITS.maximumInputs} inputs.`,
    );
  }
  const inputs: Record<string, WorkflowInputPort> = {};
  for (const [key, value] of inputEntries) {
    if (typeof value !== "object" || value === null || typeof (value as Record<string, unknown>).mediaType !== "string") {
      throw new WorkflowValidationError("invalid_definition", `Workflow input port '${key}' requires a mediaType string.`);
    }
    inputs[key] = { mediaType: (value as { mediaType: string }).mediaType.trim() };
  }

  // Validate steps
  if (!Array.isArray(candidate.steps)
    || candidate.steps.length < 1
    || candidate.steps.length > WORKFLOW_DEFINITION_LIMITS.maximumSteps) {
    throw new WorkflowValidationError(
      "invalid_definition",
      `Workflow definition requires 1-${WORKFLOW_DEFINITION_LIMITS.maximumSteps} steps.`,
    );
  }

  const stepIds = new Set<string>();
  const steps: WorkflowStepDefinition[] = [];

  for (const rawStep of candidate.steps) {
    if (typeof rawStep !== "object" || rawStep === null) {
      throw new WorkflowValidationError("invalid_definition", "Workflow step must be an object.");
    }
    const stepObj = rawStep as Record<string, unknown>;
    const rawStepId = stepObj.id;
    if (typeof rawStepId !== "string" || rawStepId.trim().length === 0) {
      throw new WorkflowValidationError("invalid_definition", "Workflow step requires a non-empty id.");
    }
    const stepId = rawStepId.trim();
    if (stepIds.has(stepId)) {
      throw new WorkflowValidationError("invalid_definition", `Duplicate step id '${stepId}'.`);
    }
    stepIds.add(stepId);

    const rawKind = stepObj.kind;
    if (rawKind !== undefined && rawKind !== "Capability"
      && rawKind !== "Experiment" && rawKind !== "ResultSelectionGate") {
      throw new WorkflowValidationError(
        "unsupported_step_kind",
        `Step '${stepId}' declares an unknown kind '${String(rawKind)}'.`,
      );
    }
    const kind: WorkflowStepKind = (rawKind as WorkflowStepKind | undefined) ?? "Capability";

    let capability: ExecutionCapability | undefined;
    if (kind === "Capability") {
      capability = stepObj.capability as ExecutionCapability;
      if (!Object.prototype.hasOwnProperty.call(CAPABILITY_CONTRACTS, capability)) {
        throw new WorkflowValidationError("unsupported_capability", `Capability '${String(stepObj.capability)}' is not supported.`);
      }
    } else if (stepObj.capability !== undefined) {
      throw new WorkflowValidationError(
        "unsupported_step_kind",
        `Step '${stepId}' of kind '${kind}' must not declare a Capability.`,
      );
    }

    let experiment: WorkflowExperimentStepConfig | undefined;
    if (kind === "Experiment") {
      if (typeof stepObj.experiment !== "object" || stepObj.experiment === null) {
        throw new WorkflowValidationError("invalid_experiment_manifest", `Step '${stepId}' requires a pinned experiment manifest.`);
      }
      const manifest = (stepObj.experiment as Record<string, unknown>).manifest;
      if (typeof manifest !== "object" || manifest === null) {
        throw new WorkflowValidationError("invalid_experiment_manifest", `Step '${stepId}' experiment requires a manifest object.`);
      }
      experiment = { manifest: manifest as WorkflowExperimentStepConfig["manifest"] };
    } else if (stepObj.experiment !== undefined) {
      throw new WorkflowValidationError("unsupported_step_kind", `Step '${stepId}' of kind '${kind}' must not declare an experiment manifest.`);
    }

    let resultSelectionGate: WorkflowResultSelectionGateConfig | undefined;
    if (kind === "ResultSelectionGate") {
      if (typeof stepObj.resultSelectionGate !== "object" || stepObj.resultSelectionGate === null) {
        throw new WorkflowValidationError("invalid_result_selection_gate", `Step '${stepId}' requires a resultSelectionGate configuration.`);
      }
      const gate = stepObj.resultSelectionGate as Record<string, unknown>;
      if (typeof gate.mediaType !== "string" || gate.mediaType.trim().length === 0) {
        throw new WorkflowValidationError("invalid_result_selection_gate", `Step '${stepId}' resultSelectionGate requires a mediaType.`);
      }
      resultSelectionGate = { mediaType: gate.mediaType.trim() };
    } else if (stepObj.resultSelectionGate !== undefined) {
      throw new WorkflowValidationError(
        "unsupported_step_kind",
        `Step '${stepId}' of kind '${kind}' must not declare a resultSelectionGate configuration.`,
      );
    }

    if (typeof stepObj.inputs !== "object" || stepObj.inputs === null || Array.isArray(stepObj.inputs)) {
      throw new WorkflowValidationError("invalid_definition", `Step '${stepId}' requires an inputs map.`);
    }

    const stepInputs: Record<string, WorkflowStepInputBinding> = {};
    for (const [inputPort, rawBinding] of Object.entries(stepObj.inputs as Record<string, unknown>)) {
      if (typeof rawBinding !== "object" || rawBinding === null) {
        throw new WorkflowValidationError("invalid_definition", `Step '${stepId}' input '${inputPort}' binding is invalid.`);
      }
      const bindingObj = rawBinding as Record<string, unknown>;
      if (bindingObj.from === "workflow_input") {
        if (typeof bindingObj.name !== "string" || bindingObj.name.trim().length === 0) {
          throw new WorkflowValidationError("unresolved_input_binding", `Step '${stepId}' input '${inputPort}' missing workflow input name.`);
        }
        stepInputs[inputPort] = { from: "workflow_input", name: bindingObj.name.trim() };
      } else if (bindingObj.from === "step_output") {
        if (typeof bindingObj.stepId !== "string" || typeof bindingObj.outputName !== "string") {
          throw new WorkflowValidationError("unresolved_step_output", `Step '${stepId}' input '${inputPort}' missing source stepId or outputName.`);
        }
        stepInputs[inputPort] = {
          from: "step_output",
          stepId: bindingObj.stepId.trim(),
          outputName: bindingObj.outputName.trim(),
        };
      } else {
        throw new WorkflowValidationError("invalid_definition", `Step '${stepId}' input '${inputPort}' has unknown 'from' source: ${String(bindingObj.from)}.`);
      }
    }

    const dependsOn: string[] = [];
    if (Array.isArray(stepObj.dependsOn)) {
      for (const dep of stepObj.dependsOn) {
        if (typeof dep === "string" && dep.trim().length > 0) {
          dependsOn.push(dep.trim());
        }
      }
    }

    let fanOut: WorkflowFanOutConfig | undefined;
    if (typeof stepObj.fanOut === "object" && stepObj.fanOut !== null) {
      if (kind !== "Capability") {
        throw new WorkflowValidationError("unsupported_step_kind", `Step '${stepId}' of kind '${kind}' must not declare fanOut.`);
      }
      const fo = stepObj.fanOut as Record<string, unknown>;
      if (typeof fo.overInput !== "string" || fo.overInput.trim().length === 0) {
        throw new WorkflowValidationError("invalid_definition", `Step '${stepId}' fanOut requires a non-empty 'overInput'.`);
      }
      const overInput = fo.overInput.trim();
      if (!stepInputs[overInput]) {
        throw new WorkflowValidationError("invalid_definition", `Step '${stepId}' fanOut overInput '${overInput}' is not a declared input.`);
      }
      fanOut = { overInput };
    }

    let fanIn: WorkflowFanInConfig | undefined;
    if (typeof stepObj.fanIn === "object" && stepObj.fanIn !== null) {
      const fi = stepObj.fanIn as Record<string, unknown>;
      if (fi.policy !== "AllRequired" && fi.policy !== "CollectSuccessful") {
        throw new WorkflowValidationError("invalid_definition", `Step '${stepId}' fanIn policy must be 'AllRequired' or 'CollectSuccessful'.`);
      }
      let successThreshold: number | undefined;
      if (fi.policy === "CollectSuccessful") {
        if (typeof fi.successThreshold !== "number" || !Number.isInteger(fi.successThreshold) || fi.successThreshold < 1 || fi.successThreshold > WORKFLOW_DEFINITION_LIMITS.maximumSteps) {
          throw new WorkflowValidationError(
            "invalid_definition",
            `Step '${stepId}' fanIn policy CollectSuccessful requires a positive integer successThreshold (1-${WORKFLOW_DEFINITION_LIMITS.maximumSteps}).`,
          );
        }
        successThreshold = fi.successThreshold;
      } else if (fi.successThreshold !== undefined) {
        throw new WorkflowValidationError(
          "invalid_definition",
          `Step '${stepId}' fanIn successThreshold is only valid with CollectSuccessful.`,
        );
      }
      fanIn = { policy: fi.policy, ...(successThreshold !== undefined ? { successThreshold } : {}) };
    }

    if (fanIn && !fanOut) {
      throw new WorkflowValidationError(
        "invalid_definition",
        `Step '${stepId}' fanIn requires fanOut on the same step.`,
      );
    }

    const checkpoint = typeof stepObj.checkpoint === "boolean" ? stepObj.checkpoint : undefined;

    if (kind !== "Capability"
      && (stepObj.profile !== undefined || stepObj.runOverride !== undefined)) {
      throw new WorkflowValidationError(
        "unsupported_step_kind",
        `Step '${stepId}' of kind '${kind}' must not declare a Profile Revision or Run Override.`,
      );
    }

    const stepDef: WorkflowStepDefinition = {
      id: stepId,
      kind,
      ...(capability ? { capability } : {}),
      inputs: stepInputs,
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
      ...(typeof stepObj.profile === "string" ? { profile: stepObj.profile } : {}),
      ...(typeof stepObj.runOverride === "object" && stepObj.runOverride !== null
        && typeof (stepObj.runOverride as Record<string, unknown>).providerRevisionId === "string"
        && typeof (stepObj.runOverride as Record<string, unknown>).settings === "object"
        && (stepObj.runOverride as Record<string, unknown>).settings !== null
        ? {
            runOverride: {
              providerRevisionId: (stepObj.runOverride as { providerRevisionId: string }).providerRevisionId,
              settings: (stepObj.runOverride as { settings: Record<string, unknown> }).settings,
            },
          }
        : {}),
      ...(fanOut ? { fanOut } : {}),
      ...(fanIn ? { fanIn } : {}),
      ...(checkpoint !== undefined ? { checkpoint } : {}),
      ...(experiment ? { experiment } : {}),
      ...(resultSelectionGate ? { resultSelectionGate } : {}),
    };
    steps.push(stepDef);
  }

  // Validate outputs
  if (typeof candidate.outputs !== "object" || candidate.outputs === null || Array.isArray(candidate.outputs)) {
    throw new WorkflowValidationError("invalid_definition", "Workflow definition requires an outputs map.");
  }
  const outputEntries = Object.entries(candidate.outputs as Record<string, unknown>);
  if (outputEntries.length < 1 || outputEntries.length > WORKFLOW_DEFINITION_LIMITS.maximumOutputs) {
    throw new WorkflowValidationError(
      "invalid_definition",
      `Workflow definition requires 1-${WORKFLOW_DEFINITION_LIMITS.maximumOutputs} outputs.`,
    );
  }
  const outputs: Record<string, WorkflowOutputPort> = {};
  for (const [outputPort, rawOutput] of outputEntries) {
    if (typeof rawOutput !== "object" || rawOutput === null) {
      throw new WorkflowValidationError("invalid_definition", `Workflow output '${outputPort}' must be an object.`);
    }
    const outObj = rawOutput as Record<string, unknown>;
    if (typeof outObj.fromStepId !== "string" || typeof outObj.fromOutputName !== "string") {
      throw new WorkflowValidationError("unachievable_workflow_output", `Workflow output '${outputPort}' missing fromStepId or fromOutputName.`);
    }
    outputs[outputPort] = {
      fromStepId: outObj.fromStepId.trim(),
      fromOutputName: outObj.fromOutputName.trim(),
      ...(typeof outObj.mediaType === "string" ? { mediaType: outObj.mediaType.trim() } : {}),
    };
  }

  // Graph and Cycle validation
  // Build dependency adjacency list: node -> array of nodes it depends on
  const stepMap = new Map<string, WorkflowStepDefinition>(steps.map((s) => [s.id, s]));

  for (const step of steps) {
    const dependencies = dependencyIds(step);

    for (const depId of dependencies) {
      if (!stepMap.has(depId)) {
        throw new WorkflowValidationError("invalid_definition", `Step '${step.id}' depends on non-existent step '${depId}'.`);
      }
      if (depId === step.id) {
        throw new WorkflowValidationError("cyclic_workflow_graph", `Step '${step.id}' cannot depend on itself.`);
      }
    }
  }

  // Detect cycles using DFS
  const visited = new Map<string, "visiting" | "visited">();
  function checkCycles(nodeId: string, path: string[]) {
    visited.set(nodeId, "visiting");
    const step = stepMap.get(nodeId)!;
    const allDeps = dependencyIds(step);

    for (const depId of allDeps) {
      const state = visited.get(depId);
      if (state === "visiting") {
        throw new WorkflowValidationError("cyclic_workflow_graph", `Cycle detected: ${[...path, nodeId, depId].join(" -> ")}`);
      }
      if (!state) {
        checkCycles(depId, [...path, nodeId]);
      }
    }
    visited.set(nodeId, "visited");
  }

  for (const step of steps) {
    if (!visited.has(step.id)) {
      checkCycles(step.id, []);
    }
  }

  // Topological sorting to verify step order and resolve contracts
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  for (const step of steps) {
    inDegree.set(step.id, 0);
    adjacency.set(step.id, []);
  }

  for (const step of steps) {
    const deps = dependencyIds(step);
    for (const dep of deps) {
      adjacency.get(dep)!.push(step.id);
      inDegree.set(step.id, (inDegree.get(step.id) ?? 0) + 1);
    }
  }

  // The declared order is the execution order, so the sort may only move a step when
  // a dependency forces it to. Selecting the ready step that was declared first keeps
  // an already valid order untouched; a plain FIFO queue would hoist an unrelated
  // later step in front of a consumer and change what the Run executes next.
  const declaredIndex = new Map(steps.map((step, index) => [step.id, index]));
  const ready: string[] = steps
    .filter((step) => (inDegree.get(step.id) ?? 0) === 0)
    .map((step) => step.id);
  const byDeclaredOrder = (left: string, right: string) =>
    (declaredIndex.get(left) ?? 0) - (declaredIndex.get(right) ?? 0);

  const sortedOrder: string[] = [];
  while (ready.length > 0) {
    ready.sort(byDeclaredOrder);
    const current = ready.shift()!;
    sortedOrder.push(current);
    for (const neighbor of adjacency.get(current)!) {
      inDegree.set(neighbor, inDegree.get(neighbor)! - 1);
      if (inDegree.get(neighbor) === 0) {
        ready.push(neighbor);
      }
    }
  }

  if (sortedOrder.length !== steps.length) {
    throw new WorkflowValidationError("cyclic_workflow_graph", "Workflow graph contains a cycle.");
  }

  // Validate typed contracts for each step
  for (const step of steps) {
    const spec = stepPortContract(step);
    if (!spec) {
      throw new WorkflowValidationError(
        "unsupported_capability",
        `Capability '${step.capability}' is not supported.`,
      );
    }
    const expectedInputNames = Object.keys(spec.inputs);
    const actualInputNames = Object.keys(step.inputs);
    if (actualInputNames.length !== expectedInputNames.length
      || expectedInputNames.some((inputName) => !step.inputs[inputName])) {
      throw new WorkflowValidationError(
        "incompatible_contract",
        `Step '${step.id}' kind '${stepKindOf(step)}' requires input ports ${expectedInputNames.join(", ")}.`,
      );
    }
    for (const [inputName, binding] of Object.entries(step.inputs)) {
      let sourceMediaType: string;
      if (binding.from === "workflow_input") {
        const inputPort = inputs[binding.name!];
        if (!inputPort) {
          throw new WorkflowValidationError("unresolved_input_binding", `Step '${step.id}' references undefined workflow input '${binding.name}'.`);
        }
        sourceMediaType = inputPort.mediaType;
      } else {
        const sourceStep = stepMap.get(binding.stepId!)!;
        const sourceSpec = stepPortContract(sourceStep);
        if (!sourceSpec) {
          throw new WorkflowValidationError(
            "unsupported_step_kind",
            `Step '${sourceStep.id}' does not have a resolvable port contract.`,
          );
        }
        const outputMediaType = sourceSpec.outputs[binding.outputName!];
        if (!outputMediaType) {
          throw new WorkflowValidationError("unresolved_step_output", `Step '${sourceStep.id}' does not produce output '${binding.outputName}'.`);
        }
        sourceMediaType = outputMediaType;
      }

      const expectedMediaType = spec.inputs[inputName]!;
      const isFanOutInput = step.fanOut && step.fanOut.overInput === inputName;
      const sourceStep = binding.from === "step_output" ? stepMap.get(binding.stepId!) : undefined;
      const effectiveSourceMediaType = sourceStep?.fanOut
        ? "application/vnd.personal-platform.artifact-bundle+json"
        : sourceMediaType;

      if (isFanOutInput) {
        if (!isBundleMediaType(effectiveSourceMediaType)) {
          throw new WorkflowValidationError(
            "incompatible_contract",
            `Step '${step.id}' fanOut overInput '${inputName}' requires a bundle media type, but received '${effectiveSourceMediaType}'.`,
          );
        }
      } else if (!areMediaTypesCompatible(expectedMediaType, effectiveSourceMediaType)) {
        throw new WorkflowValidationError(
          "incompatible_contract",
          `Step '${step.id}' input '${inputName}' requires media type '${expectedMediaType}', but received '${effectiveSourceMediaType}'.`,
        );
      }
    }
  }

  validateExperimentAndGateSteps(steps, stepMap);

  // Validate output achievability
  for (const [outPortName, outPort] of Object.entries(outputs)) {
    const sourceStep = stepMap.get(outPort.fromStepId);
    if (!sourceStep) {
      throw new WorkflowValidationError("unachievable_workflow_output", `Workflow output '${outPortName}' references non-existent step '${outPort.fromStepId}'.`);
    }
    const sourceSpec = stepPortContract(sourceStep);
    if (!sourceSpec) {
      throw new WorkflowValidationError(
        "unsupported_step_kind",
        `Step '${outPort.fromStepId}' does not have a resolvable port contract.`,
      );
    }
    const sourceOutputMediaType = (sourceStep.fanOut || sourceStep.fanIn)
      ? "application/vnd.personal-platform.artifact-bundle+json"
      : sourceSpec.outputs[outPort.fromOutputName];
    if (!sourceOutputMediaType) {
      throw new WorkflowValidationError(
        "unachievable_workflow_output",
        `Workflow output '${outPortName}' references output '${outPort.fromOutputName}' not produced by step '${outPort.fromStepId}'.`,
      );
    }
    // An Experiment reference is an Experiment identity, not an Artifact, so it can
    // only be consumed by a Result Selection Gate and never published as an output.
    if (sourceOutputMediaType === EXPERIMENT_REFERENCE_MEDIA_TYPE) {
      throw new WorkflowValidationError(
        "unachievable_workflow_output",
        `Workflow output '${outPortName}' cannot publish the Experiment reference of step '${outPort.fromStepId}'. Only a Result Selection Gate releases an Artifact.`,
      );
    }
    if (outPort.mediaType && !areMediaTypesCompatible(outPort.mediaType, sourceOutputMediaType) && !((sourceStep.fanOut || sourceStep.fanIn) && isBundleMediaType(outPort.mediaType))) {
      throw new WorkflowValidationError(
        "incompatible_contract",
        `Workflow output '${outPortName}' declared media type '${outPort.mediaType}' does not match step output '${sourceOutputMediaType}'.`,
      );
    }
  }

  return {
    ...(id ? { id } : {}),
    name: name.trim(),
    ...(description ? { description } : {}),
    inputs,
    steps: sortedOrder.map((stepId) => stepMap.get(stepId)!),
    outputs,
  };
}
