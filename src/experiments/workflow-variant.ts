import type { WorkflowExperimentVariant } from "./types.js";
import { areMediaTypesCompatible, normalizeMediaType, stepKindOf, stepPortContract, validateWorkflowDefinition } from "../workflows/workflow.js";

/** Deliberately finite: no delegation, fan-out, dynamic profiles or implicit defaults. */
export function validateWorkflowVariant(raw: Record<string, unknown>): WorkflowExperimentVariant {
  const fail = (message: string): never => { throw new Error(message); };
  const workflow = raw.workflow as WorkflowExperimentVariant["workflow"] | undefined;
  if (!workflow || typeof workflow !== "object" || typeof workflow.definitionId !== "string" || !workflow.definitionId.trim()
    || !Number.isSafeInteger(workflow.revision) || workflow.revision < 1
    || typeof workflow.revisionId !== "string" || !workflow.revisionId.trim()) fail("Workflow Variant must pin definitionId, revision and revisionId.");
  if (["providerRevisionId", "adapterRevision", "profileRevisionId", "settings"].some(key => raw[key] !== undefined)) {
    fail("Workflow Variant cannot declare Operation settings.");
  }
  const pinned = workflow!;
  // Reject delegation before traversing any embedded Experiment manifest.
  if (!Array.isArray(pinned.definition?.steps) || pinned.definition.steps.some(step => stepKindOf(step) !== "Capability")) {
    fail("Workflow Variants support Capability steps only; Experiment delegation and sub-workflows are forbidden.");
  }
  const definition = validateWorkflowDefinition(pinned.definition);
  for (const step of definition.steps) {
    if (step.profile || step.fanOut || step.fanIn || !step.runOverride?.providerRevisionId
      || Object.keys(step.runOverride.settings).length !== 0) {
      fail("Workflow Variant steps require pinned Provider Revisions with empty overrides; profiles and fan-out/fan-in are unsupported.");
    }
  }
  if (definition.id && definition.id !== pinned.definitionId) fail("Workflow definition identity does not match the pinned revision.");
  if (!pinned.catalogSnapshotIds || typeof pinned.catalogSnapshotIds !== "object"
    || Object.keys(pinned.catalogSnapshotIds).length !== definition.steps.length
    || definition.steps.some(step => typeof pinned.catalogSnapshotIds[step.id] !== "string"
      || !/^[0-9a-f-]{36}$/i.test(pinned.catalogSnapshotIds[step.id]!))) {
    fail("Workflow Variant must pin a Catalog Snapshot for every step.");
  }
  const bindings = pinned.inputBindings;
  if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)
    || Object.keys(bindings).length !== Object.keys(definition.inputs).length
    || Object.keys(bindings).some(key => !Object.hasOwn(definition.inputs, key) || bindings[key] !== "inputArtifact")) {
    fail("Workflow inputBindings must bind every declared input to the Input Case Artifact.");
  }
  const inputMediaType = raw.capability === "Transcribe" ? "application/vnd.personal-platform.media" : "application/pdf";
  if (Object.values(definition.inputs).some(port => !areMediaTypesCompatible(port.mediaType, inputMediaType))) {
    fail("Workflow inputs must match the Evaluation Target input contract.");
  }
  const evaluationOutput = definition.outputs[pinned.evaluationOutput];
  if (!evaluationOutput || raw.capability === "Transcribe") fail("Workflow Variant must declare an evaluable document output.");
  const source = definition.steps.find(step => step.id === evaluationOutput!.fromStepId)!;
  const outputMediaType = stepPortContract(source).outputs[evaluationOutput!.fromOutputName];
  if (!["application/vnd.ppp.document-ir+json", "text/markdown", "text/plain"].includes(normalizeMediaType(outputMediaType!))) {
    fail("Workflow evaluationOutput must be Document IR or text.");
  }
  const policies = pinned.policies;
  if (!policies || typeof policies !== "object" || Array.isArray(policies)
    || Object.keys(policies).some(key => !["timeoutMs", "priority"].includes(key))
    || (policies.timeoutMs !== undefined && (!Number.isSafeInteger(policies.timeoutMs) || policies.timeoutMs < 1))
    || (policies.priority !== undefined && !["Interactive", "Normal", "Background"].includes(policies.priority))) {
    fail("Workflow policies must explicitly pin supported priority/timeout settings.");
  }
  return {
    kind: "Workflow", variantId: String(raw.variantId), name: typeof raw.name === "string" ? raw.name : String(raw.variantId),
    capability: String(raw.capability),
    ...(raw.role === "Baseline" || raw.role === "Challenger" || raw.role === "Candidate" ? { role: raw.role } : {}),
    workflow: { definitionId: pinned.definitionId, revision: pinned.revision, revisionId: pinned.revisionId,
      definition, catalogSnapshotIds: { ...pinned.catalogSnapshotIds }, inputBindings: { ...bindings }, evaluationOutput: pinned.evaluationOutput, policies: { ...policies } },
  };
}
