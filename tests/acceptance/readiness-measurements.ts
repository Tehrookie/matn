import { isRetrievalRuntimeConfiguration } from "../../src/retrieval/runtime-settings.js";
import { createHash } from "node:crypto";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const resourceMetrics = ["durationMilliseconds", "cpuMilliseconds", "peakMemoryBytes", "temporaryStorageBytes"];

/** Projection of adopted domain evidence; neither publication nor policy approval. */
export async function documentMeasurement(report: any, manifest: any, trials: any[], getRun: (id: string) => Promise<any>, options?: {
  variantId: string; comparisons: { operationRunId: string; comparisons: { axis: string; errorRate: number | null }[] }[];
}) {
  const cases = report.cases.filter((item: any) => item.role === "Core");
  const rows = [];
  const identities = [];
  const selectedTrials = options ? trials.filter(trial => trial.variantId === options.variantId) : trials;
  const selectedVariant = options ? manifest.variants.find((variant: any) => variant.variantId === options.variantId) : manifest.variants[0];
  if (options && (!selectedVariant || !selectedTrials.length)) throw new Error("missing_document_measurement_variant");
  for (const trial of selectedTrials) {
    const run = await getRun(trial.operationRunId);
    const item = cases.find((entry: any) => entry.caseId === trial.caseId);
    const metrics: Record<string, number | null> = {};
    const observed = options?.comparisons.find(row => row.operationRunId === trial.operationRunId);
    if (options && !observed) throw new Error("missing_document_measurement_comparison");
    for (const axis of (observed?.comparisons ?? item.axes).filter((axis: any) => axis.axis !== "Resources")) {
      if (axis.errorRate !== null) metrics[axis.axis] = Math.max(metrics[axis.axis] ?? 0, axis.errorRate);
    }
    if (Object.hasOwn(metrics, "TextAccuracy")) metrics.TextAccuracy = trial.evaluationOutcome?.metrics?.cer ?? null;
    const usage = run.actualResourceUsage;
    Object.assign(metrics, { durationMilliseconds: trial.executionOutcome?.durationMilliseconds ?? null,
      cpuMilliseconds: usage?.cpuMilliseconds ?? null, peakMemoryBytes: usage?.measurement?.childRssReadable === false ? null : usage?.peakMemoryBytes ?? null,
      temporaryStorageBytes: usage?.temporaryStorageBytes ?? null });
    rows.push({ caseId: trial.caseId, repetition: trial.repetitionIndex, execution: trial.executionOutcome?.status,
      eligibility: trial.eligibilityOutcome?.status, evidenceRef: trial.operationRunId,
      executionFingerprint: run.executionFingerprint, metrics, declaredMetrics: Object.keys(metrics),
      resources: usage });
    identities.push(run.selectionDecision);
  }
  const selection = identities[0];
  return { revision: "quality-measurement-v1", validity: report.verdict,
    pins: { corpus: report.corpusFingerprint, inputSet: manifest.inputSet.revision,
      catalog: manifest.catalogSnapshotId, provider: selection?.providerRevision,
      adapter: selection?.adapterRevision, profile: hash({ profileRevision: selectedVariant?.profileRevisionId ?? null, effectiveSettings: selection?.effectiveSettings ?? {} }),
      evaluation: manifest.evaluationContract.contractRevision,
      resourceProtocol: "worker-process-resources-v2", environment: hash(manifest.resourceProtocol.environment) },
    cases: cases.map((item: any) => ({ id: item.caseId, holdout: item.holdout, contentSha256: item.contentSha256 })),
    repetitions: manifest.repetitionCount, rows, baselineEligible: report.thresholdCalibration.eligible,
    review: { status: report.status, authority: report.review?.reviewerAuthority, recordId: report.id },
    sourceCorrectionPending: report.corpusRevision === "ocr-v2",
    protocol: { ...manifest.resourceProtocol, benchmark: false,
      limitation: "two acceptance repetitions; case-level worst structural axes across repetitions; CER and resources retain individual Trial measurements" } };
}

export function retrievalMeasurements(report: any, manifest: any, corpus: any, processMeasurements: any[] = [], defaultMeasurements: Record<string, any> = {}) {
  const scopes: Record<string, unknown> = {};
  for (const variant of manifest.variants) {
    for (const noAnswer of [false, true]) {
      const cases = corpus.questions.filter((item: any) => item.noAnswer === noAnswer);
      const selected = manifest.schemaVersion === "retrieval-selected-manifest-v1";
      const required = noAnswer ? ["falsePositiveRate", ...resourceMetrics] : ["recallAtK", "mrr", "ndcgAtK", ...(selected ? ["firstCorrect", "completeSupport", "answerableRejectionRate"] : []), ...resourceMetrics];
      const relevantRows = report.measurements.filter((row: any) => row.variantId === variant.variantId
        && cases.some((item: any) => item.questionId === row.questionId));
      const observed = relevantRows.map((row: any) => {
        const matches = processMeasurements.filter(item => item.traceId === row.traceId);
        return matches.length === 1 ? matches[0] : undefined;
      });
      const configurations = observed.map((item: any) => item?.runtimeConfiguration);
      const configurationComplete = observed.length > 0 && observed.every((item: any) =>
        item?.revision === "api-model-processes-v3" && isRetrievalRuntimeConfiguration(item.runtimeConfiguration));
      const uniformConfiguration = configurationComplete && new Set(configurations.map(hash)).size === 1;
      const runtimeConfiguration = uniformConfiguration ? configurations[0] : null;
      scopes[`${noAnswer ? "retrieval-no-answer" : "retrieval-quality"}:${variant.variantId}`] = {
        revision: "quality-measurement-v1", validity: uniformConfiguration ? "Valid" : "Invalid", baselineEligible: uniformConfiguration && !manifest.relevancePolicy &&
          (variant.variantId === "no-rerank" || (selected && Boolean(defaultMeasurements[`${noAnswer ? "retrieval-no-answer" : "retrieval-quality"}:no-rerank`]))),
        ...(selected ? { selectedBaselineReference: {
          scope: `${noAnswer ? "retrieval-no-answer" : "retrieval-quality"}:no-rerank`,
          measurement: defaultMeasurements[`${noAnswer ? "retrieval-no-answer" : "retrieval-quality"}:no-rerank`],
        } } : {}),
        pins: { corpus: corpus.fingerprint, inputSet: manifest.corpusRevision,
          catalog: hash({ embeddingSpace: manifest.embeddingSpace, variants: manifest.variants }),
          provider: hash({ embeddingSpace: manifest.embeddingSpace, rerankModelRevision: variant.rerankModelRevision ?? null }),
          adapter: "api-model-processes-v3", profile: manifest.relevancePolicy
            ? hash({ profileRevision: variant.profileRevision, enableRerank: variant.rerank, relevancePolicy: manifest.relevancePolicy })
            : variant.rerank === false ? hash({ profileRevision: variant.profileRevision, enableRerank: false }) : variant.profileRevision,
          evaluation: report.schemaVersion, resourceProtocol: "api-model-processes-v3",
          environment: hash({ declaredEnvironment: manifest.resourceProtocol.environment, runtimeConfiguration }) },
        runtimeConfiguration,
        configurationEvidence: { complete: configurationComplete, uniform: uniformConfiguration },
        cases: cases.map((item: any) => ({ id: item.questionId, holdout: item.holdout })),
        repetitions: manifest.repetitionCount,
        rows: report.measurements.filter((row: any) => row.variantId === variant.variantId
          && cases.some((item: any) => item.questionId === row.questionId)).map((row: any) => ({
            caseId: row.questionId, repetition: row.repetitionIndex, execution: "Succeeded", eligibility: "Eligible",
            evidenceRef: row.traceId, declaredMetrics: required, metrics: row.metrics,
          })),
        protocol: manifest.resourceProtocol,
      };
    }
  }
  return scopes;
}
