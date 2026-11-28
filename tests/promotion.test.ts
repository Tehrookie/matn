import assert from "node:assert/strict";
import test from "node:test";
import { createExperimentService, ExperimentError } from "../src/experiments/service.js";
import { createInMemoryExperimentRepository } from "../src/infrastructure/experiments.js";
import type { ExperimentManifest, ResultSelectionRecord } from "../src/experiments/types.js";
import type { PromotionPolicy } from "../src/experiments/promotion.js";
import type { CorpusReport } from "../src/experiments/corpus.js";

const manifest: ExperimentManifest = {
  schemaVersion: "experiment-manifest-v1", name: "promotion comparison", evaluationTarget: "OcrScannedPdf",
  catalogSnapshotId: "snapshot-1", seed: 1, repetitionCount: 2,
  inputSet: { revision: "ocr-v1", cases: [
    { caseId: "a", name: "A", inputArtifactId: "input-a", slices: { risk: "critical" } },
    { caseId: "b", name: "B", inputArtifactId: "input-b", slices: { risk: "ordinary" } },
  ] },
  variants: [
    { variantId: "baseline", name: "Baseline", capability: "OcrScannedPdf", providerRevisionId: "provider-base", role: "Baseline" },
    { variantId: "challenger", name: "Challenger", capability: "OcrScannedPdf", providerRevisionId: "provider-new", role: "Challenger" },
  ],
  evaluationContract: { contractRevision: "eval-1", evaluationMethod: "automated", eligibilityGates: [], metrics: [
    { metricId: "cer", name: "CER", unit: "ratio", direction: "lower_is_better", aggregationMethod: "mean" },
    { metricId: "durationMilliseconds", name: "Duration", unit: "ms", direction: "lower_is_better", aggregationMethod: "mean" },
  ] },
  selectionPolicy: { policyRevision: "select-1", rankedObjectives: [{ metricId: "cer", direction: "minimize" }], noImplicitOverallScore: true },
  resourceProtocol: { protocolRevision: "resource-1", environment: {}, mode: "warm", concurrencyLimit: 1 },
  budget: {}, reusePolicy: { allowResultCacheReuse: false, exactFingerprintOnly: true },
};

const calibration = {
  corpusRevision: "ocr-v1",
  corpusReportId: "report-1",
  platformDefaultOperationRunIds: ["run-1", "run-3"],
};

const policy: PromotionPolicy = {
  revision: "promotion-policy-1", minimumCoveragePercentage: 100, minimumPairedCases: 2,
  calibration, minimumRepetitions: 2, improvement: { metricId: "cer", minimumRelativeImprovement: 0.2 },
  criticalRegressions: [{ sliceDimension: "risk", sliceValue: "critical", metricId: "cer", maximumRelativeRegression: 0 }],
  resources: [{ metricId: "durationMilliseconds", maximum: 150 }],
};

function corpusReport(overrides: Partial<CorpusReport> = {}): CorpusReport {
  return {
    schemaVersion: "corpus-report-v1", id: "report-1", corpusId: "document-ocr-corpus",
    corpusRevision: "ocr-v1", corpusFingerprint: "a".repeat(64), experimentId: "corpus-experiment",
    experimentManifestFingerprint: "corpus-fingerprint", evaluationTarget: "OcrScannedPdf",
    catalogSnapshotId: "snapshot-1", status: "Published", verdict: "Valid", verdictReasons: [],
    declaredAxes: ["TextAccuracy"], axes: [], criticalRiskCoverage: [], cases: [],
    platformDefaultRuns: [
      { operationRunId: "run-1", variantId: "baseline", caseId: "a", repetitionIndex: 1,
        providerRevision: "local-tesseract-5.5.0-v1", catalogSnapshot: "catalog-revision-1",
        eligible: true, recordedAt: "2026-09-27T00:00:00.000Z" },
      { operationRunId: "run-3", variantId: "baseline", caseId: "b", repetitionIndex: 1,
        providerRevision: "local-tesseract-5.5.0-v1", catalogSnapshot: "catalog-revision-1",
        eligible: true, recordedAt: "2026-09-27T00:00:00.000Z" },
    ],
    anomalies: [], adjudicationIds: [], unresolvedAnomalyIds: [],
    thresholdCalibration: { eligible: true, reason: "calibrated", eligiblePlatformDefaultRunIds: ["run-1", "run-3"], measuredHoldoutCaseIds: [], thresholdEligibleCaseIds: [] },
    evidence: [], authority: { clientIdentityId: "owner-client" },
    createdAt: "2026-09-27T00:00:00.000Z",
    review: { authority: { clientIdentityId: "owner-client" }, rationale: "Reviewed all measured axes and evidence.",
      reviewedAt: "2026-09-27T00:00:00.000Z", corpusFingerprint: "a".repeat(64),
      experimentManifestFingerprint: "corpus-fingerprint", verdict: "Valid" },
    ...overrides,
  };
}

async function fixture(options: {
  challengerCriticalCer?: number;
  missingResource?: boolean;
  ineligibleCritical?: boolean;
  report?: CorpusReport | null | undefined;
} = {}) {
  const {
    challengerCriticalCer = 0.1, missingResource = false, ineligibleCritical = false, report = corpusReport(),
  } = options;
  const repository = createInMemoryExperimentRepository();
  const now = new Date("2026-09-27T00:00:00Z");
  const experimentManifest = ineligibleCritical ? { ...manifest, inputSet: { ...manifest.inputSet,
    cases: manifest.inputSet.cases.map((item) => ({ ...item, slices: { risk: "critical" } })) } } : manifest;
  await repository.createExperiment({ id: "experiment-1", name: "promotion comparison", status: "Completed", origin: { kind: "Owner" }, manifest: experimentManifest,
    manifestFingerprint: "fingerprint-1", createdAt: now, completedAt: now });
  let slot = 0;
  for (const variantId of ["baseline", "challenger"]) {
    for (const caseId of ["a", "b"]) {
      for (let repetitionIndex = 0; repetitionIndex < 2; repetitionIndex++) {
        const cer = variantId === "baseline" ? 0.2 : caseId === "a" ? challengerCriticalCer : 0.05;
        const duration = variantId === "baseline" ? 100 : 120;
        await repository.createTrials([{ id: `trial-${++slot}`, experimentId: "experiment-1", caseId,
          variantId, repetitionIndex, scheduleSlot: slot, status: "Succeeded", createdAt: now,
          operationRunId: `run-${slot}`,
          executionOutcome: { status: "Succeeded", outputArtifacts: [{ port: "documentIr", artifactId: "artifact-1" }],
            ...(!missingResource || caseId !== "b" ? { durationMilliseconds: duration } : {}) },
          evaluationOutcome: { status: "Completed", metrics: { cer, durationMilliseconds: duration }, missingMetrics: [] },
          eligibilityOutcome: { status: ineligibleCritical && variantId === "challenger" && caseId === "a"
            ? "Ineligible" : "Eligible", passedGates: [], failedGates: [] },
        }]);
      }
    }
  }
  const selection: ResultSelectionRecord = { id: "selection-1", experimentId: "experiment-1",
    trialId: ineligibleCritical ? "trial-7" : "trial-5",
    variantId: "challenger", caseId: ineligibleCritical ? "b" : "a", artifactId: "artifact-1", targetPurpose: "review",
    selectedBy: "owner-client", authority: { clientIdentityId: "owner-client" }, reason: "Better OCR", createdAt: now.toISOString() };
  await repository.createResultSelection(selection);
  if (report) await repository.createCorpusReport(report);
  const service = createExperimentService({ repository, executionService: {} as any, clock: () => now, createId: () => "unused" });
  return { service, repository };
}

test("a Promotion Proposal records passing gates against a published pinned Corpus report", async () => {
  const { service } = await fixture();
  const proposal = await service.createPromotionProposal({ id: "proposal-1", selectionId: "selection-1", policy,
    authority: { clientIdentityId: "owner-client", authorizationGrantId: "grant-1" } });
  assert.equal(proposal.eligible, true);
  assert.equal(proposal.providerRevisionId, "provider-new");
  assert.equal(proposal.manifestFingerprint, "fingerprint-1");
  assert.ok(proposal.gates.every((gate) => gate.passed && gate.evidence.length > 0));
  const corpusGate = proposal.gates.find((gate) => gate.gate === "corpus_report");
  assert.equal(corpusGate?.passed, true);
  assert.match(String(corpusGate?.evidence), /report-1/);
  const calibrationGate = proposal.gates.find((gate) => gate.gate === "baseline_calibration");
  assert.equal(calibrationGate?.actual, 2);
  assert.equal(calibrationGate?.passed, true);
  assert.deepEqual(await service.getPromotionProposal({ id: "proposal-1" }), proposal);
});

test("a report that is missing, unpublished, mismatched or not Valid is refused as calibration", async () => {
  const scenarios: Array<{ name: string; report: CorpusReport | null; calibrationOverride?: Partial<typeof calibration> }> = [
    { name: "no calibration is declared", report: corpusReport() },
    { name: "the report does not exist", report: null },
    { name: "the report is not published", report: corpusReport({ status: "Draft" }) },
    { name: "the report has no documented review", report: (() => {
      const report = corpusReport();
      delete report.review;
      return report;
    })() },
    { name: "the policy pins a different revision", report: corpusReport(), calibrationOverride: { corpusRevision: "extract-v1" } },
    { name: "the report measured another Capability", report: corpusReport({ evaluationTarget: "ExtractDigitalPdf" }) },
    { name: "the report verdict is not Valid", report: corpusReport({ verdict: "NeedsHumanReview" }) },
  ];
  for (const [index, scenario] of scenarios.entries()) {
    const { service } = await fixture({ report: scenario.report });
    const declared = scenario.name === "no calibration is declared"
      ? undefined
      : { ...calibration, ...scenario.calibrationOverride };
    const proposal = await service.createPromotionProposal({
      id: `proposal-report-${index}`,
      selectionId: "selection-1",
      policy: { ...policy, calibration: declared },
      authority: { clientIdentityId: "owner-client" },
    });
    assert.equal(proposal.eligible, false, `${scenario.name}: the proposal must not be eligible`);
    assert.equal(proposal.gates.find((gate) => gate.gate === "corpus_report")?.passed, false,
      `${scenario.name}: the report gate must fail`);
    assert.ok((proposal.gates.find((gate) => gate.gate === "corpus_report")?.evidence.length ?? 0) > 0,
      `${scenario.name}: the report gate must explain why`);
  }
});

test("fewer than two verified eligible Platform Default runs on the report fails calibration", async () => {
  const { service } = await fixture();
  const proposal = await service.createPromotionProposal({
    id: "proposal-runs",
    selectionId: "selection-1",
    policy: { ...policy, calibration: { ...calibration, platformDefaultOperationRunIds: ["run-1", "run-9"] } },
    authority: { clientIdentityId: "owner-client" },
  });
  assert.equal(proposal.eligible, false);
  assert.equal(proposal.gates.find((gate) => gate.gate === "corpus_report")?.passed, true);
  const gate = proposal.gates.find((item) => item.gate === "baseline_calibration");
  assert.equal(gate?.actual, 1);
  assert.equal(gate?.required, 2);
  assert.equal(gate?.passed, false);
  assert.match(String(gate?.evidence), /run-9/);
});

test("a comparison pinned to a revision the report does not measure fails calibration", async () => {
  const { service } = await fixture({ report: corpusReport({ corpusRevision: "extract-v1" }) });
  const proposal = await service.createPromotionProposal({ id: "proposal-revision", selectionId: "selection-1",
    policy: { ...policy, calibration: { ...calibration, corpusRevision: "extract-v1" } },
    authority: { clientIdentityId: "owner-client" } });
  assert.equal(proposal.eligible, false);
  assert.match(String(proposal.gates.find((gate) => gate.gate === "corpus_report")?.evidence),
    /ran on 'ocr-v1'/);
});

test("critical regression and missing resource evidence remain visible as failed gates", async () => {
  const { service } = await fixture({ challengerCriticalCer: 0.3, missingResource: true });
  const proposal = await service.createPromotionProposal({ id: "proposal-2", selectionId: "selection-1", policy,
    authority: { clientIdentityId: "owner-client" } });
  assert.equal(proposal.eligible, false);
  assert.equal(proposal.gates.find((gate) => gate.gate.startsWith("critical_regression"))?.passed, false);
  assert.equal(proposal.gates.find((gate) => gate.gate === "resource:durationMilliseconds")?.actual, null);
  assert.equal(proposal.gates.find((gate) => gate.gate === "resource:durationMilliseconds")?.passed, false);
});

test("a critical slice fails when one of its Input Cases lacks a paired eligible comparison", async () => {
  const { service } = await fixture({ ineligibleCritical: true });
  const proposal = await service.createPromotionProposal({ id: "proposal-3", selectionId: "selection-1", policy,
    authority: { clientIdentityId: "owner-client" } });
  const gate = proposal.gates.find((item) => item.gate === "critical_regression:risk:critical:cer");
  assert.equal(gate?.actual, null);
  assert.equal(gate?.passed, false);
});

test("promotion rejects undeclared thresholds and missing Result Selection", async () => {
  const { service } = await fixture();
  await assert.rejects(service.createPromotionProposal({ id: "p", selectionId: "selection-1",
    policy: { ...policy, minimumRepetitions: 1 }, authority: { clientIdentityId: "owner-client" } }),
  (error: unknown) => error instanceof ExperimentError && error.code === "invalid_promotion_policy");
  await assert.rejects(service.createPromotionProposal({ id: "p", selectionId: "selection-1",
    policy: { ...policy, calibration: { ...calibration, platformDefaultOperationRunIds: ["run-1"] } },
    authority: { clientIdentityId: "owner-client" } }),
  (error: unknown) => error instanceof ExperimentError && error.code === "invalid_promotion_policy");
  await assert.rejects(service.createPromotionProposal({ id: "p", selectionId: "missing", policy,
    authority: { clientIdentityId: "owner-client" } }),
  (error: unknown) => error instanceof ExperimentError && error.code === "result_selection_not_found");
});
