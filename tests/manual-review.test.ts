import assert from "node:assert/strict";
import test from "node:test";
import { buildManualReview, validateManualProtocol, validateManualJudgment, manualReviewReport, manualReviewPresentation } from "../src/experiments/manual-review.js";
import type { ManualReviewProtocol, ManualJudgment } from "../src/experiments/manual-review.js";
import type { ExperimentRecord, ExperimentTrialRecord } from "../src/experiments/repository.js";
import { createInMemoryExperimentRepository } from "../src/infrastructure/experiments.js";

const authority = { clientIdentityId: "fixture-owner", authorizationGrantId: "fixture-grant" };
const protocol: ManualReviewProtocol = { revision: "fixture-v1", purpose: "IntegrationFixture", seed: "independent-review-seed",
  blinded: true, randomized: true, rubric: { revision: "fidelity-v1", criteria: [{ id: "fidelity", instruction: "Preserve source meaning and numbers",
    anchors: [{ value: "poor", description: "Meaning or numbers change" }, { value: "good", description: "Meaning and numbers preserved" }] }] },
  sample: [{ trialId: "t1", artifactId: "a1" }, { trialId: "t2", artifactId: "a2" }] };
const experiment = { id: "experiment", manifestFingerprint: "immutable-manifest", manifest: { inputSet: { cases: [{ caseId: "source", inputArtifactId: "public-source" }] } } } as ExperimentRecord;
const trials = [1, 2].map(n => ({ id: `t${n}`, experimentId: "experiment", caseId: "source", variantId: `v${n}`, status: "Succeeded",
  operationRunId: `operation-${n}`, executionOutcome: { status: "Succeeded", outputArtifacts: [{ artifactId: `a${n}`, port: "text" }] } })) as ExperimentTrialRecord[];
const build = (p = protocol, ts = trials) => buildManualReview({ id: "review", experiment, trials: ts, protocol: validateManualProtocol(p), authority,
  createdAt: "2026-11-04T00:00:00Z", readContent: async () => ({ sha256: "a".repeat(64) }) });

test("manual protocol pins provenance, reproducible display, independent blinding and duplicate identities", async () => {
  const review = await build();
  assert.deepEqual(await build(), review);
  assert.equal(review.items.length, 5);
  assert.equal(review.items.filter(i => i.duplicateOf).length, 2);
  assert.equal(new Set(review.items.map(i => i.id)).size, 5);
  const unblinded = await build({ ...protocol, blinded: false });
  assert.deepEqual(unblinded.items, review.items);
  assert.notEqual(unblinded.protocolFingerprint, review.protocolFingerprint);
  for (const item of review.items) {
    const display = manualReviewPresentation(review, item.id);
    assert.equal("duplicateOf" in display, false);
    assert.equal("trialId" in display.results[0]!, false);
    assert.equal("variantId" in display.results[0]!, false);
    assert.equal(display.results[0]!.contentSha256.length, 64);
  }
  await assert.rejects(build(protocol, [{ ...trials[0]!, status: "Failed" }, trials[1]!]), /successful output/);
  await assert.rejects(build({ ...protocol, sample: [{ trialId: "t1", artifactId: "a1" }, { trialId: "t2", artifactId: "unrelated" }] }), /successful output/);
  assert.throws(() => validateManualProtocol({ ...protocol, rubric: { revision: "x", criteria: [{ id: "constructor" }] } }));
});

test("manual judgments preserve missing values, orientation, independent acceptance, disagreement and revision history", async () => {
  const review = await build();
  const judgments: ManualJudgment[] = review.items.map((item, index) => ({ id: `j${index}`, reviewId: review.id, itemId: item.id,
    supersedes: null, decision: item.kind === "Acceptance" ? "Rejected" : item.results.find(r => r.trialId === "t1")!.label as "A" | "B",
    ratings: Object.fromEntries(item.results.map(r => [r.label, { fidelity: "good" }])), reason: "Explicit integration fixture, not human quality evidence", authority, createdAt: "2026-11-04T00:00:00Z" }));
  judgments.forEach(j => validateManualJudgment(review, j));
  const { reason: _reason, ...withoutNote } = judgments[0]!;
  assert.equal(validateManualJudgment(review, withoutNote).reason, "");
  assert.equal(validateManualJudgment(review, { ...withoutNote, reason: "  " }).reason, "");
  assert.equal(validateManualJudgment(review, { ...withoutNote, reason: " note " }).reason, "note");
  for (const reason of [null, 1, {}, "x".repeat(4001)]) {
    assert.throws(() => validateManualJudgment(review, { ...withoutNote, reason }), /optional judgment note/);
  }
  assert.equal(manualReviewReport(review, []).agreementRate, null);
  const report = manualReviewReport(review, judgments);
  assert.equal(report.agreementRate, 1); assert.equal(report.agreementDenominator, 2);
  assert.equal(report.qualityApproval, false); assert.equal(report.evidenceKind, "IntegrationFixture");
  const repeated = review.items.find(i => i.kind === "Acceptance" && i.duplicateOf)!;
  const prior = judgments.find(j => j.itemId === repeated.id)!;
  const corrected: ManualJudgment = { ...prior, id: "correction", supersedes: prior.id, decision: "Accepted" };
  const revised = [...judgments, corrected];
  assert.equal(manualReviewReport(review, revised).agreementRate, 0.5);
  assert.equal(manualReviewReport(review, revised).judgedItems, 5);
  const missing = { ...corrected, id: "missing", supersedes: corrected.id, ratings: { A: { fidelity: null } } };
  assert.equal(manualReviewReport(review, [...revised, missing]).agreementDenominator, 1);
  assert.equal(manualReviewReport(review, [...revised, missing]).missingRatings, 1);
  assert.throws(() => validateManualJudgment(review, { ...prior, ratings: {} }), /each displayed result/);
  assert.throws(() => validateManualJudgment(review, { ...prior, decision: "A" }), /item kind/);
  const repository = createInMemoryExperimentRepository();
  await repository.createManualReview(review);
  assert(await repository.appendManualJudgment(prior));
  assert(await repository.appendManualJudgment(corrected));
  assert.equal(await repository.appendManualJudgment({ ...corrected, id: "stale" }), false);
  assert.equal((await repository.getManualJudgments(review.id)).length, 2);
});
