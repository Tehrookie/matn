import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import { validateDocumentIr } from "../documents/document-ir.js";
import { ArtifactError, type createArtifactService } from "../artifacts/service.js";
import type { PayloadStore } from "../ingestion/service.js";
import type { RetrievalRepository } from "./repository.js";
import { orderMiniLM } from "./minilm-ordering.js";
import { chunkDocumentIr, chunkPlainText } from "./chunking.js";
import {
  assertEmbeddingSpacesMatch,
  DEFAULT_E5_EMBEDDING_SPACE,
  EmbeddingSpaceMismatchError,
} from "./embedding-space.js";
import {
  DEFAULT_LEXICAL_SPACE,
  assertLexicalSpacesMatch,
  computeBm25Scores,
  type LexicalSpace,
} from "./lexical-space.js";
import {
  resolveRetrievalProfile,
  type RetrievalProfile,
  type RetrievalProfileName,
  type SearchMode,
} from "./profile.js";
import {
  createRerankProvider,
  type RerankProvider,
} from "./rerank-provider.js";
import type { EmbeddingProvider } from "./embedding-provider.js";
import type { QdrantClient, QdrantPoint } from "./qdrant-client.js";
import {
  type ChunkSetArtifact,
  type ChunkSetChunk,
  type CollectionMembershipRecord,
  type CollectionView,
  type EmbeddingSetArtifact,
  type EmbeddingSpace,
  type IndexGenerationRecord,
  type ReconcileResult,
  type ReconciliationOperationRecord,
  type RetrievalHit,
  type RetrievalSearchResult,
  RETRIEVAL_ANSWER_SUPPORT,
  type RetrievalHitStages,
  type RetrievalTraceCandidate,
  type RetrievalTraceTimings,
  RetrievalError,
} from "./types.js";

export { RetrievalError };

export interface RetrievalServiceDependencies {
  repository: RetrievalRepository;
  artifacts: ReturnType<typeof createArtifactService>;
  payloadStore: PayloadStore;
  qdrant: QdrantClient;
  embeddingProvider: EmbeddingProvider;
  rerankProvider?: RerankProvider | undefined;
  clock: () => Date;
  createId: () => string;
  defaultEmbeddingSpace?: EmbeddingSpace | undefined;
  defaultLexicalSpace?: LexicalSpace | undefined;
}

export function createRetrievalService(dependencies: RetrievalServiceDependencies) {
  const defaultEmbeddingSpace = dependencies.defaultEmbeddingSpace ?? DEFAULT_E5_EMBEDDING_SPACE;
  const defaultLexicalSpace = dependencies.defaultLexicalSpace ?? DEFAULT_LEXICAL_SPACE;
  const rerankProvider = dependencies.rerankProvider ?? createRerankProvider();
  const chunkSetCache = new Map<string, ChunkSetArtifact>();

  async function persistPayload(bytes: Buffer): Promise<{ sha256: string; storageKey: string }> {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const quarantineKey = `quarantine/${dependencies.createId()}/${sha256}`;
    await dependencies.payloadStore.writeQuarantine(quarantineKey, Readable.from([bytes]), bytes.byteLength);
    const storageKey = await dependencies.payloadStore.acceptQuarantine(quarantineKey, sha256);
    await dependencies.payloadStore.discardQuarantine(quarantineKey);
    return { sha256, storageKey };
  }

  async function readArtifactBytes(available: { storageKey: string; sizeBytes: number }): Promise<Buffer> {
    if (available.sizeBytes === 0) return Buffer.alloc(0);
    const content = await dependencies.payloadStore.read(available.storageKey, 0, available.sizeBytes - 1);
    const chunks: Buffer[] = [];
    for await (const chunk of content) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  async function readArtifactJson(artifactId: string): Promise<unknown> {
    const available = await dependencies.artifacts.getAvailable(artifactId);
    if (!available) throw new ArtifactError("artifact_not_available");
    return JSON.parse((await readArtifactBytes(available)).toString("utf8"));
  }

  const MAX_CHUNK_SET_CACHE_SIZE = 500;

  async function readChunkSet(artifactId: string): Promise<ChunkSetArtifact> {
    // Disposition may change after caching; never serve a revoked Artifact.
    if (!await dependencies.artifacts.getAvailable(artifactId)) throw new ArtifactError("artifact_not_available");
    const cached = chunkSetCache.get(artifactId);
    if (cached) return cached;
    const json = (await readArtifactJson(artifactId)) as ChunkSetArtifact;
    if (chunkSetCache.size >= MAX_CHUNK_SET_CACHE_SIZE) {
      const oldestKey = chunkSetCache.keys().next().value;
      if (oldestKey !== undefined) {
        chunkSetCache.delete(oldestKey);
      }
    }
    chunkSetCache.set(artifactId, json);
    return json;
  }

  async function readDocumentChunks(artifactId: string, space: EmbeddingSpace): Promise<ChunkSetArtifact> {
    const available = await dependencies.artifacts.getAvailable(artifactId);
    if (!available) throw new ArtifactError("artifact_not_available");
    if (available.mediaType === "text/plain" || available.mediaType === "text/plain; charset=utf-8") {
      const bytes = await readArtifactBytes(available);
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new RetrievalError("invalid_plain_text", "The text artifact is not valid UTF-8.");
      }
      const chunkSet = chunkPlainText(text, artifactId, space.maxTokens);
      if (!chunkSet.chunks.length) throw new RetrievalError("empty_plain_text", "The text artifact is empty.");
      return chunkSet;
    }
    if (available.mediaType !== "application/vnd.personal-platform.document-ir+json"
      && available.mediaType !== "application/json") {
      throw new RetrievalError("invalid_document_ir", "Choose a Document IR or UTF-8 plain-text Artifact.");
    }
    try {
      const bytes = await readArtifactBytes(available);
      return chunkDocumentIr(validateDocumentIr(JSON.parse(bytes.toString("utf8"))), artifactId);
    } catch (error) {
      if (error instanceof ArtifactError) throw error;
      throw new RetrievalError("invalid_document_ir", "Input artifact must be a valid supported Document IR payload.");
    }
  }

  async function vectorsForMembership(
    membership: CollectionMembershipRecord,
    chunkSet: ChunkSetArtifact,
    space: EmbeddingSpace,
    now: Date,
  ): Promise<Map<string, number[]>> {
    const stored = (await readArtifactJson(membership.embeddingSetArtifactId)) as EmbeddingSetArtifact;
    try {
      assertEmbeddingSpacesMatch(space, stored.embeddingSpace);
      return new Map(stored.embeddings.map((entry) => [entry.chunkId, entry.vector]));
    } catch (error) {
      if (!(error instanceof EmbeddingSpaceMismatchError)) throw error;
    }

    const vectors = await dependencies.embeddingProvider.embedPassages(chunkSet.chunks.map((chunk) => chunk.text), space);
    const embeddingSet: EmbeddingSetArtifact = {
      schemaVersion: "embedding-set-v1",
      embeddingSpace: space,
      chunkSetArtifactId: membership.chunkSetArtifactId,
      documentRevisionId: membership.documentRevisionId,
      embeddings: chunkSet.chunks.map((chunk, index) => ({
        chunkId: chunk.id,
        chunkIndex: chunk.chunkIndex,
        vector: vectors[index] ?? [],
      })),
    };
    const bytes = Buffer.from(JSON.stringify(embeddingSet), "utf8");
    const payload = await persistPayload(bytes);
    await dependencies.repository.saveArtifact({
      artifactId: dependencies.createId(),
      contentDescriptorId: dependencies.createId(),
      mediaType: "application/vnd.personal-platform.embedding-set+json",
      sizeBytes: bytes.byteLength,
      sha256: payload.sha256,
      storageKey: payload.storageKey,
      collectionId: membership.collectionId,
      documentRevisionId: membership.documentRevisionId,
      artifactKind: "EmbeddingSet",
      createdAt: now,
    });
    return new Map(embeddingSet.embeddings.map((entry) => [entry.chunkId, entry.vector]));
  }

  async function buildCollectionView(collectionId: string): Promise<CollectionView> {
    const collection = await dependencies.repository.getCollection(collectionId);
    if (!collection) throw new RetrievalError("collection_not_found");

    const currentRevision = await dependencies.repository.getCurrentRevision(collectionId);
    const memberships = currentRevision
      ? await dependencies.repository.getMemberships(currentRevision.id)
      : [];
    const activeBinding = await dependencies.repository.getActiveIndexBinding(collectionId);
    const recSummary = await dependencies.repository.getReconciliationSummary(collectionId);
    const allGens = await dependencies.repository.getAllGenerationsForCollection(collectionId);
    const isBuilding = allGens.some((g) => g.status === "Building");

    let syncStatus: "Current" | "Lagging" | "Building" | "NoIndex";
    let lag = 0;
    let indexedRevision: number | undefined = undefined;

    if (!activeBinding) {
      syncStatus = "NoIndex";
      lag = collection.currentRevision;
    } else {
      indexedRevision = activeBinding.generation.collectionRevisionNumber ?? 0;
      lag = Math.max(0, collection.currentRevision - indexedRevision);
      if (isBuilding) {
        syncStatus = "Building";
      } else if (lag === 0 && recSummary.pendingOperations === 0 && recSummary.failedOperations === 0) {
        syncStatus = "Current";
      } else {
        syncStatus = "Lagging";
      }
    }

    return {
      schemaVersion: "collection-v1",
      id: collection.id,
      name: collection.name,
      description: collection.description,
      currentRevision: collection.currentRevision,
      resourceVersion: collection.currentRevision + (activeBinding?.binding.bindingVersion ?? 0),
      memberships: memberships.map((m) => ({
        id: m.id,
        documentRevisionId: m.documentRevisionId,
        chunkSetArtifactId: m.chunkSetArtifactId,
        embeddingSetArtifactId: m.embeddingSetArtifactId,
        addedAt: m.addedAt.toISOString(),
      })),
      ...(activeBinding
        ? {
            activeIndex: {
              generationId: activeBinding.generation.id,
              generationNumber: activeBinding.generation.generationNumber,
              embeddingSpaceId: activeBinding.generation.embeddingSpaceId,
              pointCount: activeBinding.generation.pointCount,
              boundAt: activeBinding.binding.boundAt.toISOString(),
            },
          }
        : {}),
      syncStatus,
      lag,
      ...(indexedRevision !== undefined ? { indexedRevision } : {}),
      reconciliation: {
        pendingOperations: recSummary.pendingOperations,
        failedOperations: recSummary.failedOperations,
        ...(recSummary.lastReconciledAt ? { lastReconciledAt: recSummary.lastReconciledAt.toISOString() } : {}),
      },
      allowedActions: [
        "GetCollection",
        "AddDocumentToCollection",
        ...(memberships.length > 0 ? ["RemoveDocumentFromCollection", "RebuildCollectionIndex"] : []),
        ...(activeBinding ? ["SearchCollection"] : []),
        ...(recSummary.pendingOperations > 0 || recSummary.failedOperations > 0 ? ["ReconcileCollectionIndex"] : []),
      ],
      createdAt: collection.createdAt.toISOString(),
      updatedAt: collection.updatedAt.toISOString(),
    };
  }

  async function deleteReconciledPoints(operation: ReconciliationOperationRecord): Promise<boolean> {
    const generations = await dependencies.repository.getAllGenerationsForCollection(operation.collectionId);
    const key = operation.operationKind === "MembershipRemoval" ? "membershipId" : "documentRevisionId";
    const value = operation.operationKind === "MembershipRemoval"
      ? operation.membershipIdentityId
      : operation.documentRevisionId;
    if (!value) throw new RetrievalError("invalid_reconciliation_operation");
    const filter = { must: [{ key, match: { value } }] };
    let deleted = 0;
    const errors: string[] = [];
    for (const generation of generations) {
      try {
        const count = await dependencies.qdrant.countPoints(generation.qdrantCollectionName, filter, true);
        await dependencies.qdrant.deletePoints(generation.qdrantCollectionName, { filter });
        deleted += count;
      } catch (error) {
        errors.push((error as Error).message ?? String(error));
      }
    }
    await dependencies.repository.updateReconciliationOperation({
      id: operation.id,
      status: errors.length > 0 ? "Failed" : "Completed",
      pointsDeleted: operation.pointsDeleted + deleted,
      attemptsIncrement: 1,
      lastError: errors.length > 0 ? errors.join("; ") : null,
      ...(errors.length === 0 ? { completedAt: dependencies.clock() } : {}),
    });
    return errors.length === 0;
  }


  return {
    async noteArtifactDeletion(artifactId: string): Promise<void> {
      await dependencies.repository.recordArtifactDeletionReconciliation(artifactId, dependencies.clock());
    },
    async createCollection(input: {
      id?: string | undefined;
      name: string;
      description?: string | undefined;
    }): Promise<CollectionView> {
      if (!input.name || typeof input.name !== "string" || input.name.trim().length === 0) {
        throw new RetrievalError("invalid_request", "A non-empty collection name is required.");
      }
      const collectionId = input.id ?? dependencies.createId();
      const now = dependencies.clock();
      await dependencies.repository.createCollection({
        id: collectionId,
        name: input.name.trim(),
        description: input.description?.trim(),
        createdAt: now,
      });
      return buildCollectionView(collectionId);
    },

    async getCollection(id: string): Promise<CollectionView> {
      return buildCollectionView(id);
    },

    async listCollections() {
      return dependencies.repository.listCollections();
    },

    async getCollectionChunk(collectionId: string, membershipId: string, chunkId: string) {
      const revision = await dependencies.repository.getCurrentRevision(collectionId);
      if (!revision) return null;
      const membership = (await dependencies.repository.getMemberships(revision.id)).find(entry => entry.id === membershipId);
      if (!membership) return null;
      try {
        if (!await dependencies.artifacts.getAvailable(membership.documentRevisionId)) return null;
        const chunk = (await readChunkSet(membership.chunkSetArtifactId)).chunks.find(entry => entry.id === chunkId);
        if (!chunk) return null;
        const current = await dependencies.repository.getCurrentRevision(collectionId);
        if (current?.id !== revision.id || !await dependencies.artifacts.getAvailable(membership.documentRevisionId)) return null;
        return { ...chunk, membershipId, chunkId, documentRevisionId: membership.documentRevisionId };
      } catch (error) {
        if (error instanceof ArtifactError && ["artifact_quarantined", "artifact_not_available"].includes(error.code)) return null;
        throw error;
      }
    },

    async addDocumentToCollection(input: {
      collectionId: string;
      documentRevisionId: string;
      expectedRevision?: number | undefined;
      embeddingSpace?: EmbeddingSpace | undefined;
      lexicalSpace?: LexicalSpace | undefined;
    }): Promise<{ collection: CollectionView; membership: CollectionMembershipRecord }> {
      const collection = await dependencies.repository.getCollection(input.collectionId);
      if (!collection) throw new RetrievalError("collection_not_found");

      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== collection.currentRevision) {
        throw new RetrievalError("version_conflict", "Collection current revision does not match expected revision.");
      }

      const currentRev = await dependencies.repository.getCurrentRevision(input.collectionId);
      const previousBinding = await dependencies.repository.getActiveIndexBinding(input.collectionId);
      if (currentRev) {
        const existingMemberships = await dependencies.repository.getMemberships(currentRev.id);
        if (existingMemberships.some((m) => m.documentRevisionId === input.documentRevisionId)) {
          throw new RetrievalError("document_already_in_collection", "Document revision is already a member of this collection.");
        }
      }

      const expectedSpace = previousBinding?.generation.embeddingSpace ?? defaultEmbeddingSpace;
      const effectiveSpace = input.embeddingSpace ?? expectedSpace;
      assertEmbeddingSpacesMatch(expectedSpace, effectiveSpace);
      assertLexicalSpacesMatch(defaultLexicalSpace, input.lexicalSpace ?? defaultLexicalSpace);

      const chunkSet = await readDocumentChunks(input.documentRevisionId, effectiveSpace);
      const now = dependencies.clock();

      const chunkSetBytes = Buffer.from(JSON.stringify(chunkSet), "utf8");
      const chunkSetPayload = await persistPayload(chunkSetBytes);
      const chunkSetArtifactId = dependencies.createId();
      await dependencies.repository.saveArtifact({
        artifactId: chunkSetArtifactId,
        contentDescriptorId: dependencies.createId(),
        mediaType: "application/vnd.personal-platform.chunk-set+json",
        sizeBytes: chunkSetBytes.byteLength,
        sha256: chunkSetPayload.sha256,
        storageKey: chunkSetPayload.storageKey,
        collectionId: input.collectionId,
        documentRevisionId: input.documentRevisionId,
        artifactKind: "ChunkSet",
        createdAt: now,
      });

      // Step 2: Compute Embeddings
      const texts = chunkSet.chunks.map((c) => c.text);
      const vectors = await dependencies.embeddingProvider.embedPassages(texts, effectiveSpace);

      const embeddingSet: EmbeddingSetArtifact = {
        schemaVersion: "embedding-set-v1",
        embeddingSpace: effectiveSpace,
        chunkSetArtifactId,
        documentRevisionId: input.documentRevisionId,
        embeddings: chunkSet.chunks.map((c, idx) => ({
          chunkId: c.id,
          chunkIndex: c.chunkIndex,
          vector: vectors[idx] ?? [],
        })),
      };

      const embeddingSetBytes = Buffer.from(JSON.stringify(embeddingSet), "utf8");
      const embeddingSetPayload = await persistPayload(embeddingSetBytes);
      const embeddingSetArtifactId = dependencies.createId();
      await dependencies.repository.saveArtifact({
        artifactId: embeddingSetArtifactId,
        contentDescriptorId: dependencies.createId(),
        mediaType: "application/vnd.personal-platform.embedding-set+json",
        sizeBytes: embeddingSetBytes.byteLength,
        sha256: embeddingSetPayload.sha256,
        storageKey: embeddingSetPayload.storageKey,
        collectionId: input.collectionId,
        documentRevisionId: input.documentRevisionId,
        artifactKind: "EmbeddingSet",
        createdAt: now,
      });

      // Step 3: Increment Collection Revision & Insert Membership
      const newRevId = dependencies.createId();
      const newMemId = dependencies.createId();
      const { revision, membership, allMemberships } =
        await dependencies.repository.createRevisionWithMembership({
          collectionId: input.collectionId,
          expectedRevision: input.expectedRevision,
          newRevisionId: newRevId,
          newMembershipId: newMemId,
          documentRevisionId: input.documentRevisionId,
          chunkSetArtifactId,
          embeddingSetArtifactId,
          now,
        });

      // Step 4: Build Index Generation in Qdrant while the new revision is unpublished.
      let qdrantCollectionName = "";
      const generationId = dependencies.createId();
      let generationCreated = false;

      try {
      const nextGenNumber = await dependencies.repository.getNextGenerationNumber(input.collectionId);
      qdrantCollectionName = `col_${input.collectionId.replace(/-/g, "")}_gen_${nextGenNumber}`;
      await dependencies.repository.createIndexGeneration({
        id: generationId,
        collectionId: input.collectionId,
        collectionRevisionId: revision.id,
        generationNumber: nextGenNumber,
        embeddingSpaceId: effectiveSpace.id,
        embeddingSpace: effectiveSpace,
        qdrantCollectionName,
        status: "Building",
        pointCount: 0,
        createdAt: now,
      });
      generationCreated = true;

      await dependencies.qdrant.createCollection(
        qdrantCollectionName,
        effectiveSpace.dimensions,
        effectiveSpace.distanceMetric,
      );

      // Populate Qdrant points for all memberships of this revision
      const points: QdrantPoint[] = [];
      for (const mem of allMemberships) {
        const memChunkSet = (await readArtifactJson(mem.chunkSetArtifactId)) as ChunkSetArtifact;
        const vectorMap = await vectorsForMembership(mem, memChunkSet, effectiveSpace, now);

        for (const chunk of memChunkSet.chunks) {
          const vector = vectorMap.get(chunk.id);
          if (!vector) continue;
          points.push({
            id: chunk.id,
            vector,
            payload: {
              collectionId: input.collectionId,
              collectionRevision: revision.revisionNumber,
              membershipId: mem.id,
              documentRevisionId: mem.documentRevisionId,
              chunkId: chunk.id,
              text: chunk.text,
              pageIndex: chunk.pageIndex,
              pageLabel: chunk.pageLabel,
              regionIds: chunk.regionIds,
              embeddingSpaceId: effectiveSpace.id,
            },
          });
        }
      }

      await dependencies.qdrant.upsertPoints(qdrantCollectionName, points);

      const verifiedCount = await dependencies.qdrant.countPoints(qdrantCollectionName);
      if (verifiedCount !== points.length) {
        await dependencies.repository.updateIndexGenerationStatus({
          id: generationId,
          status: "Failed",
          pointCount: verifiedCount,
        });
        throw new RetrievalError("index_verification_failed", `Expected ${points.length} points in Qdrant, found ${verifiedCount}`);
      }

      await dependencies.repository.updateIndexGenerationStatus({
        id: generationId,
        status: "Building",
        pointCount: verifiedCount,
      });

      const casSuccess = await dependencies.repository.bindActiveIndexCas({
        collectionId: input.collectionId,
        newGenerationId: generationId,
        expectedGenerationId: previousBinding?.generation.id,
        expectedRevision: input.expectedRevision!,
        publishRevisionId: revision.id,
        boundAt: dependencies.clock(),
      });

      if (!casSuccess) {
        throw new RetrievalError("version_conflict", "Compare-and-swap failed when binding active index generation.");
      }

      } catch (error) {
        // A failed COMMIT can have an unknown outcome. Never delete an index that may be active.
        const binding = await dependencies.repository.getActiveIndexBinding(input.collectionId);
        if (binding?.generation.id === generationId) throw error;
        if (generationCreated) await dependencies.qdrant.deleteCollection(qdrantCollectionName).catch(() => false);
        await dependencies.repository.discardUnpublishedRevision(input.collectionId, revision.id);
        throw error;
      }
      const view = await buildCollectionView(input.collectionId);
      return { collection: view, membership };
    },

    async removeDocumentFromCollection(input: {
      collectionId: string;
      membershipId: string;
      expectedRevision?: number | undefined;
    }): Promise<{ collection: CollectionView; membership: CollectionMembershipRecord }> {
      const collection = await dependencies.repository.getCollection(input.collectionId);
      if (!collection) throw new RetrievalError("collection_not_found");

      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== collection.currentRevision) {
        throw new RetrievalError("version_conflict", "Collection current revision does not match expected revision.");
      }

      const newRevId = dependencies.createId();
      const reconciliationOpId = dependencies.createId();
      const now = dependencies.clock();

      const { removedMembership } =
        await dependencies.repository.removeMembership({
          collectionId: input.collectionId,
          membershipIdOrDocId: input.membershipId,
          expectedRevision: input.expectedRevision,
          newRevisionId: newRevId,
          reconciliationOperationId: reconciliationOpId,
          now,
        });

      if (removedMembership.chunkSetArtifactId) {
        chunkSetCache.delete(removedMembership.chunkSetArtifactId);
      }

      try {
        await deleteReconciledPoints({
          id: reconciliationOpId,
          collectionId: input.collectionId,
          documentRevisionId: removedMembership.documentRevisionId,
          membershipIdentityId: removedMembership.id,
          operationKind: "MembershipRemoval",
          status: "Pending",
          pointsDeleted: 0,
          attempts: 0,
          createdAt: now,
        });
      } catch (err) {
        await dependencies.repository.updateReconciliationOperation({
          id: reconciliationOpId,
          status: "Failed",
          attemptsIncrement: 1,
          lastError: (err as Error).message ?? String(err),
        });
      }

      const view = await buildCollectionView(input.collectionId);
      return { collection: view, membership: removedMembership };
    },

    async rebuildIndex(input: {
      collectionId: string;
      expectedRevision?: number | undefined;
      embeddingSpace?: EmbeddingSpace | undefined;
      lexicalSpace?: LexicalSpace | undefined;
    }): Promise<IndexGenerationRecord> {
      const collection = await dependencies.repository.getCollection(input.collectionId);
      if (!collection) throw new RetrievalError("collection_not_found");
      assertLexicalSpacesMatch(defaultLexicalSpace, input.lexicalSpace ?? defaultLexicalSpace);

      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== collection.currentRevision) {
        throw new RetrievalError("version_conflict", "Collection current revision does not match expected revision.");
      }

      const currentRevision = await dependencies.repository.getCurrentRevision(input.collectionId);
      if (!currentRevision) throw new RetrievalError("collection_not_found");

      const memberships = await dependencies.repository.getMemberships(currentRevision.id);

      const previousBinding = await dependencies.repository.getActiveIndexBinding(input.collectionId);
      const effectiveSpace = input.embeddingSpace ?? (previousBinding?.generation.embeddingSpace ?? defaultEmbeddingSpace);
      if (!input.embeddingSpace && !previousBinding) {
        assertEmbeddingSpacesMatch(defaultEmbeddingSpace, effectiveSpace);
      }

      const nextGenNumber = await dependencies.repository.getNextGenerationNumber(input.collectionId);
      const qdrantCollectionName = `col_${input.collectionId.replace(/-/g, "")}_gen_${nextGenNumber}`;
      const generationId = dependencies.createId();
      const now = dependencies.clock();
      let generationCreated = false;

      try {
      await dependencies.repository.createIndexGeneration({
        id: generationId,
        collectionId: input.collectionId,
        collectionRevisionId: currentRevision.id,
        generationNumber: nextGenNumber,
        embeddingSpaceId: effectiveSpace.id,
        embeddingSpace: effectiveSpace,
        qdrantCollectionName,
        status: "Building",
        pointCount: 0,
        createdAt: now,
      });
      generationCreated = true;

      await dependencies.qdrant.createCollection(
        qdrantCollectionName,
        effectiveSpace.dimensions,
        effectiveSpace.distanceMetric,
      );

      const points: QdrantPoint[] = [];
      for (const mem of memberships) {
        try {
          await dependencies.artifacts.getAvailable(mem.documentRevisionId);
          const memChunkSet = (await readArtifactJson(mem.chunkSetArtifactId)) as ChunkSetArtifact;
          const vectorMap = await vectorsForMembership(mem, memChunkSet, effectiveSpace, now);

          for (const chunk of memChunkSet.chunks) {
            const vector = vectorMap.get(chunk.id);
            if (!vector) continue;
            points.push({
              id: chunk.id,
              vector,
              payload: {
                collectionId: input.collectionId,
                collectionRevision: currentRevision.revisionNumber,
                membershipId: mem.id,
                documentRevisionId: mem.documentRevisionId,
                chunkId: chunk.id,
                text: chunk.text,
                pageIndex: chunk.pageIndex,
                pageLabel: chunk.pageLabel,
                regionIds: chunk.regionIds,
                embeddingSpaceId: effectiveSpace.id,
              },
            });
          }
        } catch (error) {
          if (error instanceof ArtifactError && ["artifact_quarantined", "artifact_not_available"].includes(error.code)) continue;
          throw error;
        }
      }

      await dependencies.qdrant.upsertPoints(qdrantCollectionName, points);

      const verifiedCount = await dependencies.qdrant.countPoints(qdrantCollectionName);
      if (verifiedCount !== points.length) {
        await dependencies.repository.updateIndexGenerationStatus({
          id: generationId,
          status: "Failed",
          pointCount: verifiedCount,
        });
        throw new RetrievalError("index_verification_failed", `Expected ${points.length} points in Qdrant, found ${verifiedCount}`);
      }

      await dependencies.repository.updateIndexGenerationStatus({
        id: generationId,
        status: "Building",
        pointCount: verifiedCount,
      });

      const casSuccess = await dependencies.repository.bindActiveIndexCas({
        collectionId: input.collectionId,
        newGenerationId: generationId,
        expectedGenerationId: previousBinding?.generation.id,
        expectedRevision: input.expectedRevision!,
        boundAt: dependencies.clock(),
      });

      if (!casSuccess) {
        throw new RetrievalError("version_conflict", "Compare-and-swap failed when binding rebuild index generation.");
      }

      } catch (error) {
        const binding = await dependencies.repository.getActiveIndexBinding(input.collectionId);
        if (binding?.generation.id === generationId) throw error;
        if (generationCreated) {
          await dependencies.repository.updateIndexGenerationStatus({ id: generationId, status: "Failed" }).catch(() => undefined);
          await dependencies.qdrant.deleteCollection(qdrantCollectionName).catch(() => false);
        }
        throw error;
      }
      const updated = await dependencies.repository.getIndexGeneration(generationId);
      return updated!;
    },

    async reconcile(input: {
      collectionId: string;
    }): Promise<ReconcileResult> {
      const collection = await dependencies.repository.getCollection(input.collectionId);
      if (!collection) throw new RetrievalError("collection_not_found");

      const pendingOps = await dependencies.repository.getPendingReconciliationOperations(input.collectionId);
      let reconciledCount = 0;
      let errorsCount = 0;

      for (const op of pendingOps) {
        try {
          if (op.operationKind === "ArtifactDeletion") {
            const disposition = (await dependencies.repository.getDocumentDispositions([op.documentRevisionId]))
              .get(op.documentRevisionId);
            if (disposition === "Available") {
              await dependencies.repository.updateReconciliationOperation({
                id: op.id, status: "Completed", attemptsIncrement: 1,
                lastError: null, completedAt: dependencies.clock(),
              });
              reconciledCount++;
              continue;
            }
            // A deletion request is reversible during its grace period. Defer
            // physical pruning until the Artifact reaches permanent deletion.
            if (disposition === "Deletion Requested") continue;
          }
          if (await deleteReconciledPoints(op)) reconciledCount++;
          else errorsCount++;
        } catch (err) {
          errorsCount++;
          await dependencies.repository.updateReconciliationOperation({
            id: op.id,
            status: "Failed",
            attemptsIncrement: 1,
            lastError: (err as Error).message ?? String(err),
          });
        }
      }

      const allOps = await dependencies.repository.getAllReconciliationOperations(input.collectionId);
      return {
        reconciledCount,
        errorsCount,
        operations: allOps,
      };
    },

    async search(input: {
      signal?: AbortSignal;
      collectionId: string;
      query: string;
      limit?: number | undefined;
      profile?: RetrievalProfileName | undefined;
      mode?: SearchMode | undefined;
      enableRerank?: boolean | undefined;
      minimumVectorScore?: number | undefined;
      embeddingSpace?: EmbeddingSpace | undefined;
      lexicalSpace?: LexicalSpace | undefined;
      requireCurrent?: boolean | undefined;
    }): Promise<RetrievalSearchResult> {
      const startTime = Date.now();
      input.signal?.throwIfAborted();
      if (!input.query || typeof input.query !== "string" || input.query.trim().length === 0) {
        throw new RetrievalError("invalid_request", "A non-empty search query is required.");
      }

      const collection = await dependencies.repository.getCollection(input.collectionId);
      if (!collection) throw new RetrievalError("collection_not_found");

      const activeBinding = await dependencies.repository.getActiveIndexBinding(input.collectionId);
      if (!activeBinding) {
        if (input.requireCurrent) {
          throw new RetrievalError("index_not_current", "Search requires a current index, but this collection has no active index.");
        }
        throw new RetrievalError("no_active_index", "Collection has no active index generation for search.");
      }

      const indexedRevision = activeBinding.generation.collectionRevisionNumber ?? 0;
      const lag = Math.max(0, collection.currentRevision - indexedRevision);
      const recSummary = await dependencies.repository.getReconciliationSummary(input.collectionId);

      if (input.requireCurrent) {
        const generations = await dependencies.repository.getAllGenerationsForCollection(input.collectionId);
        if (lag > 0 || recSummary.pendingOperations > 0 || recSummary.failedOperations > 0
          || generations.some((generation) => generation.status === "Building")) {
          throw new RetrievalError(
            "index_not_current",
            `Search requires current index, but collection index is lagging by ${lag} revision(s) with ${recSummary.pendingOperations + recSummary.failedOperations} pending reconciliation(s).`,
          );
        }
      }

      const effectiveSpace = input.embeddingSpace ?? activeBinding.generation.embeddingSpace;
      assertEmbeddingSpacesMatch(activeBinding.generation.embeddingSpace, effectiveSpace);

      const profile = resolveRetrievalProfile({
        profile: input.profile,
        mode: input.mode,
        enableRerank: input.enableRerank,
        embeddingSpace: effectiveSpace,
        lexicalSpace: input.lexicalSpace,
      });

      assertEmbeddingSpacesMatch(activeBinding.generation.embeddingSpace, profile.embeddingSpace);
      assertLexicalSpacesMatch(defaultLexicalSpace, profile.lexicalSpace);

      if (input.minimumVectorScore !== undefined && (typeof input.minimumVectorScore !== "number"
        || !Number.isFinite(input.minimumVectorScore) || input.minimumVectorScore < -1
        || input.minimumVectorScore > 1 || !profile.stages.includes("vector"))) {
        throw new RetrievalError("invalid_request", "minimumVectorScore must be a finite cosine score in [-1, 1] and requires vector retrieval.");
      }

      const timings: RetrievalTraceTimings = { totalMs: 0 };
      const warnings: string[] = [];

      type CandidateEntry = {
        hit: RetrievalHit;
        vectorRank?: number;
        vectorScore?: number;
        lexicalRank?: number;
        lexicalScore?: number;
        fusionScore?: number;
        fusionRank?: number;
      };

      const candidatesMap = new Map<string, CandidateEntry>();
      const limit = Math.max(1, Math.min(input.limit ?? 10, 100));
      const stageCandidateLimit = Math.max(limit, 20);

      // Get current revision memberships to immediately block removed memberships and deleted artifacts
      const currentRev = await dependencies.repository.getCurrentRevision(input.collectionId);
      const restoredMemberships = currentRev
        ? await dependencies.repository.getMemberships(currentRev.id)
        : [];
      const currentMemberships: CollectionMembershipRecord[] = [];
      for (const membership of restoredMemberships) {
        try {
          if (!await dependencies.artifacts.getAvailable(membership.documentRevisionId)) continue;
        } catch (error) {
          if (error instanceof ArtifactError && ["artifact_quarantined", "artifact_not_available"].includes(error.code)) continue;
          throw error;
        }
        try {
          if (!await dependencies.artifacts.getAvailable(membership.chunkSetArtifactId)) throw new ArtifactError("artifact_not_available");
        } catch (error) {
          if (error instanceof ArtifactError && error.code === "artifact_quarantined") continue;
          throw error;
        }
        currentMemberships.push(membership);
      }
      const validMembershipIds = new Set(currentMemberships.map((m) => m.id));

      // 1. Vector Search Stage
      if (profile.stages.includes("vector")) {
        const t0 = Date.now();
        const queryVector = await dependencies.embeddingProvider.embedQuery(
          input.query.trim(),
          profile.embeddingSpace,
          input.signal,
        );
        input.signal?.throwIfAborted();
        const searchResults = await dependencies.qdrant.search(
          activeBinding.generation.qdrantCollectionName,
          queryVector,
          stageCandidateLimit,
        );
        timings.vectorMs = Date.now() - t0;

        const candidateDocIds = Array.from(new Set(searchResults.map((r) => r.payload.documentRevisionId)));
        const dispositions = await dependencies.repository.getDocumentDispositions(candidateDocIds);

        const filteredResults = searchResults.filter((res) => {
          if (!validMembershipIds.has(res.payload.membershipId)) return false;
          const disp = dispositions.get(res.payload.documentRevisionId);
          return disp === "Available";
        });

        filteredResults.forEach((res, idx) => {
          const chunkId = res.payload.chunkId;
          const rank = idx + 1;
          const score = res.score;
          const existing = candidatesMap.get(chunkId);
          if (existing) {
            existing.vectorRank = rank;
            existing.vectorScore = score;
          } else {
            candidatesMap.set(chunkId, {
              hit: {
                collectionId: input.collectionId,
                collectionRevision: res.payload.collectionRevision,
                membershipId: res.payload.membershipId,
                documentRevisionId: res.payload.documentRevisionId,
                chunkId,
                text: res.payload.text,
                pageIndex: res.payload.pageIndex,
                pageLabel: res.payload.pageLabel,
                regionIds: res.payload.regionIds ?? [],
                score: 0,
                rank: 0,
              },
              vectorRank: rank,
              vectorScore: score,
            });
          }
        });
      }

      // 2. Lexical Search Stage
      if (profile.stages.includes("lexical")) {
        const t0 = Date.now();
        const candidateDocIds = currentMemberships.map((m) => m.documentRevisionId);
        const dispositions = await dependencies.repository.getDocumentDispositions(candidateDocIds);
        const availableMemberships = currentMemberships.filter(
          (m) => dispositions.get(m.documentRevisionId) === "Available",
        );

        const chunkIndexMap = new Map<string, { chunk: ChunkSetChunk; mem: CollectionMembershipRecord }>();
        const docInputs: Array<{ id: string; text: string }> = [];

        for (const mem of availableMemberships) {
          const chunkSet = await readChunkSet(mem.chunkSetArtifactId);
          for (const chunk of chunkSet.chunks) {
            chunkIndexMap.set(chunk.id, { chunk, mem });
            docInputs.push({ id: chunk.id, text: chunk.text });
          }
        }

        const bm25Results = computeBm25Scores(input.query.trim(), docInputs, profile.lexicalSpace);
        timings.lexicalMs = Date.now() - t0;

        const topBm25 = bm25Results.slice(0, stageCandidateLimit);
        topBm25.forEach((res, idx) => {
          const chunkId = res.id;
          const rank = idx + 1;
          const score = res.score;
          const existing = candidatesMap.get(chunkId);
          if (existing) {
            existing.lexicalRank = rank;
            existing.lexicalScore = score;
          } else {
            const info = chunkIndexMap.get(chunkId);
            if (info) {
              candidatesMap.set(chunkId, {
                hit: {
                  collectionId: input.collectionId,
                  collectionRevision: collection.currentRevision,
                  membershipId: info.mem.id,
                  documentRevisionId: info.mem.documentRevisionId,
                  chunkId,
                  text: info.chunk.text,
                  pageIndex: info.chunk.pageIndex,
                  pageLabel: info.chunk.pageLabel,
                  regionIds: info.chunk.regionIds ?? [],
                  score: 0,
                  rank: 0,
                },
                lexicalRank: rank,
                lexicalScore: score,
              });
            }
          }
        });
      }

      // 3. Fusion Stage
      const tFusion0 = Date.now();
      let candidateList = Array.from(candidatesMap.values());

      if (profile.mode === "hybrid") {
        for (const c of candidateList) {
          let rrf = 0;
          if (c.vectorRank !== undefined) {
            rrf += profile.fusion.weights.vector / (profile.fusion.k + c.vectorRank);
          }
          if (c.lexicalRank !== undefined) {
            rrf += profile.fusion.weights.lexical / (profile.fusion.k + c.lexicalRank);
          }
          c.fusionScore = rrf;
        }

        // Deterministic sort: score descending, tie-breaker: chunkId ascending
        candidateList.sort((a, b) => {
          const sA = a.fusionScore ?? 0;
          const sB = b.fusionScore ?? 0;
          if (sB !== sA) return sB - sA;
          return a.hit.chunkId < b.hit.chunkId ? -1 : a.hit.chunkId > b.hit.chunkId ? 1 : 0;
        });

        candidateList.forEach((c, idx) => {
          const fRank = idx + 1;
          c.fusionRank = fRank;
          c.hit.stages = {
            ...(c.vectorRank !== undefined ? { vector: { rank: c.vectorRank, score: c.vectorScore! } } : {}),
            ...(c.lexicalRank !== undefined ? { lexical: { rank: c.lexicalRank, score: c.lexicalScore! } } : {}),
            fusion: { rank: fRank, score: c.fusionScore! },
          };
          c.hit.score = c.fusionScore!;
          c.hit.rank = fRank;
        });
      } else if (profile.mode === "vector") {
        candidateList = candidateList.filter((c) => c.vectorRank !== undefined);
        candidateList.sort((a, b) => {
          const diff = (a.vectorRank ?? 0) - (b.vectorRank ?? 0);
          if (diff !== 0) return diff;
          return a.hit.chunkId < b.hit.chunkId ? -1 : a.hit.chunkId > b.hit.chunkId ? 1 : 0;
        });
        candidateList.forEach((c, idx) => {
          const rank = idx + 1;
          c.hit.stages = {
            vector: { rank: c.vectorRank!, score: c.vectorScore! },
          };
          c.hit.score = c.vectorScore!;
          c.hit.rank = rank;
        });
      } else {
        // lexical mode
        candidateList = candidateList.filter((c) => c.lexicalRank !== undefined);
        candidateList.sort((a, b) => {
          const diff = (a.lexicalRank ?? 0) - (b.lexicalRank ?? 0);
          if (diff !== 0) return diff;
          return a.hit.chunkId < b.hit.chunkId ? -1 : a.hit.chunkId > b.hit.chunkId ? 1 : 0;
        });
        candidateList.forEach((c, idx) => {
          const rank = idx + 1;
          c.hit.stages = {
            lexical: { rank: c.lexicalRank!, score: c.lexicalScore! },
          };
          c.hit.score = c.lexicalScore!;
          c.hit.rank = rank;
        });
      }
      timings.fusionMs = Date.now() - tFusion0;

      // Ranking identifies neighbours, not whether any neighbour is relevant.
      // Apply an explicit raw-cosine gate before reranking; lexical/RRF scores
      // must never bypass it or be compared with the cosine threshold.
      const traceCandidatesBeforeRelevance = [...candidateList];
      const relevancePolicy = input.minimumVectorScore === undefined ? undefined : {
        revision: "vector-cosine-threshold-v1" as const,
        minimumVectorScore: input.minimumVectorScore,
        candidateCount: candidateList.length,
        acceptedCount: 0,
      };
      if (relevancePolicy) {
        candidateList = candidateList.filter(candidate => Number.isFinite(candidate.vectorScore)
          && candidate.vectorScore! >= relevancePolicy.minimumVectorScore);
        relevancePolicy.acceptedCount = candidateList.length;
        candidateList.forEach((candidate, index) => { candidate.hit.rank = index + 1; });
      }

      // 4. Apply the selected Balanced/Quality reranker to the top 20 candidates
      if (profile.rerank?.enabled && candidateList.length > 0) {
        const top20 = candidateList.slice(0, profile.rerank.topN);
        const remaining = candidateList.slice(profile.rerank.topN);

        try {
          const tRerank0 = Date.now();
          const rerankScores = await rerankProvider.rerank({
            provider: profile.rerank.provider,
            query: input.query.trim(),
            candidates: top20.map((c) => ({ chunkId: c.hit.chunkId, text: c.hit.text })),
            ...(input.signal ? { signal:input.signal } : {}),
          });
          timings.rerankMs = Date.now() - tRerank0;

          if (!Array.isArray(rerankScores) || rerankScores.length !== top20.length) {
            throw new Error(`Reranker returned ${rerankScores?.length ?? 0} scores for ${top20.length} candidates.`);
          }

          const scoreMap = new Map<string, number>();
          for (const item of rerankScores) {
            if (!item || typeof item.chunkId !== "string" || typeof item.score !== "number" || !Number.isFinite(item.score)
              || scoreMap.has(item.chunkId) || !top20.some((c) => c.hit.chunkId === item.chunkId)) {
              throw new Error("Reranker returned invalid candidate score record.");
            }
            scoreMap.set(item.chunkId, item.score);
          }

          for (const c of top20) {
            if (!scoreMap.has(c.hit.chunkId)) {
              throw new Error(`Reranker missing score for candidate '${c.hit.chunkId}'.`);
            }
          }

          const rerankedTop20 = [...top20];
          rerankedTop20.sort((a, b) => {
            const sA = scoreMap.get(a.hit.chunkId)!;
            const sB = scoreMap.get(b.hit.chunkId)!;
            if (sB !== sA) return sB - sA;
            return a.hit.chunkId < b.hit.chunkId ? -1 : a.hit.chunkId > b.hit.chunkId ? 1 : 0;
          });

          const upstreamRanks = new Map(top20.map(c => [c.hit.chunkId, c.hit.rank]));
          const ordering = profile.rerank.orderingPolicy
            ? orderMiniLM(top20.map(c => c.hit), top20.map(c => scoreMap.get(c.hit.chunkId)!), input.query.trim())
            : undefined;
          if (ordering) {
            const orderedRanks = new Map(ordering.rankedIds.map((id, index) => [id, index]));
            rerankedTop20.sort((a, b) => orderedRanks.get(a.hit.chunkId)! - orderedRanks.get(b.hit.chunkId)!);
          }
          timings.rerankMs = Date.now() - tRerank0;
          rerankedTop20.forEach((c, idx) => {
            const rScore = scoreMap.get(c.hit.chunkId)!;
            const rRank = idx + 1;
            c.hit.stages = {
              ...c.hit.stages,
              rerank: { rank: rRank, score: rScore, ...(ordering ? { ordering: {
                revision: ordering.revision,
                nativeRank: ordering.nativeRankedIds.indexOf(c.hit.chunkId) + 1,
                upstreamRank: upstreamRanks.get(c.hit.chunkId)!,
                fallbackApplied: ordering.fallbackApplied, reason: ordering.reason,
              } } : {}) },
            };
            c.hit.score = rScore;
            c.hit.rank = rRank;
          });

          remaining.forEach((c, idx) => {
            c.hit.rank = rerankedTop20.length + idx + 1;
          });

          candidateList = [...rerankedTop20, ...remaining];
        } catch (error) {
          input.signal?.throwIfAborted();
          // If rerank fails, fall back to pre-rerank ranking with a clear warning, no fake scores or results
          warnings.push(
            `Rerank stage failed: ${(error as Error).message ?? String(error)}. Falling back to pre-rerank ranking.`,
          );
        }
      }

      // Slice final hits to limit
      const finalHits = candidateList.slice(0, limit).map((c) => c.hit);
      timings.totalMs = Date.now() - startTime;

      // Candidates for redacted trace (without full dense vectors)
      const traceCandidates: RetrievalTraceCandidate[] = (relevancePolicy ? traceCandidatesBeforeRelevance : candidateList).map((c) => ({
        chunkId: c.hit.chunkId,
        documentRevisionId: c.hit.documentRevisionId,
        membershipId: c.hit.membershipId,
        text: c.hit.text,
        stages: c.hit.stages,
        score: c.hit.score,
        rank: c.hit.rank,
      }));

      const answerSupport = { ...RETRIEVAL_ANSWER_SUPPORT };
      const traceId = dependencies.createId();
      await dependencies.repository.recordRetrievalTrace({
        id: traceId,
        collectionId: input.collectionId,
        collectionRevisionId: activeBinding.generation.collectionRevisionId,
        indexGenerationId: activeBinding.generation.id,
        embeddingSpaceId: profile.embeddingSpace.id,
        lexicalSpaceId: profile.lexicalSpace.id,
        profileId: profile.id,
        profileRevision: profile.revision,
        mode: profile.mode,
        queryText: input.query.trim(),
        hitCount: finalHits.length,
        hits: finalHits,
        candidates: traceCandidates,
        timings,
        warnings: warnings.length > 0 ? warnings : undefined,
        relevancePolicy,
        answerSupport,
        createdAt: dependencies.clock(),
      });

      return {
        hits: finalHits,
        traceId,
        answerSupport,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },
  };
}
