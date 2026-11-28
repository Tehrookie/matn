import { validateWorkflowVariant } from "./workflow-variant.js";
import { createHash } from "node:crypto";
import type {
  ExperimentManifest,
  InputCase,
  ExperimentVariant,
  EligibilityGate,
  MetricDefinition,
  ResourceProtocolRevision,
} from "./types.js";
import {
  SUPPORTED_EXPERIMENT_EVALUATION_TARGETS,
  isSupportedExperimentEvaluationTarget,
} from "./types.js";

export class ExperimentValidationError extends Error {
  readonly code = "invalid_experiment_manifest";
  constructor(message: string) {
    super(message);
    this.name = "ExperimentValidationError";
  }
}

/**
 * Deterministic 32-bit PRNG (Mulberry32)
 */
export function createPrng(seed: number | string): () => number {
  let s = 0;
  if (typeof seed === "number") {
    s = seed >>> 0;
  } else {
    // Hash string to 32-bit integer
    const hash = createHash("sha256").update(String(seed)).digest();
    s = hash.readUInt32BE(0);
  }

  return function next(): number {
    let t = (s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic Fisher-Yates shuffle using provided PRNG
 */
export function seededShuffle<T>(array: readonly T[], prng: () => number): T[] {
  const result = [...array];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(prng() * (i + 1));
    const temp = result[i]!;
    result[i] = result[j]!;
    result[j] = temp;
  }
  return result;
}

/**
 * Sorts object keys recursively to produce canonical JSON
 */
export function canonicalizeJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj).sort();
  const result: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    result[key] = canonicalizeJson(obj[key]);
  }
  return result;
}

/**
 * Computes canonical SHA-256 hex digest for an Experiment Manifest
 */
export function computeManifestFingerprint(
  manifest: Omit<ExperimentManifest, "manifestFingerprint">,
): string {
  const { manifestFingerprint: _, ...canonicalTarget } = manifest as Record<string, unknown>;
  const canonical = canonicalizeJson(canonicalTarget);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function validateExperimentManifest(payload: unknown): ExperimentManifest {
  if (!payload || typeof payload !== "object") {
    throw new ExperimentValidationError("Experiment manifest must be a non-null object.");
  }
  const raw = payload as Record<string, unknown>;
  if (raw.schemaVersion !== "experiment-manifest-v1") {
    throw new ExperimentValidationError("Unsupported experiment manifest schemaVersion.");
  }

  if (typeof raw.name !== "string" || !raw.name.trim()) {
    throw new ExperimentValidationError("Experiment manifest must have a non-empty name.");
  }

  if (typeof raw.evaluationTarget !== "string" || !raw.evaluationTarget.trim()) {
    throw new ExperimentValidationError("Experiment manifest must have a non-empty evaluationTarget.");
  }
  // Supported local evaluation targets share the same Experiment lifecycle, including
  // Challengers that may wait for a matching Disclosure Approval.
  if (!isSupportedExperimentEvaluationTarget(raw.evaluationTarget)) {
    throw new ExperimentValidationError(
      `Experiments support these evaluation targets only: ${SUPPORTED_EXPERIMENT_EVALUATION_TARGETS.join(", ")}.`,
    );
  }

  if (typeof raw.catalogSnapshotId !== "string" || !raw.catalogSnapshotId.trim()) {
    throw new ExperimentValidationError("Experiment manifest must specify catalogSnapshotId.");
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.catalogSnapshotId)) {
    throw new ExperimentValidationError("catalogSnapshotId must be a UUID.");
  }

  if (raw.seed === undefined || raw.seed === null) {
    throw new ExperimentValidationError("Experiment manifest must specify a reproducible seed.");
  }
  if ((typeof raw.seed !== "number" || !Number.isFinite(raw.seed))
    && (typeof raw.seed !== "string" || !raw.seed.trim())) {
    throw new ExperimentValidationError("seed must be a finite number or non-empty string.");
  }

  const repetitionCount = Number(raw.repetitionCount ?? 1);
  if (!Number.isInteger(repetitionCount) || repetitionCount < 1) {
    throw new ExperimentValidationError("repetitionCount must be an integer >= 1.");
  }

  // Input Set validation
  if (!raw.inputSet || typeof raw.inputSet !== "object") {
    throw new ExperimentValidationError("Experiment manifest must define inputSet.");
  }
  const rawInputSet = raw.inputSet as Record<string, unknown>;
  if (typeof rawInputSet.revision !== "string" || !rawInputSet.revision.trim()) {
    throw new ExperimentValidationError("inputSet must define a revision.");
  }
  if (!Array.isArray(rawInputSet.cases) || rawInputSet.cases.length === 0) {
    throw new ExperimentValidationError("inputSet must define at least one input case.");
  }

  const caseIds = new Set<string>();
  const cases: InputCase[] = rawInputSet.cases.map((c, idx) => {
    if (!c || typeof c !== "object") {
      throw new ExperimentValidationError(`Input case at index ${idx} must be an object.`);
    }
    const caseObj = c as Record<string, unknown>;
    if (typeof caseObj.caseId !== "string" || !caseObj.caseId.trim()) {
      throw new ExperimentValidationError(`Input case at index ${idx} must have a non-empty caseId.`);
    }
    if (caseIds.has(caseObj.caseId)) {
      throw new ExperimentValidationError(`Duplicate input caseId '${caseObj.caseId}'.`);
    }
    caseIds.add(caseObj.caseId);

    if (typeof caseObj.inputArtifactId !== "string" || !caseObj.inputArtifactId.trim()) {
      throw new ExperimentValidationError(`Input case '${caseObj.caseId}' must have a valid inputArtifactId.`);
    }

    const slices = typeof caseObj.slices === "object" && caseObj.slices !== null
      ? (caseObj.slices as Record<string, string>)
      : {};

    return {
      caseId: caseObj.caseId,
      name: typeof caseObj.name === "string" ? caseObj.name : caseObj.caseId,
      inputArtifactId: caseObj.inputArtifactId,
      slices,
      ...(caseObj.groundTruth ? { groundTruth: caseObj.groundTruth as InputCase["groundTruth"] } : {}),
    };
  });

  // Variants validation
  if (!Array.isArray(raw.variants) || raw.variants.length === 0) {
    throw new ExperimentValidationError("Experiment manifest must define at least one variant.");
  }
  const variantIds = new Set<string>();
  const variants: ExperimentVariant[] = raw.variants.map((v, idx) => {
    if (!v || typeof v !== "object") {
      throw new ExperimentValidationError(`Variant at index ${idx} must be an object.`);
    }
    const varObj = v as Record<string, unknown>;
    if (typeof varObj.variantId !== "string" || !varObj.variantId.trim()) {
      throw new ExperimentValidationError(`Variant at index ${idx} must have a non-empty variantId.`);
    }
    if (variantIds.has(varObj.variantId)) {
      throw new ExperimentValidationError(`Duplicate variantId '${varObj.variantId}'.`);
    }
    variantIds.add(varObj.variantId);

    if (typeof varObj.capability !== "string" || !varObj.capability.trim()) {
      throw new ExperimentValidationError(`Variant '${varObj.variantId}' must define a capability.`);
    }
    if (varObj.capability !== raw.evaluationTarget) {
      throw new ExperimentValidationError(`Variant '${varObj.variantId}' capability must match evaluationTarget.`);
    }
    if (varObj.kind === "Workflow") {
      try { return validateWorkflowVariant(varObj); }
      catch (error) { throw new ExperimentValidationError((error as Error).message); }
    }
    if (varObj.kind !== undefined && varObj.kind !== "Operation") {
      throw new ExperimentValidationError("Unknown Variant kind.");
    }
    if (typeof varObj.providerRevisionId !== "string" || !varObj.providerRevisionId.trim()) {
      throw new ExperimentValidationError(`Variant '${varObj.variantId}' must define a providerRevisionId.`);
    }
    if (varObj.settings !== undefined && (typeof varObj.settings !== "object"
      || varObj.settings === null || Array.isArray(varObj.settings)
      || Object.keys(varObj.settings).length > 0)) {
      throw new ExperimentValidationError(`Variant '${varObj.variantId}' settings overrides are not supported by the reproducible local runner.`);
    }

    return {
      variantId: varObj.variantId,
      name: typeof varObj.name === "string" ? varObj.name : varObj.variantId,
      capability: varObj.capability,
      providerRevisionId: varObj.providerRevisionId,
      ...(varObj.kind === "Operation" ? { kind: "Operation" as const } : {}),
      ...(typeof varObj.adapterRevision === "string" ? { adapterRevision: varObj.adapterRevision } : {}),
      ...(typeof varObj.profileRevisionId === "string" ? { profileRevisionId: varObj.profileRevisionId } : {}),
      ...(typeof varObj.settings === "object" && varObj.settings ? { settings: varObj.settings as Record<string, unknown> } : {}),
      ...(varObj.role === "Baseline" || varObj.role === "Challenger" || varObj.role === "Candidate"
        ? { role: varObj.role }
        : {}),
    };
  });

  // Evaluation Contract validation
  if (!raw.evaluationContract || typeof raw.evaluationContract !== "object") {
    throw new ExperimentValidationError("Experiment manifest must define evaluationContract.");
  }
  const rawEval = raw.evaluationContract as Record<string, unknown>;
  if (typeof rawEval.contractRevision !== "string" || !rawEval.contractRevision.trim()) {
    throw new ExperimentValidationError("evaluationContract must specify contractRevision.");
  }
  if (rawEval.evaluationMethod !== "automated") {
    throw new ExperimentValidationError("Reproducible local experiments require automated evaluation.");
  }
  const gates = Array.isArray(rawEval.eligibilityGates) ? (rawEval.eligibilityGates as EligibilityGate[]) : [];
  const metrics = Array.isArray(rawEval.metrics) ? (rawEval.metrics as MetricDefinition[]) : [];
  if (!Array.isArray(rawEval.eligibilityGates) || !Array.isArray(rawEval.metrics) || metrics.length === 0) {
    throw new ExperimentValidationError("evaluationContract must declare gates and at least one metric.");
  }
  const metricIds = new Set<string>();
  const supportedMetricIds = new Set([
    "cer", "wer", "durationMilliseconds", "wallMilliseconds", "latency",
    "cpuMilliseconds", "peakMemoryBytes", "characterCount", "wordCount",
    "missingSpeechRate", "hallucinatedSpeechRate",
    "segmentStartErrorP50Milliseconds", "segmentStartErrorP95Milliseconds",
    "segmentEndErrorP50Milliseconds", "segmentEndErrorP95Milliseconds",
    "timeCoverage", "realTimeFactor",
  ]);
  for (const metric of metrics) {
    if (!metric || typeof metric.metricId !== "string" || !metric.metricId.trim() || metricIds.has(metric.metricId)) {
      throw new ExperimentValidationError("Metric IDs must be unique non-empty strings.");
    }
    if (!supportedMetricIds.has(metric.metricId)) {
      throw new ExperimentValidationError(`Metric '${metric.metricId}' has no automated evaluator.`);
    }
    metricIds.add(metric.metricId);
  }
  if (variants.some(variant => variant.kind === "Workflow")) {
    const workflowMetrics = new Set(["durationMilliseconds", "wallMilliseconds", "latency", "characterCount", "wordCount", "cer", "wer"]);
    for (const metric of metrics) {
      if (!workflowMetrics.has(metric.metricId)) throw new ExperimentValidationError(`Workflow metric '${metric.metricId}' is not available from the Workflow outcome.`);
    }
    if (metrics.some(metric => ["cer", "wer"].includes(metric.metricId)) && cases.some(item => typeof item.groundTruth?.text !== "string")) {
      throw new ExperimentValidationError("Workflow text error metrics require a ground truth text for every case.");
    }
  }
  const gateIds = new Set<string>();
  for (const gate of gates) {
    if (!gate || typeof gate.gateId !== "string" || !gate.gateId.trim() || gateIds.has(gate.gateId)) {
      throw new ExperimentValidationError("Gate IDs must be unique non-empty strings.");
    }
    gateIds.add(gate.gateId);
    if (!["execution_succeeded", "has_output", "metric_max", "metric_min"].includes(gate.predicate)) {
      throw new ExperimentValidationError(`Gate '${gate.gateId}' has an unsupported predicate.`);
    }
    if (gate.predicate === "metric_max" || gate.predicate === "metric_min") {
      if (!gate.metricId || !metricIds.has(gate.metricId)
        || typeof gate.threshold !== "number" || !Number.isFinite(gate.threshold)) {
        throw new ExperimentValidationError(`Gate '${gate.gateId}' needs a declared metric and finite threshold.`);
      }
    }
  }

  // Selection Policy validation
  if (!raw.selectionPolicy || typeof raw.selectionPolicy !== "object") {
    throw new ExperimentValidationError("Experiment manifest must define selectionPolicy.");
  }
  const rawPolicy = raw.selectionPolicy as Record<string, unknown>;
  if (rawPolicy.noImplicitOverallScore !== true) {
    throw new ExperimentValidationError(
      "selectionPolicy must explicitly declare 'noImplicitOverallScore: true'. Implicit overall scores are prohibited.",
    );
  }
  if (typeof rawPolicy.policyRevision !== "string" || !rawPolicy.policyRevision.trim()
    || !Array.isArray(rawPolicy.rankedObjectives) || rawPolicy.rankedObjectives.length === 0) {
    throw new ExperimentValidationError("selectionPolicy requires a revision and ranked objectives.");
  }
  if (rawPolicy.paretoFront !== true && rawPolicy.paretoFront !== undefined) {
    throw new ExperimentValidationError("selectionPolicy must enable Pareto front comparison.");
  }
  if (Array.isArray(rawPolicy.constraints) && rawPolicy.constraints.length > 0) {
    throw new ExperimentValidationError("Selection constraints are not supported by the local runner.");
  }
  for (const objective of rawPolicy.rankedObjectives as Array<Record<string, unknown>>) {
    if (!metricIds.has(String(objective?.metricId))
      || (objective.direction !== "minimize" && objective.direction !== "maximize")) {
      throw new ExperimentValidationError("Ranked objectives must reference declared metrics and a valid direction.");
    }
  }

  // Resource Protocol validation
  if (!raw.resourceProtocol || typeof raw.resourceProtocol !== "object") {
    throw new ExperimentValidationError("Experiment manifest must define resourceProtocol.");
  }
  const rawResource = raw.resourceProtocol as Record<string, unknown>;
  const concurrencyLimit = Number(rawResource.concurrencyLimit ?? 1);
  if (concurrencyLimit !== 1) {
    throw new ExperimentValidationError("resourceProtocol concurrencyLimit must be exactly 1 for reproducible local experiments.");
  }
  if (typeof rawResource.protocolRevision !== "string" || !rawResource.protocolRevision.trim()
    || (rawResource.mode !== "warm" && rawResource.mode !== "cold")) {
    throw new ExperimentValidationError("resourceProtocol requires a revision and explicit warm or cold mode.");
  }
  if (rawResource.mode === "cold") {
    throw new ExperimentValidationError("Cold execution mode is not supported by the local runner.");
  }
  const environment = rawResource.environment as Record<string, unknown> | undefined;
  if (environment && (environment.cpuAllocation !== undefined || environment.memoryLimitBytes !== undefined)) {
    throw new ExperimentValidationError("Per-experiment CPU and memory bounds are not supported by the local runner.");
  }

  // Budget
  const rawBudget = (typeof raw.budget === "object" && raw.budget !== null)
    ? (raw.budget as Record<string, unknown>)
    : {};
  if (!raw.budget || typeof raw.budget !== "object") {
    throw new ExperimentValidationError("budget must be explicit.");
  }
  if (rawBudget.maxWallMilliseconds === undefined && rawBudget.maxTrials === undefined) {
    throw new ExperimentValidationError("budget must set maxWallMilliseconds or maxTrials.");
  }
  for (const field of ["maxWallMilliseconds", "maxTrials"] as const) {
    const value = rawBudget[field];
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)) {
      throw new ExperimentValidationError(`${field} must be a positive integer.`);
    }
  }
  if (rawBudget.maxCostCents !== undefined || rawBudget.maxRetriesPerTrial !== undefined) {
    throw new ExperimentValidationError("Cost and retry budgets are not supported by the local experiment runner.");
  }

  // Reuse Policy
  const rawReuse = (typeof raw.reusePolicy === "object" && raw.reusePolicy !== null)
    ? (raw.reusePolicy as Record<string, unknown>)
    : {};
  if (!raw.reusePolicy || typeof raw.reusePolicy !== "object"
    || typeof rawReuse.allowResultCacheReuse !== "boolean" || rawReuse.exactFingerprintOnly !== true) {
    throw new ExperimentValidationError("reusePolicy must explicitly disable or permit cache reuse with exactFingerprintOnly: true.");
  }
  if (rawReuse.allowResultCacheReuse) {
    throw new ExperimentValidationError("Result cache reuse is unavailable until manifest fingerprint matching is supported.");
  }

  const validatedManifest: Omit<ExperimentManifest, "manifestFingerprint"> = {
    schemaVersion: "experiment-manifest-v1",
    name: raw.name.trim(),
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    evaluationTarget: raw.evaluationTarget.trim(),
    catalogSnapshotId: raw.catalogSnapshotId.trim(),
    seed: typeof raw.seed === "number" ? raw.seed : String(raw.seed),
    repetitionCount,
    inputSet: {
      revision: rawInputSet.revision.trim(),
      cases,
    },
    variants,
    evaluationContract: {
      contractRevision: rawEval.contractRevision.trim(),
      eligibilityGates: gates,
      metrics,
      evaluationMethod: "automated",
    },
    selectionPolicy: {
      policyRevision: typeof rawPolicy.policyRevision === "string" ? rawPolicy.policyRevision : "default-v1",
      constraints: Array.isArray(rawPolicy.constraints) ? rawPolicy.constraints : [],
      rankedObjectives: Array.isArray(rawPolicy.rankedObjectives) ? rawPolicy.rankedObjectives : [],
      paretoFront: true,
      noImplicitOverallScore: true,
    },
    resourceProtocol: {
      protocolRevision: typeof rawResource.protocolRevision === "string" ? rawResource.protocolRevision : "local-wsl-v1",
      environment: typeof rawResource.environment === "object" && rawResource.environment !== null
        ? (rawResource.environment as ResourceProtocolRevision["environment"])
        : {},
      mode: "warm",
      concurrencyLimit,
    },
    budget: {
      ...(typeof rawBudget.maxWallMilliseconds === "number" ? { maxWallMilliseconds: rawBudget.maxWallMilliseconds } : {}),
      ...(typeof rawBudget.maxTrials === "number" ? { maxTrials: rawBudget.maxTrials } : {}),
    },
    reusePolicy: {
      allowResultCacheReuse: false,
      exactFingerprintOnly: true,
    },
  };

  const manifestFingerprint = computeManifestFingerprint(validatedManifest);

  return {
    ...validatedManifest,
    manifestFingerprint,
  };
}

export interface ScheduledTrialSlot {
  caseId: string;
  variantId: string;
  repetitionIndex: number;
  scheduleSlot: number;
}

/**
 * Generates a balanced execution schedule.
 *
 * For each repetition and input case, variant order is balanced using Latin square / seeded permutation
 * so that no variant systematically runs in a favored position (e.g. always first or always last).
 *
 * All trials are serialized into scheduleSlots (0 .. total-1) to satisfy concurrencyLimit=1
 * and prevent concurrent local performance measurement collision.
 */
export function generateBalancedSchedule(
  cases: readonly InputCase[],
  variants: readonly ExperimentVariant[],
  repetitionCount: number,
  seed: number | string,
): ScheduledTrialSlot[] {
  const prng = createPrng(seed);
  const slots: ScheduledTrialSlot[] = [];
  let scheduleSlot = 0;
  const basePermutation = seededShuffle(variants, prng);
  const caseOrder = seededShuffle(cases, prng);

  for (let rep = 1; rep <= repetitionCount; rep++) {
    const shuffledCases = seededShuffle(caseOrder, prng);

    for (let cIdx = 0; cIdx < shuffledCases.length; cIdx++) {
      const currentCase = shuffledCases[cIdx]!;

      // Balanced Latin-square / cyclic shift combined with seed permutation
      // to ensure balanced variant positions across cases and repetitions
      const shift = (rep - 1 + cIdx) % variants.length;
      const balancedVariants = [
        ...basePermutation.slice(shift),
        ...basePermutation.slice(0, shift),
      ];

      for (const variant of balancedVariants) {
        slots.push({
          caseId: currentCase.caseId,
          variantId: variant.variantId,
          repetitionIndex: rep,
          scheduleSlot: scheduleSlot++,
        });
      }
    }
  }

  return slots;
}
