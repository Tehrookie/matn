import { createHash } from "node:crypto";

import { canonicalizeJson } from "../../src/experiments/manifest.js";
import type { DocumentIr } from "../../src/documents/document-ir.js";
import { validateDocumentIr } from "../../src/documents/document-ir.js";
import { chunkDocumentIr } from "../../src/retrieval/chunking.js";
import { DEFAULT_LEXICAL_SPACE, assertLexicalSpacesMatch, type LexicalSpace } from "../../src/retrieval/lexical-space.js";
import { assertEmbeddingSpacesMatch } from "../../src/retrieval/embedding-space.js";
import { BALANCED_RETRIEVAL_PROFILE, QUALITY_RETRIEVAL_PROFILE, type RetrievalProfileName } from "../../src/retrieval/profile.js";
import { RETRIEVAL_ANSWER_SUPPORT, type CollectionView, type EmbeddingSpace, type RetrievalHit, type RetrievalAnswerSupport } from "../../src/retrieval/types.js";

export type RetrievalQuestionLanguage = "Arabic" | "English" | "CrossLingual";

export interface RetrievalCorpusDocumentRevision {
  documentRevisionId: string;
  membershipId: string;
  contentSha256: string;
  mediaType: "application/vnd.personal-platform.document-ir+json" | "application/json";
  source: string;
  license: { spdx: string; redistributable: boolean };
  sensitivity: "Public";
  content: string;
}

export interface RetrievalRelevanceJudgment {
  documentRevisionId: string;
  chunkId: string;
  relevance: 1 | 2 | 3;
}

export interface RetrievalCorpusQuestion {
  questionId: string;
  questionRevision: number;
  text: string;
  language: RetrievalQuestionLanguage;
  holdout: boolean;
  noAnswer: boolean;
  slices: Record<string, string>;
  relevanceJudgments: RetrievalRelevanceJudgment[];
  acceptableAnswers: string[];
}

export interface RetrievalCorpusRevision {
  schemaVersion: "retrieval-corpus-revision-v1";
  corpusId: string;
  revision: string;
  previousRevision?: string;
  collectionId: string;
  collectionRevision: number;
  documents: RetrievalCorpusDocumentRevision[];
  questions: RetrievalCorpusQuestion[];
  fingerprint: string;
}

export function retrievalFixtureDocumentIr(text: string): DocumentIr {
  return {
    schemaVersion: "document-ir-v1",
    pages: [{ index: 1, width: 612, height: 792, readingOrder: ["region-1"] }],
    elements: [{ id: "element-1", kind: "Paragraph", textRuns: [{ text, source: "EmbeddedText", direction: "Neutral" }], regionIds: ["region-1"] }],
    regions: [{ id: "region-1", elementId: "element-1", pageIndex: 1,
      bounds: { x: 0, y: 0, width: 612, height: 792 }, geometry: "Trusted" }],
  };
}

const document = (id: string, membershipId: string, text: string): RetrievalCorpusDocumentRevision => {
  const content = JSON.stringify(retrievalFixtureDocumentIr(text));
  return {
    documentRevisionId: id,
    membershipId,
    contentSha256: createHash("sha256").update(content).digest("hex"),
    mediaType: "application/vnd.personal-platform.document-ir+json",
    source: "Project-authored CC0 retrieval acceptance fixture",
    license: { spdx: "CC0-1.0", redistributable: true },
    sensitivity: "Public",
    content,
  };
};

const documents = [
  document("01990000-0000-7000-8000-000000000001", "01990000-0000-7000-9000-000000000001", "# سياسة الحذف\nيحجب طلب الحذف المستند فوراً عن البحث، ثم تحذف نقاط الفهرس بالمصالحة."),
  document("01990000-0000-7000-8000-000000000002", "01990000-0000-7000-9000-000000000002", "# Index rebuilds\nA rebuild creates an isolated generation and promotes it only after point-count verification."),
  document("01990000-0000-7000-8000-000000000003", "01990000-0000-7000-9000-000000000003", "# الموارد Resources\nتعمل المقارنة بتزامن واحد. Latency and memory remain separate measurement axes."),
  document("01990000-0000-7000-8000-000000000004", "01990000-0000-7000-9000-000000000004", "# Security\nExternal disclosure requires explicit approval. Retrieval stays local by default."),
  document("01990000-0000-7000-8000-000000000005", "01990000-0000-7000-9000-000000000005", "# Retrieval profiles\nBalanced hybrid retrieval is the Platform Default and leaves reranking disabled. Quality enables the pinned mMARCO reranker for the top 20 candidates."),
  document("01990000-0000-7000-8000-000000000006", "01990000-0000-7000-9000-000000000006", "# Evaluation protocol\nتُقاس ثلاث repetitions بعد warm-up، وتُستبعد holdout questions من calibration and promotion value comparisons."),
];

function corpusChunkId(documentRevisionId: string): string {
  const item = documents.find((entry) => entry.documentRevisionId === documentRevisionId);
  if (!item) throw new Error(`Unknown fixture document '${documentRevisionId}'.`);
  const chunk = chunkDocumentIr(JSON.parse(item.content) as DocumentIr, documentRevisionId).chunks[0];
  if (!chunk) throw new Error(`Fixture document '${documentRevisionId}' produced no chunk.`);
  return chunk.id;
}

const questions: RetrievalCorpusQuestion[] = [
  { questionId: "ar-deletion", questionRevision: 1, text: "متى يُحجب المستند المحذوف عن البحث؟", language: "Arabic", holdout: false, noAnswer: false,
    slices: { language: "Arabic", answerability: "Answerable" },
    relevanceJudgments: [{ documentRevisionId: "01990000-0000-7000-8000-000000000001", chunkId: corpusChunkId("01990000-0000-7000-8000-000000000001"), relevance: 3 }],
    acceptableAnswers: ["فور طلب الحذف", "immediately when deletion is requested"] },
  { questionId: "en-reindex", questionRevision: 1, text: "When is a rebuilt index generation promoted?", language: "English", holdout: false, noAnswer: false,
    slices: { language: "English", answerability: "Answerable" },
    relevanceJudgments: [{ documentRevisionId: "01990000-0000-7000-8000-000000000002", chunkId: corpusChunkId("01990000-0000-7000-8000-000000000002"), relevance: 3 }],
    acceptableAnswers: ["after point-count verification", "only after its point count is verified"] },
  { questionId: "cross-resources", questionRevision: 1, text: "How is زمن الاستجابة reported?", language: "CrossLingual", holdout: false, noAnswer: false,
    slices: { language: "CrossLingual", answerability: "Answerable" },
    relevanceJudgments: [{ documentRevisionId: "01990000-0000-7000-8000-000000000003", chunkId: corpusChunkId("01990000-0000-7000-8000-000000000003"), relevance: 3 }],
    acceptableAnswers: ["as a separate latency axis", "كمحور مستقل"] },
  { questionId: "ar-no-answer", questionRevision: 1, text: "ما لون شعار المنصة؟", language: "Arabic", holdout: false, noAnswer: true,
    slices: { language: "Arabic", answerability: "NoAnswer" }, relevanceJudgments: [], acceptableAnswers: [] },
  { questionId: "en-no-answer-holdout", questionRevision: 1, text: "Which cloud region hosts the collection?", language: "English", holdout: true, noAnswer: true,
    slices: { language: "English", answerability: "NoAnswer" }, relevanceJudgments: [], acceptableAnswers: [] },
  { questionId: "cross-security-holdout", questionRevision: 1, text: "هل external disclosure تلقائي؟", language: "CrossLingual", holdout: true, noAnswer: false,
    slices: { language: "CrossLingual", answerability: "Answerable" },
    relevanceJudgments: [{ documentRevisionId: "01990000-0000-7000-8000-000000000004", chunkId: corpusChunkId("01990000-0000-7000-8000-000000000004"), relevance: 3 }],
    acceptableAnswers: ["no, it requires explicit approval", "لا، يتطلب موافقة صريحة"] },
  { questionId: "ar-deletion-reconciliation", questionRevision: 1, text: "كيف تُزال نقاط المستند المحذوف من الفهرس؟", language: "Arabic", holdout: false, noAnswer: false,
    slices: { language: "Arabic", answerability: "Answerable" },
    relevanceJudgments: [{ documentRevisionId: "01990000-0000-7000-8000-000000000001", chunkId: corpusChunkId("01990000-0000-7000-8000-000000000001"), relevance: 3 }],
    acceptableAnswers: ["بالمصالحة", "through reconciliation"] },
  { questionId: "ar-default-rerank", questionRevision: 1, text: "هل إعادة الترتيب مفعلة في افتراضي الاسترجاع؟", language: "Arabic", holdout: false, noAnswer: false,
    slices: { language: "Arabic", answerability: "Answerable" },
    relevanceJudgments: [{ documentRevisionId: "01990000-0000-7000-8000-000000000005", chunkId: corpusChunkId("01990000-0000-7000-8000-000000000005"), relevance: 3 }],
    acceptableAnswers: ["لا، تبقى معطلة", "no, reranking is disabled"] },
  { questionId: "ar-measured-repetitions", questionRevision: 1, text: "كم تكراراً مقاساً يُنفذ بعد الإحماء؟", language: "Arabic", holdout: false, noAnswer: false,
    slices: { language: "Arabic", answerability: "Answerable" },
    relevanceJudgments: [{ documentRevisionId: "01990000-0000-7000-8000-000000000006", chunkId: corpusChunkId("01990000-0000-7000-8000-000000000006"), relevance: 3 }],
    acceptableAnswers: ["ثلاثة تكرارات", "three repetitions"] },
  { questionId: "en-isolated-rebuild", questionRevision: 1, text: "What does an index rebuild create before promotion?", language: "English", holdout: false, noAnswer: false,
    slices: { language: "English", answerability: "Answerable" },
    relevanceJudgments: [{ documentRevisionId: "01990000-0000-7000-8000-000000000002", chunkId: corpusChunkId("01990000-0000-7000-8000-000000000002"), relevance: 3 }],
    acceptableAnswers: ["an isolated generation", "an isolated index generation"] },
  { questionId: "en-resource-concurrency", questionRevision: 1, text: "How many benchmark comparisons run concurrently?", language: "English", holdout: false, noAnswer: false,
    slices: { language: "English", answerability: "Answerable" },
    relevanceJudgments: [{ documentRevisionId: "01990000-0000-7000-8000-000000000003", chunkId: corpusChunkId("01990000-0000-7000-8000-000000000003"), relevance: 3 }],
    acceptableAnswers: ["one", "one at a time"] },
  { questionId: "en-quality-candidate-limit", questionRevision: 1, text: "How many candidates can Quality rerank?", language: "English", holdout: false, noAnswer: false,
    slices: { language: "English", answerability: "Answerable" },
    relevanceJudgments: [{ documentRevisionId: "01990000-0000-7000-8000-000000000005", chunkId: corpusChunkId("01990000-0000-7000-8000-000000000005"), relevance: 3 }],
    acceptableAnswers: ["the top 20 candidates", "20"] },
  { questionId: "cross-holdout-calibration", questionRevision: 1, text: "هل تدخل holdout questions في calibration؟", language: "CrossLingual", holdout: false, noAnswer: false,
    slices: { language: "CrossLingual", answerability: "Answerable" },
    relevanceJudgments: [{ documentRevisionId: "01990000-0000-7000-8000-000000000006", chunkId: corpusChunkId("01990000-0000-7000-8000-000000000006"), relevance: 3 }],
    acceptableAnswers: ["لا، تُستبعد", "no, they are excluded"] },
  { questionId: "cross-balanced-mode", questionRevision: 1, text: "What نوع retrieval does Balanced use?", language: "CrossLingual", holdout: false, noAnswer: false,
    slices: { language: "CrossLingual", answerability: "Answerable" },
    relevanceJudgments: [{ documentRevisionId: "01990000-0000-7000-8000-000000000005", chunkId: corpusChunkId("01990000-0000-7000-8000-000000000005"), relevance: 3 }],
    acceptableAnswers: ["hybrid retrieval", "استرجاع هجين"] },
  { questionId: "cross-local-default-holdout", questionRevision: 1, text: "Is الاسترجاع external by default?", language: "CrossLingual", holdout: true, noAnswer: false,
    slices: { language: "CrossLingual", answerability: "Answerable" },
    relevanceJudgments: [{ documentRevisionId: "01990000-0000-7000-8000-000000000004", chunkId: corpusChunkId("01990000-0000-7000-8000-000000000004"), relevance: 3 }],
    acceptableAnswers: ["no, retrieval stays local by default", "لا، يبقى محلياً افتراضياً"] },
  { questionId: "ar-no-answer-price-holdout", questionRevision: 1, text: "ما سعر اشتراك المنصة الشهري؟", language: "Arabic", holdout: true, noAnswer: true,
    slices: { language: "Arabic", answerability: "NoAnswer" }, relevanceJudgments: [], acceptableAnswers: [] },
  { questionId: "en-no-answer-owner", questionRevision: 1, text: "Who founded the indexing vendor?", language: "English", holdout: false, noAnswer: true,
    slices: { language: "English", answerability: "NoAnswer" }, relevanceJudgments: [], acceptableAnswers: [] },
  { questionId: "cross-no-answer-backup", questionRevision: 1, text: "أين يوجد offsite backup؟", language: "CrossLingual", holdout: false, noAnswer: true,
    slices: { language: "CrossLingual", answerability: "NoAnswer" }, relevanceJudgments: [], acceptableAnswers: [] },
  { questionId: "ar-no-answer-retention", questionRevision: 1, text: "كم سنة تُحفظ سجلات البحث؟", language: "Arabic", holdout: false, noAnswer: true,
    slices: { language: "Arabic", answerability: "NoAnswer" }, relevanceJudgments: [], acceptableAnswers: [] },
  { questionId: "en-no-answer-throughput", questionRevision: 1, text: "What is the guaranteed queries-per-second throughput?", language: "English", holdout: false, noAnswer: true,
    slices: { language: "English", answerability: "NoAnswer" }, relevanceJudgments: [], acceptableAnswers: [] },
];

const corpusIdentity = {
  schemaVersion: "retrieval-corpus-revision-v1" as const,
  corpusId: "retrieval-acceptance",
  revision: "retrieval-v1",
  collectionId: "01990000-0000-7000-a000-000000000001",
  collectionRevision: 6,
  documents,
  questions,
};

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze(nested);
  }
  return value;
}

export const RETRIEVAL_ACCEPTANCE_CORPUS: RetrievalCorpusRevision = deepFreeze({
  ...corpusIdentity,
  fingerprint: createHash("sha256").update(JSON.stringify(canonicalizeJson(corpusIdentity))).digest("hex"),
});

/** Binds the exported fixture to IDs assigned by ordinary Artifact and Collection APIs. */
export function bindRetrievalAcceptanceCorpus(input: {
  collection: CollectionView;
  documents: Array<{
    fixtureDocumentRevisionId: string;
    documentRevisionId: string;
    contentSha256: string;
    mediaType: RetrievalCorpusDocumentRevision["mediaType"];
  }>;
}): RetrievalCorpusRevision {
  const template = RETRIEVAL_ACCEPTANCE_CORPUS;
  if (input.collection.currentRevision !== template.documents.length
    || input.collection.memberships.length !== template.documents.length
    || input.documents.length !== template.documents.length) {
    throw new Error("Retrieval Corpus materialization requires exactly six Collection memberships.");
  }
  const realized = new Map<string, RetrievalCorpusDocumentRevision>();
  for (const item of input.documents) {
    const fixture = template.documents.find((document) => document.documentRevisionId === item.fixtureDocumentRevisionId);
    const membership = input.collection.memberships.find((entry) => entry.documentRevisionId === item.documentRevisionId);
    if (!fixture || realized.has(fixture.documentRevisionId) || !membership
      || item.contentSha256 !== fixture.contentSha256
      || !["application/json", "application/vnd.personal-platform.document-ir+json"].includes(item.mediaType)) {
      throw new Error(`Retrieval Corpus document '${item.fixtureDocumentRevisionId}' does not match its pinned fixture.`);
    }
    realized.set(fixture.documentRevisionId, {
      ...fixture, documentRevisionId: item.documentRevisionId, membershipId: membership.id,
      mediaType: item.mediaType,
    });
  }
  const documents = template.documents.map((document) => realized.get(document.documentRevisionId)!);
  const questions = template.questions.map((question) => ({
    ...question,
    relevanceJudgments: question.relevanceJudgments.map((judgment) => {
      const document = realized.get(judgment.documentRevisionId)!;
      const chunk = chunkDocumentIr(validateDocumentIr(JSON.parse(document.content)), document.documentRevisionId).chunks[0];
      if (!chunk) throw new Error(`Retrieval Corpus document '${document.documentRevisionId}' produced no chunk.`);
      return { ...judgment, documentRevisionId: document.documentRevisionId, chunkId: chunk.id };
    }),
  }));
  const identity = {
    schemaVersion: "retrieval-corpus-revision-v1" as const,
    corpusId: template.corpusId,
    revision: `${template.revision}@${input.collection.id}/${input.collection.currentRevision}`,
    previousRevision: template.revision,
    collectionId: input.collection.id,
    collectionRevision: input.collection.currentRevision,
    documents,
    questions,
  };
  return deepFreeze(validateRetrievalCorpusRevision({
    ...identity, fingerprint: createHash("sha256").update(JSON.stringify(canonicalizeJson(identity))).digest("hex"),
  }));
}

export function validateRetrievalCorpusRevision(value: RetrievalCorpusRevision): RetrievalCorpusRevision {
  if (value.schemaVersion !== "retrieval-corpus-revision-v1" || !value.corpusId || !value.revision
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.collectionId)
    || !Number.isInteger(value.collectionRevision) || value.collectionRevision < 1
    || value.documents.length === 0 || value.questions.length === 0) {
    throw new Error("Invalid Retrieval Corpus Revision identity.");
  }
  const documentIds = new Set<string>();
  const memberships = new Set<string>();
  const validChunks = new Map<string, Set<string>>();
  for (const item of value.documents) {
    if (documentIds.has(item.documentRevisionId) || memberships.has(item.membershipId)
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.documentRevisionId)
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.membershipId)
      || !["application/json", "application/vnd.personal-platform.document-ir+json"].includes(item.mediaType)
      || !item.source.trim() || !item.license.spdx.trim() || item.sensitivity !== "Public"
      || createHash("sha256").update(item.content).digest("hex") !== item.contentSha256) {
      throw new Error(`Invalid pinned document revision '${item.documentRevisionId}'.`);
    }
    documentIds.add(item.documentRevisionId);
    memberships.add(item.membershipId);
    const documentIr = validateDocumentIr(JSON.parse(item.content));
    validChunks.set(item.documentRevisionId,
      new Set(chunkDocumentIr(documentIr, item.documentRevisionId).chunks.map((chunk) => chunk.id)));
  }
  const questionIds = new Set<string>();
  for (const question of value.questions) {
    const judgmentKeys = new Set<string>();
    if (questionIds.has(question.questionId) || question.questionRevision < 1 || !question.text.trim()
      || question.noAnswer !== (question.relevanceJudgments.length === 0 && question.acceptableAnswers.length === 0)
      || !["Arabic", "English", "CrossLingual"].includes(question.language)
      || question.acceptableAnswers.some((answer) => !answer.trim())
      || new Set(question.acceptableAnswers.map(normalizeAnswer)).size !== question.acceptableAnswers.length
      || question.relevanceJudgments.some((judgment) => {
        const key = `${judgment.documentRevisionId}/${judgment.chunkId}`;
        const invalid = !documentIds.has(judgment.documentRevisionId)
          || !validChunks.get(judgment.documentRevisionId)?.has(judgment.chunkId)
          || ![1, 2, 3].includes(judgment.relevance) || judgmentKeys.has(key);
        judgmentKeys.add(key);
        return invalid;
      })) {
      throw new Error(`Invalid Retrieval Corpus question '${question.questionId}'.`);
    }
    questionIds.add(question.questionId);
  }
  const { fingerprint: _, ...identity } = value;
  const expected = createHash("sha256").update(JSON.stringify(canonicalizeJson(identity))).digest("hex");
  if (expected !== value.fingerprint) throw new Error("Retrieval Corpus Revision fingerprint mismatch.");
  return value;
}

/** Consumed Core plus two frozen multi-support regression probes; new probes cannot calibrate. */
export function buildSelectedSupportCorpus(base: RetrievalCorpusRevision): RetrievalCorpusRevision {
  validateRetrievalCorpusRevision(base);
  const judgments = ["ar-deletion", "en-reindex", "cross-resources"].map(id => {
    const question = base.questions.find(item => item.questionId === id);
    if (!question || question.relevanceJudgments.length !== 1) throw new Error("Selected support corpus requires the pinned Core judgments.");
    return { ...question.relevanceJudgments[0]! };
  });
  const extra: RetrievalCorpusQuestion[] = [
    { questionId: "selected-multi-ar", questionRevision: 1,
      text: "متى يُحجب المستند المحذوف، ومتى تُرقّى نسخة الفهرس الجديدة، وكيف تُعرض قياسات زمن الاستجابة والذاكرة؟",
      language: "Arabic", holdout: true, noAnswer: false,
      slices: { language: "Arabic", answerability: "Answerable" }, relevanceJudgments: judgments,
      acceptableAnswers: ["الحجب فور طلب الحذف؛ ترقية الفهرس بعد التحقق من عدد النقاط؛ زمن الاستجابة والذاكرة محوران مستقلان."] },
    { questionId: "selected-multi-en", questionRevision: 1,
      text: "When is a deleted document hidden, when is a rebuilt generation promoted, and how are latency and memory reported?",
      language: "English", holdout: true, noAnswer: false,
      slices: { language: "English", answerability: "Answerable" }, relevanceJudgments: judgments,
      acceptableAnswers: ["Hidden immediately on deletion request; promoted after point-count verification; latency and memory are separate axes."] },
  ];
  const { fingerprint: _, ...source } = base;
  const identity = { ...source, revision: `${base.revision}+selected-support-v1`, questions: [...base.questions, ...extra] };
  return deepFreeze(validateRetrievalCorpusRevision({ ...identity,
    fingerprint: createHash("sha256").update(JSON.stringify(canonicalizeJson(identity))).digest("hex") }));
}

export interface RetrievalBenchmarkEnvironment {
  platform: string;
  runtime: string;
  cpuModel: string;
  memoryBytes: number;
}

export type RetrievalBenchmarkVariantId = "no-rerank" | "bge-fp32-native" | "minilm-l6-v6";

export interface RetrievalAcceptanceManifest {
  schemaVersion: "retrieval-acceptance-manifest-v1" | "retrieval-selected-manifest-v1";
  corpusId: string;
  corpusRevision: string;
  corpusFingerprint: string;
  collectionId: string;
  collectionRevision: number;
  embeddingSpace: EmbeddingSpace;
  lexicalSpace: LexicalSpace;
  k: number;
  repetitionCount: number;
  relevancePolicy?: { revision: "vector-cosine-threshold-v1"; minimumVectorScore: number };
  variants: Array<{ variantId: RetrievalBenchmarkVariantId; profileRevision: string; rerank: boolean; rerankTopN?: 20; rerankModel?: string; rerankModelRevision?: string }>;
  resourceProtocol: { revision: "retrieval-fixed-resource-v1" | "retrieval-selected-resource-v1"; mode: "warm"; warmupRunsPerVariant: number; scheduling?: "balanced-variant-blocks"; concurrencyLimit: 1; environment: RetrievalBenchmarkEnvironment };
  fingerprint: string;
}

export function buildRetrievalAcceptanceManifest(input: {
  environment: RetrievalBenchmarkEnvironment; repetitionCount?: number; k?: number; corpus?: RetrievalCorpusRevision;
  relevancePolicy?: RetrievalAcceptanceManifest["relevancePolicy"];
}): RetrievalAcceptanceManifest {
  const corpus = validateRetrievalCorpusRevision(input.corpus ?? RETRIEVAL_ACCEPTANCE_CORPUS);
  const repetitionCount = input.repetitionCount ?? 3;
  const k = input.k ?? 10;
  if (!Number.isInteger(repetitionCount) || repetitionCount < 2 || !Number.isInteger(k) || k < 1) {
    throw new Error("Retrieval benchmark repetitionCount must be at least 2 and k must be a positive integer.");
  }
  if (!input.environment.platform.trim() || !input.environment.runtime.trim()
    || !input.environment.cpuModel.trim() || !Number.isSafeInteger(input.environment.memoryBytes)
    || input.environment.memoryBytes <= 0) throw new Error("Retrieval benchmark environment is incomplete.");
  if (input.relevancePolicy && (input.relevancePolicy.revision !== "vector-cosine-threshold-v1"
    || !Number.isFinite(input.relevancePolicy.minimumVectorScore)
    || input.relevancePolicy.minimumVectorScore < -1 || input.relevancePolicy.minimumVectorScore > 1)) {
    throw new Error("Retrieval relevance policy is invalid.");
  }
  const identity = {
    schemaVersion: "retrieval-acceptance-manifest-v1" as const,
    corpusId: corpus.corpusId,
    corpusRevision: corpus.revision,
    corpusFingerprint: corpus.fingerprint,
    collectionId: corpus.collectionId,
    collectionRevision: corpus.collectionRevision,
    embeddingSpace: BALANCED_RETRIEVAL_PROFILE.embeddingSpace,
    lexicalSpace: DEFAULT_LEXICAL_SPACE,
    k, repetitionCount,
    ...(input.relevancePolicy ? { relevancePolicy: { ...input.relevancePolicy } } : {}),
    variants: [
      { variantId: "no-rerank" as const, profileRevision: BALANCED_RETRIEVAL_PROFILE.revision, rerank: false },
      { variantId: "bge-fp32-native" as const, profileRevision: QUALITY_RETRIEVAL_PROFILE.revision,
        rerank: true, rerankTopN: 20 as const, rerankModel: QUALITY_RETRIEVAL_PROFILE.rerank!.model,
        rerankModelRevision: QUALITY_RETRIEVAL_PROFILE.rerank!.modelRevision },
    ],
    resourceProtocol: { revision: "retrieval-fixed-resource-v1" as const, mode: "warm" as const,
      warmupRunsPerVariant: 1 as const, concurrencyLimit: 1 as const, environment: input.environment },
  };
  return { ...identity, fingerprint: createHash("sha256").update(JSON.stringify(canonicalizeJson(identity))).digest("hex") };
}

/** Full current-profile comparison with one excluded warmup per measured block. */
export function buildSelectedRetrievalManifest(input: {
  environment: RetrievalBenchmarkEnvironment; repetitionCount?: number; corpus?: RetrievalCorpusRevision;
}): RetrievalAcceptanceManifest {
  const fixed = buildRetrievalAcceptanceManifest({ ...input, k: 20 });
  const { fingerprint: _, ...base } = fixed;
  const identity = {
    ...base,
    schemaVersion: "retrieval-selected-manifest-v1" as const,
    resourceProtocol: { ...base.resourceProtocol, revision: "retrieval-selected-resource-v1" as const,
      scheduling: "balanced-variant-blocks" as const, warmupRunsPerVariant: base.repetitionCount },
    variants: [QUALITY_RETRIEVAL_PROFILE, BALANCED_RETRIEVAL_PROFILE].map(profile => ({
      variantId: (profile.name === "Quality" ? "bge-fp32-native" : "minilm-l6-v6") as RetrievalBenchmarkVariantId,
      profileRevision: profile.revision, rerank: true, rerankTopN: 20 as const,
      rerankModel: profile.rerank!.model, rerankModelRevision: profile.rerank!.modelRevision,
    })),
  };
  return { ...identity, fingerprint: createHash("sha256").update(JSON.stringify(canonicalizeJson(identity))).digest("hex") };
}

const benchmarkProfile = (id: RetrievalBenchmarkVariantId): RetrievalProfileName => {
  if (id === "no-rerank") return "Balanced";
  if (id === "bge-fp32-native") return "Quality";
  if (id === "minilm-l6-v6") return "Balanced";
  throw new Error("Historical retrieval variants are retained as evidence, not active search profiles.");
};

export interface RetrievalBenchmarkRun {
  questionId: string;
  variantId: RetrievalBenchmarkVariantId;
  repetitionIndex: number;
  durationMilliseconds: number;
  resources: { cpuMilliseconds: number; peakMemoryBytes: number; temporaryStorageBytes: number };
  embeddingSpace: EmbeddingSpace;
  collectionRevision: number;
  hits: RetrievalHit[];
  answer?: string;
  traceId?: string;
  gateEvidence: { indexCurrent: boolean; reindexVerified: boolean; deletedDocumentRevisionIds: string[] };
}

export interface RetrievalAcceptanceRunnerDependencies {
  getCollection(collectionId: string): Promise<CollectionView>;
  search(input: {
    collectionId: string; query: string; limit: number; profile: RetrievalProfileName;
    enableRerank: boolean; embeddingSpace: EmbeddingSpace; lexicalSpace: LexicalSpace; requireCurrent: true;
    minimumVectorScore?: number;
  }): Promise<{ hits: RetrievalHit[]; warnings?: string[]; traceId?: string; answerSupport?: RetrievalAnswerSupport }>;
  getDocumentState(documentRevisionId: string): Promise<{ available: boolean; contentSha256: string; mediaType: string }>;
  measure<T>(action: () => Promise<T>): Promise<{
    result: T; durationMilliseconds: number;
    resources: RetrievalBenchmarkRun["resources"];
  }>;
  answer?(input: { question: RetrievalCorpusQuestion; hits: RetrievalHit[] }): Promise<string | undefined>;
}

/** Executes the pinned comparison only through the Collection read/search public seams. */
export async function runRetrievalAcceptanceBenchmark(
  manifest: RetrievalAcceptanceManifest,
  dependencies: RetrievalAcceptanceRunnerDependencies,
  corpus: RetrievalCorpusRevision = RETRIEVAL_ACCEPTANCE_CORPUS,
): Promise<RetrievalAcceptanceReport> {
  validateRetrievalAcceptanceManifest(manifest, corpus);
  const collection = await dependencies.getCollection(manifest.collectionId);
  const reindexVerified = collection.syncStatus === "Current" && collection.lag === 0
    && collection.indexedRevision === manifest.collectionRevision && Boolean(collection.activeIndex)
    && collection.reconciliation?.pendingOperations === 0
    && collection.reconciliation.failedOperations === 0
    && collection.activeIndex?.embeddingSpaceId === manifest.embeddingSpace.id
    && collection.activeIndex.pointCount === corpus.documents.length;
  if (collection.currentRevision !== manifest.collectionRevision || !reindexVerified) {
    throw new Error("Retrieval reindex gate requires the pinned current Collection Revision and an active verified generation.");
  }
  const expectedMembers = new Map(corpus.documents.map((item) => [item.documentRevisionId, item]));
  if (collection.id !== manifest.collectionId || collection.memberships.length !== expectedMembers.size
    || collection.memberships.some((membership) => {
      const pinned = expectedMembers.get(membership.documentRevisionId);
      return !pinned || pinned.membershipId !== membership.id;
    })) throw new Error("Collection memberships do not match the pinned Retrieval Corpus.");
  const verifyDocuments = async () => {
    for (const item of corpus.documents) {
      const state = await dependencies.getDocumentState(item.documentRevisionId);
      if (!state.available || state.contentSha256 !== item.contentSha256 || state.mediaType !== item.mediaType) {
        throw new Error(`Document Revision '${item.documentRevisionId}' is deleted or does not match the pinned content.`);
      }
    }
  };
  await verifyDocuments();
  const searchVariant = async (question: RetrievalCorpusQuestion, variant: RetrievalAcceptanceManifest["variants"][number]) => {
    const result = await dependencies.search({
      collectionId: manifest.collectionId, query: question.text, limit: manifest.k,
      profile: benchmarkProfile(variant.variantId), enableRerank: variant.rerank,
      embeddingSpace: manifest.embeddingSpace, lexicalSpace: manifest.lexicalSpace, requireCurrent: true,
      ...(manifest.relevancePolicy ? { minimumVectorScore: manifest.relevancePolicy.minimumVectorScore } : {}),
    });
    if (result.warnings?.length) throw new Error(`Retrieval search reported warnings for '${variant.variantId}': ${result.warnings.join("; ")}`);
    if (manifest.schemaVersion === "retrieval-selected-manifest-v1" &&
      (JSON.stringify(canonicalizeJson(result.answerSupport)) !== JSON.stringify(canonicalizeJson(RETRIEVAL_ANSWER_SUPPORT)))) {
      throw new Error("Selected retrieval must preserve the unverified answer-support contract.");
    }
    return result;
  };
  const warmupQuestion = corpus.questions.find((question) => !question.holdout)!;
  const runs: RetrievalBenchmarkRun[] = [];
  const measureQuestion = async (question: RetrievalCorpusQuestion, variant: RetrievalAcceptanceManifest["variants"][number], repetitionIndex: number) => {
    const measured = await dependencies.measure(() => searchVariant(question, variant));
    const answer = dependencies.answer ? await dependencies.answer({ question, hits: measured.result.hits }) : undefined;
    runs.push({
      questionId: question.questionId, variantId: variant.variantId, repetitionIndex,
      durationMilliseconds: measured.durationMilliseconds, resources: measured.resources,
      embeddingSpace: manifest.embeddingSpace, collectionRevision: collection.currentRevision,
      hits: measured.result.hits,
      ...(measured.result.traceId ? { traceId: measured.result.traceId } : {}),
      ...(answer === undefined ? {} : { answer }),
      gateEvidence: { indexCurrent: true, reindexVerified: true, deletedDocumentRevisionIds: [] },
    });
  };
  if (manifest.schemaVersion === "retrieval-selected-manifest-v1") {
    // E5 plus one reranker fit #97's cap of two. Warm each balanced block after
    // a model switch so cold reloads cannot masquerade as warm measurements.
    for (let repetition = 1; repetition <= manifest.repetitionCount; repetition++) {
      const variants = repetition % 2 ? manifest.variants : [...manifest.variants].reverse();
      for (const variant of variants) {
        await searchVariant(warmupQuestion, variant);
        for (const question of corpus.questions) await measureQuestion(question, variant, repetition);
      }
    }
  } else {
    for (const variant of manifest.variants) await searchVariant(warmupQuestion, variant);
    for (let repetition = 1; repetition <= manifest.repetitionCount; repetition++) {
      for (const [questionIndex, question] of corpus.questions.entries()) {
        const variants = (repetition + questionIndex) % 2 === 0 ? manifest.variants : [...manifest.variants].reverse();
        for (const variant of variants) await measureQuestion(question, variant, repetition);
      }
    }
  }
  await verifyDocuments();
  const after = await dependencies.getCollection(manifest.collectionId);
  if (after.currentRevision !== collection.currentRevision || after.syncStatus !== "Current" || after.lag !== 0
    || after.activeIndex?.generationId !== collection.activeIndex?.generationId
    || after.activeIndex?.embeddingSpaceId !== manifest.embeddingSpace.id
    || after.activeIndex?.pointCount !== corpus.documents.length
    || after.indexedRevision !== manifest.collectionRevision
    || JSON.stringify(after.memberships.map(item => ({ id: item.id, documentRevisionId: item.documentRevisionId })).sort((a, b) => a.id.localeCompare(b.id)))
      !== JSON.stringify(collection.memberships.map(item => ({ id: item.id, documentRevisionId: item.documentRevisionId })).sort((a, b) => a.id.localeCompare(b.id)))
    || after.reconciliation?.pendingOperations !== 0 || after.reconciliation.failedOperations !== 0) {
    throw new Error("Retrieval Collection binding changed during measurement.");
  }
  return evaluateRetrievalAcceptance(manifest, runs, corpus);
}

interface Distribution { p50: number; p95: number }
interface RetrievalVariantReport {
  variantId: string;
  quality: { recallAtK: number; mrr: number; ndcgAtK: number; acceptableAnswerRate: number | null };
  noAnswer: { questionCount: number; falsePositiveRate: number };
  latency: { p50Milliseconds: number; p95Milliseconds: number };
  resources: { cpuMilliseconds: Distribution; peakMemoryBytes: Distribution; temporaryStorageBytes: Distribution };
}

export interface RetrievalAcceptanceReport {
  schemaVersion: "retrieval-acceptance-report-v1" | "retrieval-selected-report-v1";
  manifestFingerprint: string;
  corpusFingerprint: string;
  variants: RetrievalVariantReport[];
  calibration: { thresholdEligibleQuestionIds: string[]; measuredHoldoutQuestionIds: string[]; variants: RetrievalVariantReport[] };
  measurements: Array<{ questionId: string; variantId: string; repetitionIndex: number; traceId: string | null; metrics: Record<string, number | null> }>;
  fingerprint: string;
}

function percentile(values: number[], percentileValue: number): number {
  if (values.length === 0) return 0;
  const ordered = [...values].sort((a, b) => a - b);
  const position = (ordered.length - 1) * percentileValue;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return ordered[lower]! + (ordered[upper]! - ordered[lower]!) * (position - lower);
}

const distribution = (values: number[]): Distribution => ({ p50: percentile(values, 0.5), p95: percentile(values, 0.95) });
const normalizeAnswer = (value: string): string => value.normalize("NFKC").toLocaleLowerCase().replace(/[\p{P}\p{S}]/gu, " ").replace(/\s+/g, " ").trim();

function validateRetrievalAcceptanceManifest(manifest: RetrievalAcceptanceManifest, corpus: RetrievalCorpusRevision): void {
  validateRetrievalCorpusRevision(corpus);
  const { fingerprint: suppliedFingerprint, ...manifestIdentity } = manifest;
  const computedFingerprint = createHash("sha256").update(JSON.stringify(canonicalizeJson(manifestIdentity))).digest("hex");
  const selected = manifest.schemaVersion === "retrieval-selected-manifest-v1";
  const expected = selected ? buildSelectedRetrievalManifest({
    environment: manifest.resourceProtocol.environment, repetitionCount: manifest.repetitionCount, corpus,
  }) : buildRetrievalAcceptanceManifest({
    environment: manifest.resourceProtocol.environment, repetitionCount: manifest.repetitionCount, k: manifest.k, corpus,
    ...(manifest.relevancePolicy ? { relevancePolicy: manifest.relevancePolicy } : {}),
  });
  const expectedVariants = JSON.stringify(expected.variants);
  if (manifest.schemaVersion !== expected.schemaVersion || (selected && (manifest.k !== 20 || manifest.relevancePolicy))
    || suppliedFingerprint !== computedFingerprint || JSON.stringify(manifest.variants) !== expectedVariants
    || manifest.resourceProtocol.revision !== expected.resourceProtocol.revision || manifest.resourceProtocol.mode !== "warm"
    || manifest.resourceProtocol.warmupRunsPerVariant !== expected.resourceProtocol.warmupRunsPerVariant
    || manifest.resourceProtocol.scheduling !== expected.resourceProtocol.scheduling || manifest.resourceProtocol.concurrencyLimit !== 1
    || manifest.corpusId !== corpus.corpusId
    || manifest.corpusRevision !== corpus.revision
    || manifest.corpusFingerprint !== corpus.fingerprint
    || manifest.collectionId !== corpus.collectionId
    || manifest.collectionRevision !== corpus.collectionRevision) {
    throw new Error("Benchmark manifest does not pin the exported Corpus and fixed-resource comparison.");
  }
  assertEmbeddingSpacesMatch(BALANCED_RETRIEVAL_PROFILE.embeddingSpace, manifest.embeddingSpace);
  assertLexicalSpacesMatch(BALANCED_RETRIEVAL_PROFILE.lexicalSpace, manifest.lexicalSpace);
}

export function evaluateRetrievalAcceptance(
  manifest: RetrievalAcceptanceManifest,
  runs: RetrievalBenchmarkRun[],
  corpus: RetrievalCorpusRevision = RETRIEVAL_ACCEPTANCE_CORPUS,
): RetrievalAcceptanceReport {
  validateRetrievalAcceptanceManifest(manifest, corpus);
  const expectedCount = corpus.questions.length * manifest.variants.length * manifest.repetitionCount;
  if (runs.length !== expectedCount) throw new Error(`Retrieval benchmark requires exactly ${expectedCount} runs.`);
  const documentById = new Map(corpus.documents.map((item) => [item.documentRevisionId, item]));
  const validChunks = new Map(corpus.documents.map((item) =>
    [item.documentRevisionId, new Set(chunkDocumentIr(JSON.parse(item.content) as DocumentIr, item.documentRevisionId)
      .chunks.map((chunk) => chunk.id))] as const));
  const questionById = new Map(corpus.questions.map((item) => [item.questionId, item]));
  const cells = new Set<string>();
  for (const run of runs) {
    const question = questionById.get(run.questionId);
    const variant = manifest.variants.find((item) => item.variantId === run.variantId);
    const cell = `${run.questionId}/${run.variantId}/${run.repetitionIndex}`;
    if (!question || !variant || run.repetitionIndex < 1 || run.repetitionIndex > manifest.repetitionCount || cells.has(cell)) {
      throw new Error(`Unexpected or duplicate Retrieval benchmark run '${cell}'.`);
    }
    if (![run.durationMilliseconds, run.resources.cpuMilliseconds, run.resources.peakMemoryBytes,
      run.resources.temporaryStorageBytes].every((value) => Number.isFinite(value) && value >= 0)
      || run.hits.length > manifest.k) throw new Error(`Invalid Retrieval measurement for '${cell}'.`);
    cells.add(cell);
    try { assertEmbeddingSpacesMatch(manifest.embeddingSpace, run.embeddingSpace); }
    catch { throw new Error(`Embedding Space isolation failed for '${cell}'.`); }
    if (run.collectionRevision !== manifest.collectionRevision || !run.gateEvidence.indexCurrent) throw new Error(`Retrieval index-current gate failed for '${cell}'.`);
    if (!run.gateEvidence.reindexVerified) throw new Error(`Retrieval reindex gate failed for '${cell}'.`);
    const hitChunks = new Set<string>();
    for (const hit of run.hits) {
      if (manifest.relevancePolicy && (!Number.isFinite(hit.stages?.vector?.score)
        || hit.stages!.vector!.score < manifest.relevancePolicy.minimumVectorScore)) {
        throw new Error(`Retrieval relevance policy was not applied for '${cell}'.`);
      }
      const pinned = documentById.get(hit.documentRevisionId);
      if (!pinned || hit.collectionId !== manifest.collectionId || hit.collectionRevision !== manifest.collectionRevision
        || hit.membershipId !== pinned.membershipId || !validChunks.get(hit.documentRevisionId)?.has(hit.chunkId)) {
        throw new Error(`Retrieval hit provenance failed for '${cell}'.`);
      }
      if (hitChunks.has(hit.chunkId)) throw new Error(`Duplicate Retrieval hit '${hit.chunkId}' in '${cell}'.`);
      hitChunks.add(hit.chunkId);
      if (run.gateEvidence.deletedDocumentRevisionIds.includes(hit.documentRevisionId)) {
        throw new Error(`Retrieval deletion gate failed for '${cell}'.`);
      }
    }
  }

  const summarizeVariants = (includedRuns: RetrievalBenchmarkRun[]) => manifest.variants.map((variant): RetrievalVariantReport => {
    const variantRuns = includedRuns.filter((run) => run.variantId === variant.variantId);
    const answerable = variantRuns.filter((run) => !questionById.get(run.questionId)!.noAnswer);
    const noAnswer = variantRuns.filter((run) => questionById.get(run.questionId)!.noAnswer);
    let recall = 0; let reciprocalRank = 0; let ndcg = 0; let acceptable = 0;
    for (const run of answerable) {
      const question = questionById.get(run.questionId)!;
      const judgments = new Map(question.relevanceJudgments.map((item) => [item.chunkId, item.relevance]));
      const hits = run.hits.slice(0, manifest.k);
      const relevantRetrieved = new Set(hits.filter((hit) => judgments.has(hit.chunkId)).map((hit) => hit.chunkId)).size;
      recall += relevantRetrieved / judgments.size;
      const first = hits.findIndex((hit) => judgments.has(hit.chunkId));
      reciprocalRank += first < 0 ? 0 : 1 / (first + 1);
      const dcg = hits.reduce((sum, hit, index) => sum + ((2 ** (judgments.get(hit.chunkId) ?? 0)) - 1) / Math.log2(index + 2), 0);
      const ideal = [...judgments.values()].sort((a, b) => b - a).slice(0, manifest.k)
        .reduce((sum, relevance, index) => sum + ((2 ** relevance) - 1) / Math.log2(index + 2), 0);
      ndcg += ideal === 0 ? 0 : dcg / ideal;
      const normalized = normalizeAnswer(run.answer ?? "");
      if (question.acceptableAnswers.some((answer) => normalizeAnswer(answer) === normalized)) acceptable += 1;
    }
    const noAnswerFalsePositives = noAnswer.filter((run) => run.hits.length > 0 || Boolean(run.answer?.trim())).length;
    return {
      variantId: variant.variantId,
      quality: {
        recallAtK: recall / answerable.length,
        mrr: reciprocalRank / answerable.length,
        ndcgAtK: ndcg / answerable.length,
        acceptableAnswerRate: answerable.every(run => run.answer !== undefined) ? acceptable / answerable.length : null,
      },
      noAnswer: { questionCount: new Set(noAnswer.map((run) => run.questionId)).size,
        falsePositiveRate: noAnswerFalsePositives / noAnswer.length },
      latency: { p50Milliseconds: percentile(variantRuns.map((run) => run.durationMilliseconds), 0.5), p95Milliseconds: percentile(variantRuns.map((run) => run.durationMilliseconds), 0.95) },
      resources: {
        cpuMilliseconds: distribution(variantRuns.map((run) => run.resources.cpuMilliseconds)),
        peakMemoryBytes: distribution(variantRuns.map((run) => run.resources.peakMemoryBytes)),
        temporaryStorageBytes: distribution(variantRuns.map((run) => run.resources.temporaryStorageBytes)),
      },
    };
  });
  const variants = summarizeVariants(runs);
  const thresholdEligibleQuestionIds = corpus.questions.filter((item) => !item.holdout).map((item) => item.questionId);
  const calibrationVariants = summarizeVariants(runs.filter((run) => thresholdEligibleQuestionIds.includes(run.questionId)));
  const identity = {
    schemaVersion: manifest.schemaVersion === "retrieval-selected-manifest-v1"
      ? "retrieval-selected-report-v1" as const : "retrieval-acceptance-report-v1" as const,
    manifestFingerprint: manifest.fingerprint,
    corpusFingerprint: manifest.corpusFingerprint,
    variants,
    measurements: runs.map(run => {
      const summary = summarizeVariants([run]).find(item => item.variantId === run.variantId)!;
      const question = questionById.get(run.questionId)!;
      const noAnswer = question.noAnswer;
      const gold = question.relevanceJudgments.filter(item => item.relevance > 0);
      const retained = new Set(run.hits.slice(0, manifest.k).map(hit => hit.chunkId));
      const goldCount = gold.filter(item => retained.has(item.chunkId)).length;
      return { questionId: run.questionId, variantId: run.variantId, repetitionIndex: run.repetitionIndex,
        traceId: run.traceId ?? null, metrics: {
          recallAtK: noAnswer ? null : summary.quality.recallAtK,
          mrr: noAnswer ? null : summary.quality.mrr, ndcgAtK: noAnswer ? null : summary.quality.ndcgAtK,
          falsePositiveRate: noAnswer ? summary.noAnswer.falsePositiveRate : null,
          ...(manifest.schemaVersion === "retrieval-selected-manifest-v1" ? {
            firstCorrect: noAnswer ? null : Number(gold.some(item => item.chunkId === run.hits[0]?.chunkId)),
            completeSupport: noAnswer ? null : Number(goldCount === gold.length),
            answerableRejectionRate: noAnswer ? null : Number(run.hits.length === 0),
          } : {}),
          durationMilliseconds: run.durationMilliseconds, ...run.resources,
        } };
    }),
    calibration: {
      thresholdEligibleQuestionIds,
      measuredHoldoutQuestionIds: corpus.questions.filter((item) => item.holdout).map((item) => item.questionId),
      variants: calibrationVariants,
    },
  };
  return { ...identity, fingerprint: createHash("sha256").update(JSON.stringify(canonicalizeJson(identity))).digest("hex") };
}

export function evaluateRetrievalPromotion(report: RetrievalAcceptanceReport, request: {
  requestedVariantId: string;
  explicitOwnerAction?: boolean;
  calibratedGates?: { sourceReportFingerprint: string; qualityPassed: boolean; resourcePassed: boolean };
}): { eligible: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!request.explicitOwnerAction) reasons.push("Promotion requires an explicit Owner action.");
  if (!request.calibratedGates || request.calibratedGates.sourceReportFingerprint !== report.fingerprint) {
    reasons.push("Promotion requires gates calibrated from this immutable report.");
  } else {
    if (!request.calibratedGates.qualityPassed) reasons.push("The independent quality gate did not pass.");
    if (!request.calibratedGates.resourcePassed) reasons.push("The independent resource gate did not pass.");
  }
  const baseline = report.calibration.variants.find((item) => item.variantId === "no-rerank");
  const candidate = report.calibration.variants.find((item) => item.variantId === request.requestedVariantId);
  const { fingerprint: reportFingerprint, ...reportIdentity } = report;
  if (reportFingerprint !== createHash("sha256").update(JSON.stringify(canonicalizeJson(reportIdentity))).digest("hex")) {
    reasons.push("The Retrieval Acceptance Report fingerprint is invalid.");
  }
  if (request.requestedVariantId !== "bge-fp32-native" || !baseline || !candidate || (candidate.quality.recallAtK <= baseline.quality.recallAtK
    && candidate.quality.mrr <= baseline.quality.mrr && candidate.quality.ndcgAtK <= baseline.quality.ndcgAtK
    && (candidate.quality.acceptableAnswerRate === null || baseline.quality.acceptableAnswerRate === null
      || candidate.quality.acceptableAnswerRate <= baseline.quality.acceptableAnswerRate)
    && candidate.noAnswer.falsePositiveRate >= baseline.noAnswer.falsePositiveRate)) {
    reasons.push("The candidate demonstrated no retrieval-quality value over the no-rerank comparison baseline.");
  }
  return { eligible: reasons.length === 0, reasons };
}
