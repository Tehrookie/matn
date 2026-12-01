import {
  type ActiveIndexBindingRecord,
  type CollectionMembershipRecord,
  type CollectionRecord,
  type CollectionRevisionRecord,
  type CollectionSummary,
  type EmbeddingSpace,
  type IndexGenerationRecord,
  type ReconciliationOperationRecord,
  type RetrievalHit,
  type RetrievalTraceRecord,
  type RetrievalTraceCandidate,
  type RetrievalTraceTimings,
} from "./types.js";

export interface RetrievalRepository {
  createCollection(input: {
    id: string;
    name: string;
    description?: string | undefined;
    createdAt: Date;
  }): Promise<CollectionRecord>;

  getCollection(id: string): Promise<CollectionRecord | null>;

  listCollections(): Promise<CollectionSummary[]>;

  getCurrentRevision(collectionId: string): Promise<CollectionRevisionRecord | null>;

  getMemberships(collectionRevisionId: string): Promise<CollectionMembershipRecord[]>;

  getActiveIndexBinding(collectionId: string): Promise<{
    binding: ActiveIndexBindingRecord;
    generation: IndexGenerationRecord;
  } | null>;

  getIndexGeneration(id: string): Promise<IndexGenerationRecord | null>;

  getNextGenerationNumber(collectionId: string): Promise<number>;

  createRevisionWithMembership(input: {
    collectionId: string;
    expectedRevision?: number | undefined;
    newRevisionId: string;
    newMembershipId: string;
    documentRevisionId: string;
    chunkSetArtifactId: string;
    embeddingSetArtifactId: string;
    now: Date;
  }): Promise<{
    revision: CollectionRevisionRecord;
    membership: CollectionMembershipRecord;
    allMemberships: CollectionMembershipRecord[];
  }>;

  createIndexGeneration(input: {
    id: string;
    collectionId: string;
    collectionRevisionId: string;
    generationNumber: number;
    embeddingSpaceId: string;
    embeddingSpace: EmbeddingSpace;
    qdrantCollectionName: string;
    status: "Building" | "Active" | "Superseded" | "Failed";
    pointCount: number;
    createdAt: Date;
  }): Promise<IndexGenerationRecord>;

  updateIndexGenerationStatus(input: {
    id: string;
    status: "Building" | "Active" | "Superseded" | "Failed";
    pointCount?: number | undefined;
    completedAt?: Date | undefined;
  }): Promise<void>;

  bindActiveIndexCas(input: {
    collectionId: string;
    newGenerationId: string;
    expectedGenerationId?: string | undefined;
    expectedRevision: number;
    publishRevisionId?: string | undefined;
    boundAt: Date;
  }): Promise<boolean>;

  discardUnpublishedRevision(collectionId: string, revisionId: string): Promise<void>;

  recordRetrievalTrace(input: {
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
    answerSupport: NonNullable<RetrievalTraceRecord["answerSupport"]>;
    relevancePolicy?: RetrievalTraceRecord["relevancePolicy"];
    createdAt: Date;
  }): Promise<void>;

  recordArtifactProvenance(input: {
    artifactId: string;
    collectionId: string;
    documentRevisionId: string;
    artifactKind: "ChunkSet" | "EmbeddingSet";
    createdAt: Date;
  }): Promise<void>;

  saveArtifact(input: {
    artifactId: string;
    contentDescriptorId: string;
    mediaType: string;
    sizeBytes: number;
    sha256: string;
    storageKey: string;
    collectionId: string;
    documentRevisionId: string;
    artifactKind: "ChunkSet" | "EmbeddingSet";
    createdAt: Date;
  }): Promise<void>;

  removeMembership(input: {
    collectionId: string;
    membershipIdOrDocId: string;
    expectedRevision?: number | undefined;
    newRevisionId: string;
    reconciliationOperationId: string;
    now: Date;
  }): Promise<{
    revision: CollectionRevisionRecord;
    removedMembership: CollectionMembershipRecord;
    remainingMemberships: CollectionMembershipRecord[];
  }>;

  recordArtifactDeletionReconciliation(artifactId: string, now: Date): Promise<void>;

  updateReconciliationOperation(input: {
    id: string;
    status: "Pending" | "Completed" | "Failed";
    pointsDeleted?: number | undefined;
    attemptsIncrement?: number | undefined;
    lastError?: string | null | undefined;
    completedAt?: Date | null | undefined;
  }): Promise<void>;

  getPendingReconciliationOperations(collectionId?: string): Promise<ReconciliationOperationRecord[]>;

  getAllReconciliationOperations(collectionId: string): Promise<ReconciliationOperationRecord[]>;

  getReconciliationSummary(collectionId: string): Promise<{
    pendingOperations: number;
    failedOperations: number;
    lastReconciledAt?: Date | undefined;
  }>;

  getDocumentDispositions(documentRevisionIds: string[]): Promise<Map<string, string>>;

  getAllGenerationsForCollection(collectionId: string): Promise<IndexGenerationRecord[]>;
}

