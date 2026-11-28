import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  RETRIEVAL_ACCEPTANCE_CORPUS,
  buildRetrievalAcceptanceManifest,
  buildSelectedRetrievalManifest,
  bindRetrievalAcceptanceCorpus,
  evaluateRetrievalAcceptance,
  evaluateRetrievalPromotion,
  runRetrievalAcceptanceBenchmark,
  validateRetrievalCorpusRevision,
  type RetrievalBenchmarkRun,
  type RetrievalCorpusRevision,
} from "./support/retrieval-corpus.js";
import { chunkDocumentIr } from "../src/retrieval/chunking.js";
import type { DocumentIr } from "../src/documents/document-ir.js";
import { DEFAULT_E5_EMBEDDING_SPACE } from "../src/retrieval/embedding-space.js";
import { canonicalizeJson } from "../src/experiments/manifest.js";
import { LEGACY_LEXICAL_SPACE, type LexicalSpace } from "../src/retrieval/lexical-space.js";
import {
  BALANCED_RETRIEVAL_PROFILE,
  BGE_MODEL_ID,
  BGE_MODEL_REVISION,
  QUALITY_RETRIEVAL_PROFILE,
} from "../src/retrieval/profile.js";

const environment = {
  platform: "WSL2 Ubuntu", runtime: "node 22", cpuModel: "test cpu", memoryBytes: 8_000_000_000,
};

function runs(repetitionCount = 2, corpus: RetrievalCorpusRevision = RETRIEVAL_ACCEPTANCE_CORPUS): RetrievalBenchmarkRun[] {
  return Array.from({ length: repetitionCount }, (_, repetitionIndex) => corpus.questions.flatMap((question) =>
    (["no-rerank", "bge-fp32-native"] as const).map((variantId) => ({
    questionId: question.questionId,
    variantId,
    repetitionIndex: repetitionIndex + 1,
    durationMilliseconds: variantId === "no-rerank" ? 10 : 20,
    resources: { cpuMilliseconds: variantId === "no-rerank" ? 8 : 16, peakMemoryBytes: 1024, temporaryStorageBytes: 0 },
    embeddingSpace: BALANCED_RETRIEVAL_PROFILE.embeddingSpace,
    collectionRevision: corpus.collectionRevision,
    gateEvidence: { indexCurrent: true, reindexVerified: true, deletedDocumentRevisionIds: [] },
    hits: question.noAnswer ? [] : question.relevanceJudgments.slice(0, 1).map((judgment, index) => {
      const document = corpus.documents.find((item) => item.documentRevisionId === judgment.documentRevisionId)!;
      return {
        rank: index + 1, score: 1, collectionId: corpus.collectionId,
        collectionRevision: corpus.collectionRevision,
        membershipId: document.membershipId, documentRevisionId: document.documentRevisionId,
        chunkId: judgment.chunkId, text: "evidence", pageIndex: 1, regionIds: [],
      };
    }),
    ...(question.noAnswer ? {} : { answer: question.acceptableAnswers[0] }),
  })))).flat();
}

test("retrieval corpus pins exactly 20 immutable questions with language, answerability, and 20% holdout coverage", () => {
  const corpus = validateRetrievalCorpusRevision(RETRIEVAL_ACCEPTANCE_CORPUS);
  assert.match(corpus.fingerprint, /^[0-9a-f]{64}$/);
  assert(corpus.documents.every((item) => /^[0-9a-f]{64}$/.test(item.contentSha256)));
  assert(corpus.documents.every((item) => /^[0-9a-f-]{36}$/.test(item.documentRevisionId)
    && /^[0-9a-f-]{36}$/.test(item.membershipId)
    && item.mediaType === "application/vnd.personal-platform.document-ir+json"));
  for (const document of corpus.documents) {
    const chunkIds = new Set(chunkDocumentIr(JSON.parse(document.content) as DocumentIr,
      document.documentRevisionId).chunks.map((chunk) => chunk.id));
    assert.equal(chunkIds.size, 1);
    assert(corpus.questions.flatMap((question) => question.relevanceJudgments)
      .filter((judgment) => judgment.documentRevisionId === document.documentRevisionId)
      .every((judgment) => chunkIds.has(judgment.chunkId)));
  }
  assert.equal(corpus.questions.length, 20);
  assert.deepEqual(new Set(corpus.questions.map((item) => item.language)), new Set(["Arabic", "English", "CrossLingual"]));
  assert.deepEqual(new Set(corpus.questions.map((item) => item.noAnswer)), new Set([true, false]));
  assert.deepEqual(new Set(corpus.questions.map((item) => `${item.language}/${item.noAnswer ? "NoAnswer" : "Answerable"}`)),
    new Set(["Arabic/Answerable", "Arabic/NoAnswer", "English/Answerable", "English/NoAnswer",
      "CrossLingual/Answerable", "CrossLingual/NoAnswer"]));
  assert.equal(corpus.questions.filter((item) => item.holdout).length, 4);
  assert.equal(corpus.questions.filter((item) => item.holdout).length / corpus.questions.length, 0.2);
  assert(corpus.questions.every((item) => item.noAnswer
    ? item.relevanceJudgments.length === 0 && item.acceptableAnswers.length === 0
    : item.relevanceJudgments.length > 0 && item.acceptableAnswers.length > 0));
  assert(Object.isFrozen(corpus));
  assert(Object.isFrozen(corpus.questions));
  assert(corpus.questions.every((item) => Object.isFrozen(item)
    && Object.isFrozen(item.relevanceJudgments) && Object.isFrozen(item.acceptableAnswers)));
});

test("materialization binds ordinary generated Artifact and Collection IDs without rewriting the exported revision", () => {
  const template = RETRIEVAL_ACCEPTANCE_CORPUS;
  const collectionId = "01990000-0000-7000-a000-000000000099";
  const documents = template.documents.map((item, index) => ({
    fixtureDocumentRevisionId: item.documentRevisionId,
    documentRevisionId: `01990000-0000-7000-b000-${String(index + 1).padStart(12, "0")}`,
    contentSha256: item.contentSha256,
    mediaType: "application/json" as const,
  }));
  const collection: Parameters<typeof bindRetrievalAcceptanceCorpus>[0]["collection"] = {
    schemaVersion: "collection-v1", id: collectionId, name: "materialized retrieval corpus",
    currentRevision: 6, resourceVersion: 7,
    memberships: documents.map((item, index) => ({
      id: `01990000-0000-7000-c000-${String(index + 1).padStart(12, "0")}`,
      documentRevisionId: item.documentRevisionId, chunkSetArtifactId: `chunks-${index}`,
      embeddingSetArtifactId: `embeddings-${index}`, addedAt: "2026-09-29T00:00:00Z",
    })),
    syncStatus: "Current", lag: 0, indexedRevision: 6,
    activeIndex: { generationId: "generation-6", generationNumber: 6,
      embeddingSpaceId: DEFAULT_E5_EMBEDDING_SPACE.id, pointCount: 6, boundAt: "2026-09-29T00:00:00Z" },
    reconciliation: { pendingOperations: 0, failedOperations: 0 }, allowedActions: [],
    createdAt: "2026-09-29T00:00:00Z", updatedAt: "2026-09-29T00:00:00Z",
  };
  const bound = bindRetrievalAcceptanceCorpus({ collection, documents });
  assert.equal(bound.collectionId, collectionId);
  assert.notEqual(bound.fingerprint, template.fingerprint);
  assert.equal(template.documents[0]!.documentRevisionId, "01990000-0000-7000-8000-000000000001");
  assert.equal(bound.documents[0]!.documentRevisionId, documents[0]!.documentRevisionId);
  assert.notEqual(bound.questions[0]!.relevanceJudgments[0]!.chunkId, template.questions[0]!.relevanceJudgments[0]!.chunkId);
  const manifest = buildRetrievalAcceptanceManifest({ environment, corpus: bound, repetitionCount: 2 });
  assert.equal(evaluateRetrievalAcceptance(manifest, runs(2, bound), bound).corpusFingerprint, bound.fingerprint);
  assert.throws(() => evaluateRetrievalAcceptance(manifest, runs(2, bound)), /manifest/);
  const changedDigest = [...documents];
  changedDigest[0] = { ...changedDigest[0]!, contentSha256: "0".repeat(64) };
  assert.throws(() => bindRetrievalAcceptanceCorpus({ collection, documents: changedDigest }), /pinned fixture/);
});

test("benchmark manifest fixes resources and compares a no-rerank diagnostic with BGE top-20", () => {
  const manifest = buildRetrievalAcceptanceManifest({ environment });
  assert.equal(manifest.repetitionCount, 3);
  assert.equal(manifest.resourceProtocol.concurrencyLimit, 1);
  assert.equal(manifest.resourceProtocol.mode, "warm");
  assert.equal(manifest.resourceProtocol.warmupRunsPerVariant, 1);
  assert.deepEqual(manifest.embeddingSpace, DEFAULT_E5_EMBEDDING_SPACE);
  assert.equal(manifest.variants[0]?.profileRevision, BALANCED_RETRIEVAL_PROFILE.revision);
  assert.equal(manifest.variants[0]?.rerank, false);
  assert.equal(manifest.variants[1]?.profileRevision, QUALITY_RETRIEVAL_PROFILE.revision);
  assert.equal(manifest.variants[1]?.rerank, true);
  assert.equal(manifest.variants[1]?.rerankTopN, 20);
  assert.equal(manifest.variants[1]?.rerankModel, BGE_MODEL_ID);
  assert.equal(manifest.variants[1]?.rerankModelRevision, BGE_MODEL_REVISION);
  assert.match(manifest.fingerprint, /^[0-9a-f]{64}$/);
  assert.throws(() => buildRetrievalAcceptanceManifest({ environment, repetitionCount: 1 }), /at least 2/);
});

test("report keeps quality, no-answer, latency, and resources as independent axes", () => {
  const manifest = buildRetrievalAcceptanceManifest({ environment, repetitionCount: 2 });
  const report = evaluateRetrievalAcceptance(manifest, runs());
  const baseline = report.variants.find((item) => item.variantId === "no-rerank")!;
  assert.equal(baseline.quality.recallAtK, 1);
  assert.equal(baseline.quality.mrr, 1);
  assert.equal(baseline.quality.ndcgAtK, 1);
  assert.equal(baseline.noAnswer.questionCount, 7);
  assert.equal(baseline.noAnswer.falsePositiveRate, 0);
  assert.equal(baseline.latency.p50Milliseconds, 10);
  assert.equal(baseline.latency.p95Milliseconds, 10);
  assert.equal(baseline.resources.cpuMilliseconds.p50, 8);
  assert.equal(baseline.resources.peakMemoryBytes.p95, 1024);
  assert.equal(report.calibration.thresholdEligibleQuestionIds.some((id) =>
    RETRIEVAL_ACCEPTANCE_CORPUS.questions.find((item) => item.questionId === id)?.holdout), false);
  assert(report.calibration.measuredHoldoutQuestionIds.length > 0);
});

test("report rejects a stale lexical space even with a valid recomputed manifest fingerprint", () => {
  const manifest = buildRetrievalAcceptanceManifest({ environment, repetitionCount: 2 });
  const { fingerprint: _, ...identity } = { ...manifest, lexicalSpace: LEGACY_LEXICAL_SPACE };
  const forged = { ...identity, fingerprint: createHash("sha256")
    .update(JSON.stringify(canonicalizeJson(identity))).digest("hex") };
  assert.throws(() => evaluateRetrievalAcceptance(forged, runs()), /Lexical space ID mismatch/);
});

test("evaluation rejects forged provenance and embedding-space mixing", () => {
  const manifest = buildRetrievalAcceptanceManifest({ environment, repetitionCount: 2 });
  const badProvenance = runs();
  badProvenance[0]!.hits[0]!.membershipId = "forged";
  assert.throws(() => evaluateRetrievalAcceptance(manifest, badProvenance), /provenance/);

  const mixedSpace = runs();
  mixedSpace[0]!.embeddingSpace = { ...BALANCED_RETRIEVAL_PROFILE.embeddingSpace, dimensions: 3 };
  assert.throws(() => evaluateRetrievalAcceptance(manifest, mixedSpace), /Embedding Space/);
});

test("reindex and deletion gates require current indexes and prove removed content is absent", () => {
  const manifest = buildRetrievalAcceptanceManifest({ environment, repetitionCount: 2 });
  const invalid = runs();
  invalid[0]!.gateEvidence = { indexCurrent: false, reindexVerified: true, deletedDocumentRevisionIds: [] };
  assert.throws(() => evaluateRetrievalAcceptance(manifest, invalid), /index-current gate/);

  const deleted = RETRIEVAL_ACCEPTANCE_CORPUS.documents[0]!.documentRevisionId;
  const leaked = runs();
  leaked[0]!.gateEvidence = { indexCurrent: true, reindexVerified: true, deletedDocumentRevisionIds: [deleted] };
  assert.throws(() => evaluateRetrievalAcceptance(manifest, leaked), /deletion gate/);
});

test("rerank cannot become a default or promote a provider without explicit calibrated gates and value", () => {
  const manifest = buildRetrievalAcceptanceManifest({ environment, repetitionCount: 2 });
  const report = evaluateRetrievalAcceptance(manifest, runs());
  assert.equal(evaluateRetrievalPromotion(report, { requestedVariantId: "bge-fp32-native" }).eligible, false);
  assert.equal(evaluateRetrievalPromotion(report, {
    requestedVariantId: "bge-fp32-native", explicitOwnerAction: true,
    calibratedGates: { sourceReportFingerprint: report.fingerprint, qualityPassed: true, resourcePassed: true },
  }).eligible, false);
});

test("metrics honor rank, no-answer false positives, repetitions, and calibrated promotion value", () => {
  const manifest = buildRetrievalAcceptanceManifest({ environment, repetitionCount: 2, k: 10 });
  const first = runs(1);
  const second = runs(1).map((run) => ({ ...run, repetitionIndex: 2, durationMilliseconds: 30,
    resources: { cpuMilliseconds: 28, peakMemoryBytes: 2048, temporaryStorageBytes: 20 } }));
  const ranked = second.find((run) => run.variantId === "no-rerank" && run.questionId === "ar-deletion")!;
  const irrelevant = RETRIEVAL_ACCEPTANCE_CORPUS.documents.find((item) => item.documentRevisionId === "01990000-0000-7000-8000-000000000002")!;
  ranked.hits.unshift({ collectionId: manifest.collectionId, collectionRevision: manifest.collectionRevision,
    membershipId: irrelevant.membershipId, documentRevisionId: irrelevant.documentRevisionId,
    chunkId: chunkDocumentIr(JSON.parse(irrelevant.content) as DocumentIr, irrelevant.documentRevisionId).chunks[0]!.id, text: "irrelevant", pageIndex: 1, regionIds: [], rank: 1, score: 2 });
  ranked.hits[1]!.rank = 2;
  const falsePositive = second.find((run) => run.variantId === "no-rerank" && run.questionId === "ar-no-answer")!;
  falsePositive.hits.push({ ...ranked.hits[0]!, rank: 1 });
  const report = evaluateRetrievalAcceptance(manifest, [...first, ...second]);
  const baseline = report.variants.find((item) => item.variantId === "no-rerank")!;
  assert.equal(baseline.quality.mrr, 25.5 / 26);
  assert.equal(baseline.noAnswer.falsePositiveRate, 1 / 14);
  assert.equal(baseline.latency.p50Milliseconds, 20);
  assert.equal(baseline.latency.p95Milliseconds, 30);
  assert.equal(baseline.resources.cpuMilliseconds.p50, 18);
  assert.equal(baseline.resources.temporaryStorageBytes.p95, 20);
  assert.equal(evaluateRetrievalPromotion(report, { requestedVariantId: "bge-fp32-native", explicitOwnerAction: true,
    calibratedGates: { sourceReportFingerprint: report.fingerprint, qualityPassed: true, resourcePassed: true } }).eligible, true);
});

test("benchmark runner uses current Collection search with fixed profiles and requireCurrent", async () => {
  const manifest = buildRetrievalAcceptanceManifest({ environment, repetitionCount: 2 });
  const calls: Array<{ profile: string; enableRerank: boolean; lexicalSpace: LexicalSpace; requireCurrent: true; minimumVectorScore?: number }> = [];
  let failRerank = false;
  let deletedDocument = false;
  let wrongMembership = false;
  const dependencies: Parameters<typeof runRetrievalAcceptanceBenchmark>[1] = {
    getCollection: async () => ({
      schemaVersion: "collection-v1", id: manifest.collectionId, name: "acceptance",
      currentRevision: manifest.collectionRevision, resourceVersion: 1,
      memberships: RETRIEVAL_ACCEPTANCE_CORPUS.documents.map((item) => ({
        id: wrongMembership ? "wrong-membership" : item.membershipId, documentRevisionId: item.documentRevisionId,
        chunkSetArtifactId: `${item.documentRevisionId}-chunks`, embeddingSetArtifactId: `${item.documentRevisionId}-embeddings`,
        addedAt: "2026-01-01T00:00:00Z",
      })),
      activeIndex: { generationId: "generation-1", generationNumber: 1,
        embeddingSpaceId: manifest.embeddingSpace.id, pointCount: 6, boundAt: "2026-01-01T00:00:00Z" },
      syncStatus: "Current", lag: 0, indexedRevision: manifest.collectionRevision,
      reconciliation: { pendingOperations: 0, failedOperations: 0 }, allowedActions: [],
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    }),
    getDocumentState: async (documentRevisionId) => {
      const item = RETRIEVAL_ACCEPTANCE_CORPUS.documents.find((document) => document.documentRevisionId === documentRevisionId)!;
      return { available: !deletedDocument, contentSha256: item.contentSha256, mediaType: item.mediaType };
    },
    search: async (input) => {
      calls.push(input);
      const question = RETRIEVAL_ACCEPTANCE_CORPUS.questions.find((item) => item.text === input.query)!;
      const judgment = question.relevanceJudgments[0];
      if (!judgment) return { hits: [], ...(failRerank && input.enableRerank ? { warnings: ["mMARCO failed"] } : {}) };
      const pinned = RETRIEVAL_ACCEPTANCE_CORPUS.documents.find((item) => item.documentRevisionId === judgment.documentRevisionId)!;
      return { hits: [{ collectionId: manifest.collectionId, collectionRevision: manifest.collectionRevision,
        membershipId: pinned.membershipId, documentRevisionId: pinned.documentRevisionId,
        chunkId: judgment.chunkId, text: "evidence", pageIndex: 1, regionIds: [], rank: 1, score: 1 }],
        ...(failRerank && input.enableRerank ? { warnings: ["mMARCO failed"] } : {}) };
    },
    measure: async (action) => ({ result: await action(), durationMilliseconds: 5,
      resources: { cpuMilliseconds: 4, peakMemoryBytes: 100, temporaryStorageBytes: 0 } }),
    answer: async ({ question }) => question.acceptableAnswers[0],
  };
  const report = await runRetrievalAcceptanceBenchmark(manifest, dependencies);
  assert.equal(calls.length, RETRIEVAL_ACCEPTANCE_CORPUS.questions.length * 2 * manifest.repetitionCount + 2);
  assert(calls.every((call) => call.requireCurrent));
  assert(calls.every((call) => JSON.stringify(call.lexicalSpace) === JSON.stringify(manifest.lexicalSpace)));
  assert.deepEqual(new Set(calls.map((call) => `${call.profile}/${call.enableRerank}`)),
    new Set(["Balanced/false", "Quality/true"]));
  assert.equal(report.variants.length, 2);
  for (const mutate of [
    (index: NonNullable<Awaited<ReturnType<typeof dependencies.getCollection>>["activeIndex"]>) => { index.pointCount = 1; },
    (index: NonNullable<Awaited<ReturnType<typeof dependencies.getCollection>>["activeIndex"]>) => { index.embeddingSpaceId = "changed-space"; },
  ]) {
    let reads = 0;
    await assert.rejects(runRetrievalAcceptanceBenchmark(manifest, { ...dependencies,
      getCollection: async id => {
        const view = await dependencies.getCollection(id);
        if (++reads > 1) mutate(view.activeIndex!);
        return view;
      },
    }), /binding changed during measurement/);
  }
  const selectedManifest = buildSelectedRetrievalManifest({ environment, repetitionCount: 2 });
  const selectedCalls: string[] = [];
  await runRetrievalAcceptanceBenchmark(selectedManifest, { ...dependencies,
    search: async input => {
      selectedCalls.push(input.profile);
      return { ...await dependencies.search(input), answerSupport: {
        revision: "retrieval-answer-support-v1", status: "Unverified", reason: "No answer-verification Capability executed",
      } };
    },
  });
  assert.equal(selectedCalls.length, 84, "Four blocks each have 20 measurements plus one excluded warmup");
  assert.deepEqual([0, 21, 42, 63].map(start => selectedCalls.slice(start, start + 21)),
    ["Quality", "Balanced", "Balanced", "Quality"].map(profile => Array(21).fill(profile)));
  assert.equal(selectedManifest.resourceProtocol.warmupRunsPerVariant, 2);
  const thresholdManifest = buildRetrievalAcceptanceManifest({ environment, repetitionCount: 2,
    relevancePolicy: { revision: "vector-cosine-threshold-v1", minimumVectorScore: 0.8 } });
  assert.notEqual(thresholdManifest.fingerprint, manifest.fingerprint);
  await assert.rejects(runRetrievalAcceptanceBenchmark(thresholdManifest, dependencies), /relevance policy was not applied/);
  assert(calls.slice(-82).every(call => call.minimumVectorScore === 0.8));
  failRerank = true;
  await assert.rejects(runRetrievalAcceptanceBenchmark(manifest, dependencies), /warnings.*mMARCO failed/);
  failRerank = false;
  deletedDocument = true;
  await assert.rejects(runRetrievalAcceptanceBenchmark(manifest, dependencies), /deleted or does not match/);
  deletedDocument = false;
  wrongMembership = true;
  await assert.rejects(runRetrievalAcceptanceBenchmark(manifest, dependencies), /memberships do not match/);
});

test("manifest, chunk provenance, measurements, and promotion report cannot be forged", () => {
  const manifest = buildRetrievalAcceptanceManifest({ environment, repetitionCount: 2 });
  const wrongManifest = { ...manifest, collectionId: "01990000-0000-7000-a000-000000000099" };
  assert.throws(() => evaluateRetrievalAcceptance(wrongManifest, runs()), /manifest/);
  const wrongChunk = runs();
  wrongChunk[0]!.hits[0]!.chunkId = "01990000-0000-7000-8000-000000000099";
  assert.throws(() => evaluateRetrievalAcceptance(manifest, wrongChunk), /provenance/);
  const invalidDuration = runs();
  invalidDuration[0]!.durationMilliseconds = Number.NaN;
  assert.throws(() => evaluateRetrievalAcceptance(manifest, invalidDuration), /measurement/);
  const report = evaluateRetrievalAcceptance(manifest, runs());
  report.calibration.variants[1]!.quality.mrr = 2;
  assert.equal(evaluateRetrievalPromotion(report, {
    requestedVariantId: "bge-fp32-native", explicitOwnerAction: true,
    calibratedGates: { sourceReportFingerprint: report.fingerprint, qualityPassed: true, resourcePassed: true },
  }).eligible, false);
});

test("holdout outcomes cannot influence calibration summaries or promotion value comparisons", () => {
  const manifest = buildRetrievalAcceptanceManifest({ environment, repetitionCount: 2 });
  const benchmarkRuns = runs();
  for (const run of benchmarkRuns) {
    const question = RETRIEVAL_ACCEPTANCE_CORPUS.questions.find((item) => item.questionId === run.questionId)!;
    if (!question.holdout || run.variantId !== "bge-fp32-native" || question.noAnswer) continue;
    run.hits = [];
    run.answer = "wrong holdout answer";
  }
  const report = evaluateRetrievalAcceptance(manifest, benchmarkRuns);
  assert.notDeepEqual(report.variants, report.calibration.variants);
  assert.equal(evaluateRetrievalPromotion(report, {
    requestedVariantId: "bge-fp32-native",
    explicitOwnerAction: true,
    calibratedGates: { sourceReportFingerprint: report.fingerprint, qualityPassed: true, resourcePassed: true },
  }).eligible, false);
});


test("selected evaluation keeps every gold support distinct from first/any support and no-answer hits", () => {
  const corpus = structuredClone(RETRIEVAL_ACCEPTANCE_CORPUS);
  const multiple = corpus.questions.find(q => !q.noAnswer)!;
  const additional = corpus.questions.find(q => !q.noAnswer && q.relevanceJudgments[0]!.documentRevisionId !== multiple.relevanceJudgments[0]!.documentRevisionId)!;
  multiple.relevanceJudgments.push({ ...additional.relevanceJudgments[0]! });
  corpus.revision = "retrieval-multi-support-unit-v1";
  const { fingerprint: previous, ...corpusIdentity } = corpus;
  corpus.fingerprint = createHash("sha256").update(JSON.stringify(canonicalizeJson(corpusIdentity))).digest("hex");
  const manifest = buildSelectedRetrievalManifest({ environment, repetitionCount: 2, corpus });
  assert.deepEqual(manifest.variants.map(item => item.variantId), ["bge-fp32-native", "minilm-l6-v6"]);
  assert.equal(manifest.k, 20);
  const observations = runs(2, corpus).map(run => ({ ...run,
    variantId: run.variantId === "no-rerank" ? "bge-fp32-native" as const : "minilm-l6-v6" as const,
  }));
  const report = evaluateRetrievalAcceptance(manifest, observations, corpus);
  assert.equal(report.schemaVersion, "retrieval-selected-report-v1");
  const row = report.measurements.find(item => item.questionId === multiple.questionId)!;
  assert.equal(row.metrics.firstCorrect, 1);
  assert(row.metrics.recallAtK! > 0 && row.metrics.recallAtK! < 1);
  assert.equal(row.metrics.completeSupport, 0, "Top1/anyGold cannot substitute for all required support");
  assert.equal(row.metrics.answerableRejectionRate, 0);
  const absent = observations.find(run => RETRIEVAL_ACCEPTANCE_CORPUS.questions.find(q => q.questionId === run.questionId)!.noAnswer)!;
  absent.hits = observations.find(run => run.hits.length)!.hits;
  const changed = evaluateRetrievalAcceptance(manifest, observations, corpus);
  assert.equal(changed.measurements.find(item => item.questionId === absent.questionId && item.variantId === absent.variantId)!.metrics.falsePositiveRate, 1);
  const omitted = structuredClone(observations);
  omitted.pop();
  assert.throws(() => evaluateRetrievalAcceptance(manifest, omitted, corpus), /exactly/);
  const changedModel = structuredClone(manifest);
  changedModel.variants[0]!.rerankModelRevision = "changed";
  const { fingerprint: _, ...identity } = changedModel;
  changedModel.fingerprint = createHash("sha256").update(JSON.stringify(canonicalizeJson(identity))).digest("hex");
  assert.throws(() => evaluateRetrievalAcceptance(changedModel, observations, corpus), /manifest/);
});
