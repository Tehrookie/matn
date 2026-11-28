import assert from "node:assert/strict";
import test from "node:test";

import { CorpusError, type CorpusAnomaly } from "../src/experiments/corpus.js";
import { OCR_CORPUS_REVISION } from "../src/experiments/corpus-catalog.js";
import { createExperimentService } from "../src/experiments/service.js";
import { validateDocumentIr, type DocumentIr } from "../src/documents/document-ir.js";
import { createInMemoryExperimentRepository } from "../src/infrastructure/experiments.js";
import type { ExperimentManifest } from "../src/experiments/types.js";

const now = new Date("2026-09-27T09:00:00.000Z");
const authority = { clientIdentityId: "owner-client", authorizationGrantId: "grant-1" };
const coverageCase = OCR_CORPUS_REVISION.cases.find((item) => item.requiredForCoverage)!;
const ownerChallengeCase = OCR_CORPUS_REVISION.cases.find((item) => item.role === "OwnerChallenge")!;

interface Harness {
  service: ReturnType<typeof createExperimentService>;
  repository: ReturnType<typeof createInMemoryExperimentRepository>;
  digests: Map<string, string>;
  selectionDecisionReason: () => "Platform Default" | "Run Override";
}

function harness(options: {
  digests?: Record<string, string>;
  selectionReason?: () => "Platform Default" | "Run Override";
  providerRevision?: string;
  missingSecondObservationCaseId?: string;
} = {}): Harness {
  const repository = createInMemoryExperimentRepository();
  const digests = new Map<string, string>(Object.entries(options.digests ?? {}));
  const selectionDecisionReason = options.selectionReason ?? (() => "Platform Default");
  const providerRevision = options.providerRevision ?? "local-tesseract-5.5.0-v1";
  const service = createExperimentService({
    repository,
    executionService: {
      get: async (input: { operationRunId: string }) => ({
        id: input.operationRunId,
        selectionDecision: {
          reason: selectionDecisionReason(),
          providerRevision,
          adapter: "OCR Adapter",
          adapterRevision: "ocr-adapter-v1",
          exclusions: [],
          effectiveSettings: {},
        },
        catalogSnapshot: { revision: "snapshot-1" },
      }),
    } as never,
    clock: () => now,
    createId: () => "generated-id",
    readArtifactContent: async (artifactId: string) => digests.has(artifactId)
      ? { sha256: digests.get(artifactId)!, mediaType: "application/pdf" }
      : undefined,
    resolvePlatformDefaultRevision: async () => "local-tesseract-5.5.0-v1",
    observeDocumentRun: async ({ outputs, caseId, repetitionIndex }) =>
      !(caseId === options.missingSecondObservationCaseId && repetitionIndex === 2)
      && outputs.some((output) => output.port === "documentIr")
      ? { documentIr: ocrDocumentIr(), searchablePdfPublished: true }
      : undefined,
  });
  return { service, repository, digests, selectionDecisionReason };
}

/** A published Document IR whose page one reproduces the scanned case reference order. */
function ocrDocumentIr(): DocumentIr {
  const reference = OCR_CORPUS_REVISION.cases.find((item) => item.goldenReference.readingOrder)?.goldenReference
    .readingOrder!.pages[0]!.text ?? "";
  return validateDocumentIr({
    schemaVersion: "document-ir-v1",
    pages: [{ index: 1, label: "1", width: 612, height: 792, readingOrder: ["region-1"] }],
    elements: [{
      id: "element-1",
      kind: "Paragraph",
      textRuns: [{ text: reference, source: "OCR", direction: "RTL", regionId: "region-1" }],
      regionIds: ["region-1"],
    }],
    regions: [{ id: "region-1", elementId: "element-1", pageIndex: 1,
      bounds: { x: 0, y: 0, width: 612, height: 100 }, geometry: "Trusted" }],
  });
}

function manifestFor(caseIds: readonly string[]): ExperimentManifest {
  return {
    schemaVersion: "experiment-manifest-v1",
    name: "corpus baseline",
    evaluationTarget: OCR_CORPUS_REVISION.evaluationTarget,
    catalogSnapshotId: "snapshot-1",
    seed: 11,
    repetitionCount: 2,
    inputSet: {
      revision: OCR_CORPUS_REVISION.revision,
      cases: OCR_CORPUS_REVISION.cases.filter((item) => caseIds.includes(item.caseId)).map((item) => ({
        caseId: item.caseId,
        name: item.name,
        inputArtifactId: `artifact-${item.caseId}`,
        slices: { ...item.slices, caseRevision: String(item.caseRevision) },
        ...(item.goldenReference.text ? { groundTruth: { text: item.goldenReference.text } } : {}),
      })),
    },
    variants: [{
      variantId: "platform-default",
      name: "Platform Default",
      capability: OCR_CORPUS_REVISION.evaluationTarget,
      providerRevisionId: "provider-default",
      role: "Baseline",
    }],
    evaluationContract: {
      contractRevision: "eval-1",
      evaluationMethod: "automated",
      eligibilityGates: [],
      metrics: [{ metricId: "cer", name: "CER", unit: "ratio", direction: "lower_is_better", aggregationMethod: "mean" }],
    },
    selectionPolicy: {
      policyRevision: "select-1",
      rankedObjectives: [{ metricId: "cer", direction: "minimize" }],
      noImplicitOverallScore: true,
    },
    resourceProtocol: { protocolRevision: "resource-1", environment: {}, mode: "warm", concurrencyLimit: 1 },
    budget: {},
    reusePolicy: { allowResultCacheReuse: false, exactFingerprintOnly: true },
  };
}

async function withCompletedCorpusRun(
  environment: Harness,
  manifest: ExperimentManifest,
  experimentId = "experiment-1",
): Promise<void> {
  await environment.repository.createExperiment({
    id: experimentId, name: manifest.name, status: "Completed", origin: { kind: "Owner" },
    manifest, manifestFingerprint: `fingerprint-${experimentId}`, createdAt: now, completedAt: now,
  });
  let slot = 0;
  for (const inputCase of manifest.inputSet.cases) {
    for (let repetitionIndex = 1; repetitionIndex <= manifest.repetitionCount; repetitionIndex++) {
      const operationRunId = `operation-run-${++slot}`;
      await environment.repository.createTrials([{
        id: `trial-${slot}`,
        experimentId,
        caseId: inputCase.caseId,
        variantId: "platform-default",
        repetitionIndex,
        scheduleSlot: slot,
        operationRunId,
        status: "Succeeded",
        executionOutcome: {
          status: "Succeeded",
          operationRunId,
          durationMilliseconds: 150,
          cpuMilliseconds: 120,
          peakMemoryBytes: 2_000_000,
          outputArtifacts: [{ port: "documentIr", artifactId: `output-${slot}` }],
        },
        evaluationOutcome: { status: "Completed", metrics: { cer: 0.2 }, missingMetrics: [] },
        eligibilityOutcome: { status: "Eligible", passedGates: [], failedGates: [] },
        createdAt: now,
        completedAt: now,
      }]);
    }
  }
}

test("a corpus revision is readable and reports what has not been materialized", async () => {
  const environment = harness();
  const view = await environment.service.getCorpusRevision({
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
  });
  assert.equal(view.schemaVersion, "corpus-revision-v1");
  assert.equal(view.revision, OCR_CORPUS_REVISION.revision);
  assert.equal(view.fingerprint, OCR_CORPUS_REVISION.fingerprint);
  assert.equal(view.cases.length, OCR_CORPUS_REVISION.cases.length);
  assert.deepEqual(view.cases[0]!.materialization, "AwaitingOwnerSource");
  assert.deepEqual(view.cases[0]!.availableActions, ["RegisterCorpusCase"]);
  assert.equal(OCR_CORPUS_REVISION.cases.every((item) => item.license.spdx.length > 0), true);
  await assert.rejects(
    environment.service.getCorpusRevision({ corpusId: "document-ocr-corpus", revision: "missing-v1" }),
    (error: unknown) => error instanceof CorpusError && error.code === "corpus_revision_not_found",
  );
});

test("registering a case binds the digest the Artifact itself reports, not the request", async () => {
  const environment = harness({ digests: { [`artifact-${coverageCase.caseId}`]: "b".repeat(64) } });
  const materialization = await environment.service.registerCorpusCase({
    corpusId: OCR_CORPUS_REVISION.corpusId,
    revision: OCR_CORPUS_REVISION.revision,
    caseId: coverageCase.caseId,
    inputArtifactId: `artifact-${coverageCase.caseId}`,
    authority,
  });
  assert.equal(materialization.contentSha256, "b".repeat(64));
  assert.equal(materialization.mediaType, "application/pdf");
  assert.deepEqual(materialization.authority, authority);

  const view = await environment.service.getCorpusRevision({
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
  });
  const registered = view.cases.find((item) => item.caseId === coverageCase.caseId)!;
  assert.equal(registered.materialization, "Materialized");
  assert.equal(registered.contentSha256, "b".repeat(64));
  assert.deepEqual(registered.availableActions, []);
});

test("registering a case refuses an unknown case, an unknown Artifact and a repeated binding", async () => {
  const environment = harness({ digests: { "artifact-1": "c".repeat(64) } });
  await assert.rejects(environment.service.registerCorpusCase({
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
    caseId: "no-such-case", inputArtifactId: "artifact-1", authority,
  }), (error: unknown) => error instanceof CorpusError && error.code === "corpus_case_not_declared");
  await assert.rejects(environment.service.registerCorpusCase({
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
    caseId: coverageCase.caseId, inputArtifactId: "artifact-missing", authority,
  }), (error: unknown) => error instanceof CorpusError && error.code === "corpus_case_artifact_unavailable");
  await environment.service.registerCorpusCase({
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
    caseId: coverageCase.caseId, inputArtifactId: "artifact-1", authority,
  });
  await assert.rejects(environment.service.registerCorpusCase({
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
    caseId: coverageCase.caseId, inputArtifactId: "artifact-1", authority,
  }), (error: unknown) => error instanceof CorpusError && error.code === "corpus_case_already_materialized");
});

test("a report records the Platform Default runs the Experiment really produced", async () => {
  const environment = harness({ selectionReason: () => "Platform Default" });
  const caseIds = OCR_CORPUS_REVISION.cases
    .filter((item) => item.requiredForCoverage && !item.goldenReferencePending)
    .map((item) => item.caseId);
  const manifest = manifestFor(caseIds);
  await withCompletedCorpusRun(environment, manifest);
  caseIds.forEach((caseId, index) => environment.digests.set(`artifact-${caseId}`, `${index}`.repeat(64)));
  for (const caseId of caseIds) {
    await environment.service.registerCorpusCase({
      corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
      caseId, inputArtifactId: `artifact-${caseId}`, authority,
    });
  }
  const report = await environment.service.createCorpusReport({
    id: "report-1", clientIdentityId: authority.clientIdentityId,
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
    experimentId: "experiment-1", authority,
  });
  assert.equal(report.platformDefaultRuns.length, caseIds.length * manifest.repetitionCount);
  assert.equal(report.platformDefaultRuns.every((run) => run.providerRevision === "local-tesseract-5.5.0-v1"), true);
  assert.equal(report.criticalRiskCoverage.every((coverage) => coverage.sufficient), true);
  const pending = report.cases.find((item) => item.caseId === ownerChallengeCase.caseId)!;
  assert.equal(pending.materialization, "AwaitingOwnerSource");
  assert.deepEqual(await environment.service.getCorpusReport({ reportId: "report-1" }), report);
});

test("publishing freezes a report and cannot be repeated", async () => {
  const environment = harness();
  const caseIds = OCR_CORPUS_REVISION.cases
    .filter((item) => item.requiredForCoverage && !item.goldenReferencePending)
    .map((item) => item.caseId);
  const manifest = manifestFor(caseIds);
  await withCompletedCorpusRun(environment, manifest);
  caseIds.forEach((caseId, index) => environment.digests.set(`artifact-${caseId}`, `${index}`.repeat(64)));
  for (const caseId of caseIds) {
    await environment.service.registerCorpusCase({
      corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
      caseId, inputArtifactId: `artifact-${caseId}`, authority,
    });
  }
  await environment.service.createCorpusReport({
    id: "report-3", clientIdentityId: authority.clientIdentityId,
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
    experimentId: "experiment-1", authority,
  });
  await assert.rejects(environment.service.publishCorpusReport({ reportId: "report-3", authority,
    reviewRationale: " " }), (error: unknown) => error instanceof CorpusError && error.code === "corpus_review_required");
  const published = await environment.service.publishCorpusReport({ reportId: "report-3", authority,
    reviewRationale: "Reviewed every case and its evidence." });
  assert.equal(published.status, "Published");
  assert.equal(published.publishedAt, now.toISOString());
  assert.equal(published.review?.rationale, "Reviewed every case and its evidence.");
  assert.equal(published.verdict, "Valid", JSON.stringify(published.verdictReasons));
  await assert.rejects(environment.service.publishCorpusReport({ reportId: "report-3", authority,
    reviewRationale: "Reviewed again." }),
    (error: unknown) => error instanceof CorpusError && error.code === "corpus_report_already_published");
  await assert.rejects(environment.service.getCorpusReport({ reportId: "report-missing" }),
    (error: unknown) => error instanceof CorpusError && error.code === "corpus_report_not_found");
});

test("a Case Adjudication must name the anomaly, a rationale, and a new revision when it changes a case", async () => {
  const environment = harness();
  const caseIds = OCR_CORPUS_REVISION.cases
    .filter((item) => item.requiredForCoverage && !item.goldenReferencePending)
    .map((item) => item.caseId);
  const manifest = manifestFor(caseIds);
  await withCompletedCorpusRun(environment, manifest);
  caseIds.forEach((caseId, index) => environment.digests.set(`artifact-${caseId}`, `${index}`.repeat(64)));
  for (const caseId of caseIds) {
    await environment.service.registerCorpusCase({
      corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
      caseId, inputArtifactId: `artifact-${caseId}`, authority,
    });
  }
  const report = await environment.service.createCorpusReport({
    id: "report-4", clientIdentityId: authority.clientIdentityId,
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
    experimentId: "experiment-1", authority,
  });
  assert.deepEqual(report.unresolvedAnomalyIds, []);
  const base = { reportId: "report-4-anomaly", authority };
  await assert.rejects(environment.service.recordCaseAdjudication({
    ...base, id: "a", anomalyId: "no-such-anomaly", decision: "ConfirmedAsExpected", rationale: "Reviewed.",
  }), (error: unknown) => error instanceof CorpusError && error.code === "corpus_report_not_found");

  const anomaly: CorpusAnomaly = {
    anomalyId: "execution-failed:core-ocr-ar-invoice:platform-default:1",
    severity: "Blocking",
    caseId: coverageCase.caseId,
    caseRevision: coverageCase.caseRevision,
    code: "execution_failed",
    finding: "recorded for the test",
    evidence: ["trial:trial-1"],
  };
  await environment.repository.createCorpusReport({
    ...report,
    id: "report-4-anomaly",
    anomalies: [anomaly],
    unresolvedAnomalyIds: [anomaly.anomalyId],
    verdict: "Invalid",
    verdictReasons: [{ code: "blocking_anomalies", message: "recorded", evidence: [anomaly.anomalyId] }],
    adjudicationIds: [],
  });

  const adjudicationInput = { ...base, anomalyId: anomaly.anomalyId, rationale: "Replaced by a better scan." };
  await assert.rejects(environment.service.recordCaseAdjudication({
    ...adjudicationInput, id: "a", decision: "ConfirmedAsExpected", rationale: "   ",
  }), (error: unknown) => error instanceof CorpusError && error.code === "case_adjudication_rationale_required");
  await assert.rejects(environment.service.recordCaseAdjudication({
    ...adjudicationInput, id: "a", decision: "CaseWithdrawn",
  }), (error: unknown) => error instanceof CorpusError && error.code === "case_adjudication_requires_new_revision");
  await assert.rejects(environment.service.recordCaseAdjudication({
    ...adjudicationInput, id: "a", decision: "CaseWithdrawn", resultingCorpusRevision: report.corpusRevision,
  }), (error: unknown) => error instanceof CorpusError && error.code === "case_adjudication_requires_new_revision");
  await assert.rejects(environment.service.recordCaseAdjudication({
    ...adjudicationInput, id: "a", decision: "ConfirmedAsExpected", resultingCorpusRevision: "ocr-v2",
  }), (error: unknown) => error instanceof CorpusError && error.code === "case_adjudication_unexpected_revision");
  await assert.rejects(environment.service.recordCaseAdjudication({
    ...adjudicationInput, id: "a", decision: "CaseRegressionAdded", resultingCorpusRevision: "ocr-v2",
    supersedesAdjudicationId: "not-on-this-report",
  }), (error: unknown) => error instanceof CorpusError && error.code === "case_adjudication_supersede_unknown");

  const adjudication = await environment.service.recordCaseAdjudication({
    ...adjudicationInput, id: "adjudication-1", decision: "CaseRegressionAdded", resultingCorpusRevision: "ocr-v2",
  });
  assert.equal(adjudication.decision, "CaseRegressionAdded");
  assert.equal(adjudication.resultingCorpusRevision, "ocr-v2");
  assert.equal(adjudication.corpusRevision, report.corpusRevision);
  assert.equal(adjudication.caseId, coverageCase.caseId);
  assert.deepEqual(adjudication.authority, authority);
  assert.deepEqual(await environment.repository.getCaseAdjudications("report-4-anomaly"), [adjudication]);
});

test("a follow-up report projects recorded adjudications without rewriting its source", async () => {
  const environment = harness({ missingSecondObservationCaseId: coverageCase.caseId });
  const caseIds = OCR_CORPUS_REVISION.cases
    .filter((item) => item.requiredForCoverage && !item.goldenReferencePending)
    .map((item) => item.caseId);
  await withCompletedCorpusRun(environment, manifestFor(caseIds));
  caseIds.forEach((caseId, index) => environment.digests.set(`artifact-${caseId}`, `${index}`.repeat(64)));
  for (const caseId of caseIds) {
    await environment.service.registerCorpusCase({ corpusId: OCR_CORPUS_REVISION.corpusId,
      revision: OCR_CORPUS_REVISION.revision, caseId, inputArtifactId: `artifact-${caseId}`, authority });
  }
  const reportInput = { clientIdentityId: authority.clientIdentityId, corpusId: OCR_CORPUS_REVISION.corpusId,
    revision: OCR_CORPUS_REVISION.revision, experimentId: "experiment-1", authority };
  const source = await environment.service.createCorpusReport({ ...reportInput, id: "source-report" });
  assert.equal(source.verdict, "NeedsHumanReview");
  const anomaly = source.anomalies.find((item) => item.code === "missing_document_observation");
  assert.ok(anomaly);
  await environment.service.recordCaseAdjudication({ id: "adjudication-follow-up", reportId: source.id,
    anomalyId: anomaly.anomalyId, decision: "ConfirmedAsExpected",
    rationale: "Reviewed the unavailable observation against the first recorded run.", authority });
  const followUp = await environment.service.createCorpusReport({ ...reportInput,
    id: "follow-up-report", adjudicationSourceReportId: source.id });
  assert.equal(followUp.verdict, "Valid", JSON.stringify(followUp.verdictReasons));
  assert.equal(followUp.adjudicationSourceReportId, source.id);
  assert.deepEqual(followUp.adjudicationIds, ["adjudication-follow-up"]);
  assert.equal((await environment.service.getCorpusReport({ reportId: source.id })).verdict, "NeedsHumanReview");
  await assert.rejects(environment.service.recordCaseAdjudication({ id: "duplicate-decision", reportId: source.id,
    anomalyId: anomaly.anomalyId, decision: "ConfirmedAsExpected", rationale: "Repeated decision.", authority }),
  (error: unknown) => error instanceof CorpusError && error.code === "case_adjudication_supersede_required");
  await environment.service.recordCaseAdjudication({ id: "reversal", reportId: source.id,
    anomalyId: anomaly.anomalyId, decision: "ReRunRequired", rationale: "A second review found the evidence incomplete.",
    supersedesAdjudicationId: "adjudication-follow-up", authority });
  const reversed = await environment.service.createCorpusReport({ ...reportInput,
    id: "reversed-report", adjudicationSourceReportId: source.id });
  assert.equal(reversed.verdict, "NeedsHumanReview");
  assert.deepEqual(reversed.unresolvedAnomalyIds, [anomaly.anomalyId]);
  await assert.rejects(environment.service.createCorpusReport({ ...reportInput, id: "invalid-follow-up",
    adjudicationSourceReportId: "missing-report" }),
  (error: unknown) => error instanceof CorpusError && error.code === "corpus_adjudication_source_mismatch");
});

test("a Trial that pinned the Platform Default revision is evidence even under a Run Override", async () => {
  const environment = harness({ selectionReason: () => "Run Override" });
  const caseIds = OCR_CORPUS_REVISION.cases
    .filter((item) => item.requiredForCoverage && !item.goldenReferencePending)
    .map((item) => item.caseId);
  const manifest = manifestFor(caseIds);
  await withCompletedCorpusRun(environment, manifest);
  caseIds.forEach((caseId, index) => environment.digests.set(`artifact-${caseId}`, `${index}`.repeat(64)));
  for (const caseId of caseIds) {
    await environment.service.registerCorpusCase({
      corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
      caseId, inputArtifactId: `artifact-${caseId}`, authority,
    });
  }
  const report = await environment.service.createCorpusReport({
    id: "report-7", clientIdentityId: authority.clientIdentityId,
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
    experimentId: "experiment-1", authority,
  });
  assert.equal(report.platformDefaultRuns.length, caseIds.length * manifest.repetitionCount);
  assert.equal(report.thresholdCalibration.eligible, true);
});

test("both Baseline and Challenger runs of the same Default revision remain calibration evidence", async () => {
  const environment = harness({ selectionReason: () => "Run Override" });
  const caseIds = OCR_CORPUS_REVISION.cases
    .filter((item) => item.requiredForCoverage && !item.goldenReferencePending)
    .map((item) => item.caseId);
  const manifest = manifestFor(caseIds);
  manifest.variants.push({ ...manifest.variants[0]!, variantId: "same-provider-challenger", role: "Challenger" });
  await withCompletedCorpusRun(environment, manifest);
  const baselineTrials = await environment.repository.getTrials("experiment-1");
  await environment.repository.createTrials(baselineTrials.map(trial => ({
    ...trial, id: `challenger-${trial.id}`, variantId: "same-provider-challenger",
    scheduleSlot: trial.scheduleSlot + baselineTrials.length,
    operationRunId: `challenger-${trial.operationRunId}`,
    executionOutcome: { ...trial.executionOutcome!, operationRunId: `challenger-${trial.operationRunId}` },
  })));
  for (const [index, caseId] of caseIds.entries()) {
    environment.digests.set(`artifact-${caseId}`, `${index}`.repeat(64));
    await environment.service.registerCorpusCase({
      corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
      caseId, inputArtifactId: `artifact-${caseId}`, authority,
    });
  }
  const report = await environment.service.createCorpusReport({
    id: "same-provider-report", clientIdentityId: authority.clientIdentityId,
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
    experimentId: "experiment-1", authority,
  });
  const trials = await environment.repository.getTrials("experiment-1");
  assert.equal(report.platformDefaultRuns.length, baselineTrials.length * 2);
  assert.deepEqual(report.platformDefaultRuns.map(run => run.operationRunId).sort(),
    trials.map(trial => trial.operationRunId).sort());
  assert.deepEqual([...report.thresholdCalibration.eligiblePlatformDefaultRunIds].sort(),
    trials.map(trial => trial.operationRunId).sort());
  assert.deepEqual([...new Set(report.platformDefaultRuns.map(run => run.variantId))].sort(),
    ["platform-default", "same-provider-challenger"]);
});

test("a Trial that pinned a different revision is never Platform Default evidence", async () => {
  const environment = harness({ selectionReason: () => "Run Override", providerRevision: "local-paddleocr-3.7.0-v1" });
  const caseIds = OCR_CORPUS_REVISION.cases
    .filter((item) => item.requiredForCoverage && !item.goldenReferencePending)
    .map((item) => item.caseId);
  const manifest = manifestFor(caseIds);
  await withCompletedCorpusRun(environment, manifest);
  caseIds.forEach((caseId, index) => environment.digests.set(`artifact-${caseId}`, `${index}`.repeat(64)));
  for (const caseId of caseIds) {
    await environment.service.registerCorpusCase({
      corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
      caseId, inputArtifactId: `artifact-${caseId}`, authority,
    });
  }
  const report = await environment.service.createCorpusReport({
    id: "report-8", clientIdentityId: authority.clientIdentityId,
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
    experimentId: "experiment-1", authority,
  });
  assert.deepEqual(report.platformDefaultRuns, []);
  assert.equal(report.verdict, "InsufficientCoverage");
  assert.ok(report.verdictReasons.some((reason) => reason.code === "insufficient_platform_default_runs"));
});

test("a Corpus Report is never derived from an Experiment that never ran", async () => {
  const environment = harness();
  const manifest = manifestFor([coverageCase.caseId]);
  await environment.repository.createExperiment({
    id: "experiment-1", name: manifest.name, status: "Planned", origin: { kind: "Owner" },
    manifest, manifestFingerprint: "fingerprint-1", createdAt: now,
  });
  environment.digests.set(`artifact-${coverageCase.caseId}`, "d".repeat(64));
  await environment.service.registerCorpusCase({
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
    caseId: coverageCase.caseId, inputArtifactId: `artifact-${coverageCase.caseId}`, authority,
  });
  const report = await environment.service.createCorpusReport({
    id: "report-5", clientIdentityId: authority.clientIdentityId,
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
    experimentId: "experiment-1", authority,
  });
  assert.equal(report.verdict, "InsufficientCoverage");
  assert.ok(report.verdictReasons.some((reason) => reason.code === "experiment_not_completed"));
  assert.deepEqual(report.platformDefaultRuns, []);
  assert.equal(report.thresholdCalibration.eligible, false);
});

test("a report cannot be produced from an Experiment the platform has never run", async () => {
  const environment = harness();
  await assert.rejects(environment.service.createCorpusReport({
    id: "report-6", clientIdentityId: authority.clientIdentityId,
    corpusId: OCR_CORPUS_REVISION.corpusId, revision: OCR_CORPUS_REVISION.revision,
    experimentId: "experiment-absent", authority,
  }), (error: unknown) => (error as { code?: string }).code === "experiment_not_found");
});
