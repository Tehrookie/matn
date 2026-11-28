import { createHash } from "node:crypto";

import type { DocumentIr } from "../documents/document-ir.js";
import {
  CORPUS_QUALITY_AXES,
  compareDocumentIrToGoldenReference,
  validateGoldenReference,
  type CorpusQualityAxis,
  type GoldenReference,
} from "../documents/golden-reference.js";
import { canonicalizeJson } from "./manifest.js";
import type { ExperimentView, ResultSelectionRecord } from "./types.js";

/**
 * The document and OCR Acceptance Corpus is owned by Experiments because Experiments
 * already owns the Input Set, the Evaluation Contract and the Trial outcomes a report is
 * derived from. A Corpus Report is a projection over one completed Experiment plus the
 * Corpus Revision it pinned: it records measurements, it never produces them, and it never
 * reduces its axes to one score.
 */

export type CorpusRole = "Core" | "OwnerChallenge" | "Security";

export const CORPUS_ROLES: readonly CorpusRole[] = ["Core", "OwnerChallenge", "Security"];

export type CorpusSensitivity = "Public" | "Internal" | "OwnerPrivate" | "Restricted";

export interface CorpusCaseLicense {
  /** SPDX identifier of the licence the case's source is used under. */
  spdx: string;
  redistributable: boolean;
  notes: string;
}

export type CorpusCaseMaterializationStatus = "Materialized" | "AwaitingOwnerSource";

export type CorpusChangeNote = "Initial" | "CaseAdded" | "CaseCorrected" | "CaseWithdrawn";

/**
 * One Input Case revision of the Corpus. Editing a case produces a new revision inside a
 * new Corpus Revision; nothing in a published revision is ever rewritten, and a correction
 * or withdrawal is recorded as a Case Adjudication against the revision it was seen on.
 */
export interface CorpusCaseDeclaration {
  caseId: string;
  caseRevision: number;
  name: string;
  role: CorpusRole;
  holdout: boolean;
  evaluationTarget: "OcrScannedPdf" | "ExtractDigitalPdf";
  riskTags: string[];
  criticalRisks: string[];
  slices: Record<string, string>;
  source: string;
  license: CorpusCaseLicense;
  sensitivity: CorpusSensitivity;
  disclosureAllowed: boolean;
  /** Whether an unmaterialized case of this kind still counts against the coverage verdict. */
  requiredForCoverage: boolean;
  /** Whether the platform can build the document itself instead of the Owner supplying it. */
  materializableByPlatform: boolean;
  unavailableReason?: string;
  preprocessing: string[];
  /**
   * True when the Golden Reference cannot be written before the Owner supplies the
   * document. Such a case is never required for coverage and never becomes a basis for a
   * threshold, because inventing a reference for a document nobody has seen would make
   * the whole measurement meaningless.
   */
  goldenReferencePending?: boolean;
  goldenReference: GoldenReference;
}

export interface CorpusRevision {
  corpusId: string;
  revision: string;
  fingerprint: string;
  previousRevision?: string;
  changeNote: CorpusChangeNote;
  /**
   * One Capability per revision, because an Experiment compares one evaluation target. A
   * digital corpus and a scanned corpus are therefore two revisions of the same corpus, and
   * a Promotion Proposal calibrates against the revision of its own Capability.
   */
  evaluationTarget: "OcrScannedPdf" | "ExtractDigitalPdf";
  criticalRisks: Array<{ riskId: string; description: string }>;
  sliceDimensions: string[];
  cases: CorpusCaseDeclaration[];
}

/**
 * The verified binding between a declared case and the ingested document that realises it.
 * The digest is read back from the Artifact's Content Descriptor, so a case is never
 * measured against bytes that were not actually ingested.
 */
export interface CorpusCaseMaterialization {
  corpusId: string;
  caseId: string;
  caseRevision: number;
  inputArtifactId: string;
  contentSha256: string;
  mediaType: string;
  authority: ResultSelectionRecord["authority"];
  recordedAt: string;
}

export type CorpusAnomalyCode =
  | "execution_failed"
  | "case_not_covered"
  | "golden_reference_mismatch"
  | "pdf_safety_violation"
  | "duplicate_case_content"
  | "missing_document_observation"
  | "resource_ceiling_exceeded";

export type CorpusAnomalySeverity = "Blocking" | "Adjudication";

export interface CorpusAnomaly {
  anomalyId: string;
  code: CorpusAnomalyCode;
  severity: CorpusAnomalySeverity;
  caseId: string;
  caseRevision: number;
  variantId?: string;
  repetitionIndex?: number;
  finding: string;
  evidence: string[];
}

export type CorpusAdjudicationDecision =
  | "ConfirmedAsExpected"
  | "ReRunRequired"
  | "CaseCorrectionProposed"
  | "CaseWithdrawn"
  | "CaseRegressionAdded";

/**
 * A Case Adjudication is the Owner's recorded decision about one anomaly. A correction,
 * withdrawal or regression always names a *different* Corpus Revision, so adjudicating an
 * anomaly never rewrites the revision it was observed on.
 */
export interface CaseAdjudication {
  schemaVersion: "case-adjudication-v1";
  id: string;
  reportId: string;
  corpusId: string;
  corpusRevision: string;
  caseId: string;
  caseRevision: number;
  anomalyId: string;
  anomalyCode: CorpusAnomalyCode;
  finding: string;
  evidence: string[];
  decision: CorpusAdjudicationDecision;
  rationale: string;
  resultingCorpusRevision?: string;
  supersedesAdjudicationId?: string;
  authority: ResultSelectionRecord["authority"];
  createdAt: string;
}

/** One eligible Trial of the pinned Experiment that ran the Capability's Platform Default. */
export interface CorpusPlatformDefaultRun {
  operationRunId: string;
  variantId: string;
  caseId: string;
  repetitionIndex: number;
  /** The Provider Revision the Selection Decision pinned, as the Operation Run identifies it. */
  providerRevision: string;
  catalogSnapshot: string;
  profileRevision?: string;
  eligible: boolean;
  recordedAt: string;
}

/** What the Documents module could prove about one published Document IR. */
export interface CorpusRunObservation {
  documentIr?: DocumentIr;
  /**
   * Whether a searchable PDF Artifact was published for this run. The composition root
   * reports only that it exists; whether its presence proves a Unicode text layer is this
   * module's judgement, because it is the OCR Candidate Result validator that established it.
   */
  searchablePdfPublished?: boolean;
}

export type CorpusObservationResolver = (input: {
  caseId: string;
  variantId: string;
  repetitionIndex: number;
  outputs: ReadonlyArray<{ port: string; artifactId: string }>;
}) => Promise<CorpusRunObservation | undefined>;

export interface CorpusRiskCoverage {
  riskId: string;
  requiredIndependentCases: number;
  materializedCaseIds: string[];
  distinctContentHashes: string[];
  independentCaseCount: number;
  eligibleTrialCount: number;
  sufficient: boolean;
  reason: string;
}

export interface CorpusCaseCoverage {
  caseId: string;
  caseRevision: number;
  name: string;
  role: CorpusRole;
  holdout: boolean;
  criticalRisks: string[];
  riskTags: string[];
  slices: Record<string, string>;
  materialization: CorpusCaseMaterializationStatus;
  inputArtifactId?: string;
  contentSha256?: string;
  plannedTrials: number;
  executedTrials: number;
  succeededTrials: number;
  failedTrials: number;
  eligibleTrials: number;
  axes: CorpusAxisObservation[];
  anomalyIds: string[];
  thresholdEligible: boolean;
  thresholdIneligibleReason?: string;
}

/** One axis on one case. `null` means the case's Golden Reference did not declare the axis. */
export interface CorpusAxisObservation {
  axis: CorpusQualityAxis;
  metricId: string;
  comparedItems: number;
  matchedItems: number;
  errorRate: number | null;
}

/** One axis on one slice. Axes are never combined into a single number. */
export interface CorpusAxisSummary {
  axis: CorpusQualityAxis;
  metricId: string;
  unit: string;
  direction: "lower_is_better";
  sliceDimension: string;
  sliceValue: string;
  aggregation: "mean" | "max";
  measuredCases: number;
  unmeasuredCases: number;
  value: number | null;
  minimum: number | null;
  maximum: number | null;
  dispersion: number | null;
  holdoutIncluded: boolean;
  evidence: string[];
}

export type CorpusVerdict = "Valid" | "Invalid" | "InsufficientCoverage" | "NeedsHumanReview";

export interface CorpusVerdictReason {
  code: string;
  message: string;
  evidence: string[];
}

export interface CorpusThresholdCalibration {
  /** Only true when the Owner may derive numeric thresholds from this report. */
  eligible: boolean;
  reason: string;
  eligiblePlatformDefaultRunIds: string[];
  /** Holdout Cases are measured and reported, but never a basis for a threshold. */
  measuredHoldoutCaseIds: string[];
  thresholdEligibleCaseIds: string[];
}

export type CorpusReportStatus = "Draft" | "Published";

export interface CorpusReportReview {
  authority: ResultSelectionRecord["authority"];
  rationale: string;
  reviewedAt: string;
  corpusFingerprint: string;
  experimentManifestFingerprint: string;
  verdict: CorpusVerdict;
}

export interface CorpusReport {
  schemaVersion: "corpus-report-v1";
  id: string;
  corpusId: string;
  corpusRevision: string;
  corpusFingerprint: string;
  experimentId: string;
  experimentManifestFingerprint: string;
  evaluationTarget: "OcrScannedPdf" | "ExtractDigitalPdf";
  catalogSnapshotId: string;
  status: CorpusReportStatus;
  verdict: CorpusVerdict;
  verdictReasons: CorpusVerdictReason[];
  /** The axes the pinned revision declares through its cases' Golden References. */
  declaredAxes: CorpusQualityAxis[];
  axes: CorpusAxisSummary[];
  criticalRiskCoverage: CorpusRiskCoverage[];
  cases: CorpusCaseCoverage[];
  platformDefaultRuns: CorpusPlatformDefaultRun[];
  anomalies: CorpusAnomaly[];
  adjudicationIds: string[];
  unresolvedAnomalyIds: string[];
  thresholdCalibration: CorpusThresholdCalibration;
  evidence: string[];
  authority: ResultSelectionRecord["authority"];
  createdAt: string;
  publishedAt?: string;
  review?: CorpusReportReview;
  adjudicationSourceReportId?: string;
}

/** The minimum number of eligible Platform Default runs a calibration report must carry. */
export const MINIMUM_PLATFORM_DEFAULT_RUNS = 2;

/** The minimum number of independent materialized cases each critical risk must cover. */
export const INDEPENDENT_CASES_PER_CRITICAL_RISK = 2;

const MAX_EVIDENCE_REFERENCES = 20;
const MAX_RECORDED_MISMATCHES = 20;

const INSUFFICIENT_COVERAGE_CODES = new Set([
  "experiment_not_completed",
  "corpus_revision_mismatch",
  "corpus_evaluation_target_mismatch",
  "critical_risk_coverage_insufficient",
  "insufficient_platform_default_runs",
  "insufficient_case_platform_default_runs",
  "required_case_not_materialized",
  "materialized_case_absent_from_experiment",
  "input_case_not_faithful",
]);

function roundRatio(value: number): number {
  return Number(value.toFixed(4));
}

function evidenceRef(...parts: string[]): string {
  return parts.filter((part) => part.length > 0).join(":");
}

function pushEvidence(target: string[], value: string): void {
  if (target.length < MAX_EVIDENCE_REFERENCES) target.push(value);
}

export function computeCorpusRevisionFingerprint(
  revision: Omit<CorpusRevision, "fingerprint">,
): string {
  const { fingerprint: _, ...target } = revision as unknown as Record<string, unknown>;
  return createHash("sha256").update(JSON.stringify(canonicalizeJson(target))).digest("hex");
}

export class CorpusError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "CorpusError";
  }
}

export function validateCorpusRevision(value: unknown): CorpusRevision {
  const fail: (message: string) => never = (message) => {
    throw new CorpusError("invalid_corpus_revision", `invalid_corpus_revision: ${message}`);
  };
  if (!value || typeof value !== "object") fail("must be a non-null object.");
  const raw = value as Record<string, unknown>;
  if (typeof raw.corpusId !== "string" || !raw.corpusId.trim()) fail("corpusId is required.");
  if (typeof raw.revision !== "string" || !raw.revision.trim()) fail("revision is required.");
  if (!["Initial", "CaseAdded", "CaseCorrected", "CaseWithdrawn"].includes(String(raw.changeNote))) {
    fail('changeNote must be "Initial", "CaseAdded", "CaseCorrected" or "CaseWithdrawn".');
  }
  if (raw.previousRevision !== undefined && raw.previousRevision === raw.revision) {
    fail("previousRevision must differ from revision.");
  }
  if (raw.evaluationTarget !== "OcrScannedPdf" && raw.evaluationTarget !== "ExtractDigitalPdf") {
    fail("evaluationTarget must be an experiment evaluation target.");
  }
  if (!Array.isArray(raw.criticalRisks) || raw.criticalRisks.length === 0) {
    fail("at least one critical risk must be declared.");
  }
  const riskIds = new Set<string>();
  for (const risk of raw.criticalRisks as Array<Record<string, unknown>>) {
    const riskId = risk?.riskId;
    if (typeof riskId !== "string" || !riskId.trim()
      || typeof risk.description !== "string" || !risk.description.trim()) {
      fail("every critical risk needs a riskId and a description.");
    }
    if (riskIds.has(riskId)) fail(`duplicate critical risk '${riskId}'.`);
    riskIds.add(riskId);
  }
  if (!Array.isArray(raw.sliceDimensions) || raw.sliceDimensions.length === 0) {
    fail("sliceDimensions must name the slice axes the report breaks its results down by.");
  }
  const declaredCases = raw.cases;
  if (!Array.isArray(declaredCases) || declaredCases.length === 0) fail("at least one Input Case must be declared.");
  const sliceDimensions = raw.sliceDimensions as string[];
  const caseIds = new Set<string>();
  const cases = declaredCases.map((declaration: unknown, index: number) => {
    if (!declaration || typeof declaration !== "object") fail(`cases[${index}] must be an object.`);
    const item = declaration as Record<string, unknown>;
    const where = `cases[${index}]`;
    const caseId = item.caseId;
    if (typeof caseId !== "string" || !caseId.trim()) fail(`${where}.caseId is required.`);
    if (caseIds.has(caseId)) fail(`duplicate caseId '${caseId}'.`);
    caseIds.add(caseId);
    if (!Number.isSafeInteger(item.caseRevision) || Number(item.caseRevision) < 1) {
      fail(`${where}.caseRevision must be an integer >= 1.`);
    }
    if (!CORPUS_ROLES.includes(item.role as CorpusRole)) fail(`${where}.role is not a Corpus role.`);
    if (typeof item.holdout !== "boolean") fail(`${where}.holdout must be a boolean.`);
    if (item.evaluationTarget !== "OcrScannedPdf" && item.evaluationTarget !== "ExtractDigitalPdf") {
      fail(`${where}.evaluationTarget must be an experiment evaluation target.`);
    }
    if (item.evaluationTarget !== raw.evaluationTarget) {
      fail(`${where}.evaluationTarget must match the revision's ${String(raw.evaluationTarget)} target.`);
    }
    for (const field of ["riskTags", "criticalRisks"] as const) {
      if (!Array.isArray(item[field]) || (item[field] as unknown[]).length === 0) {
        fail(`${where}.${field} must be a non-empty array.`);
      }
    }
    for (const riskId of item.criticalRisks as string[]) {
      if (!riskIds.has(riskId)) fail(`${where} references undeclared critical risk '${riskId}'.`);
    }
    if (!item.slices || typeof item.slices !== "object" || Array.isArray(item.slices)) {
      fail(`${where}.slices must be an object.`);
    }
    for (const dimension of sliceDimensions) {
      if (typeof (item.slices as Record<string, unknown>)[dimension] !== "string") {
        fail(`${where}.slices must declare slice dimension '${dimension}'.`);
      }
    }
    if (typeof item.source !== "string" || !item.source.trim()) fail(`${where}.source is required.`);
    const license = item.license as Record<string, unknown> | undefined;
    if (!license || typeof license.spdx !== "string" || !license.spdx.trim()
      || typeof license.redistributable !== "boolean" || typeof license.notes !== "string") {
      fail(`${where}.license needs spdx, redistributable and notes.`);
    }
    if (!["Public", "Internal", "OwnerPrivate", "Restricted"].includes(String(item.sensitivity))) {
      fail(`${where}.sensitivity is not a Corpus sensitivity.`);
    }
    for (const field of ["disclosureAllowed", "requiredForCoverage", "materializableByPlatform"] as const) {
      if (typeof item[field] !== "boolean") fail(`${where}.${field} must be a boolean.`);
    }
    if (!Array.isArray(item.preprocessing) || (item.preprocessing as unknown[]).some((entry) => typeof entry !== "string")) {
      fail(`${where}.preprocessing must be an array of strings.`);
    }
    if (item.unavailableReason !== undefined && typeof item.unavailableReason !== "string") {
      fail(`${where}.unavailableReason must be a string.`);
    }
    const goldenReference = validateGoldenReference(item.goldenReference, `${where}.goldenReference`);
    const goldenReferencePending = item.goldenReferencePending === true;
    if (goldenReferencePending) {
      if (item.materializableByPlatform !== false) {
        fail(`${where}.goldenReferencePending requires a document only the Owner can supply.`);
      }
      if (item.requiredForCoverage !== false) {
        fail(`${where}.goldenReferencePending may never be required for coverage.`);
      }
      if (goldenReference.text || goldenReference.structure || goldenReference.readingOrder
        || goldenReference.tables || goldenReference.pdfSafety) {
        fail(`${where}.goldenReferencePending may not declare expectations before the document exists.`);
      }
    } else if (!goldenReference.text && !goldenReference.structure && !goldenReference.readingOrder
      && !goldenReference.tables && !goldenReference.pdfSafety) {
      fail(`${where}.goldenReference declares nothing to measure.`);
    }
    if (!goldenReferencePending && item.evaluationTarget === "ExtractDigitalPdf"
      && !goldenReference.pdfSafety && goldenReference.text === undefined) {
      fail(`${where}.goldenReference must declare PDF safety expectations for a digital extraction case.`);
    }
    return { ...(item as unknown as CorpusCaseDeclaration), goldenReference };
  });

  const revision: Omit<CorpusRevision, "fingerprint"> = {
    corpusId: (raw.corpusId as string).trim(),
    revision: (raw.revision as string).trim(),
    ...(typeof raw.previousRevision === "string" ? { previousRevision: raw.previousRevision } : {}),
    changeNote: raw.changeNote as CorpusChangeNote,
    evaluationTarget: raw.evaluationTarget,
    criticalRisks: raw.criticalRisks as Array<{ riskId: string; description: string }>,
    sliceDimensions,
    cases,
  };
  return { ...revision, fingerprint: computeCorpusRevisionFingerprint(revision) };
}

function resourceMeasurements(trial: ExperimentView["trials"][number]): Record<string, number | null> {
  return {
    durationMilliseconds: trial.executionOutcome?.durationMilliseconds ?? null,
    cpuMilliseconds: trial.executionOutcome?.cpuMilliseconds ?? null,
    peakMemoryBytes: trial.executionOutcome?.peakMemoryBytes ?? null,
  };
}

export interface BuildCorpusReportInput {
  reportId: string;
  revision: CorpusRevision;
  experiment: ExperimentView;
  materializations: readonly CorpusCaseMaterialization[];
  platformDefaultRuns: readonly CorpusPlatformDefaultRun[];
  authority: ResultSelectionRecord["authority"];
  observeRun?: CorpusObservationResolver;
  adjudications?: readonly CaseAdjudication[];
  adjudicationSourceReportId?: string;
  clock: () => Date;
}

interface ReportDraft {
  anomalies: CorpusAnomaly[];
  reasons: CorpusVerdictReason[];
  evidence: string[];
  axes: CorpusAxisSummary[];
  criticalRiskCoverage: CorpusRiskCoverage[];
  cases: CorpusCaseCoverage[];
  platformDefaultRuns: CorpusPlatformDefaultRun[];
}

interface CaseFinding {
  axes: CorpusAxisObservation[];
  anomalyIds: string[];
}

/**
 * Builds a Draft Corpus Report from a completed Experiment, the materializations of the
 * pinned Corpus Revision and any Case Adjudications already recorded. Every number is read
 * back from durable Trial, Operation Run or Artifact evidence; nothing here invents a
 * measurement, a threshold or a case.
 */
export async function buildCorpusReport(input: BuildCorpusReportInput): Promise<CorpusReport> {
  const { revision, experiment } = input;
  const draft: ReportDraft = {
    anomalies: [], reasons: [], evidence: [], axes: [], criticalRiskCoverage: [], cases: [], platformDefaultRuns: [],
  };
  const reason = (code: string, message: string, evidenceRefs: string[]): void => {
    draft.reasons.push({ code, message, evidence: evidenceRefs });
  };
  pushEvidence(draft.evidence, evidenceRef("corpus", revision.corpusId, revision.revision, revision.fingerprint));

  const materializationByCase = new Map<string, CorpusCaseMaterialization>();
  for (const declaration of revision.cases) {
    const materialization = input.materializations.find((item) => item.corpusId === revision.corpusId
      && item.caseId === declaration.caseId
      && item.caseRevision === declaration.caseRevision);
    if (materialization) materializationByCase.set(declaration.caseId, materialization);
  }

  if (experiment.status !== "Completed") {
    reason("experiment_not_completed",
      `The pinned Experiment is ${experiment.status}; a Corpus Report requires a completed comparison.`,
      [evidenceRef("experiment", experiment.id, experiment.status)]);
  }
  if (experiment.manifest.inputSet.revision !== revision.revision) {
    reason("corpus_revision_mismatch",
      `The Experiment pinned Input Set revision '${experiment.manifest.inputSet.revision}' while the Corpus revision is '${revision.revision}'.`,
      [evidenceRef("experiment", experiment.id, experiment.manifest.inputSet.revision)]);
  }
  if (experiment.manifest.evaluationTarget !== revision.evaluationTarget) {
    reason("corpus_evaluation_target_mismatch",
      `The Experiment evaluates ${experiment.manifest.evaluationTarget} while Corpus revision`
      + ` '${revision.revision}' declares ${revision.evaluationTarget}.`,
      [evidenceRef("experiment", experiment.id, experiment.manifest.evaluationTarget)]);
  }

  const comparable = experiment.status === "Completed"
    && experiment.manifest.inputSet.revision === revision.revision
    && experiment.manifest.evaluationTarget === revision.evaluationTarget;

  const inputCases = new Map(experiment.manifest.inputSet.cases.map((item) => [item.caseId, item]));
  for (const declaration of revision.cases) {
    if (!materializationByCase.has(declaration.caseId)) continue;
    const inputCase = inputCases.get(declaration.caseId);
    if (!inputCase) {
      reason("materialized_case_absent_from_experiment",
        `Materialized case '${declaration.caseId}' is not an Input Case of the pinned Experiment.`,
        [evidenceRef("case", declaration.caseId, String(declaration.caseRevision))]);
      continue;
    }
    const differences: string[] = [];
    if (inputCase.slices.caseRevision !== String(declaration.caseRevision)) {
      differences.push(`caseRevision ${inputCase.slices.caseRevision ?? "missing"}`);
    }
    if (inputCase.inputArtifactId !== materializationByCase.get(declaration.caseId)!.inputArtifactId) {
      differences.push("inputArtifactId does not match the verified case materialization");
    }
    if (declaration.goldenReference.text !== undefined
      && inputCase.groundTruth?.text !== declaration.goldenReference.text) {
      differences.push("groundTruth.text does not carry the Golden Reference text");
    }
    for (const [dimension, value] of Object.entries(declaration.slices)) {
      if (inputCase.slices[dimension] !== value) {
        differences.push(`slice ${dimension}=${inputCase.slices[dimension] ?? "missing"}`);
      }
    }
    if (comparable && declaration.evaluationTarget !== experiment.manifest.evaluationTarget) {
      differences.push(`evaluationTarget ${declaration.evaluationTarget}`);
    }
    if (differences.length > 0) {
      reason("input_case_not_faithful",
        `Input Case '${declaration.caseId}' does not faithfully execute the pinned Corpus case revision: ${differences.join("; ")}.`,
        [evidenceRef("case", declaration.caseId, String(declaration.caseRevision))]);
    }
  }

  const digestOwners = new Map<string, string[]>();
  for (const [caseId, materialization] of materializationByCase) {
    digestOwners.set(materialization.contentSha256, [...(digestOwners.get(materialization.contentSha256) ?? []), caseId]);
  }
  for (const [digest, caseIds] of [...digestOwners].sort(([left], [right]) => left.localeCompare(right))) {
    if (caseIds.length < 2) continue;
    draft.anomalies.push({
      anomalyId: evidenceRef("duplicate-content", digest),
      code: "duplicate_case_content",
      severity: "Blocking",
      caseId: [...caseIds].sort()[0]!,
      caseRevision: revision.cases.find((item) => item.caseId === caseIds[0]!)?.caseRevision ?? 0,
      finding: `Cases ${caseIds.join(", ")} share content digest ${digest}; they cannot count as independent cases.`,
      evidence: [...caseIds].sort().map((caseId) => evidenceRef("case", caseId, digest)),
    });
  }

  const trialPlatformDefaultRun = new Map<string, CorpusPlatformDefaultRun>();
  if (comparable) {
    for (const trial of experiment.trials) {
      if (!trial.operationRunId || trial.eligibilityOutcome?.status !== "Eligible") continue;
      const run = input.platformDefaultRuns.find((item) => item.operationRunId === trial.operationRunId);
      if (run) trialPlatformDefaultRun.set(trial.id, run);
    }
    draft.platformDefaultRuns = [...trialPlatformDefaultRun.values()]
      .sort((left, right) => left.operationRunId.localeCompare(right.operationRunId));
  }

  const caseFindings = new Map<string, CaseFinding>();
  if (comparable) {
    for (const declaration of revision.cases) {
      caseFindings.set(declaration.caseId, await measureCase(declaration, {
        experiment,
        materialization: materializationByCase.get(declaration.caseId),
        observeRun: input.observeRun,
        anomalies: draft.anomalies,
        platformDefaultRunIds: [...trialPlatformDefaultRun.values()]
          .filter((run) => run.caseId === declaration.caseId)
          .map((run) => run.operationRunId),
      }));
    }
  }

  for (const declaration of revision.cases) {
    const materialization = materializationByCase.get(declaration.caseId);
    const finding = caseFindings.get(declaration.caseId) ?? { axes: [], anomalyIds: [] };
    const trials = experiment.trials.filter((trial) => trial.caseId === declaration.caseId);
    const thresholdIneligibleReason = declaration.holdout
      ? "Holdout Case: reserved from threshold derivation and diagnosis."
      : declaration.goldenReferencePending
        ? "The Golden Reference of this case is pending until the Owner supplies its document."
        : !materialization
          ? "The case has no materialized document on this installation."
          : comparable && finding.axes.every((axis) => axis.errorRate === null)
            ? "No Golden Reference axis of this case was measurable in the pinned Experiment."
            : undefined;
    draft.cases.push({
      caseId: declaration.caseId,
      caseRevision: declaration.caseRevision,
      name: declaration.name,
      role: declaration.role,
      holdout: declaration.holdout,
      criticalRisks: declaration.criticalRisks,
      riskTags: declaration.riskTags,
      slices: declaration.slices,
      materialization: materialization ? "Materialized" : "AwaitingOwnerSource",
      ...(materialization ? { inputArtifactId: materialization.inputArtifactId, contentSha256: materialization.contentSha256 } : {}),
      plannedTrials: trials.length,
      executedTrials: trials.filter((trial) => trial.status !== "Pending").length,
      succeededTrials: trials.filter((trial) => trial.executionOutcome?.status === "Succeeded").length,
      failedTrials: trials.filter((trial) => ["Failed", "Cancelled", "Skipped"].includes(trial.status)).length,
      eligibleTrials: trials.filter((trial) => trial.eligibilityOutcome?.status === "Eligible").length,
      axes: finding.axes,
      anomalyIds: finding.anomalyIds,
      thresholdEligible: thresholdIneligibleReason === undefined,
      ...(thresholdIneligibleReason ? { thresholdIneligibleReason } : {}),
    });
  }

  draft.criticalRiskCoverage = revision.criticalRisks.map((risk) => {
    const covering = revision.cases.filter((item) => item.criticalRisks.includes(risk.riskId));
    const materialized = covering.filter((item) => materializationByCase.has(item.caseId));
    const hashes = [...new Set(materialized.map((item) => materializationByCase.get(item.caseId)!.contentSha256))].sort();
    const eligibleTrialCount = materialized.reduce((total, item) => total
      + experiment.trials.filter((trial) => trial.caseId === item.caseId
        && trial.eligibilityOutcome?.status === "Eligible").length, 0);
    const sufficient = materialized.length >= INDEPENDENT_CASES_PER_CRITICAL_RISK
      && hashes.length >= INDEPENDENT_CASES_PER_CRITICAL_RISK
      && eligibleTrialCount >= MINIMUM_PLATFORM_DEFAULT_RUNS;
    return {
      riskId: risk.riskId,
      requiredIndependentCases: INDEPENDENT_CASES_PER_CRITICAL_RISK,
      materializedCaseIds: materialized.map((item) => item.caseId).sort(),
      distinctContentHashes: hashes,
      independentCaseCount: materialized.length,
      eligibleTrialCount,
      sufficient,
      reason: sufficient
        ? `${materialized.length} independent materialized cases across ${hashes.length} distinct documents`
          + ` and ${eligibleTrialCount} eligible Trials.`
        : `Requires ${INDEPENDENT_CASES_PER_CRITICAL_RISK} independent materialized cases with distinct documents`
          + ` and ${MINIMUM_PLATFORM_DEFAULT_RUNS} eligible Trials; found ${materialized.length} materialized case(s)`
          + ` across ${hashes.length} distinct document(s) and ${eligibleTrialCount} eligible Trial(s).`,
    };
  });
  for (const coverage of draft.criticalRiskCoverage) {
    if (coverage.sufficient) continue;
    reason("critical_risk_coverage_insufficient",
      `Critical risk '${coverage.riskId}' is not covered by ${INDEPENDENT_CASES_PER_CRITICAL_RISK} independent cases. ${coverage.reason}`,
      coverage.materializedCaseIds.map((caseId) => evidenceRef("case", caseId, coverage.riskId)));
  }

  draft.axes = buildAxisSummaries(revision, draft.cases);
  for (const axis of declaredAxes(revision)) {
    const measured = draft.axes.some((summary) => summary.axis === axis && summary.sliceDimension === "all"
      && summary.measuredCases > 0);
    if (measured) continue;
    reason("axis_unmeasured",
      `The pinned revision declares the ${axis} axis through its Golden References, but no materialized`
      + " case produced a measurement for it, so no evidence supports it.",
      [evidenceRef("axis", axis, AXIS_METRIC[axis].metricId)]);
  }

  const eligibleRunIds = draft.platformDefaultRuns.filter((run) => run.eligible).map((run) => run.operationRunId);
  if (eligibleRunIds.length < MINIMUM_PLATFORM_DEFAULT_RUNS) {
    reason("insufficient_platform_default_runs",
      `Calibration requires at least ${MINIMUM_PLATFORM_DEFAULT_RUNS} eligible Platform Default runs on this corpus;`
      + ` found ${eligibleRunIds.length}.`,
      draft.platformDefaultRuns.map((run) => evidenceRef("operation-run", run.operationRunId, String(run.eligible))));
  }
  for (const declaration of revision.cases) {
    if (!declaration.requiredForCoverage || !materializationByCase.has(declaration.caseId)) continue;
    const caseRuns = draft.platformDefaultRuns.filter((run) => run.caseId === declaration.caseId && run.eligible);
    if (caseRuns.length >= MINIMUM_PLATFORM_DEFAULT_RUNS) continue;
    reason("insufficient_case_platform_default_runs",
      `Case '${declaration.caseId}' requires ${MINIMUM_PLATFORM_DEFAULT_RUNS} eligible Platform Default runs; found ${caseRuns.length}.`,
      [evidenceRef("case", declaration.caseId), ...caseRuns.map((run) => evidenceRef("operation-run", run.operationRunId))]);
  }

  for (const declaration of revision.cases) {
    if (materializationByCase.has(declaration.caseId) || !declaration.requiredForCoverage) continue;
    reason("required_case_not_materialized",
      `Case '${declaration.caseId}' is required for coverage but has no materialized document:`
      + ` ${declaration.unavailableReason ?? "the Owner has not supplied a source"}.`,
      [evidenceRef("case", declaration.caseId, declaration.role, declaration.sensitivity)]);
  }

  const adjudications = input.adjudications ?? [];
  const supersededIds = new Set(adjudications.map((item) => item.supersedesAdjudicationId).filter(Boolean));
  const unresolved = draft.anomalies.filter((anomaly) => {
    // A proposed case change cannot repair this immutable revision. Blocking correctness and
    // safety failures require a corrected revision and a new run, not a review waiver.
    if (anomaly.severity === "Blocking") return true;
    const effective = adjudications.filter((item) => item.anomalyId === anomaly.anomalyId
      && !supersededIds.has(item.id));
    return effective.length !== 1 || effective[0]?.decision !== "ConfirmedAsExpected";
  });
  const blocking = unresolved.filter((anomaly) => anomaly.severity === "Blocking");
  if (blocking.length > 0) {
    reason("blocking_anomalies",
      `${blocking.length} unresolved correctness or safety anomal${blocking.length === 1 ? "y" : "ies"}:`,
      blocking.slice(0, MAX_RECORDED_MISMATCHES).map((anomaly) => evidenceRef("anomaly", anomaly.anomalyId)));
  }
  if (unresolved.length > blocking.length) {
    reason("anomalies_awaiting_adjudication",
      `${unresolved.length - blocking.length} unresolved anomal${unresolved.length - blocking.length === 1 ? "y" : "ies"}`
      + " require a Case Adjudication.",
      unresolved.filter((anomaly) => anomaly.severity !== "Blocking")
        .slice(0, MAX_RECORDED_MISMATCHES).map((anomaly) => evidenceRef("anomaly", anomaly.anomalyId)));
  }

  return finalizeCorpusReport(input, draft, adjudications, unresolved);
}

interface MeasureCaseInput {
  experiment: ExperimentView;
  materialization: CorpusCaseMaterialization | undefined;
  observeRun: CorpusObservationResolver | undefined;
  anomalies: CorpusAnomaly[];
  platformDefaultRunIds: string[];
}

async function measureCase(declaration: CorpusCaseDeclaration, input: MeasureCaseInput): Promise<CaseFinding> {
  const { experiment } = input;
  const trials = experiment.trials.filter((trial) => trial.caseId === declaration.caseId);
  const eligible = trials.filter((trial) => trial.eligibilityOutcome?.status === "Eligible");
  const finding: CaseFinding = { axes: [], anomalyIds: [] };
  const anomaly = (value: CorpusAnomaly): void => {
    input.anomalies.push(value);
    finding.anomalyIds.push(value.anomalyId);
  };

  const characterErrorRates = eligible
    .map((trial) => trial.evaluationOutcome?.metrics.cer)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  finding.axes.push({
    axis: "TextAccuracy",
    metricId: AXIS_METRIC.TextAccuracy.metricId,
    comparedItems: characterErrorRates.length,
    matchedItems: 0,
    errorRate: characterErrorRates.length
      ? roundRatio(characterErrorRates.reduce((total, value) => total + value, 0) / characterErrorRates.length)
      : null,
  });

  if (!input.materialization) {
    finding.axes.push({ axis: "PdfSafety", metricId: AXIS_METRIC.PdfSafety.metricId,
      comparedItems: 0, matchedItems: 0, errorRate: null });
    return finding;
  }
  if (declaration.goldenReferencePending) {
    // The Owner has not supplied this document yet, so there is nothing to measure and no
    // expectation to fail. The case is reported as unmeasured instead of being scored.
    return finding;
  }
  if (trials.length === 0) {
    anomaly({
      anomalyId: evidenceRef("case-not-executed", declaration.caseId),
      code: "case_not_covered",
      severity: "Blocking",
      caseId: declaration.caseId,
      caseRevision: declaration.caseRevision,
      finding: "The materialized case has no Trial in the pinned Experiment.",
      evidence: [evidenceRef("case", declaration.caseId, String(declaration.caseRevision))],
    });
    return finding;
  }

  for (const trial of trials) {
    if (trial.executionOutcome?.status === "Succeeded") continue;
    anomaly({
      anomalyId: evidenceRef("execution-failed", declaration.caseId, trial.variantId, String(trial.repetitionIndex)),
      code: "execution_failed",
      severity: "Blocking",
      caseId: declaration.caseId,
      caseRevision: declaration.caseRevision,
      variantId: trial.variantId,
      repetitionIndex: trial.repetitionIndex,
      finding: `The Trial did not succeed: ${trial.executionOutcome?.errorCode ?? trial.status}.`,
      evidence: [evidenceRef("trial", trial.id),
        ...(trial.executionOutcome?.operationRunId ? [evidenceRef("operation-run", trial.executionOutcome.operationRunId)] : [])],
    });
  }

  const observations = new Map<string, Awaited<ReturnType<NonNullable<CorpusObservationResolver>>>>();
  for (const trial of eligible) {
    const outputs = trial.executionOutcome?.outputArtifacts ?? [];
    const observation = input.observeRun
      ? await input.observeRun({ caseId: declaration.caseId, variantId: trial.variantId,
        repetitionIndex: trial.repetitionIndex, outputs })
      : undefined;
    observations.set(trial.id, observation);
    if (!observation?.documentIr) {
      anomaly({
        anomalyId: evidenceRef("missing-document-observation", declaration.caseId, trial.variantId, String(trial.repetitionIndex)),
        code: "missing_document_observation",
        severity: "Adjudication",
        caseId: declaration.caseId,
        caseRevision: declaration.caseRevision,
        variantId: trial.variantId,
        repetitionIndex: trial.repetitionIndex,
        finding: "No published Document IR could be read, so the case's structural axes are unmeasured.",
        evidence: [evidenceRef("trial", trial.id), ...outputs.map((output) => evidenceRef("artifact", output.artifactId))],
      });
    }
  }

  for (const trial of eligible) {
    const observation = observations.get(trial.id);
    const documentIr = observation?.documentIr;
    if (!documentIr) continue;
    const structural = compareDocumentIrToGoldenReference(documentIr, declaration.goldenReference);
    for (const comparison of structural) {
      finding.axes.push({ axis: comparison.axis, metricId: AXIS_METRIC[comparison.axis].metricId,
        comparedItems: comparison.comparedItems, matchedItems: comparison.matchedItems,
        errorRate: comparison.errorRate });
    }
    const safety = declaration.goldenReference.pdfSafety;
    if (safety) {
      const violations: string[] = [];
      const observedPageCount = documentIr.pages.length;
      if (observedPageCount !== safety.pageCount) {
        violations.push(`expected ${safety.pageCount} pages, observed ${observedPageCount}`);
      }
      if (safety.requiresUnicodeTextLayer && observation?.searchablePdfPublished !== true
        && declaration.evaluationTarget === "OcrScannedPdf") {
        violations.push("no searchable PDF was published, so no Unicode text layer survived OCR validation");
      }
      finding.axes.push({
        axis: "PdfSafety",
        metricId: AXIS_METRIC.PdfSafety.metricId,
        comparedItems: violations.length + 1,
        matchedItems: violations.length === 0 ? violations.length + 1 : 0,
        errorRate: roundRatio(violations.length / (violations.length + 1)),
      });
      if (violations.length > 0) {
        anomaly({
          anomalyId: evidenceRef("pdf-safety", declaration.caseId, trial.variantId, String(trial.repetitionIndex)),
          code: "pdf_safety_violation",
          severity: "Blocking",
          caseId: declaration.caseId,
          caseRevision: declaration.caseRevision,
          variantId: trial.variantId,
          repetitionIndex: trial.repetitionIndex,
          finding: `A PDF safety expectation was violated: ${violations.join("; ")}.`,
          evidence: [evidenceRef("case", declaration.caseId), evidenceRef("trial", trial.id)],
        });
      }
    }
    for (const comparison of structural) {
      if (comparison.axis === "ReadingOrder" || comparison.errorRate === 0) continue;
      anomaly({
        anomalyId: evidenceRef("golden-reference", declaration.caseId, trial.variantId,
          String(trial.repetitionIndex), comparison.axis),
        code: "golden_reference_mismatch",
        severity: "Blocking",
        caseId: declaration.caseId,
        caseRevision: declaration.caseRevision,
        variantId: trial.variantId,
        repetitionIndex: trial.repetitionIndex,
        finding: `The Golden Reference ${comparison.axis} expectation was not met:`
          + ` ${comparison.mismatches.slice(0, 5).join("; ")}.`,
        evidence: [evidenceRef("case", declaration.caseId), evidenceRef("trial", trial.id),
          ...(trial.operationRunId ? [evidenceRef("operation-run", trial.operationRunId)] : [])],
      });
    }
  }

  const ceilings = declaration.goldenReference.resources;
  if (ceilings) {
    const exceeded: string[] = [];
    for (const trial of eligible) {
      const measured = resourceMeasurements(trial);
      for (const [metric, ceiling] of [
        ["durationMilliseconds", ceilings.maxDurationMilliseconds],
        ["cpuMilliseconds", ceilings.maxCpuMilliseconds],
        ["peakMemoryBytes", ceilings.maxPeakMemoryBytes],
      ] as const) {
        const value = measured[metric];
        if (ceiling !== undefined && value !== null && value !== undefined && value > ceiling) {
          exceeded.push(`trial ${trial.id} ${metric} ${value} exceeds ${ceiling}`);
        }
      }
    }
    if (exceeded.length > 0) {
      anomaly({
        anomalyId: evidenceRef("resource-ceiling", declaration.caseId),
        code: "resource_ceiling_exceeded",
        severity: "Adjudication",
        caseId: declaration.caseId,
        caseRevision: declaration.caseRevision,
        finding: `A declared resource ceiling was exceeded: ${exceeded.slice(0, 5).join("; ")}.`,
        evidence: [evidenceRef("case", declaration.caseId), ...input.platformDefaultRunIds
          .map((operationRunId) => evidenceRef("operation-run", operationRunId))],
      });
    }
  }

  const measurements = eligible.map((trial) => resourceMeasurements(trial));
  for (const metric of RESOURCE_METRICS) {
    const values = measurements
      .map((recorded) => recorded[metric.trialMetric])
      .filter((value): value is number => value !== null);
    finding.axes.push({
      axis: "Resources",
      metricId: metric.metricId,
      comparedItems: values.length,
      matchedItems: 0,
      errorRate: values.length ? roundRatio(Math.max(...values)) : null,
    });
  }
  return finding;
}

const AXIS_METRIC: Record<CorpusQualityAxis, { metricId: string; unit: string }> = {
  TextAccuracy: { metricId: "character_error_rate", unit: "ratio" },
  Structure: { metricId: "structure_error_rate", unit: "ratio" },
  ReadingOrder: { metricId: "reading_order_error_rate", unit: "ratio" },
  Tables: { metricId: "table_error_rate", unit: "ratio" },
  PdfSafety: { metricId: "pdf_safety_error_rate", unit: "ratio" },
  // Resources reports one metric per unit below; this entry only names the axis.
  Resources: { metricId: "recorded_measurement", unit: "per_metric" },
};

/**
 * Resource usage is one axis with three separately reported metrics, because a duration in
 * milliseconds and a peak memory in bytes can never be averaged into one number.
 */
const RESOURCE_METRICS = [
  { metricId: "duration_ms", unit: "milliseconds", trialMetric: "durationMilliseconds" },
  { metricId: "cpu_ms", unit: "milliseconds", trialMetric: "cpuMilliseconds" },
  { metricId: "peak_memory_bytes", unit: "bytes", trialMetric: "peakMemoryBytes" },
] as const;

/** The axes a pinned revision declares through its cases' Golden References. */
function declaredAxes(revision: CorpusRevision): CorpusQualityAxis[] {
  const declared = new Set<CorpusQualityAxis>();
  for (const declaration of revision.cases) {
    const reference = declaration.goldenReference;
    if (reference.text !== undefined) declared.add("TextAccuracy");
    if (reference.structure) declared.add("Structure");
    if (reference.readingOrder) declared.add("ReadingOrder");
    if (reference.tables) declared.add("Tables");
    if (reference.pdfSafety) declared.add("PdfSafety");
    if (reference.resources) declared.add("Resources");
  }
  return CORPUS_QUALITY_AXES.filter((axis) => declared.has(axis));
}

function buildAxisSummaries(revision: CorpusRevision, cases: readonly CorpusCaseCoverage[]): CorpusAxisSummary[] {
  const summaries: CorpusAxisSummary[] = [];
  const emit = (dimension: string, sliceValue: string, sliceCases: CorpusCaseCoverage[]): void => {
    if (sliceCases.length === 0) return;
    for (const axis of CORPUS_QUALITY_AXES) {
      // Resources carries three metrics; every other axis carries exactly one.
      const metrics = axis === "Resources"
        ? RESOURCE_METRICS.map((metric) => ({ metricId: metric.metricId, unit: metric.unit }))
        : [{ metricId: AXIS_METRIC[axis].metricId, unit: AXIS_METRIC[axis].unit }];
      for (const metric of metrics) {
        const measuredCases: number[] = [];
        let unmeasuredCases = 0;
        for (const item of sliceCases) {
          const values = item.axes
            .filter((entry) => entry.axis === axis && entry.metricId === metric.metricId && entry.errorRate !== null)
            .map((entry) => entry.errorRate!);
          if (values.length === 0) {
            unmeasuredCases += 1;
            continue;
          }
          measuredCases.push(axis === "Resources" ? Math.max(...values) : values.reduce((a, b) => a + b, 0) / values.length);
        }
        if (measuredCases.length === 0) continue;
        const value = axis === "Resources"
          ? Math.max(...measuredCases)
          : measuredCases.reduce((total, entry) => total + entry, 0) / measuredCases.length;
        summaries.push({
          axis,
          metricId: metric.metricId,
          unit: metric.unit,
          direction: "lower_is_better",
          sliceDimension: dimension,
          sliceValue,
          aggregation: axis === "Resources" ? "max" : "mean",
          measuredCases: measuredCases.length,
          unmeasuredCases,
          value: roundRatio(value),
          minimum: roundRatio(Math.min(...measuredCases)),
          maximum: roundRatio(Math.max(...measuredCases)),
          dispersion: roundRatio(Math.max(...measuredCases) - Math.min(...measuredCases)),
          holdoutIncluded: sliceCases.some((item) => item.holdout),
          evidence: sliceCases.map((item) => evidenceRef("case", item.caseId)),
        });
      }
    }
  };
  emit("all", "all", [...cases]);
  for (const dimension of revision.sliceDimensions) {
    const sliceValues = [...new Set(cases.map((item) => item.slices[dimension]).filter(Boolean) as string[])].sort();
    for (const sliceValue of sliceValues) {
      emit(dimension, sliceValue, cases.filter((item) => item.slices[dimension] === sliceValue));
    }
  }
  return summaries;
}

function verdictFor(reasons: readonly CorpusVerdictReason[]): CorpusVerdict {
  const codes = new Set(reasons.map((entry) => entry.code));
  if ([...codes].some((code) => INSUFFICIENT_COVERAGE_CODES.has(code))) return "InsufficientCoverage";
  if (codes.has("blocking_anomalies")) return "Invalid";
  if (codes.has("anomalies_awaiting_adjudication") || codes.has("axis_unmeasured")) return "NeedsHumanReview";
  return "Valid";
}

function finalizeCorpusReport(
  input: BuildCorpusReportInput,
  draft: ReportDraft,
  adjudications: readonly CaseAdjudication[],
  unresolved: readonly CorpusAnomaly[],
): CorpusReport {
  pushEvidence(draft.evidence, evidenceRef("experiment", input.experiment.id, input.experiment.manifestFingerprint));
  pushEvidence(draft.evidence, evidenceRef("catalog-snapshot", input.experiment.manifest.catalogSnapshotId));
  for (const coverage of draft.criticalRiskCoverage) pushEvidence(draft.evidence, evidenceRef("risk", coverage.riskId));
  for (const run of draft.platformDefaultRuns) {
    pushEvidence(draft.evidence, evidenceRef("operation-run", run.operationRunId, run.providerRevision));
  }
  for (const anomaly of draft.anomalies) pushEvidence(draft.evidence, evidenceRef("anomaly", anomaly.anomalyId));
  for (const reportReason of draft.reasons) {
    for (const reference of reportReason.evidence) pushEvidence(draft.evidence, reference);
  }

  const eligibleRunIds = draft.platformDefaultRuns.filter((run) => run.eligible).map((run) => run.operationRunId);
  const verdict = verdictFor(draft.reasons);
  const calibrationEligible = verdict === "Valid" && eligibleRunIds.length >= MINIMUM_PLATFORM_DEFAULT_RUNS;
  return {
    schemaVersion: "corpus-report-v1",
    id: input.reportId,
    corpusId: input.revision.corpusId,
    corpusRevision: input.revision.revision,
    corpusFingerprint: input.revision.fingerprint,
    experimentId: input.experiment.id,
    experimentManifestFingerprint: input.experiment.manifestFingerprint,
    evaluationTarget: input.revision.evaluationTarget,
    catalogSnapshotId: input.experiment.manifest.catalogSnapshotId,
    status: "Draft",
    verdict,
    verdictReasons: draft.reasons,
    declaredAxes: declaredAxes(input.revision),
    axes: draft.axes,
    criticalRiskCoverage: draft.criticalRiskCoverage,
    cases: draft.cases,
    platformDefaultRuns: draft.platformDefaultRuns,
    anomalies: draft.anomalies,
    adjudicationIds: adjudications.map((adjudication) => adjudication.id),
    ...(input.adjudicationSourceReportId ? { adjudicationSourceReportId: input.adjudicationSourceReportId } : {}),
    unresolvedAnomalyIds: unresolved.map((anomaly) => anomaly.anomalyId),
    thresholdCalibration: {
      eligible: calibrationEligible,
      reason: calibrationEligible
        ? `The verdict is ${verdict}, every anomaly is adjudicated, and ${eligibleRunIds.length} eligible Platform`
          + " Default runs are recorded on this pinned revision. Holdout Cases below stay measured and reported"
          + " but are excluded from threshold derivation, as is any case without a measurement."
        : `Numeric thresholds must not be derived from this report: the verdict is ${verdict} and`
          + ` ${eligibleRunIds.length} eligible Platform Default run(s) are recorded.`,
      eligiblePlatformDefaultRunIds: eligibleRunIds,
      measuredHoldoutCaseIds: draft.cases.filter((item) => item.holdout).map((item) => item.caseId),
      thresholdEligibleCaseIds: draft.cases.filter((item) => item.thresholdEligible).map((item) => item.caseId),
    },
    evidence: draft.evidence,
    authority: input.authority,
    createdAt: input.clock().toISOString(),
  };
}
