import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { orderMiniLM, MINILM_BASELINE_FLOOR } from "../src/retrieval/minilm-ordering.js";
import { resolveRetrievalProfile, MINILM_MODEL_REVISION } from "../src/retrieval/profile.js";
import { retrievalRuntimeSettings } from "../src/retrieval/runtime-settings.js";
import { retrievalMeasurements } from "./acceptance/readiness-measurements.js";
const evidence = "tests/fixtures/review-baselines/";
const json = (path: string) => JSON.parse(readFileSync(evidence + path, "utf8"));

test("production MiniLM rules replay 120 distinct v6 decisions and 26 Core checks", () => {
  const decisions = new Map<string, any>(json("t95-minilm-v6/decisions.json").map((d: any) => [d.questionId, d]));
  const labels = new Map<string, any>(json("t95-independent-120/suite.json").questions.map((q: any) => [q.questionId, q]));
  const rows = JSON.parse(gunzipSync(readFileSync(evidence + "t95-independent-120/minilm-replay.json.gz")).toString()).rows;
  assert.equal(decisions.size, 120);
  for (const row of rows) {
    const expected = decisions.get(row.questionId);
    assert.ok(expected, `Unknown or repeated replay question: ${row.questionId}`);
    const actual = orderMiniLM(row.candidates, row.modelResult.scores, labels.get(row.questionId).query);
    assert.deepEqual(actual.rankedIds, expected.v6, row.questionId);
    assert.equal(actual.fallbackApplied, expected.fallbackApplied, row.questionId);
    assert.equal(actual.reason, expected.fallbackReason, row.questionId);
    assert.deepEqual(actual.discardedIds, [], row.questionId);
    decisions.delete(row.questionId);
  }
  assert.equal(decisions.size, 0, "Every expected question must be replayed");
  const inputs = json("t95-three-support-hypotheses/actual-inputs.json").rows;
  const scores = json("t95-three-support-hypotheses/minilm-run-1.json").rows;
  const coreChecks = json("t95-minilm-v6/core-checks.json");
  assert.equal(coreChecks.length, 26);
  for (const row of coreChecks) {
    const input = inputs.find((r: any) => r.questionId === row.questionId);
    const native = scores.find((r: any) => r.questionId === row.questionId);
    assert.deepEqual(orderMiniLM(input.candidates, native.scores.minilm, input.query).rankedIds, row.v6);
  }
});

test("MiniLM floor only changes order, never rejects; ambiguous upstream cannot trigger fallback", () => {
  const candidates = [{chunkId:"a",rank:1}, {chunkId:"b",rank:2}];
  assert.deepEqual(orderMiniLM(candidates, [-9, -8]).rankedIds, ["a","b"]);
  assert.deepEqual(orderMiniLM(candidates, [-9, MINILM_BASELINE_FLOOR]).rankedIds, ["b","a"]);
  assert.deepEqual(orderMiniLM([{chunkId:"a"},{chunkId:"b"}],[-9,-8]).rankedIds,["b","a"]);
  assert.throws(() => orderMiniLM(candidates,[NaN,1]));
  assert.throws(() => orderMiniLM([{chunkId:"a"},{chunkId:"a"}],[1,2]));
  assert.throws(() => orderMiniLM([{chunkId:"a",rank:0}],[1]));
});

test("Balanced selects pinned MiniLM, Quality selects BGE, and the retired names cannot resolve", () => {
  const selected = resolveRetrievalProfile({profile:"Balanced"});
  assert.equal(selected.rerank?.modelRevision, MINILM_MODEL_REVISION);
  assert.equal(selected.rerank?.provider,"minilm-l6");
  assert.equal(selected.rerank?.topN,20);
  assert.equal(resolveRetrievalProfile().name,"Balanced");
  assert.equal(resolveRetrievalProfile({profile:"Quality"}).rerank?.provider,"bge-v2-m3");
  assert.equal(resolveRetrievalProfile({profile:"Balanced",enableRerank:false}).rerank,undefined);
  for (const profile of ["QualityBGE", "QualityMiniLM"]) assert.throws(() => resolveRetrievalProfile({profile}), /Invalid retrieval profile/);
});

test("effective runtime configuration is bounded and never projects credentials", () => {
  const settings = retrievalRuntimeSettings({RETRIEVAL_MODEL_THREADS:"2",RETRIEVAL_MODEL_BATCH_SIZE:"8",AZURE_DI_OWNER_KEY:"never-project"});
  assert.equal(settings.threads,2); assert.equal(settings.batchSize,8);
  assert.equal(JSON.stringify(settings).includes("never-project"),false);
  for (const value of ["0","-1","NaN","1.5","65"]) assert.throws(() => retrievalRuntimeSettings({RETRIEVAL_MODEL_THREADS:value}));
  assert.throws(() => retrievalRuntimeSettings({RETRIEVAL_MODEL_BATCH_SIZE:"21"}));
});

test("resource scope rejects missing/mixed observed settings and changes pins with actual settings", () => {
  const manifest = {variants:[{variantId:"no-rerank",profileRevision:"frozen"}], resourceProtocol:{environment:{}},repetitionCount:3};
  const corpus = {questions:[{questionId:"q",noAnswer:false,holdout:false}]};
  const report = {measurements:[{variantId:"no-rerank",questionId:"q",traceId:"t",metrics:{}}]};
  const observation = {traceId:"t",revision:"api-model-processes-v3",runtimeConfiguration:retrievalRuntimeSettings({})};
  const scope = (rows: any[]) => retrievalMeasurements(report,manifest,corpus,rows)["retrieval-quality:no-rerank"] as any;
  assert.equal(scope([]).validity,"Invalid"); assert.equal(scope([]).baselineEligible,false);
  assert.equal(scope([observation,observation]).validity,"Invalid");
  assert.equal(scope([observation]).validity,"Valid");
  assert.equal(scope([{...observation,runtimeConfiguration:{revision:"local-retrieval-runtime-settings-v1"}}]).validity,"Invalid");
  const changed = {...observation,runtimeConfiguration:retrievalRuntimeSettings({RETRIEVAL_MODEL_THREADS:"2"})};
  assert.notEqual(scope([observation]).pins.environment,scope([changed]).pins.environment);
  report.measurements.push({...report.measurements[0]!,traceId:"u"});
  assert.equal(scope([observation,{...changed,traceId:"u"}]).validity,"Invalid");
});
