import type { ExperimentView, ExperimentTrialView, ResultSelectionRecord } from "./types.js";
import type { CorpusReport } from "./corpus.js";
import { MINIMUM_PLATFORM_DEFAULT_RUNS } from "./corpus.js";
import { ExperimentError } from "./errors.js";

/**
 * Calibration evidence names a published Corpus Report and the Platform Default Operation
 * Runs recorded on it. Both are required: a threshold is only meaningful against a frozen
 * corpus revision that Platform Defaults have actually been run on at least twice.
 */
export interface PromotionCalibration {
  corpusRevision: string;
  corpusReportId: string;
  platformDefaultOperationRunIds: string[];
}

export interface PromotionPolicy {
  revision: string;
  calibration?: PromotionCalibration | undefined;
  minimumCoveragePercentage: number;
  minimumPairedCases: number;
  minimumRepetitions: number;
  improvement: { metricId: string; minimumRelativeImprovement: number };
  criticalRegressions: Array<{ sliceDimension: string; sliceValue: string; metricId: string; maximumRelativeRegression: number }>;
  resources: Array<{ metricId: string; maximum: number }>;
}

export interface PromotionGateResult {
  gate: string;
  passed: boolean;
  actual: number | null;
  required: number;
  evidence: string;
}

export interface CorpusCalibrationEvidence {
  reportPassed: boolean;
  reportEvidence: string;
  verifiedRunIds: string[];
  runsEvidence: string;
}

export interface PromotionProposal {
  schemaVersion: "promotion-proposal-v1";
  id: string;
  experimentId: string;
  selectionId: string;
  capability: string;
  providerRevisionId: string;
  catalogSnapshotId: string;
  manifestFingerprint: string;
  policy: PromotionPolicy;
  gates: PromotionGateResult[];
  eligible: boolean;
  authority: ResultSelectionRecord["authority"];
  createdAt: string;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function validatePromotionPolicy(value: unknown): PromotionPolicy {
  if (!value || typeof value !== "object") throw new ExperimentError("invalid_promotion_policy", "Promotion policy is required.");
  const p = value as PromotionPolicy;
  if (typeof p.revision !== "string" || !p.revision.trim()
    || !finite(p.minimumCoveragePercentage) || p.minimumCoveragePercentage <= 0 || p.minimumCoveragePercentage > 100
    || !Number.isSafeInteger(p.minimumPairedCases) || p.minimumPairedCases < 1
    || !Number.isSafeInteger(p.minimumRepetitions) || p.minimumRepetitions < 2
    || !p.improvement || typeof p.improvement.metricId !== "string"
    || !finite(p.improvement.minimumRelativeImprovement) || p.improvement.minimumRelativeImprovement <= 0
    || !Array.isArray(p.criticalRegressions) || p.criticalRegressions.length === 0
    || p.criticalRegressions.some((g) => !g || !g.sliceDimension || !g.sliceValue || !g.metricId
      || !finite(g.maximumRelativeRegression) || g.maximumRelativeRegression < 0)
    || !Array.isArray(p.resources) || p.resources.length === 0
    || p.resources.some((g) => !g || !g.metricId || !finite(g.maximum) || g.maximum < 0)
    || (p.calibration !== undefined && (!p.calibration
      || typeof p.calibration.corpusRevision !== "string" || !p.calibration.corpusRevision.trim()
      || typeof p.calibration.corpusReportId !== "string" || !p.calibration.corpusReportId.trim()
      || !Array.isArray(p.calibration.platformDefaultOperationRunIds)
      || p.calibration.platformDefaultOperationRunIds.length < MINIMUM_PLATFORM_DEFAULT_RUNS
      || p.calibration.platformDefaultOperationRunIds.some((id) => typeof id !== "string" || !id.trim())
      || new Set(p.calibration.platformDefaultOperationRunIds).size
        !== p.calibration.platformDefaultOperationRunIds.length))) {
    throw new ExperimentError("invalid_promotion_policy", "Promotion policy must declare coverage, confidence, improvement, critical regressions and resource limits.");
  }
  return p;
}

/**
 * Is the named report admissible calibration evidence for this Promotion Proposal?
 *
 * Every condition fails closed. A missing report, a Draft report, a revision that does not
 * match both the policy and the comparison's own Input Set revision, a report measured on a
 * different Capability, or a report whose verdict is anything other than `Valid` all leave
 * the gate failed with the reason spelled out in its evidence string.
 */
export async function evaluateCorpusCalibrationEvidence(
  view: ExperimentView,
  capability: string,
  policy: PromotionPolicy,
  loadCorpusReport: (id: string) => Promise<CorpusReport | null>,
): Promise<CorpusCalibrationEvidence> {
  const calibration = policy.calibration;
  if (!calibration) {
    return {
      reportPassed: false,
      reportEvidence: "The policy declares no Corpus calibration evidence.",
      verifiedRunIds: [],
      runsEvidence: "No calibration evidence was named, so no Platform Default run can be verified.",
    };
  }
  const report = await loadCorpusReport(calibration.corpusReportId);
  if (!report) {
    return {
      reportPassed: false,
      reportEvidence: `Corpus Report '${calibration.corpusReportId}' was not found.`,
      verifiedRunIds: [],
      runsEvidence: "No Corpus Report was found, so no Platform Default run can be verified.",
    };
  }
  const objections: string[] = [];
  if (report.status !== "Published") objections.push(`the report is ${report.status}, not Published`);
  if (!report.review || !report.review.rationale.trim()
    || !report.review.authority?.clientIdentityId || !report.review.reviewedAt
    || report.review.corpusFingerprint !== report.corpusFingerprint
    || report.review.experimentManifestFingerprint !== report.experimentManifestFingerprint
    || report.review.verdict !== report.verdict) {
    objections.push("the report has no pinned documented Owner review");
  }
  if (report.corpusRevision !== calibration.corpusRevision) {
    objections.push(`the report pins revision '${report.corpusRevision}' while the policy pins`
      + ` '${calibration.corpusRevision}'`);
  }
  if (report.corpusRevision !== view.manifest.inputSet.revision) {
    objections.push(`the report pins revision '${report.corpusRevision}' while the comparison ran on`
      + ` '${view.manifest.inputSet.revision}'`);
  }
  if (report.evaluationTarget !== capability) {
    objections.push(`the report measures ${report.evaluationTarget} while the proposal promotes ${capability}`);
  }
  if (report.verdict !== "Valid") objections.push(`the report verdict is ${report.verdict}`);
  if (objections.length > 0) {
    return {
      reportPassed: false,
      reportEvidence: `Corpus Report ${report.id} on revision ${report.corpusRevision}: ${objections.join("; ")}.`,
      verifiedRunIds: [],
      runsEvidence: "The named Corpus Report is not admissible calibration evidence.",
    };
  }
  const recorded = new Map(report.platformDefaultRuns.map((run) => [run.operationRunId, run]));
  const verifiedRunIds = calibration.platformDefaultOperationRunIds.filter((id) => {
    const run = recorded.get(id);
    return run !== undefined && run.eligible;
  });
  const unverified = calibration.platformDefaultOperationRunIds.filter((id) => !verifiedRunIds.includes(id));
  return {
    reportPassed: true,
    reportEvidence: `Corpus Report ${report.id}; pinned revision ${report.corpusRevision}`
      + ` (${report.corpusFingerprint.slice(0, 16)}); verdict Valid; measured by Experiment`
      + ` ${report.experimentId} for ${report.evaluationTarget}.`,
    verifiedRunIds,
    runsEvidence: `Eligible Platform Default runs recorded on that report: ${verifiedRunIds.join(", ")}`
      + `${unverified.length > 0 ? `; not recorded as eligible on it: ${unverified.join(", ")}` : ""}`
      + `; Provider Revision measured: ${[...new Set(verifiedRunIds.map((id) => recorded.get(id)!.providerRevision))].join(", ")}.`,
  };
}

function trialMetric(trial: ExperimentTrialView, metricId: string): number | null {
  if (metricId === "durationMilliseconds" || metricId === "cpuMilliseconds" || metricId === "peakMemoryBytes") {
    const value = trial.executionOutcome?.[metricId];
    return finite(value) ? value : null;
  }
  const value = trial.evaluationOutcome?.metrics[metricId];
  return finite(value) ? value : null;
}

function mean(values: number[]): number | null {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

function relativeChange(candidate: number | null, baseline: number | null, direction: string): number | null {
  if (candidate === null || baseline === null || baseline === 0) return null;
  return direction === "higher_is_better"
    ? (candidate - baseline) / Math.abs(baseline)
    : (baseline - candidate) / Math.abs(baseline);
}

export function evaluatePromotion(
  view: ExperimentView,
  selection: ResultSelectionRecord,
  policy: PromotionPolicy,
  calibration: CorpusCalibrationEvidence,
): PromotionGateResult[] {
  const variant = view.manifest.variants.find((item) => item.variantId === selection.variantId);
  const baseline = view.manifest.variants.find((item) => item.role === "Baseline");
  if (!variant || !baseline || baseline.variantId === variant.variantId || variant.role !== "Challenger"
    || view.manifest.variants.filter((item) => item.role === "Baseline").length !== 1) {
    throw new ExperimentError("promotion_comparison_unavailable", "One Baseline and a selected Challenger are required.");
  }
  const definitions = new Map(view.manifest.evaluationContract.metrics.map((metric) => [metric.metricId, metric]));
  const referenced = [policy.improvement.metricId, ...policy.criticalRegressions.map((g) => g.metricId)];
  if (referenced.some((id) => !definitions.has(id))) throw new ExperimentError("invalid_promotion_policy", "Every promotion metric must be declared in the Evaluation Contract.");
  if (policy.resources.some((rule) => !["durationMilliseconds", "cpuMilliseconds", "peakMemoryBytes"].includes(rule.metricId))) {
    throw new ExperimentError("invalid_promotion_policy", "Resource limits require recorded execution measurements.");
  }
  if (view.status !== "Completed") throw new ExperimentError("promotion_comparison_unavailable", "A completed Experiment is required.");
  const trials = view.trials;
  const candidateTrials = trials.filter((trial) => trial.variantId === variant.variantId);
  const baselineTrials = trials.filter((trial) => trial.variantId === baseline.variantId);
  const caseIds = [...new Set(candidateTrials.map((trial) => trial.caseId))];
  const paired = caseIds.filter((caseId) => candidateTrials.some((trial) => trial.caseId === caseId && trial.eligibilityOutcome?.status === "Eligible")
    && baselineTrials.some((trial) => trial.caseId === caseId && trial.eligibilityOutcome?.status === "Eligible"));
  const coverage = view.coverage.byVariant[variant.variantId]?.coveragePercentage ?? 0;
  const baselineCoverage = view.coverage.byVariant[baseline.variantId]?.coveragePercentage ?? 0;
  const gates: PromotionGateResult[] = [];
  const add = (gate: string, actual: number | null, required: number, passed: boolean, evidence: string) => {
    gates.push({ gate, actual, required, passed, evidence });
  };
  add("coverage", coverage, policy.minimumCoveragePercentage, coverage >= policy.minimumCoveragePercentage,
    `Experiment ${view.id}; variant ${variant.variantId}; ${candidateTrials.length} trials`);
  add("baseline_coverage", baselineCoverage, policy.minimumCoveragePercentage,
    baselineCoverage >= policy.minimumCoveragePercentage,
    `Experiment ${view.id}; Baseline ${baseline.variantId}; ${baselineTrials.length} trials`);
  add("corpus_report", null, 1, calibration.reportPassed, calibration.reportEvidence);
  add("baseline_calibration", calibration.verifiedRunIds.length, MINIMUM_PLATFORM_DEFAULT_RUNS,
    calibration.verifiedRunIds.length >= MINIMUM_PLATFORM_DEFAULT_RUNS,
    calibration.runsEvidence);
  add("paired_cases", paired.length, policy.minimumPairedCases, paired.length >= policy.minimumPairedCases,
    `Paired eligible Input Cases: ${paired.join(", ")}`);
  const repetitions = paired.length ? Math.min(...paired.map((caseId) => Math.min(
    candidateTrials.filter((trial) => trial.caseId === caseId && trial.eligibilityOutcome?.status === "Eligible").length,
    baselineTrials.filter((trial) => trial.caseId === caseId && trial.eligibilityOutcome?.status === "Eligible").length,
  ))) : 0;
  add("confidence_repetitions", repetitions, policy.minimumRepetitions, repetitions >= policy.minimumRepetitions,
    `Minimum eligible repetitions for paired Input Cases; protocol ${view.manifest.resourceProtocol.protocolRevision}`);
  const metricComparison = (metricId: string, includedCases: string[]) => {
    const caseChanges = includedCases.map((caseId) => {
      const candidateValues = candidateTrials.filter((t) => t.caseId === caseId && t.eligibilityOutcome?.status === "Eligible")
        .map((t) => trialMetric(t, metricId));
      const baselineValues = baselineTrials.filter((t) => t.caseId === caseId && t.eligibilityOutcome?.status === "Eligible")
        .map((t) => trialMetric(t, metricId));
      if (candidateValues.length < policy.minimumRepetitions || baselineValues.length < policy.minimumRepetitions
        || candidateValues.some((value) => value === null) || baselineValues.some((value) => value === null)) return null;
      return relativeChange(mean(candidateValues.filter(finite)), mean(baselineValues.filter(finite)), definitions.get(metricId)!.direction);
    });
    return caseChanges.length && caseChanges.every(finite) ? mean(caseChanges.filter(finite)) : null;
  };
  const improvement = metricComparison(policy.improvement.metricId, paired);
  add("minimum_improvement", improvement, policy.improvement.minimumRelativeImprovement,
    improvement !== null && improvement >= policy.improvement.minimumRelativeImprovement,
    `${policy.improvement.metricId}; paired cases; Baseline ${baseline.variantId}; missing metrics fail closed`);
  for (const rule of policy.criticalRegressions) {
    const sliceCases = view.manifest.inputSet.cases.filter((item) => item.slices[rule.sliceDimension] === rule.sliceValue)
      .map((item) => item.caseId);
    const change = metricComparison(rule.metricId, sliceCases);
    add(`critical_regression:${rule.sliceDimension}:${rule.sliceValue}:${rule.metricId}`, change,
      -rule.maximumRelativeRegression, sliceCases.length > 0 && change !== null && change >= -rule.maximumRelativeRegression,
      `${sliceCases.length} paired Input Cases; negative values are regressions`);
  }
  for (const rule of policy.resources) {
    const values = candidateTrials.filter((trial) => trial.eligibilityOutcome?.status === "Eligible")
      .map((trial) => trialMetric(trial, rule.metricId)).filter(finite);
    const maximum = values.length === candidateTrials.length && values.length ? Math.max(...values) : null;
    add(`resource:${rule.metricId}`, maximum, rule.maximum, maximum !== null && maximum <= rule.maximum,
      `Maximum across ${candidateTrials.length} Challenger trials; missing measurements fail closed`);
  }
  return gates;
}
