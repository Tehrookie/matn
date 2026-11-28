import test from "node:test";
import assert from "node:assert/strict";
import { evaluateQualityScope, fingerprint, inspectBaselineEligibility } from "../src/readiness/quality.mjs";
import { evaluateLiveEvidence } from "../src/readiness/live.mjs";
import { buildReadinessReport } from "../src/readiness/report.mjs";
import { fixtures, context } from "./readiness-fixtures.mjs";
const scope = "document-quality:extraction";
const evaluate = (f, name = scope) => evaluateQualityScope(name, f.scopes[name], f.bundle, context);

test("OCR source correction requires matching Owner case decisions and actual report publication", () => {
  const f = fixtures(), name = "document-quality:ocr";
  const measurement = f.scopes[name];
  const entry = f.bundle.policies.find(item => item.policy.scope === name);
  for (const item of measurement.cases) item.contentSha256 = fingerprint(item.id);
  entry.baseline.cases = structuredClone(measurement.cases);
  measurement.sourceCorrectionPending = true;
  measurement.review = { recordId: entry.baseline.review.recordId, status: "Draft" };
  entry.baseline.sourceCorrectionPending = true;
  entry.baseline.review.measurementFingerprint = fingerprint({ ...entry.baseline, review: undefined });
  entry.policy.baselineFingerprint = fingerprint(entry.baseline);
  entry.approval.policyFingerprint = fingerprint(entry.policy);
  assert.equal(evaluate(f, name).status, "Missing");
  f.bundle.sourceCorrections = { [name]: {
    authority: "Owner", status: "Approved", recordId: "source-review", rationale: "Test source correction",
    approvedAt: "2026-10-04T00:00:00Z", publishedReportId: measurement.review.recordId,
    sourceFingerprint: fingerprint({ corpus: measurement.pins.corpus, cases: measurement.cases }),
    caseDecisions: measurement.cases.map(item => ({ caseId: item.id, recordId: `decision-${item.id}`,
      authority: "Owner", decision: "SourceCorrectionApproved", sourceApprovalRecordId: "source-review",
      contentSha256: item.contentSha256 })),
  } };
  assert.equal(evaluate(f, name).status, "Passed");
  for (const mutate of [
    item => { item.sourceFingerprint = "changed-source"; },
    item => { item.publishedReportId = "different-report"; },
    item => { item.caseDecisions.pop(); },
    item => { item.caseDecisions[0].contentSha256 = "0".repeat(64); },
    item => { item.caseDecisions[0].authority = "Agent"; },
    item => { item.caseDecisions[0].sourceApprovalRecordId = "different-approval"; },
    item => { item.caseDecisions[0].decision = "ConfirmedAsExpected"; },
    item => { item.caseDecisions[1].recordId = item.caseDecisions[0].recordId; },
    item => { item.authority = "Agent"; },
  ]) {
    const changed = structuredClone(f);
    mutate(changed.bundle.sourceCorrections[name]);
    assert.equal(evaluate(changed, name).status, "Missing");
  }
});

test("only a complete compatible measurement with approved independent limits passes", () => {
  const f = fixtures();
  assert.equal(evaluate(f).status, "Passed");
  f.scopes[scope].rows[0].metrics.Structure = 0.1;
  assert.equal(evaluate(f).status, "Failed");
});
test("known quality failure has precedence over a separate missing resource axis under a compatible approved policy", () => {
  const f = fixtures();
  f.scopes[scope].rows[0].metrics.cpuMilliseconds = null;
  assert.equal(evaluate(f).status, "Missing");
  f.scopes[scope].rows[0].metrics.Structure = 0.1;
  const result = evaluate(f);
  assert.equal(result.status, "Failed");
  assert.equal(result.axes.find(axis => axis.metric === "Structure").status, "Failed");
  assert.equal(result.axes.find(axis => axis.metric === "cpuMilliseconds").status, "Missing");
  f.bundle.policies[0].approval.authority = "Agent";
  assert.equal(evaluate(f).status, "Missing", "unapproved bounds cannot establish a quality failure");
});
test("a failing measured cell stays Failed even when another cell of that same axis is unmeasured", () => {
  const f = fixtures();
  f.scopes[scope].rows[0].metrics.Structure = null;
  assert.equal(evaluate(f).status, "Missing");
  f.scopes[scope].rows[1].metrics.Structure = 0.1;
  const result = evaluate(f);
  assert.equal(result.status, "Failed");
  assert.equal(result.axes.find(axis => axis.metric === "Structure").partial, true);
});
test("changed policy, revisions, missing metric and incomplete or failed baseline fail closed", () => {
  for (const mutate of [
    f => { f.bundle.policies[0].policy.criteria.Structure.absolute = 1; },
    f => { f.scopes[scope].pins.adapter = "different"; },
    f => { f.scopes[scope].rows[0].metrics.Structure = null; },
    f => { f.scopes[scope].rows.pop(); },
    f => { f.bundle.binding.runId = "old-run"; },
    f => { f.bundle.policies[0].baseline.baselineEligible = false; },
    f => { f.bundle.policies[0].policy.thresholdCaseIds.push("holdout"); },
    f => { f.bundle.policies[0].baseline.rows[0].execution = "Failed"; },
    f => { f.bundle.policies[0].approval = undefined; },
    f => { f.scopes[scope].rows[0].metrics.cpuMilliseconds = Infinity; },
    f => { delete f.scopes[scope].rows[0].metrics; },
  ]) { const f = fixtures(); mutate(f); assert.equal(evaluate(f).status, "Missing"); }
});
test("holdout is measured against approved thresholds but never supplies regression reference", () => {
  const f = fixtures();
  f.scopes[scope].rows[2].metrics.Structure = 0.1;
  assert.equal(evaluate(f).status, "Failed");
  const entry = f.bundle.policies[0];
  entry.baseline.rows[2].metrics.Structure = 100;
  entry.baseline.review.measurementFingerprint = fingerprint({ ...entry.baseline, review: undefined });
  entry.policy.baselineFingerprint = fingerprint(entry.baseline);
  entry.approval.policyFingerprint = fingerprint(entry.policy);
  assert.equal(evaluate(f).axes.find(axis => axis.metric === "Structure").reference, 0);
});
test("trial failure takes precedence over missing policy or measurement", () => {
  const f = fixtures(); f.scopes[scope].rows[0].execution = "Failed"; f.bundle.policies = [];
  assert.equal(evaluate(f).status, "Failed");
});
test("no-answer failures remain independent of perfect ranking quality", () => {
  const f = fixtures(), name = "retrieval-no-answer:no-rerank";
  f.scopes[name].rows[0].metrics.falsePositiveRate = 1;
  assert.equal(evaluate(f, name).status, "Failed");
  assert.equal(evaluate(f, "retrieval-quality:no-rerank").status, "Passed");
});
test("negative queries retain their own required resource bounds and missing observations", () => {
  const f = fixtures(), name = "retrieval-no-answer:no-rerank";
  f.scopes[name].rows[0].metrics.cpuMilliseconds = null;
  assert.equal(evaluate(f, name).status, "Missing");
  f.scopes[name].rows[1].metrics.peakMemoryBytes = 1;
  assert.equal(evaluate(f, name).status, "Failed");
  assert.equal(evaluate(f, "retrieval-quality:no-rerank").status, "Passed");
});
test("live evidence must prove external selection, matching revisions and every live channel", () => {
  const f = fixtures();
  assert.equal(evaluateLiveEvidence("live-external", f.bundle.live["live-external"], context).status, "Passed");
  f.bundle.live["live-external"].selection.operationRunId = "local-result";
  assert.equal(evaluateLiveEvidence("live-external", f.bundle.live["live-external"], context).status, "Missing");
  f.bundle.live["live-channels"].channels[1].transport = "Controlled";
  assert.equal(evaluateLiveEvidence("live-channels", f.bundle.live["live-channels"], context).status, "Missing");
});
test("an Owner rejection of the measured live artifact is Failed despite incomplete receipts", () => {
  const f = fixtures();
  const evidence = f.bundle.live["live-external"];
  evidence.measurement.qualityReview.accepted = false;
  delete evidence.selection;
  assert.equal(evaluateLiveEvidence("live-external", evidence, context).status, "Failed");
});

test("removing a case or an applicable axis from current evidence cannot conceal a failure", () => {
  for (const change of [
    f => { f.scopes[scope].cases.pop(); f.scopes[scope].rows.splice(2); },
    f => { f.scopes[scope].rows[0].declaredMetrics = f.scopes[scope].rows[0].declaredMetrics.filter(metric => metric !== "Structure"); },
  ]) { const f = fixtures(); change(f); assert.equal(evaluate(f).status, "Missing"); }
});

function repinReviewedBaseline(entry) {
  entry.baseline.review.measurementFingerprint = fingerprint({ ...entry.baseline, review: undefined });
  entry.policy.baselineFingerprint = fingerprint(entry.baseline);
  entry.approval.policyFingerprint = fingerprint(entry.policy);
}

test("matching omissions in baseline and candidate cannot hide required document holdout measurements", () => {
  for (const name of ["document-quality:extraction", "document-quality:ocr"]) {
    for (const metric of ["TextAccuracy", "ReadingOrder", "PdfSafety"]) {
      for (const matchingBaselineOmission of [false, true]) {
      const f = fixtures(), entry = f.bundle.policies.find(item => item.policy.scope === name);
      const measurements = matchingBaselineOmission ? [f.scopes[name], entry.baseline] : [f.scopes[name]];
      for (const measurement of measurements) {
        for (const row of measurement.rows.filter(item => item.caseId === "holdout")) {
          row.declaredMetrics = row.declaredMetrics.filter(item => item !== metric);
          delete row.metrics[metric];
        }
      }
      repinReviewedBaseline(entry);
      assert.equal(evaluate(f, name).status, "Missing", `${name}/${metric}/baseline-omission:${matchingBaselineOmission}`);
      }
    }
  }
});

test("extraction structure/table applicability may differ by case, never by repetition", () => {
  for (const metric of ["Structure", "Tables"]) {
    const f = fixtures(), entry = f.bundle.policies.find(item => item.policy.scope === scope);
    for (const measurement of [f.scopes[scope], entry.baseline]) {
      for (const row of measurement.rows.filter(item => item.caseId === "holdout")) {
        row.declaredMetrics = row.declaredMetrics.filter(item => item !== metric);
        delete row.metrics[metric];
      }
    }
    repinReviewedBaseline(entry);
    assert.equal(evaluate(f).status, "Passed", `${metric} absent from the entire case`);
    for (const measurement of [f.scopes[scope], entry.baseline]) {
      const row = measurement.rows.find(item => item.caseId === "holdout");
      row.declaredMetrics.push(metric);
      row.metrics[metric] = 0;
    }
    repinReviewedBaseline(entry);
    assert.equal(evaluate(f).status, "Missing", `${metric} missing from one repetition`);
  }
});

test("review CLI refuses incompatible archived revisions without overwriting history", async () => {
  const { mkdtemp, writeFile, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const root = await mkdtemp(join(tmpdir(), "readiness-review-cli-"));
  try {
    const source = join(root, "source.json"), bundle = join(root, "bundle.json"), output = join(root, "new.json");
    const original = JSON.stringify({ revisions: { sourceSha256: "old-source" } });
    await writeFile(source, original); await writeFile(bundle, "{}");
    const result = spawnSync(process.execPath, ["scripts/readiness-review.mjs", source, bundle, output], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /differs from measured revision/);
    assert.equal(await readFile(source, "utf8"), original);
    await assert.rejects(readFile(output), { code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("selected retention does not pass no-answer and requires its compatible default reference", () => {
  for (const variant of ["bge-fp32-native", "minilm-l6-v6"]) {
    const f = fixtures(), quality = `retrieval-quality:${variant}`, absent = `retrieval-no-answer:${variant}`;
    assert.equal(evaluate(f, quality).status, "Passed");
    f.scopes[quality].rows[0].metrics.completeSupport = 0;
    assert.equal(evaluate(f, quality).status, "Failed");
    f.scopes[absent].rows[0].metrics.falsePositiveRate = 1;
    assert.equal(evaluate(f, absent).status, "Failed", "Unverified must not waive no-answer rejection");
    const baseline = f.bundle.policies.find(item => item.policy.scope === quality).baseline;
    baseline.selectedBaselineReference.measurement.rows.pop();
    assert.deepEqual(inspectBaselineEligibility(quality, baseline), ["complete_compatible_platform_default_retrieval_baseline_missing"]);
  }
});
