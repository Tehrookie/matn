export type ExperimentStatus =
  | "Planned"
  | "Running"
  | "AwaitingApproval"
  | "Held"
  | "Completed"
  | "Failed"
  | "Cancelled";

export type TrialStatus =
  | "Pending"
  | "Running"
  | "AwaitingApproval"
  | "Held"
  | "Succeeded"
  | "Failed"
  | "Cancelled"
  | "Skipped";

export const TERMINAL_TRIAL_STATUSES: readonly TrialStatus[] = [
  "Succeeded",
  "Failed",
  "Cancelled",
  "Skipped",
];

export function isTerminalTrialStatus(status: TrialStatus): boolean {
  return TERMINAL_TRIAL_STATUSES.includes(status);
}

/**
 * `Owner` experiments are started only by an explicit StartExperiment Command.
 * `WorkflowStep` experiments are delegated by a Workflow Experiment Step and are
 * driven by Experiments reconciliation, because the Experiment owns its Trials
 * and Operation Runs rather than the Workflow that requested the comparison.
 */
export type ExperimentOrigin =
  | { kind: "Owner" }
  | { kind: "WorkflowStep"; workflowRunId: string; stepId: string; stepGenerationId: string };

/**
 * The evaluation targets a comparison may pin. This is a value object shared by the
 * Experiments manifest validation and the Workflow Definition validation, so a
 * delegated comparison cannot be typed by one module and rejected by the other.
 */
export const SUPPORTED_EXPERIMENT_EVALUATION_TARGETS = ["OcrScannedPdf", "ExtractDigitalPdf", "Transcribe"] as const;

export type ExperimentEvaluationTarget = typeof SUPPORTED_EXPERIMENT_EVALUATION_TARGETS[number];

export function isSupportedExperimentEvaluationTarget(target: string): target is ExperimentEvaluationTarget {
  return (SUPPORTED_EXPERIMENT_EVALUATION_TARGETS as readonly string[]).includes(target);
}

export interface InputCase {
  caseId: string;
  name: string;
  inputArtifactId: string;
  slices: Record<string, string>;
  groundTruth?: {
    text?: string | undefined;
    artifactId?: string | undefined;
    metadata?: Record<string, unknown> | undefined;
  } | undefined;
}

export interface InputSetRevision {
  revision: string;
  cases: InputCase[];
}

export interface OperationExperimentVariant {
  kind?: "Operation";
  variantId: string;
  name: string;
  capability: string;
  providerRevisionId: string;
  adapterRevision?: string | undefined;
  profileRevisionId?: string | undefined;
  settings?: Record<string, unknown> | undefined;
  role?: "Baseline" | "Challenger" | "Candidate" | undefined;
}

/** A finite, published DAG with explicit evaluation and result ports. */
export interface WorkflowExperimentVariant {
  kind: "Workflow";
  variantId: string;
  name: string;
  capability: string;
  role?: "Baseline" | "Challenger" | "Candidate" | undefined;
  workflow: {
    definitionId: string;
    revision: number;
    revisionId: string;
    definition: import("../workflows/workflow.js").WorkflowDefinitionPayload;
    inputBindings: Record<string, "inputArtifact">;
    catalogSnapshotIds: Record<string, string>;
    evaluationOutput: string;
    policies: { timeoutMs?: number; priority?: "Interactive" | "Normal" | "Background" };
  };
}
export type ExperimentVariant = OperationExperimentVariant | WorkflowExperimentVariant;

export type GatePredicate =
  | "execution_succeeded"
  | "metric_min"
  | "metric_max"
  | "has_output";

export interface EligibilityGate {
  gateId: string;
  name: string;
  predicate: GatePredicate;
  metricId?: string | undefined;
  threshold?: number | undefined;
  description?: string | undefined;
}

export type MetricAggregationMethod =
  | "mean"
  | "median"
  | "p50"
  | "p95"
  | "sum"
  | "min"
  | "max";

export interface MetricDefinition {
  metricId: string;
  name: string;
  unit: string;
  direction: "lower_is_better" | "higher_is_better";
  aggregationMethod: MetricAggregationMethod;
}

export interface EvaluationContractRevision {
  contractRevision: string;
  eligibilityGates: EligibilityGate[];
  metrics: MetricDefinition[];
  evaluationMethod: "automated" | "manual" | "hybrid";
}

export interface SelectionConstraint {
  metricId: string;
  operator: "<=" | ">=" | "==";
  value: number;
}

export interface RankedObjective {
  metricId: string;
  direction: "minimize" | "maximize";
}

export interface SelectionPolicyRevision {
  policyRevision: string;
  constraints?: SelectionConstraint[] | undefined;
  rankedObjectives?: RankedObjective[] | undefined;
  paretoFront?: boolean | undefined;
  noImplicitOverallScore: true;
}

export interface ResourceProtocolRevision {
  protocolRevision: string;
  environment: {
    runtime?: string | undefined;
    platform?: string | undefined;
    cpuModel?: string | undefined;
    memoryBytes?: number | undefined;
    providerRevisions?: Record<string, string> | undefined;
    cpuAllocation?: string | undefined;
    memoryLimitBytes?: number | undefined;
  };
  mode: "cold" | "warm";
  concurrencyLimit: number;
}

export interface ExperimentBudget {
  maxWallMilliseconds?: number | undefined;
  maxTrials?: number | undefined;
}

export interface ReusePolicy {
  allowResultCacheReuse: boolean;
  exactFingerprintOnly: boolean;
}


export interface ExperimentManifest {
  schemaVersion: "experiment-manifest-v1";
  name: string;
  description?: string | undefined;
  evaluationTarget: string;
  catalogSnapshotId: string;
  seed: number | string;
  repetitionCount: number;
  inputSet: InputSetRevision;
  variants: ExperimentVariant[];
  evaluationContract: EvaluationContractRevision;
  selectionPolicy: SelectionPolicyRevision;
  resourceProtocol: ResourceProtocolRevision;
  budget: ExperimentBudget;
  reusePolicy: ReusePolicy;
  manifestFingerprint?: string | undefined;
}

export interface ExecutionOutcome {
  status: "Succeeded" | "Failed" | "Cancelled" | "TimedOut" | "Skipped";
  operationRunId?: string | undefined;
  workflowRunId?: string | undefined;
  attemptCount?: number | undefined;
  durationMilliseconds?: number | undefined;
  cpuMilliseconds?: number | undefined;
  peakMemoryBytes?: number | undefined;
  errorCode?: string | undefined;
  errorMessage?: string | undefined;
  partial?: boolean | undefined;
  outputArtifacts?: Array<{ port: string; artifactId: string }> | undefined;
}

export interface EvaluationOutcome {
  status: "Completed" | "Failed" | "Missing";
  metrics: Record<string, number | null>;
  missingMetrics: string[];
  evaluationErrors?: string[] | undefined;
}

export interface FailedGateDetail {
  gateId: string;
  reason: string;
  actualValue?: number | null | undefined;
  threshold?: number | undefined;
}

export interface EligibilityOutcome {
  status: "Eligible" | "Ineligible" | "Disqualified";
  passedGates: string[];
  failedGates: FailedGateDetail[];
}

export interface ExperimentTrialView {
  id: string;
  experimentId: string;
  caseId: string;
  variantId: string;
  repetitionIndex: number;
  scheduleSlot: number;
  operationRunId?: string | undefined;
  workflowRunId?: string | undefined;
  waitingReason?: { code: string; message: string } | undefined;
  status: TrialStatus;
  executionOutcome?: ExecutionOutcome | undefined;
  evaluationOutcome?: EvaluationOutcome | undefined;
  eligibilityOutcome?: EligibilityOutcome | undefined;
  createdAt: string;
  startedAt?: string | undefined;
  completedAt?: string | undefined;
}

export interface SliceMetricSummary {
  mean: number | null;
  median: number | null;
  p50: number | null;
  p95: number | null;
  min: number | null;
  max: number | null;
}

export interface SliceSummary {
  sliceDimension: string;
  sliceValue: string;
  variantId: string;
  caseCount: number;
  trialCount: number;
  succeededTrialCount: number;
  failedTrialCount: number;
  missingMetricsCount: Record<string, number>;
  metrics: Record<string, SliceMetricSummary>;
}

export interface CoverageByDimension {
  planned: number;
  executed: number;
  succeeded: number;
  failed: number;
  coveragePercentage: number;
  missingMetrics: Record<string, number>;
}

export interface CoverageReport {
  totalPlannedTrials: number;
  executedTrials: number;
  succeededTrials: number;
  failedTrials: number;
  coveragePercentage: number;
  byVariant: Record<string, CoverageByDimension>;
  byCase: Record<string, CoverageByDimension>;
  bySlice: Record<string, Record<string, CoverageByDimension>>;
}

export interface ParetoFrontItem {
  variantId: string;
  metrics: Record<string, number | null>;
  dominated: boolean;
}

export interface ResultSelectionRecord {
  id: string;
  experimentId: string;
  trialId?: string | undefined;
  variantId: string;
  caseId?: string | undefined;
  artifactId: string;
  workflowOutput?: { workflowRunId: string; outputName: string } | undefined;
  targetPurpose: string;
  selectedBy: string;
  authority: ResultSelectionAuthority;
  reason: string;
  notes?: string | undefined;
  createdAt: string;
}

export interface ResultSelectionAuthority {
  clientIdentityId: string;
  clientDisplayName?: string | undefined;
  authorizationGrantId?: string | undefined;
}

export interface SelectionRecommendationRecord {
  id: string;
  experimentId: string;
  trialId?: string | undefined;
  variantId: string;
  caseId?: string | undefined;
  artifactId: string;
  workflowOutput?: { workflowRunId: string; outputName: string } | undefined;
  targetPurpose: string;
  recommendedBy: string;
  authority: ResultSelectionAuthority;
  reason: string;
  metrics?: Record<string, number> | undefined;
  confidence?: number | undefined;
  notes?: string | undefined;
  status: "Recommended";
  createdAt: string;
}

export interface ExperimentView {
  schemaVersion: "experiment-v1";
  id: string;
  name: string;
  description?: string | undefined;
  status: ExperimentStatus;
  manifest: ExperimentManifest;
  manifestFingerprint: string;
  coverage: CoverageReport;
  sliceSummaries: SliceSummary[];
  paretoFront: ParetoFrontItem[];
  trials: ExperimentTrialView[];
  selections: ResultSelectionRecord[];
  /** GET continuation applies to selections only; fixed Trial schedule stays complete. */
  nextCursor?: string | null;
  createdAt: string;
  startedAt?: string | undefined;
  completedAt?: string | undefined;
  cancelledAt?: string | undefined;
  cancellationReason?: string | undefined;
}
