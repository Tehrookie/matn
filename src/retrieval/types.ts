import type { DocumentIr } from "../documents/document-ir.js";

export class RetrievalError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "RetrievalError";
  }
}

export interface EmbeddingSpace {
  id: string;
  model: string;
  modelRevision: string;
  passagePrefix: string;
  queryPrefix: string;
  dimensions: number;
  distanceMetric: "Cosine";
  maxTokens: number;
  pooling: "mean";
  normalization: "l2";
  fileHashes: Record<string, string>;
}

export interface ChunkSetChunk {
  id: string;
  chunkIndex: number;
  text: string;
  pageIndex?: number | undefined;
  pageLabel?: string | undefined;
  regionIds: string[];
  elementIds: string[];
  tokenEstimate: number;
}

export interface ChunkSetArtifact {
  schemaVersion: "chunk-set-v1";
  strategy: ({
    id: "document-ir-elements-v1";
    revision: "chunk-strategy-elements-v1" | "chunk-strategy-elements-v2";
  } | {
    id: "plain-text-v1";
    revision: "chunk-strategy-plain-text-v1";
  }) & {
    maxTokens: number;
    overlapTokens: number;
  };
  documentRevisionId: string;
  chunks: ChunkSetChunk[];
}

export interface EmbeddingSetVector {
  chunkId: string;
  chunkIndex: number;
  vector: number[];
}

export interface EmbeddingSetArtifact {
  schemaVersion: "embedding-set-v1";
  embeddingSpace: EmbeddingSpace;
  chunkSetArtifactId: string;
  documentRevisionId: string;
  embeddings: EmbeddingSetVector[];
}

export interface CollectionRecord {
  id: string;
  name: string;
  description?: string | undefined;
  currentRevision: number;
  createdAt: Date;
  updatedAt: Date;
}

export type CollectionSummary = Pick<CollectionRecord, "id" | "name" | "currentRevision">;

export interface CollectionRevisionRecord {
  id: string;
  collectionId: string;
  revisionNumber: number;
  createdAt: Date;
}

export interface CollectionMembershipRecord {
  id: string;
  collectionId: string;
  collectionRevisionId: string;
  documentRevisionId: string;
  chunkSetArtifactId: string;
  embeddingSetArtifactId: string;
  addedAt: Date;
}

export interface IndexGenerationRecord {
  id: string;
  collectionId: string;
  collectionRevisionId: string;
  collectionRevisionNumber?: number | undefined;
  generationNumber: number;
  embeddingSpaceId: string;
  embeddingSpace: EmbeddingSpace;
  qdrantCollectionName: string;
  status: "Building" | "Active" | "Superseded" | "Failed";
  pointCount: number;
  createdAt: Date;
  completedAt?: Date | undefined;
}

export interface ActiveIndexBindingRecord {
  collectionId: string;
  indexGenerationId: string;
  bindingVersion: number;
  boundAt: Date;
}

export interface RetrievalStageScore {
  rank: number;
  score: number;
  ordering?: { revision: string; nativeRank: number; upstreamRank: number;
    fallbackApplied: boolean; reason: string };
}

export interface RetrievalHitStages {
  vector?: RetrievalStageScore | undefined;
  lexical?: RetrievalStageScore | undefined;
  fusion?: RetrievalStageScore | undefined;
  rerank?: RetrievalStageScore | undefined;
}

export interface RetrievalHit {
  collectionId: string;
  collectionRevision: number;
  membershipId: string;
  documentRevisionId: string;
  chunkId: string;
  text: string;
  pageIndex?: number | undefined;
  pageLabel?: string | undefined;
  regionIds: string[];
  score: number;
  rank: number;
  stages?: RetrievalHitStages | undefined;
}

export interface RetrievalTraceTimings {
  totalMs: number;
  vectorMs?: number | undefined;
  lexicalMs?: number | undefined;
  fusionMs?: number | undefined;
  rerankMs?: number | undefined;
}

export interface RetrievalTraceCandidate {
  chunkId: string;
  documentRevisionId: string;
  membershipId: string;
  text: string;
  stages?: RetrievalHitStages | undefined;
  score: number;
  rank: number;
}

/** Retrieval supplies candidates; it never establishes whether they answer the query. */
export interface RetrievalAnswerSupport {
  revision: "retrieval-answer-support-v1";
  status: "Unverified";
  reason: "No answer-verification Capability executed";
}

export const RETRIEVAL_ANSWER_SUPPORT: Readonly<RetrievalAnswerSupport> = Object.freeze({
  revision: "retrieval-answer-support-v1",
  status: "Unverified",
  reason: "No answer-verification Capability executed",
});

export interface RetrievalSearchResult {
  hits: RetrievalHit[];
  traceId: string;
  answerSupport: RetrievalAnswerSupport;
  warnings?: string[] | undefined;
}

export interface RetrievalTraceRecord {
  id: string;
  collectionId: string;
  collectionRevisionId: string;
  indexGenerationId: string;
  embeddingSpaceId: string;
  lexicalSpaceId?: string | undefined;
  profileId?: string | undefined;
  profileRevision?: string | undefined;
  mode?: "vector" | "lexical" | "hybrid" | undefined;
  queryText: string;
  hitCount: number;
  hits: RetrievalHit[];
  candidates?: RetrievalTraceCandidate[] | undefined;
  timings?: RetrievalTraceTimings | undefined;
  warnings?: string[] | undefined;
  answerSupport?: RetrievalAnswerSupport | undefined;
  relevancePolicy?: {
    revision: "vector-cosine-threshold-v1";
    minimumVectorScore: number;
    candidateCount: number;
    acceptedCount: number;
  } | undefined;
  createdAt: Date;
}

export interface ReconciliationOperationRecord {
  id: string;
  collectionId: string;
  documentRevisionId: string;
  membershipIdentityId?: string | undefined;
  operationKind: "MembershipRemoval" | "ArtifactDeletion";
  status: "Pending" | "Completed" | "Failed";
  pointsDeleted: number;
  attempts: number;
  lastError?: string | undefined;
  createdAt: Date;
  completedAt?: Date | undefined;
}

export interface CollectionReconciliationSummary {
  pendingOperations: number;
  failedOperations: number;
  lastReconciledAt?: string | undefined;
}

export interface ReconcileResult {
  reconciledCount: number;
  errorsCount: number;
  operations: ReconciliationOperationRecord[];
}

export interface CollectionView {
  schemaVersion: "collection-v1";
  id: string;
  name: string;
  description?: string | undefined;
  currentRevision: number;
  resourceVersion: number;
  memberships: Array<{
    id: string;
    documentRevisionId: string;
    chunkSetArtifactId: string;
    embeddingSetArtifactId: string;
    addedAt: string;
  }>;
  activeIndex?: {
    generationId: string;
    generationNumber: number;
    embeddingSpaceId: string;
    pointCount: number;
    boundAt: string;
  } | undefined;
  syncStatus: "Current" | "Lagging" | "Building" | "NoIndex";
  lag: number;
  indexedRevision?: number | undefined;
  reconciliation?: CollectionReconciliationSummary | undefined;
  allowedActions: string[];
  createdAt: string;
  updatedAt: string;
}
