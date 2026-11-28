import assert from "node:assert/strict";
import { test } from "node:test";
import { documentMeasurement } from "./acceptance/readiness-measurements.js";

test("Paired OCR report keeps a candidate's quality, resources and pins separate from baseline", async () => {
  const report = { cases: [{ role: "Core", caseId: "case", holdout: false, contentSha256: "source",
    axes: [{ axis: "ReadingOrder", errorRate: 0.5 }] }], verdict: "Valid", corpusFingerprint: "corpus",
    thresholdCalibration: { eligible: true }, status: "Draft", id: "report", corpusRevision: "ocr-v2" };
  const manifest = { inputSet: { revision: "inputs" }, catalogSnapshotId: "catalog",
    variants: [{ variantId: "baseline", profileRevisionId: "base-profile" }, { variantId: "candidate", profileRevisionId: "checked-profile" }],
    evaluationContract: { contractRevision: "eval" }, repetitionCount: 2, resourceProtocol: { environment: {} } };
  const trials = [
    { caseId: "case", operationRunId: "base-run", variantId: "baseline", repetitionIndex: 0, executionOutcome: { status: "Succeeded", durationMilliseconds: 900 }, eligibilityOutcome: { status: "Eligible" }, evaluationOutcome: { metrics: { cer: 0.5 } } },
    { caseId: "case", operationRunId: "checked-run", variantId: "candidate", repetitionIndex: 0, executionOutcome: { status: "Succeeded", durationMilliseconds: 200 }, eligibilityOutcome: { status: "Eligible" }, evaluationOutcome: { metrics: { cer: 0 } } },
  ];
  const requested: string[] = [];
  const getRun = async (id: string) => {
    requested.push(id);
    return { actualResourceUsage: { cpuMilliseconds: 300, peakMemoryBytes: 400, temporaryStorageBytes: 500 },
      selectionDecision: { providerRevision: "checked-revision", adapterRevision: "checked-adapter", effectiveSettings: { profile: "Quality" } },
      executionFingerprint: "fingerprint" };
  };
  const measured = await documentMeasurement(report, manifest, trials, getRun, { variantId: "candidate",
    comparisons: [{ operationRunId: "checked-run", comparisons: [{ axis: "TextAccuracy", errorRate: 0 }, { axis: "ReadingOrder", errorRate: 0 }, { axis: "PdfSafety", errorRate: 0 }] }] });
  assert.deepEqual(requested, ["checked-run"]);
  assert.equal(measured.rows.length, 1);
  assert.equal(measured.rows[0]!.metrics.ReadingOrder, 0);
  assert.equal(measured.rows[0]!.metrics.TextAccuracy, 0);
  assert.equal(measured.rows[0]!.metrics.durationMilliseconds, 200);
  assert.equal(measured.pins.provider, "checked-revision");
  assert.equal(report.cases[0]!.axes[0]!.errorRate, 0.5); // immutable aggregate evidence remains visible
  await assert.rejects(documentMeasurement(report, manifest, trials, getRun, { variantId: "missing", comparisons: [] }), /missing_document_measurement_variant/);
  await assert.rejects(documentMeasurement(report, manifest, trials, getRun, { variantId: "candidate", comparisons: [] }), /missing_document_measurement_comparison/);
});
