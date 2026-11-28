import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { OCR_CORPUS_REVISION } from "../../src/experiments/corpus-catalog.js";

export async function verifySmallOcrCorpusContracts(input: {
  baseUrl: string; sessionCookie: string; experimentId: string;
  selectionId: string; corpusFingerprint: string; nonBaselineRunId: string;
}) {
  const { baseUrl, sessionCookie, experimentId, selectionId } = input;
  const post = (path: string, body: unknown) => fetch(`${baseUrl}/api/${path}`, {
    method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify(body),
  });
  const reportResponse = await post("corpus-reports", { corpusId: OCR_CORPUS_REVISION.corpusId,
    revision: OCR_CORPUS_REVISION.revision, experimentId });
  assert.equal(reportResponse.status, 201);
  const report = await reportResponse.json();
  assert.equal(report.status, "Draft");
  assert.equal(report.corpusFingerprint, input.corpusFingerprint);
  assert.equal(report.experimentId, experimentId);
  assert.equal(report.verdict, "InsufficientCoverage");
  assert.equal(report.thresholdCalibration.eligible, false);
  assert.equal(report.platformDefaultRuns.length, 1, "only the newly executed baseline is evidence");
  assert(report.criticalRiskCoverage.some((risk: any) => !risk.sufficient));
  assert(report.cases.some((item: any) => item.materialization === "AwaitingOwnerSource"));
  assert(report.axes.every((axis: any) => axis.evidence.length > 0));

  const policy = {
    revision: "small-corpus-contract-v1", minimumCoveragePercentage: 100,
    minimumPairedCases: 1, minimumRepetitions: 2,
    improvement: { metricId: "cer", minimumRelativeImprovement: 0.0001 },
    criticalRegressions: [{ sliceDimension: "language", sliceValue: "ar", metricId: "cer", maximumRelativeRegression: 1 }],
    resources: [{ metricId: "durationMilliseconds", maximum: 900_000 }],
  };
  const calibration = { corpusRevision: OCR_CORPUS_REVISION.revision, corpusReportId: report.id,
    // Both IDs are actual executions, but the Challenger is not eligible baseline evidence.
    platformDefaultOperationRunIds: [report.platformDefaultRuns[0].operationRunId, input.nonBaselineRunId] };
  const tooFewRuns = await post("promotion-proposals", { selectionId, policy: { ...policy,
    calibration: { ...calibration, platformDefaultOperationRunIds: [report.platformDefaultRuns[0].operationRunId] } } });
  assert.equal(tooFewRuns.status, 400, "one named run is invalid policy, not an inspectable proposal");
  // A Draft cannot calibrate a promotion even though its runs are real.
  const draftResponse = await post("promotion-proposals", { selectionId, policy: { ...policy, calibration } });
  assert.equal(draftResponse.status, 201, await draftResponse.clone().text());
  const draftGate = (await draftResponse.json()).gates.find((gate: any) => gate.gate === "corpus_report");
  assert.equal(draftGate.passed, false);
  assert.match(draftGate.evidence, /not published/i);

  assert.equal((await post(`corpus-reports/${report.id}/publish`, { reviewRationale: "" })).status, 400);
  const publishedResponse = await post(`corpus-reports/${report.id}/publish`, {
    reviewRationale: "Integration-only partial coverage; cannot calibrate quality thresholds or approve a model.",
  });
  assert.equal(publishedResponse.status, 200);
  const published = await publishedResponse.json();
  assert.equal(published.status, "Published");
  assert.equal(published.verdict, report.verdict, "publication must not convert incomplete evidence to Valid");
  assert.equal(published.thresholdCalibration.eligible, false);
  assert.equal(published.review.corpusFingerprint, report.corpusFingerprint);
  assert.equal((await post(`corpus-reports/${report.id}/publish`, { reviewRationale: "Again" })).status, 409);
  assert.equal((await fetch(`${baseUrl}/api/corpus-reports/${report.id}`)).status, 401);

  for (const [key, value] of [
    ["partial", calibration], ["missing", undefined],
    ["mismatched", { ...calibration, corpusRevision: "extract-v1" }],
    ["unknown", { ...calibration, corpusReportId: "00000000-0000-0000-0000-000000000000" }],
    ["unverifiable", { ...calibration, platformDefaultOperationRunIds: [report.platformDefaultRuns[0].operationRunId, "not-a-run-on-the-report"] }],
  ] as const) {
    const response = await post("promotion-proposals", { selectionId, policy: { ...policy, calibration: value } });
    assert.equal(response.status, 201, key);
    const proposal = await response.json();
    assert.equal(proposal.eligible, false, key);
    for (const name of ["corpus_report", "baseline_calibration"]) {
      const gate = proposal.gates.find((gate: any) => gate.gate === name);
      assert.equal(gate.passed, false, `${key}/${name}`);
      assert(gate.evidence.length > 0);
    }
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const stored = await pool.query("SELECT status,verdict,report->'thresholdCalibration'->>'eligible' AS eligible FROM experiments.corpus_reports WHERE id=$1", [report.id]);
    assert.deepEqual(stored.rows[0], { status: "Published", verdict: "InsufficientCoverage", eligible: "false" });
  } finally { await pool.end(); }
  return { id: report.id, verdict: report.verdict, experimentId };
}
