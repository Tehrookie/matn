import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";

import { characterErrorRate as computeCer, levenshteinDistance } from "../src/shared/text-distance.js";
import {
  computeWer,
  evaluateExecutionOutcome,
  evaluateMetricsOutcome,
  evaluateEligibilityOutcome,
} from "../src/experiments/evaluator.js";
import {
  computeCoverageReport,
  computeSliceSummaries,
  computeParetoFront,
} from "../src/experiments/aggregation.js";
import {
  createExperimentService,
  ExperimentError,
} from "../src/experiments/service.js";
import {
  computeManifestFingerprint,
  generateBalancedSchedule,
  validateExperimentManifest,
  ExperimentValidationError,
} from "../src/experiments/manifest.js";
import { createInMemoryExperimentRepository } from "../src/infrastructure/experiments.js";
import { createApiServer } from "../src/api/server.js";
import type { PlatformInterface } from "../src/control-plane/platform-interface.js";
import type {
  ExperimentManifest,
  ExperimentTrialView,
  InputCase,
  ExperimentVariant,
  MetricDefinition,
  EligibilityGate,
  ExecutionOutcome,
  EvaluationOutcome,
} from "../src/experiments/types.js";
import type { createExecutionService, OperationRunView, CommandReceipt } from "../src/execution/service.js";
import { createUuidV7 } from "../src/shared/identity.js";

function platform(overrides: Partial<PlatformInterface>): PlatformInterface {
  const unused = async (): Promise<never> => { throw new Error("unexpected Platform Interface action"); };
  return {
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
    startOperationRun: unused,
    getOperationRun: unused,
    getOperationRunDiagnostics: unused,
    getOperationRunEvents: unused,
    requestOperationCancellation: unused,
    getProviderCatalog: unused,
    setOwnerDefault: unused,
    attemptPdfRecovery: unused,
    getRecoveryAttempts: unused,
    getRecoveryAttempt: unused,
    getPartialRecoveryReport: unused,
    publishWorkflowDefinition: unused,
    getWorkflowDefinition: unused,
    startWorkflowRun: unused,
    getWorkflowRun: unused,
    cancelWorkflowRun: unused,
    holdWorkflowRun: unused,
    resumeWorkflowRun: unused,
    rerunWorkflowStep: unused,
    restoreWorkflowStepResult: unused,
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
    ...overrides,
  };
}

const sampleInputCases: InputCase[] = [
  {
    caseId: "case-invoice-clean",
    name: "Clean invoice 001",
    inputArtifactId: "art-input-001",
    slices: { documentType: "invoice", quality: "clean" },
    groundTruth: {
      text: "Invoice 12345 Total: $500.00",
    },
  },
  {
    caseId: "case-receipt-noisy",
    name: "Noisy receipt 002",
    inputArtifactId: "art-input-002",
    slices: { documentType: "receipt", quality: "noisy" },
    groundTruth: {
      text: "Store 99 Milk Bread Coffee Total: $15.50",
    },
  },
];

const sampleVariants: ExperimentVariant[] = [
  {
    variantId: "variant-tesseract",
    name: "Tesseract Baseline",
    capability: "OcrScannedPdf",
    providerRevisionId: "prov-tesseract-v1",
    settings: {},
    role: "Baseline",
  },
  {
    variantId: "variant-paddle",
    name: "PaddleOCR Challenger",
    capability: "OcrScannedPdf",
    providerRevisionId: "prov-paddle-v2",
    settings: {},
    role: "Challenger",
  },
];

const sampleMetrics: MetricDefinition[] = [
  {
    metricId: "cer",
    name: "Character Error Rate",
    direction: "lower_is_better",
    unit: "ratio",
    aggregationMethod: "mean",
  },
  {
    metricId: "durationMilliseconds",
    name: "Execution Duration",
    direction: "lower_is_better",
    unit: "ms",
    aggregationMethod: "median",
  },
];

const sampleGates: EligibilityGate[] = [
  {
    gateId: "gate-execution-ok",
    name: "Execution Succeeded",
    predicate: "execution_succeeded",
  },
  {
    gateId: "gate-cer-max",
    name: "Maximum CER threshold",
    predicate: "metric_max",
    metricId: "cer",
    threshold: 0.25,
  },
];

const sampleManifest: ExperimentManifest = {
  schemaVersion: "experiment-manifest-v1",
  name: "ocr-local-comparison-2026",
  description: "Local OCR experiment comparing Tesseract against PaddleOCR",
  evaluationTarget: "OcrScannedPdf",
  catalogSnapshotId: "11111111-1111-4111-8111-111111111111",
  seed: 42,
  repetitionCount: 2,
  inputSet: {
    revision: "input-rev-1",
    cases: sampleInputCases,
  },
  variants: sampleVariants,
  evaluationContract: {
    contractRevision: "eval-rev-1",
    evaluationMethod: "automated",
    eligibilityGates: sampleGates,
    metrics: sampleMetrics,
  },
  selectionPolicy: {
    policyRevision: "policy-rev-1",
    noImplicitOverallScore: true,
    rankedObjectives: [
      { metricId: "cer", direction: "minimize" },
      { metricId: "durationMilliseconds", direction: "minimize" },
    ],
  },
  resourceProtocol: {
    protocolRevision: "proto-rev-1",
    concurrencyLimit: 1,
    mode: "warm",
    environment: {},
  },
  budget: {
    maxWallMilliseconds: 60000,
  },
  reusePolicy: {
    allowResultCacheReuse: false,
    exactFingerprintOnly: true,
  },
};

test("Levenshtein distance, CER, and WER computations", () => {
  assert.equal(levenshteinDistance("kitten", "sitting"), 3);
  assert.equal(levenshteinDistance("hello", "hello"), 0);
  assert.equal(levenshteinDistance("", "abc"), 3);

  // CER
  const cer = computeCer("Invoice 123", "Invoice 128");
  assert.equal(cer, Number((1 / 11).toFixed(4)));

  // WER
  const wer = computeWer("the quick brown fox", "the fast brown fox");
  assert.equal(wer, 0.25);

  // Identical
  assert.equal(computeCer("exact match", "exact match"), 0);
  assert.equal(computeWer("exact match", "exact match"), 0);

  // Empty ground truth
  assert.equal(computeCer("", "something"), 1);
  assert.equal(computeWer("", "something"), 1);
  assert.equal(computeCer("", ""), 0);
  assert.equal(computeWer("", ""), 0);
});

test("validateExperimentManifest validates valid manifest and calculates canonical fingerprint", () => {
  const validated = validateExperimentManifest(sampleManifest);
  assert.equal(validated.name, "ocr-local-comparison-2026");
  assert.equal(validated.variants.length, 2);
  assert.equal(validated.inputSet.cases.length, 2);
  assert.equal(validated.resourceProtocol.concurrencyLimit, 1);

  const fp1 = computeManifestFingerprint(sampleManifest);
  // Reorder keys
  const reordered: ExperimentManifest = {
    resourceProtocol: {
      concurrencyLimit: 1,
      mode: "warm",
      environment: {},
      protocolRevision: "proto-rev-1",
    },
    variants: [...sampleManifest.variants],
    repetitionCount: 2,
    seed: 42,
    selectionPolicy: {
      rankedObjectives: [
        { metricId: "cer", direction: "minimize" },
        { metricId: "durationMilliseconds", direction: "minimize" },
      ],
      noImplicitOverallScore: true,
      policyRevision: "policy-rev-1",
    },
    schemaVersion: "experiment-manifest-v1",
    name: "ocr-local-comparison-2026",
    description: "Local OCR experiment comparing Tesseract against PaddleOCR",
    evaluationTarget: "OcrScannedPdf",
    catalogSnapshotId: "11111111-1111-4111-8111-111111111111",
    budget: { maxWallMilliseconds: 60000 },
    reusePolicy: { exactFingerprintOnly: true, allowResultCacheReuse: false },
    evaluationContract: sampleManifest.evaluationContract,
    inputSet: { ...sampleManifest.inputSet },
  };
  const fp2 = computeManifestFingerprint(reordered);
  assert.equal(fp1, fp2, "Fingerprint must be invariant to key order");
  assert.match(fp1, /^[0-9a-f]{64}$/);
});

test("validateExperimentManifest rejects invalid manifests", () => {
  // Missing name
  assert.throws(
    () => validateExperimentManifest({ ...sampleManifest, name: "" }),
    ExperimentValidationError,
  );

  // ConcurrencyLimit != 1
  assert.throws(
    () => validateExperimentManifest({
      ...sampleManifest,
      resourceProtocol: { ...sampleManifest.resourceProtocol, concurrencyLimit: 2 },
    }),
    ExperimentValidationError,
  );

  // noImplicitOverallScore must be true
  assert.throws(
    () => validateExperimentManifest({
      ...sampleManifest,
      selectionPolicy: { ...sampleManifest.selectionPolicy, noImplicitOverallScore: false as any },
    }),
    ExperimentValidationError,
  );

  // RepetitionCount < 1
  assert.throws(
    () => validateExperimentManifest({ ...sampleManifest, repetitionCount: 0 }),
    ExperimentValidationError,
  );

  // Duplicate variant ID
  assert.throws(
    () => validateExperimentManifest({
      ...sampleManifest,
      variants: [sampleVariants[0]!, sampleVariants[0]!],
    }),
    ExperimentValidationError,
  );

  // Duplicate input case ID
  assert.throws(
    () => validateExperimentManifest({
      ...sampleManifest,
      inputSet: {
        ...sampleManifest.inputSet,
        cases: [sampleInputCases[0]!, sampleInputCases[0]!],
      },
    }),
    ExperimentValidationError,
  );
});

test("generateBalancedSchedule creates balanced order across variants without bias", () => {
  const schedule1 = generateBalancedSchedule(sampleInputCases, sampleVariants, 2, 42);
  // 2 cases * 2 variants * 2 repetitions = 8 total trials
  assert.equal(schedule1.length, 8);

  // Verify all cells exist
  for (const c of sampleInputCases) {
    for (const v of sampleVariants) {
      for (let r = 1; r <= 2; r++) {
        const found = schedule1.find(
          (s) => s.caseId === c.caseId && s.variantId === v.variantId && s.repetitionIndex === r,
        );
        assert.ok(found, `Missing cell case=${c.caseId} var=${v.variantId} rep=${r}`);
      }
    }
  }

  // Reproducibility with same seed
  const schedule2 = generateBalancedSchedule(sampleInputCases, sampleVariants, 2, 42);
  assert.deepEqual(schedule1, schedule2);

  // Different seed produces different order
  const schedule3 = generateBalancedSchedule(sampleInputCases, sampleVariants, 2, 9999);
  assert.notDeepEqual(schedule1, schedule3);
  const positions = new Map<string, number[]>();
  for (const slot of schedule1) {
    const position = slot.scheduleSlot % sampleVariants.length;
    const key = slot.variantId;
    const counts = positions.get(key) ?? [0, 0];
    counts[position]!++;
    positions.set(key, counts);
  }
  for (const counts of positions.values()) assert.deepEqual(counts, [2, 2]);
});

test("a failed execution is never eligible without explicit gates", () => {
  const result = evaluateEligibilityOutcome(
    { status: "Failed", errorCode: "ocr_failed" },
    { status: "Failed", metrics: {}, missingMetrics: [] },
    [],
  );
  assert.equal(result.status, "Disqualified");
  assert.equal(result.failedGates[0]?.gateId, "execution_succeeded");
});

test("only one local experiment can claim the runner", async () => {
  const repository = createInMemoryExperimentRepository();
  const manifest = validateExperimentManifest(sampleManifest);
  for (const id of ["experiment-1", "experiment-2"]) {
    await repository.createExperiment({ id, name: id, status: "Planned", origin: { kind: "Owner" }, manifest,
      manifestFingerprint: manifest.manifestFingerprint!, createdAt: new Date() });
  }
  const claims = await Promise.all([
    repository.claimExperiment("experiment-1", new Date()),
    repository.claimExperiment("experiment-1", new Date()),
    repository.claimExperiment("experiment-2", new Date()),
  ]);
  assert.deepEqual(claims, [true, false, false]);
});

test("interrupted experiment retains its durable schedule for coordinator reconciliation", async () => {
  const repository = createInMemoryExperimentRepository();
  const service = createExperimentService({ repository, executionService: {} as any,
    clock: () => new Date(), createId: createUuidV7 });
  const created = await service.create({ clientIdentityId: "owner-1", manifest: sampleManifest });
  assert.equal(await repository.claimExperiment(created.id, new Date()), true);
  assert.equal(await service.recoverInterrupted(), 1);
  const recovered = await service.get({ experimentId: created.id });
  assert.equal(recovered.status, "Running");
  assert(recovered.trials.every((trial) => trial.status === "Pending"));
  assert.deepEqual(recovered.trials.map((trial) => trial.id), created.trials.map((trial) => trial.id));
  assert.deepEqual((await repository.getDrivableExperiments()).map((record) => record.id), [created.id]);
});

test("experiment creation rejects a catalog snapshot different from the pinned manifest", async () => {
  const repository = createInMemoryExperimentRepository();
  repository.hasPinnedCatalogSnapshot = async () => false;
  const service = createExperimentService({
    repository, executionService: {} as any,
    clock: () => new Date(), createId: createUuidV7,
  });
  await assert.rejects(
    () => service.create({ clientIdentityId: "owner-1", manifest: sampleManifest }),
    ExperimentValidationError,
  );
});

test("coverage keeps missing metrics visible by variant, case, and slice", () => {
  const trials: ExperimentTrialView[] = [{
    id: "trial-1", experimentId: "experiment-1", caseId: "case-invoice-clean",
    variantId: "variant-tesseract", repetitionIndex: 1, scheduleSlot: 0,
    operationRunId: "run-1", status: "Succeeded",
    executionOutcome: { status: "Succeeded" },
    evaluationOutcome: { status: "Missing", metrics: { cer: null, durationMilliseconds: 100 }, missingMetrics: ["cer"] },
    createdAt: new Date().toISOString(),
  }];
  const coverage = computeCoverageReport(sampleManifest, trials);
  assert.equal(coverage.byVariant["variant-tesseract"]?.missingMetrics.cer, 4);
  assert.equal(coverage.byVariant["variant-tesseract"]?.missingMetrics.durationMilliseconds, 3);
  assert.equal(coverage.byCase["case-invoice-clean"]?.missingMetrics.cer, 4);
  assert.equal(coverage.bySlice.documentType?.invoice?.missingMetrics.cer, 4);
});

test("Execution, Evaluation, and Eligibility outcomes separate correctly with missing value handling", () => {
  const exec1 = evaluateExecutionOutcome({
    operationRun: {
      id: "run-1",
      status: "Succeeded",
      attemptCount: 2,
      result: { documentIrArtifactId: "art-good" },
      actualResourceUsage: { wallMilliseconds: 1000, cpuMilliseconds: 800, peakMemoryBytes: 102400, temporaryStorageBytes: 0 },
    } as any,
    durationMilliseconds: 1000,
  });
  assert.equal(exec1.status, "Succeeded");
  assert.equal(exec1.attemptCount, 2);
  assert.equal(exec1.durationMilliseconds, 1000);
  assert.equal(exec1.outputArtifacts?.length, 1);

  const eval1 = evaluateMetricsOutcome(
    exec1,
    sampleInputCases[0]!,
    sampleManifest.evaluationContract,
    "Invoice 12345 Total: $500.00",
  );
  assert.equal(eval1.status, "Completed");
  assert.equal(eval1.metrics["cer"], 0);

  const elig1 = evaluateEligibilityOutcome(
    exec1,
    eval1,
    sampleManifest.evaluationContract.eligibilityGates,
  );
  assert.equal(elig1.status, "Eligible");
  assert.equal(elig1.passedGates.length, 2);

  // 2. Failed run -> Execution marked Failed, Evaluation metrics null, Eligibility marked Disqualified
  const exec2 = evaluateExecutionOutcome({
    operationRun: {
      id: "run-2",
      status: "Failed",
      error: {
        code: "ocr_failed",
        message: "Process segfaulted",
        retryable: false,
      },
    } as any,
    durationMilliseconds: 3000,
  });
  assert.equal(exec2.status, "Failed");
  assert.equal(exec2.errorCode, "ocr_failed");

  const eval2 = evaluateMetricsOutcome(
    exec2,
    sampleInputCases[0]!,
    sampleManifest.evaluationContract,
  );
  assert.equal(eval2.status, "Failed");
  assert.equal(eval2.metrics["cer"], null);
  assert.ok(eval2.missingMetrics.includes("cer"));

  const elig2 = evaluateEligibilityOutcome(
    exec2,
    eval2,
    sampleManifest.evaluationContract.eligibilityGates,
  );
  assert.equal(elig2.status, "Disqualified");
  assert.ok(elig2.failedGates.length > 0);
});

test("Slice aggregation and Pareto front with no implicit overall score", () => {
  const trials: ExperimentTrialView[] = [
    // Case 1, Variant Tesseract, Rep 1 & 2
    {
      id: "trial-1",
      experimentId: "exp-1",
      caseId: "case-invoice-clean",
      variantId: "variant-tesseract",
      repetitionIndex: 1,
      scheduleSlot: 1,
      status: "Succeeded",
      executionOutcome: { status: "Succeeded", durationMilliseconds: 100 },
      evaluationOutcome: { status: "Completed", metrics: { cer: 0.05, durationMilliseconds: 100 }, missingMetrics: [] },
      eligibilityOutcome: { status: "Eligible", passedGates: ["gate-execution-ok"], failedGates: [] },
      createdAt: "2026-09-25T00:00:00Z",
    },
    {
      id: "trial-2",
      experimentId: "exp-1",
      caseId: "case-invoice-clean",
      variantId: "variant-tesseract",
      repetitionIndex: 2,
      scheduleSlot: 2,
      status: "Succeeded",
      executionOutcome: { status: "Succeeded", durationMilliseconds: 120 },
      evaluationOutcome: { status: "Completed", metrics: { cer: 0.05, durationMilliseconds: 120 }, missingMetrics: [] },
      eligibilityOutcome: { status: "Eligible", passedGates: ["gate-execution-ok"], failedGates: [] },
      createdAt: "2026-09-25T00:00:00Z",
    },
    // Case 2, Variant Tesseract, Rep 1 & 2
    {
      id: "trial-3",
      experimentId: "exp-1",
      caseId: "case-receipt-noisy",
      variantId: "variant-tesseract",
      repetitionIndex: 1,
      scheduleSlot: 3,
      status: "Succeeded",
      executionOutcome: { status: "Succeeded", durationMilliseconds: 200 },
      evaluationOutcome: { status: "Completed", metrics: { cer: 0.20, durationMilliseconds: 200 }, missingMetrics: [] },
      eligibilityOutcome: { status: "Eligible", passedGates: ["gate-execution-ok"], failedGates: [] },
      createdAt: "2026-09-25T00:00:00Z",
    },
    {
      id: "trial-4",
      experimentId: "exp-1",
      caseId: "case-receipt-noisy",
      variantId: "variant-tesseract",
      repetitionIndex: 2,
      scheduleSlot: 4,
      status: "Succeeded",
      executionOutcome: { status: "Succeeded", durationMilliseconds: 180 },
      evaluationOutcome: { status: "Completed", metrics: { cer: 0.20, durationMilliseconds: 180 }, missingMetrics: [] },
      eligibilityOutcome: { status: "Eligible", passedGates: ["gate-execution-ok"], failedGates: [] },
      createdAt: "2026-09-25T00:00:00Z",
    },
    // Case 1, Variant Paddle, Rep 1 & 2
    {
      id: "trial-5",
      experimentId: "exp-1",
      caseId: "case-invoice-clean",
      variantId: "variant-paddle",
      repetitionIndex: 1,
      scheduleSlot: 5,
      status: "Succeeded",
      executionOutcome: { status: "Succeeded", durationMilliseconds: 50 },
      evaluationOutcome: { status: "Completed", metrics: { cer: 0.01, durationMilliseconds: 50 }, missingMetrics: [] },
      eligibilityOutcome: { status: "Eligible", passedGates: ["gate-execution-ok"], failedGates: [] },
      createdAt: "2026-09-25T00:00:00Z",
    },
    {
      id: "trial-6",
      experimentId: "exp-1",
      caseId: "case-invoice-clean",
      variantId: "variant-paddle",
      repetitionIndex: 2,
      scheduleSlot: 6,
      status: "Succeeded",
      executionOutcome: { status: "Succeeded", durationMilliseconds: 50 },
      evaluationOutcome: { status: "Completed", metrics: { cer: 0.01, durationMilliseconds: 50 }, missingMetrics: [] },
      eligibilityOutcome: { status: "Eligible", passedGates: ["gate-execution-ok"], failedGates: [] },
      createdAt: "2026-09-25T00:00:00Z",
    },
    // Case 2, Variant Paddle, Rep 1 & 2
    {
      id: "trial-7",
      experimentId: "exp-1",
      caseId: "case-receipt-noisy",
      variantId: "variant-paddle",
      repetitionIndex: 1,
      scheduleSlot: 7,
      status: "Succeeded",
      executionOutcome: { status: "Succeeded", durationMilliseconds: 80 },
      evaluationOutcome: { status: "Completed", metrics: { cer: 0.05, durationMilliseconds: 80 }, missingMetrics: [] },
      eligibilityOutcome: { status: "Eligible", passedGates: ["gate-execution-ok"], failedGates: [] },
      createdAt: "2026-09-25T00:00:00Z",
    },
    {
      id: "trial-8",
      experimentId: "exp-1",
      caseId: "case-receipt-noisy",
      variantId: "variant-paddle",
      repetitionIndex: 2,
      scheduleSlot: 8,
      status: "Succeeded",
      executionOutcome: { status: "Succeeded", durationMilliseconds: 80 },
      evaluationOutcome: { status: "Completed", metrics: { cer: 0.05, durationMilliseconds: 80 }, missingMetrics: [] },
      eligibilityOutcome: { status: "Eligible", passedGates: ["gate-execution-ok"], failedGates: [] },
      createdAt: "2026-09-25T00:00:00Z",
    },
  ];

  const coverage = computeCoverageReport(sampleManifest, trials);
  assert.equal(coverage.totalPlannedTrials, 8);
  assert.equal(coverage.executedTrials, 8);
  assert.equal(coverage.succeededTrials, 8);
  assert.equal(coverage.failedTrials, 0);
  assert.equal(coverage.byVariant["variant-tesseract"]?.succeeded, 4);
  assert.equal(coverage.byVariant["variant-paddle"]?.succeeded, 4);

  const summaries = computeSliceSummaries(sampleManifest, trials);
  assert.ok(summaries.length > 0);

  // Overall slice
  const overallTesseract = summaries.find(
    (s) => s.sliceDimension === "all" && s.variantId === "variant-tesseract",
  );
  assert.ok(overallTesseract);
  // Case 1 mean cer = 0.05, Case 2 mean cer = 0.20 -> slice mean cer = (0.05 + 0.20) / 2 = 0.125
  assert.equal(overallTesseract.metrics["cer"]?.mean, 0.125);

  const overallPaddle = summaries.find(
    (s) => s.sliceDimension === "all" && s.variantId === "variant-paddle",
  );
  assert.ok(overallPaddle);
  // Case 1 mean cer = 0.01, Case 2 mean cer = 0.05 -> slice mean cer = (0.01 + 0.05) / 2 = 0.03
  assert.equal(overallPaddle.metrics["cer"]?.mean, 0.03);

  // Pareto front: Paddle strictly dominates Tesseract on both CER and Duration
  const pareto = computeParetoFront(
    summaries,
    sampleManifest.selectionPolicy.rankedObjectives ?? [],
  );
  assert.equal(pareto.length, 2);
  const paddleItem = pareto.find((p) => p.variantId === "variant-paddle");
  const tesseractItem = pareto.find((p) => p.variantId === "variant-tesseract");
  assert.equal(paddleItem?.dominated, false);
  assert.equal(tesseractItem?.dominated, true);
});

test("ExperimentService lifecycle: create, start, sequential execution, and result selection", async () => {
  const repository = createInMemoryExperimentRepository();

  let executedCount = 0;
  const extractedArtifactIds: string[] = [];
  const executionService: any = {
    start: async (input: any) => {
      executedCount++;
      return {
        id: input.operationRunId,
        commandId: input.commandId,
        operationType: "OpticalCharacterRecognition",
        status: "Succeeded",
        currentAttempt: 1,
        maxAttempts: 3,
        attemptCount: 1,
        causality: input.causality,
        inputArtifacts: [],
        outputArtifacts: [{ role: "extracted_text", artifactId: "art-output-1" }],
        result: { schemaVersion: "document-ir-v1", elements: [] },
        outputManifest: { outputs: { documentIr: ["art-output-1"] } },
        actualResourceUsage: { wallMilliseconds: 50, cpuMilliseconds: 40, peakMemoryBytes: 50000 },
        timing: {
          queuedAt: new Date().toISOString(),
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        },
        auditTrail: [],
        commandReceipt: {
          commandId: input.commandId,
          commandType: "StartOperationRun",
          acceptedAt: new Date().toISOString(),
          status: "Accepted",
        },
      } as any;
    },
    get: async (input: any) => {
      return {
        id: input.operationRunId,
        commandId: "cmd-1",
        operationType: "OpticalCharacterRecognition",
        status: "Succeeded",
        currentAttempt: 1,
        maxAttempts: 3,
        attemptCount: 1,
        causality: { correlationId: "c1", causationId: "c2" },
        inputArtifacts: [],
        outputArtifacts: [{ role: "extracted_text", artifactId: "art-output-1" }],
        result: { schemaVersion: "document-ir-v1", elements: [] },
        outputManifest: { outputs: { documentIr: ["art-output-1"] } },
        actualResourceUsage: { wallMilliseconds: 50, cpuMilliseconds: 40, peakMemoryBytes: 50000 },
        timing: {
          queuedAt: new Date().toISOString(),
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        },
        auditTrail: [],
      } as any;
    },
  };

  const service = createExperimentService({
    repository,
    executionService: executionService as any,
    clock: () => new Date(),
    createId: () => createUuidV7(),
    extractTextFromArtifact: async (artifactId) => {
      extractedArtifactIds.push(artifactId);
      return "Invoice 12345 Total: $500.00";
    },
  });

  // 1. Create experiment
  const expView = await service.create({
    clientIdentityId: "owner-1",
    manifest: sampleManifest,
  });
  assert.equal(expView.manifest.name, "ocr-local-comparison-2026");
  assert.equal(expView.status, "Planned");
  assert.equal(expView.trials.length, 8); // 2 cases * 2 variants * 2 reps

  // 2. Start experiment
  const startedView = await service.start({
    clientIdentityId: "owner-1",
    experimentId: expView.id,
  });
  assert.equal(startedView.status, "Completed");
  assert.equal(executedCount, 8, "Must execute all 8 trials sequentially");
  assert.deepEqual(extractedArtifactIds, Array(8).fill("art-output-1"));
  assert.equal(startedView.coverage.succeededTrials, 8);
  assert(startedView.trials.every((trial) => trial.evaluationOutcome?.status === "Completed"));
  assert.ok(startedView.paretoFront.length > 0);

  // 3. A lost completion response replays the same result without executing again.
  const replay = await service.start({ clientIdentityId: "owner-1", experimentId: expView.id });
  assert.deepEqual(replay.trials, startedView.trials);
  assert.equal(executedCount, 8);

  // 4. Record Result Selection with required reason
  await assert.rejects(
    () => service.createResultSelection({
      clientIdentityId: "owner-1",
      authority: { clientIdentityId: "owner-1" },
      experimentId: expView.id,
      variantId: "variant-paddle",
      artifactId: "art-output-1",
      targetPurpose: "production_default_ocr",
      reason: "", // Empty reason must be rejected!
    }),
    (err: any) => err instanceof ExperimentError && err.code === "result_selection_reason_required",
  );
  await assert.rejects(
    () => service.createResultSelection({
      clientIdentityId: "owner-1", authority: { clientIdentityId: "owner-1" }, experimentId: expView.id,
      variantId: "variant-paddle", artifactId: "art-input-001",
      targetPurpose: "review", reason: "Input file is not a result",
    }),
    (error: any) => error instanceof ExperimentError && error.code === "invalid_artifact",
  );

  const selection = await service.createResultSelection({
    clientIdentityId: "owner-1",
    authority: { clientIdentityId: "owner-1" },
    experimentId: expView.id,
    variantId: "variant-paddle",
    artifactId: "art-output-1",
    targetPurpose: "production_default_ocr",
    reason: "PaddleOCR showed 0% CER on clean invoices and superior latency without degrading noisy documents",
  });

  assert.equal(selection.variantId, "variant-paddle");
  assert.match(selection.reason, /PaddleOCR showed 0%/);

  const selections = await service.getResultSelections({
    experimentId: expView.id,
  });
  assert.equal(selections.length, 1);
  assert.equal(selections[0]!.id, selection.id);
  assert.ok(selection.authority, "authority must be populated from server context");
  assert.equal(selection.authority.clientIdentityId, "owner-1");
});

test("Result Selection: rejects ineligible trials", async () => {
  const repository = createInMemoryExperimentRepository();

  const executionService: any = {
    start: async (input: any) => {
      return {
        id: input.operationRunId,
        commandId: input.commandId,
        operationType: "OpticalCharacterRecognition",
        status: "Succeeded",
        currentAttempt: 1,
        maxAttempts: 3,
        attemptCount: 1,
        causality: input.causality,
        inputArtifacts: [],
        outputArtifacts: [{ role: "extracted_text", artifactId: "art-output-ineligible" }],
        result: { schemaVersion: "document-ir-v1", elements: [] },
        outputManifest: { outputs: { documentIr: ["art-output-ineligible"] } },
        actualResourceUsage: { wallMilliseconds: 200, cpuMilliseconds: 180, peakMemoryBytes: 200000 },
        timing: {
          queuedAt: new Date().toISOString(),
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        },
        auditTrail: [],
        commandReceipt: {
          commandId: input.commandId,
          commandType: "StartOperationRun",
          acceptedAt: new Date().toISOString(),
          status: "Accepted",
        },
      } as any;
    },
    get: async (input: any) => {
      return {
        id: input.operationRunId,
        commandId: "cmd-1",
        operationType: "OpticalCharacterRecognition",
        status: "Succeeded",
        currentAttempt: 1,
        maxAttempts: 3,
        attemptCount: 1,
        causality: { correlationId: "c1", causationId: "c2" },
        inputArtifacts: [],
        outputArtifacts: [{ role: "extracted_text", artifactId: "art-output-ineligible" }],
        result: { schemaVersion: "document-ir-v1", elements: [] },
        outputManifest: { outputs: { documentIr: ["art-output-ineligible"] } },
        actualResourceUsage: { wallMilliseconds: 200, cpuMilliseconds: 180, peakMemoryBytes: 200000 },
        timing: {
          queuedAt: new Date().toISOString(),
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        },
        auditTrail: [],
      } as any;
    },
  };

  // Manifest with a strict metric_max gate on CER: max 0.01
  const manifest: ExperimentManifest = {
    schemaVersion: "experiment-manifest-v1",
    name: "Ineligibility test",
    evaluationTarget: "OcrScannedPdf",
    catalogSnapshotId: "11111111-1111-4111-8111-111111111111",
    seed: 99,
    inputSet: {
      revision: "input-rev-ineligible",
      cases: [{
        caseId: "case-1",
        name: "Case 1",
        inputArtifactId: "art-input-001",
        slices: { type: "invoice" },
        groundTruth: { text: "Invoice 12345" },
      }],
    },
    variants: [
      { variantId: "variant-bad", name: "Bad OCR", capability: "OcrScannedPdf", role: "Challenger", providerRevisionId: "prv-bad-1" },
    ],
    repetitionCount: 1,
    evaluationContract: {
      contractRevision: "eval-rev-ineligible",
      evaluationMethod: "automated",
      eligibilityGates: [
        { gateId: "cer-threshold", name: "Max CER 1%", predicate: "metric_max", metricId: "cer", threshold: 0.01 },
      ],
      metrics: [
        { metricId: "cer", name: "CER", unit: "ratio", direction: "lower_is_better", aggregationMethod: "mean" },
      ],
    },
    selectionPolicy: {
      policyRevision: "policy-rev-ineligible",
      noImplicitOverallScore: true,
      rankedObjectives: [{ metricId: "cer", direction: "minimize" }],
    },
    resourceProtocol: {
      protocolRevision: "proto-rev-ineligible",
      concurrencyLimit: 1,
      mode: "warm",
      environment: {},
    },
    budget: { maxWallMilliseconds: 30000 },
    reusePolicy: { allowResultCacheReuse: false, exactFingerprintOnly: true },
  };

  const service = createExperimentService({
    repository,
    executionService: executionService as any,
    clock: () => new Date(),
    createId: () => createUuidV7(),
    extractTextFromArtifact: async () => "Totally wrong output that gives high CER",
  });

  const expView = await service.create({
    clientIdentityId: "owner-1",
    manifest,
  });

  await service.start({ clientIdentityId: "owner-1", experimentId: expView.id });
  const startedView = await service.get({ experimentId: expView.id });

  // Trial should be succeeded but ineligible due to CER threshold
  const trial = startedView.trials[0]!;
  assert.equal(trial.status, "Succeeded");
  assert.ok(trial.eligibilityOutcome, "eligibility must be computed");
  assert.notEqual(trial.eligibilityOutcome!.status, "Eligible", "trial should be ineligible due to CER");

  // Attempting to select this ineligible trial must fail
  await assert.rejects(
    () => service.createResultSelection({
      clientIdentityId: "owner-1",
      authority: { clientIdentityId: "owner-1" },
      experimentId: expView.id,
      variantId: "variant-bad",
      artifactId: "art-output-ineligible",
      targetPurpose: "default_ocr",
      reason: "Trying to select ineligible trial",
    }),
    (error: any) => error instanceof ExperimentError && error.code === "trial_not_eligible",
  );
});

test("Experiment cancellation: marks remaining pending trials cancelled", async () => {
  const repository = createInMemoryExperimentRepository();

  let count = 0;
  let serviceRef: any;
  const executionService: any = {
    start: async (input: any) => {
      count++;
      if (count === 2) {
        // Cancel while running
        await serviceRef.cancel({
          clientIdentityId: "owner-1",
          experimentId: expView.id,
          reason: "User cancelled during run",
        });
      }
      return {
        id: input.operationRunId,
        commandId: input.commandId,
        operationType: "OpticalCharacterRecognition",
        status: "Succeeded",
        currentAttempt: 1,
        maxAttempts: 3,
        attemptCount: 1,
        causality: input.causality,
        inputArtifacts: [],
        outputArtifacts: [{ role: "extracted_text", artifactId: "art-output-1" }],
        result: { markdownArtifactId: "art-output-1" },
        actualResourceUsage: { wallMilliseconds: 50, cpuMilliseconds: 40, peakMemoryBytes: 50000 },
        timing: {
          queuedAt: new Date().toISOString(),
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        },
        auditTrail: [],
        commandReceipt: {
          commandId: input.commandId,
          commandType: "StartOperationRun",
          acceptedAt: new Date().toISOString(),
          status: "Accepted",
        },
      } as any;
    },
    get: async (input: any) => {
      return {
        id: input.operationRunId,
        commandId: "cmd-1",
        operationType: "OpticalCharacterRecognition",
        status: "Succeeded",
        currentAttempt: 1,
        maxAttempts: 3,
        attemptCount: 1,
        causality: { correlationId: "c1", causationId: "c2" },
        inputArtifacts: [],
        outputArtifacts: [{ role: "extracted_text", artifactId: "art-output-1" }],
        result: { markdownArtifactId: "art-output-1" },
        actualResourceUsage: { wallMilliseconds: 50, cpuMilliseconds: 40, peakMemoryBytes: 50000 },
        timing: {
          queuedAt: new Date().toISOString(),
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        },
        auditTrail: [],
      } as any;
    },
  };

  const service = createExperimentService({
    repository,
    executionService: executionService as any,
    clock: () => new Date(),
    createId: () => createUuidV7(),
    extractTextFromArtifact: async () => "Invoice 12345 Total: $500.00",
  });
  serviceRef = service;

  const expView = await service.create({
    clientIdentityId: "owner-1",
    manifest: sampleManifest,
  });
  const finalView = await service.start({
    clientIdentityId: "owner-1",
    experimentId: expView.id,
  });
  assert.equal(finalView.status, "Cancelled");
  const cancelledTrials = finalView.trials.filter((t) => t.status === "Cancelled");
  assert.ok(cancelledTrials.length > 0, "Remaining trials must be marked Cancelled");
});

test("an external variant is not started before a matching Disclosure Approval while local variants complete", async () => {
  const repository = createInMemoryExperimentRepository();
  const externalManifest: ExperimentManifest = {
    ...sampleManifest,
    name: "external-variant-comparison",
    repetitionCount: 1,
    inputSet: { revision: "input-rev-1", cases: [sampleInputCases[0]!] },
    variants: [
      { ...sampleVariants[0]! },
      {
        variantId: "variant-azure-read",
        name: "Azure Document Intelligence Read",
        capability: "OcrScannedPdf",
        providerRevisionId: "prov-azure-read-v1",
        settings: {},
        role: "Challenger",
      },
    ],
  };

  const approvedOperationRuns = new Set<string>();
  const polledOperationRuns: string[] = [];
  const cancelledOperationRuns: string[] = [];
  const externalOperationRunIds: string[] = [];

  const operationRunView = (input: any, status: string) => ({
    id: input.operationRunId,
    commandId: input.commandId ?? "cmd-1",
    operationType: "OpticalCharacterRecognition",
    status,
    currentAttempt: 1,
    maxAttempts: 3,
    attemptCount: 1,
    causality: { correlationId: "c1", causationId: "c2" },
    inputArtifacts: [],
    outputArtifacts: status === "Succeeded" ? [{ role: "extracted_text", artifactId: "art-output-external" }] : [],
    result: status === "Succeeded" ? { documentIrArtifactId: "art-output-external" } : {},
    outputManifest: status === "Succeeded" ? { outputs: { documentIr: ["art-output-external"] } } : { outputs: {} },
    actualResourceUsage: { wallMilliseconds: 50, cpuMilliseconds: 40, peakMemoryBytes: 50000 },
    timing: {
      queuedAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    },
    auditTrail: [],
  });

  const executionService: any = {
    start: async (input: any) => {
      const isExternal = input.runOverride?.providerRevisionId === "prov-azure-read-v1";
      if (isExternal) {
        externalOperationRunIds.push(input.operationRunId);
        // A new external Operation Run always enters `AwaitingApproval`: no Job and no
        // outbound request exist until the Owner approves the Disclosure Plan.
        return { ...operationRunView(input, "AwaitingApproval"), disclosurePlan: { nonce: "nonce-1" } } as any;
      }
      return operationRunView(input, "Succeeded") as any;
    },
    get: async (input: any) => {
      polledOperationRuns.push(input.operationRunId);
      return operationRunView(input, approvedOperationRuns.has(input.operationRunId) ? "Succeeded" : "AwaitingApproval") as any;
    },
    cancel: async (input: any) => {
      cancelledOperationRuns.push(input.operationRunId);
      return {} as any;
    },
  };

  const service = createExperimentService({
    repository,
    executionService,
    clock: () => new Date(),
    createId: () => createUuidV7(),
    extractTextFromArtifact: async () => "Invoice 12345 Total: $500.00",
  });

  const created = await service.create({ clientIdentityId: "owner-1", manifest: externalManifest });

  const awaiting = await service.start({ clientIdentityId: "owner-1", experimentId: created.id });

  assert.equal(awaiting.status, "AwaitingApproval");
  const localTrial = awaiting.trials.find((trial) => trial.variantId === "variant-tesseract")!;
  const externalTrial = awaiting.trials.find((trial) => trial.variantId === "variant-azure-read")!;
  assert.equal(localTrial.status, "Succeeded", "a local variant must be able to complete");
  assert.equal(localTrial.eligibilityOutcome?.status, "Eligible");
  assert.equal(externalTrial.status, "AwaitingApproval");
  assert.equal(externalTrial.operationRunId, externalOperationRunIds[0]);
  assert.equal(externalTrial.executionOutcome, undefined, "a deferred trial records no execution outcome yet");
  assert.equal(
    polledOperationRuns.includes(externalOperationRunIds[0]!),
    false,
    "an unapproved external variant must not be polled for a result",
  );
  assert.equal(awaiting.coverage.executedTrials, 1, "a deferred trial is not counted as executed");
  assert.equal(awaiting.coverage.succeededTrials, 1);
  assert.equal(awaiting.completedAt, undefined);

  // Resuming before the approval does not re-request the external Operation Run.
  const stillAwaiting = await service.start({ clientIdentityId: "owner-1", experimentId: created.id });
  assert.equal(stillAwaiting.status, "AwaitingApproval");
  assert.equal(externalOperationRunIds.length, 1, "the parked external Operation Run is reused, never duplicated");

  // After the Owner approves, the same Trial completes.
  approvedOperationRuns.add(externalOperationRunIds[0]!);
  const completed = await service.start({ clientIdentityId: "owner-1", experimentId: created.id });
  assert.equal(completed.status, "Completed");
  assert.equal(externalTrial.status, "AwaitingApproval");
  const resumedExternalTrial = completed.trials.find((trial) => trial.variantId === "variant-azure-read")!;
  assert.equal(resumedExternalTrial.status, "Succeeded");
  assert.equal(resumedExternalTrial.executionOutcome?.operationRunId, externalOperationRunIds[0]);
  assert.equal(resumedExternalTrial.eligibilityOutcome?.status, "Eligible");
  assert.equal(completed.coverage.executedTrials, 2);
  assert.equal(completed.coverage.succeededTrials, 2);
});

test("cancelling an experiment closes a Trial parked on a Disclosure Approval without executing it", async () => {
  const repository = createInMemoryExperimentRepository();
  const externalManifest: ExperimentManifest = {
    ...sampleManifest,
    name: "external-variant-cancellation",
    repetitionCount: 1,
    inputSet: { revision: "input-rev-1", cases: [sampleInputCases[0]!] },
    variants: [sampleVariants[0]!, {
      variantId: "variant-azure-read",
      name: "Azure Document Intelligence Read",
      capability: "OcrScannedPdf",
      providerRevisionId: "prov-azure-read-v1",
      settings: {},
      role: "Challenger",
    }],
  };

  const cancelledOperationRuns: string[] = [];
  const operationRunView = (input: any, status: string) => ({
    id: input.operationRunId, commandId: "cmd-1", operationType: "OpticalCharacterRecognition",
    status, currentAttempt: 1, maxAttempts: 3, attemptCount: 1,
    causality: { correlationId: "c1", causationId: "c2" }, inputArtifacts: [],
    outputArtifacts: [], result: {}, outputManifest: { outputs: {} },
    actualResourceUsage: { wallMilliseconds: 1, cpuMilliseconds: 1, peakMemoryBytes: 1 },
    timing: { queuedAt: new Date().toISOString(), startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() },
    auditTrail: [],
  });
  const executionService: any = {
    start: async (input: any) => operationRunView(input,
      input.runOverride?.providerRevisionId === "prov-azure-read-v1" ? "AwaitingApproval" : "Succeeded") as any,
    get: async (input: any) => operationRunView(input, "Succeeded") as any,
    cancel: async (input: any) => { cancelledOperationRuns.push(input.operationRunId); return {} as any; },
  };
  const service = createExperimentService({
    repository, executionService, clock: () => new Date(), createId: () => createUuidV7(),
    extractTextFromArtifact: async () => "Invoice 12345 Total: $500.00",
  });

  const created = await service.create({ clientIdentityId: "owner-1", manifest: externalManifest });
  const awaiting = await service.start({ clientIdentityId: "owner-1", experimentId: created.id });
  const externalRunId = awaiting.trials.find((trial) => trial.variantId === "variant-azure-read")!.operationRunId!;

  const cancelled = await service.cancel({
    clientIdentityId: "owner-1", experimentId: created.id, reason: "Owner withdrew the comparison.",
  });
  assert.equal(cancelled.status, "Cancelled");
  assert.deepEqual(cancelledOperationRuns, [externalRunId]);
  assert.equal(
    cancelled.trials.find((trial) => trial.variantId === "variant-azure-read")?.status,
    "Cancelled",
  );
  assert.equal(
    cancelled.trials.find((trial) => trial.variantId === "variant-tesseract")?.status,
    "Succeeded",
    "an already completed local comparison stays completed",
  );
});

test("only a Workflow Step delegated experiment is driven by Experiments reconciliation", async () => {
  const repository = createInMemoryExperimentRepository();
  const service = createExperimentService({
    repository, executionService: { start: async () => { throw new Error("must not run"); } } as any,
    clock: () => new Date(), createId: () => createUuidV7(),
  });

  const ownerExperiment = await service.create({ clientIdentityId: "owner-1", manifest: sampleManifest });
  const delegated = await service.create({
    clientIdentityId: "owner-1",
    manifest: sampleManifest,
    id: createUuidV7(),
    origin: { kind: "WorkflowStep", workflowRunId: "run-1", stepId: "compare", stepGenerationId: "gen-1" },
  });

  const drivable = await repository.getDrivableExperiments();
  assert.deepEqual(drivable.map((experiment) => experiment.id), [delegated.id]);
  assert.equal(drivable[0]?.clientIdentityId, "owner-1");
  assert.equal((await repository.getExperiment(ownerExperiment.id))?.status, "Planned");

  // Creating the same delegated Experiment identity twice is idempotent.
  const repeated = await service.create({
    clientIdentityId: "owner-1",
    manifest: sampleManifest,
    id: delegated.id,
    origin: { kind: "WorkflowStep", workflowRunId: "run-1", stepId: "compare", stepGenerationId: "gen-1" },
  });
  assert.equal(repeated.id, delegated.id);
  assert.equal(repeated.trials.length, delegated.trials.length);
  await assert.rejects(
    () => service.create({
      clientIdentityId: "other-owner",
      manifest: sampleManifest,
      id: delegated.id,
      origin: { kind: "WorkflowStep", workflowRunId: "run-1", stepId: "compare", stepGenerationId: "gen-1" },
    }),
    (error: unknown) => error instanceof ExperimentError && error.code === "experiment_identity_conflict",
  );
  await assert.rejects(
    () => service.create({
      clientIdentityId: "owner-1",
      manifest: sampleManifest,
      id: delegated.id,
      origin: { kind: "WorkflowStep", workflowRunId: "other-run", stepId: "compare", stepGenerationId: "gen-1" },
    }),
    (error: unknown) => error instanceof ExperimentError && error.code === "experiment_identity_conflict",
  );
});

test("API HTTP Endpoints for Experiments", async (context) => {
  let createdExp: any = null;
  const mockPlatform = platform({
    async createExperiment(input) {
      createdExp = {
        schemaVersion: "experiment-v1",
        id: "exp-test-123",
        name: "ocr-local-comparison-2026",
        manifestFingerprint: "hash123",
        status: "Planned",
        manifest: input.manifest,
        trials: [],
        sliceSummaries: [],
        coverage: {
          totalPlannedTrials: 0,
          executedTrials: 0,
          succeededTrials: 0,
          failedTrials: 0,
          coveragePercentage: 0,
          byVariant: {},
          byCase: {},
          bySlice: {},
        },
        paretoFront: [],
        selections: [],
        createdAt: new Date().toISOString(),
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: input.idempotencyKey,
          correlationId: "corr-1",
          status: "Accepted",
          resource: {
            type: "Experiment",
            id: "exp-test-123",
            queryHref: "/experiments/exp-test-123",
          },
        },
      };
      return createdExp;
    },
    async getExperiment(input) {
      if (input.experimentId === "exp-test-123") return createdExp;
      throw new ExperimentError("experiment_not_found", `Experiment ${input.experimentId} not found`);
    },
    async startExperiment(input) {
      if (input.experimentId === "exp-test-123") {
        createdExp.status = "Completed";
        return {
          ...createdExp,
          commandReceipt: {
            schemaVersion: "command-receipt-v1",
            commandId: input.idempotencyKey,
            correlationId: "corr-1",
            status: "Accepted",
            resource: {
              type: "Experiment",
              id: "exp-test-123",
              queryHref: "/experiments/exp-test-123",
            },
          },
        };
      }
      throw new ExperimentError("experiment_not_found", `Experiment ${input.experimentId} not found`);
    },
    async cancelExperiment(input) {
      if (input.experimentId === "exp-test-123") {
        createdExp.status = "Cancelled";
        return {
          ...createdExp,
          commandReceipt: {
            schemaVersion: "command-receipt-v1",
            commandId: input.idempotencyKey,
            correlationId: "corr-1",
            status: "Accepted",
            resource: {
              type: "Experiment",
              id: "exp-test-123",
              queryHref: "/experiments/exp-test-123",
            },
          },
        };
      }
      throw new ExperimentError("experiment_not_found", `Experiment ${input.experimentId} not found`);
    },
    async createResultSelection(input) {
      return {
        id: "sel-1",
        experimentId: input.experimentId,
        variantId: input.variantId,
        artifactId: input.artifactId,
        targetPurpose: input.targetPurpose,
        selectedBy: "owner-1",
        authority: { clientIdentityId: "owner-1" },
        reason: input.reason,
        createdAt: new Date().toISOString(),
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: input.idempotencyKey,
          correlationId: "corr-1",
          status: "Accepted",
          resource: {
            type: "ResultSelection",
            id: "sel-1",
            queryHref: `/experiments/${input.experimentId}/selections`,
          },
        },
      };
    },
    async getResultSelections(input) {
      return { items: [
        {
          id: "sel-1",
          experimentId: input.experimentId,
          variantId: "variant-paddle",
          artifactId: "art-output-1",
          targetPurpose: "production_default_ocr",
          selectedBy: "owner-1",
          authority: { clientIdentityId: "owner-1" },
          reason: "Better CER",
          createdAt: new Date().toISOString(),
        },
      ], nextCursor: null };
    },
  });

  const server = createApiServer({
    platform: mockPlatform,
    queryHealth: async () => ({
      status: "ready",
      services: { api: "available", database: "available", cache: "available" },
      databaseMigration: "0031_local_experiments",
    }),
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  // 1. POST /experiments
  const postRes = await fetch(`${baseUrl}/experiments`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer owner-session",
      "idempotency-key": "post-exp-1",
    },
    body: JSON.stringify(sampleManifest),
  });
  assert.equal(postRes.status, 201);
  const postData = await postRes.json();
  assert.equal(postData.id, "exp-test-123");

  // 2. GET /experiments/:id
  const getRes = await fetch(`${baseUrl}/experiments/exp-test-123`, {
    headers: { authorization: "Bearer owner-session" },
  });
  assert.equal(getRes.status, 200);
  const getData = await getRes.json();
  assert.equal(getData.status, "Planned");

  // 3. POST /experiments/:id/start
  const startRes = await fetch(`${baseUrl}/experiments/exp-test-123/start`, {
    method: "POST",
    headers: {
      authorization: "Bearer owner-session",
      "idempotency-key": "start-exp-1",
    },
  });
  assert.equal(startRes.status, 200);
  const startData = await startRes.json();
  assert.equal(startData.status, "Completed");

  // 4. POST /experiments/:id/selections
  const selRes = await fetch(`${baseUrl}/experiments/exp-test-123/selections`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer owner-session",
      "idempotency-key": "sel-exp-1",
    },
    body: JSON.stringify({
      variantId: "variant-paddle",
      artifactId: "art-output-1",
      targetPurpose: "production_default_ocr",
      reason: "PaddleOCR had zero errors",
    }),
  });
  assert.equal(selRes.status, 201);
  const selData = await selRes.json();
  assert.equal(selData.variantId, "variant-paddle");

  // 5. GET /experiments/:id/selections
  const getSelsRes = await fetch(`${baseUrl}/experiments/exp-test-123/selections`, {
    headers: { authorization: "Bearer owner-session" },
  });
  assert.equal(getSelsRes.status, 200);
  const getSelsData = await getSelsRes.json();
  assert.equal(getSelsData.selections.length, 1);
});
