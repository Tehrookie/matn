import { DeterministicTestRerankProvider } from "./support/rerank-provider.js";
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";

import { createApiServer } from "../src/api/server.js";
import { ArtifactError } from "../src/artifacts/service.js";
import { RejectedCommandError } from "../src/control-plane/platform-interface.js";
import type { DocumentIr } from "../src/documents/document-ir.js";
import { chunkDocumentIr } from "../src/retrieval/chunking.js";
import {
  assertEmbeddingSpacesMatch,
  DEFAULT_E5_EMBEDDING_SPACE,
  EmbeddingSpaceMismatchError,
} from "../src/retrieval/embedding-space.js";
import {
  DEFAULT_LEXICAL_SPACE,
  LEGACY_LEXICAL_SPACE,
  assertLexicalSpacesMatch,
  computeBm25Scores,
  normalizeLexicalText,
  tokenizeLexicalText,
  LexicalSpaceMismatchError,
  type LexicalSpace,
} from "../src/retrieval/lexical-space.js";
import {
  FAST_RETRIEVAL_PROFILE,
  BALANCED_RETRIEVAL_PROFILE,
  QUALITY_RETRIEVAL_PROFILE,
  resolveRetrievalProfile,
  type RetrievalProfile,
} from "../src/retrieval/profile.js";
import { DeterministicTestEmbeddingProvider } from "../src/retrieval/embedding-provider.js";
import { createRerankProvider } from "../src/retrieval/rerank-provider.js";
import { createRetrievalService, RetrievalError } from "../src/retrieval/service.js";
import type {
  ActiveIndexBindingRecord,
  CollectionMembershipRecord,
  CollectionRecord,
  CollectionRevisionRecord,
  CollectionReconciliationSummary,
  EmbeddingSpace,
  IndexGenerationRecord,
  ReconciliationOperationRecord,
  RetrievalHit,
  RetrievalTraceRecord,
} from "../src/retrieval/types.js";
import type { RetrievalRepository } from "../src/infrastructure/retrieval.js";
import type { QdrantClient, QdrantPoint, QdrantSearchResult } from "../src/retrieval/qdrant-client.js";

function sampleDocumentIr(): DocumentIr {
  return {
    schemaVersion: "document-ir-v1",
    pages: [
      {
        index: 1,
        label: "Cover",
        width: 612,
        height: 792,
        readingOrder: ["reg-1", "reg-2"],
      },
      {
        index: 2,
        label: "Page 2",
        width: 612,
        height: 792,
        readingOrder: ["reg-3"],
      },
    ],
    elements: [
      {
        id: "elem-1",
        kind: "Heading",
        textRuns: [{ text: "مقدمة في استرجاع المعلومات", source: "EmbeddedText", direction: "RTL" }],
        regionIds: ["reg-1"],
      },
      {
        id: "elem-2",
        kind: "Paragraph",
        textRuns: [{ text: "استرجاع المتجهات يعتمد على نماذج التضمين الدلالية مثل نموذج E5 متعدد اللغات.", source: "EmbeddedText", direction: "RTL" }],
        regionIds: ["reg-2"],
      },
      {
        id: "elem-3",
        kind: "Paragraph",
        textRuns: [{ text: "الصفحة الثانية تتحدث عن فهارس Qdrant المادية وعمليات Compare-and-Swap لتحديث الأجيال.", source: "EmbeddedText", direction: "RTL" }],
        regionIds: ["reg-3"],
      },
    ],
    regions: [
      { id: "reg-1", pageIndex: 1, elementId: "elem-1", bounds: { x: 0, y: 0, width: 200, height: 30 }, geometry: "Trusted" },
      { id: "reg-2", pageIndex: 1, elementId: "elem-2", bounds: { x: 0, y: 40, width: 400, height: 60 }, geometry: "Trusted" },
      { id: "reg-3", pageIndex: 2, elementId: "elem-3", bounds: { x: 0, y: 0, width: 400, height: 60 }, geometry: "Trusted" },
    ],
  };
}

test("chunkDocumentIr generates valid chunk-set-v1 with deterministic IDs, page metadata and regionIds", () => {
  const docIr = sampleDocumentIr();
  const chunkSet = chunkDocumentIr(docIr, "art-doc-rev-1", {
    now: () => new Date("2026-09-23T12:00:00Z"),
  });

  assert.equal(chunkSet.schemaVersion, "chunk-set-v1");
  assert.equal(chunkSet.documentRevisionId, "art-doc-rev-1");
  assert.equal(chunkSet.chunks.length, 2);

  const chunk1 = chunkSet.chunks[0];
  assert.ok(chunk1);
  assert.equal(chunk1.chunkIndex, 0);
  assert.equal(chunk1.pageIndex, 1);
  assert.equal(chunk1.pageLabel, "Cover");
  assert.deepEqual(chunk1.regionIds, ["reg-1", "reg-2"]);
  assert.ok(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(chunk1.id));

  const chunk2 = chunkSet.chunks[1];
  assert.ok(chunk2);
  assert.equal(chunk2.chunkIndex, 1);
  assert.equal(chunk2.pageIndex, 2);
  assert.equal(chunk2.pageLabel, "Page 2");
  assert.deepEqual(chunk2.regionIds, ["reg-3"]);

  // Determinism check: running on the same Document IR produces identical chunk IDs
  const chunkSet2 = chunkDocumentIr(docIr, "art-doc-rev-1", {
    now: () => new Date("2026-09-23T12:00:00Z"),
  });
  assert.deepEqual(chunkSet.chunks.map((c) => c.id), chunkSet2.chunks.map((c) => c.id));
});

test("Embedding space exact identity verification and mismatch rejection", () => {
  // Identical passes
  assert.doesNotThrow(() => {
    assertEmbeddingSpacesMatch(DEFAULT_E5_EMBEDDING_SPACE, { ...DEFAULT_E5_EMBEDDING_SPACE });
  });

  // Mismatch in model
  assert.throws(
    () => {
      assertEmbeddingSpacesMatch(DEFAULT_E5_EMBEDDING_SPACE, {
        ...DEFAULT_E5_EMBEDDING_SPACE,
        model: "intfloat/multilingual-e5-base",
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof EmbeddingSpaceMismatchError);
      assert.equal(err.code, "embedding_space_mismatch");
      return true;
    },
  );

  // Mismatch in dimensions
  assert.throws(
    () => {
      assertEmbeddingSpacesMatch(DEFAULT_E5_EMBEDDING_SPACE, {
        ...DEFAULT_E5_EMBEDDING_SPACE,
        dimensions: 768,
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof EmbeddingSpaceMismatchError);
      assert.equal(err.code, "embedding_space_mismatch");
      return true;
    },
  );

  // Mismatch in distanceMetric (cast to test runtime mismatch)
  assert.throws(
    () => {
      assertEmbeddingSpacesMatch(DEFAULT_E5_EMBEDDING_SPACE, {
        ...DEFAULT_E5_EMBEDDING_SPACE,
        distanceMetric: "Dot" as unknown as "Cosine",
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof EmbeddingSpaceMismatchError);
      assert.equal(err.code, "embedding_space_mismatch");
      return true;
    },
  );

  // Mismatch in queryPrefix
  assert.throws(
    () => {
      assertEmbeddingSpacesMatch(DEFAULT_E5_EMBEDDING_SPACE, {
        ...DEFAULT_E5_EMBEDDING_SPACE,
        queryPrefix: "search_query: ",
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof EmbeddingSpaceMismatchError);
      return true;
    },
  );

  // Mismatch in passagePrefix
  assert.throws(
    () => {
      assertEmbeddingSpacesMatch(DEFAULT_E5_EMBEDDING_SPACE, {
        ...DEFAULT_E5_EMBEDDING_SPACE,
        passagePrefix: "search_document: ",
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof EmbeddingSpaceMismatchError);
      return true;
    },
  );

  // Mismatch in modelRevision
  assert.throws(
    () => {
      assertEmbeddingSpacesMatch(DEFAULT_E5_EMBEDDING_SPACE, {
        ...DEFAULT_E5_EMBEDDING_SPACE,
        modelRevision: "outdated_rev",
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof EmbeddingSpaceMismatchError);
      return true;
    },
  );
});

test("DeterministicTestEmbeddingProvider produces reproducible normalized 384-d vectors", async () => {
  const provider = new DeterministicTestEmbeddingProvider();
  const passageVectors = await provider.embedPassages(["نص أول", "نص ثان"], DEFAULT_E5_EMBEDDING_SPACE);
  assert.equal(passageVectors.length, 2);
  const vec0 = passageVectors[0];
  const vec1 = passageVectors[1];
  assert.ok(vec0);
  assert.ok(vec1);
  assert.equal(vec0.length, 384);
  assert.equal(vec1.length, 384);

  // L2 Norm should be ~1.0
  const norm0 = Math.sqrt(vec0.reduce((s, v) => s + v * v, 0));
  assert.ok(Math.abs(norm0 - 1.0) < 1e-4, `Expected norm ~1.0, got ${norm0}`);

  const queryVector = await provider.embedQuery("نص أول", DEFAULT_E5_EMBEDDING_SPACE);
  assert.equal(queryVector.length, 384);

  // Passage and query vectors differ due to passage: vs query: prefixes
  assert.notDeepEqual(vec0, queryVector);
});

function createInMemoryRetrievalFixture() {
  const collections = new Map<string, CollectionRecord>();
  const revisions = new Map<string, CollectionRevisionRecord>();
  const memberships = new Map<string, CollectionMembershipRecord[]>();
  const indexGenerations = new Map<string, IndexGenerationRecord>();
  const reconciliationOps = new Map<string, ReconciliationOperationRecord>();
  const artifactDispositions = new Map<string, string>();
  const artifactFailures = new Map<string, Error>();
  let activeBinding: { binding: ActiveIndexBindingRecord; generation: IndexGenerationRecord } | null = null;
  const traces: RetrievalTraceRecord[] = [];
  const artifactsStore = new Map<string, { storageKey: string; sizeBytes: number; bytes: Buffer }>();

  let idCounter = 1;
  const createId = () => `id-${idCounter++}`;
  const now = new Date("2026-09-23T14:00:00Z");

  const repository: RetrievalRepository = {
    async createCollection(input) {
      const rec: CollectionRecord = {
        id: input.id,
        name: input.name,
        description: input.description,
        currentRevision: 0,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      };
      collections.set(input.id, rec);
      return rec;
    },

    async getCollection(id) {
      return collections.get(id) ?? null;
    },

    async listCollections() {
      return [...collections.values()].map(({ id, name, currentRevision }) => ({ id, name, currentRevision }));
    },

    async getCurrentRevision(collectionId) {
      const col = collections.get(collectionId);
      if (!col || col.currentRevision === 0) return null;
      for (const rev of revisions.values()) {
        if (rev.collectionId === collectionId && rev.revisionNumber === col.currentRevision) {
          return rev;
        }
      }
      return null;
    },

    async getMemberships(collectionRevisionId) {
      return memberships.get(collectionRevisionId) ?? [];
    },

    async getActiveIndexBinding(collectionId) {
      if (activeBinding && activeBinding.binding.collectionId === collectionId) {
        const rev = revisions.get(activeBinding.generation.collectionRevisionId);
        activeBinding.generation.collectionRevisionNumber = rev ? rev.revisionNumber : 0;
        return activeBinding;
      }
      return null;
    },

    async getIndexGeneration(id) {
      const gen = indexGenerations.get(id);
      if (gen) {
        const rev = revisions.get(gen.collectionRevisionId);
        gen.collectionRevisionNumber = rev ? rev.revisionNumber : 0;
      }
      return gen ?? null;
    },

    async getNextGenerationNumber(collectionId) {
      let maxGen = 0;
      for (const gen of indexGenerations.values()) {
        if (gen.collectionId === collectionId && gen.generationNumber > maxGen) {
          maxGen = gen.generationNumber;
        }
      }
      return maxGen + 1;
    },

    async createRevisionWithMembership(input) {
      const col = collections.get(input.collectionId);
      if (!col) throw new Error("collection_not_found");
      if (input.expectedRevision !== undefined && input.expectedRevision !== col.currentRevision) {
        throw new Error("version_conflict");
      }

      const nextRevNum = col.currentRevision + 1;
      const revRecord: CollectionRevisionRecord = {
        id: input.newRevisionId,
        collectionId: input.collectionId,
        revisionNumber: nextRevNum,
        createdAt: input.now,
      };
      revisions.set(revRecord.id, revRecord);

      // Carry forward existing memberships from previous revision
      const existing: CollectionMembershipRecord[] = [];
      if (col.currentRevision > 0) {
        for (const r of revisions.values()) {
          if (r.collectionId === input.collectionId && r.revisionNumber === col.currentRevision) {
            existing.push(...(memberships.get(r.id) ?? []));
            break;
          }
        }
      }

      if (existing.some((m) => m.documentRevisionId === input.documentRevisionId)) {
        throw new RetrievalError("document_already_in_collection", "Document revision is already a member of this collection.");
      }

      const newMemRecord: CollectionMembershipRecord = {
        id: input.newMembershipId,
        collectionId: input.collectionId,
        collectionRevisionId: revRecord.id,
        documentRevisionId: input.documentRevisionId,
        chunkSetArtifactId: input.chunkSetArtifactId,
        embeddingSetArtifactId: input.embeddingSetArtifactId,
        addedAt: input.now,
      };

      const allMemberships = [...existing, newMemRecord];
      memberships.set(revRecord.id, allMemberships);

      return { revision: revRecord, membership: newMemRecord, allMemberships };
    },

    async createIndexGeneration(input) {
      const rev = revisions.get(input.collectionRevisionId);
      const rec: IndexGenerationRecord = {
        id: input.id,
        collectionId: input.collectionId,
        collectionRevisionId: input.collectionRevisionId,
        collectionRevisionNumber: rev ? rev.revisionNumber : 0,
        generationNumber: input.generationNumber,
        embeddingSpaceId: input.embeddingSpaceId,
        embeddingSpace: input.embeddingSpace,
        qdrantCollectionName: input.qdrantCollectionName,
        status: input.status,
        pointCount: input.pointCount,
        createdAt: input.createdAt,
      };
      indexGenerations.set(input.id, rec);
      return rec;
    },

    async updateIndexGenerationStatus(input) {
      const gen = indexGenerations.get(input.id);
      if (gen) {
        gen.status = input.status;
        if (input.pointCount !== undefined) gen.pointCount = input.pointCount;
        if (input.completedAt !== undefined) gen.completedAt = input.completedAt;
      }
    },

    async bindActiveIndexCas(input) {
      const col = collections.get(input.collectionId);
      if (!col || col.currentRevision !== input.expectedRevision) return false;
      if (activeBinding) {
        if (!input.expectedGenerationId || activeBinding.generation.id !== input.expectedGenerationId) {
          return false;
        }
      } else if (input.expectedGenerationId !== undefined && input.expectedGenerationId !== null) {
        return false;
      }
      const newGen = indexGenerations.get(input.newGenerationId);
      if (!newGen) return false;
      newGen.status = "Active";
      newGen.completedAt = input.boundAt;

      if (activeBinding) {
        activeBinding.generation.status = "Superseded";
      }

      activeBinding = {
        binding: {
          collectionId: input.collectionId,
          indexGenerationId: input.newGenerationId,
          bindingVersion: (activeBinding?.binding.bindingVersion ?? 0) + 1,
          boundAt: input.boundAt,
        },
        generation: newGen,
      };
      if (input.publishRevisionId) {
        col.currentRevision += 1;
        col.updatedAt = input.boundAt;
      }
      return true;
    },

    async discardUnpublishedRevision(_collectionId, revisionId) {
      for (const [id, generation] of indexGenerations) {
        if (generation.collectionRevisionId === revisionId && generation.status !== "Active") indexGenerations.delete(id);
      }
      revisions.delete(revisionId);
      memberships.delete(revisionId);
    },

    async recordRetrievalTrace(input) {
      traces.push({
        id: input.id,
        collectionId: input.collectionId,
        collectionRevisionId: input.collectionRevisionId,
        indexGenerationId: input.indexGenerationId,
        embeddingSpaceId: input.embeddingSpaceId,
        lexicalSpaceId: input.lexicalSpaceId,
        profileId: input.profileId,
        profileRevision: input.profileRevision,
        mode: input.mode,
        queryText: input.queryText,
        hitCount: input.hitCount,
        hits: input.hits,
        candidates: input.candidates,
        timings: input.timings,
        warnings: input.warnings,
        relevancePolicy: input.relevancePolicy,
        answerSupport: input.answerSupport,
        createdAt: input.createdAt,
      });
    },

    async recordArtifactProvenance() {},
    async recordArtifactDeletionReconciliation(artifactId, at) {
      const affectedCollections = new Set<string>();
      for (const members of memberships.values()) {
        for (const membership of members) {
          if (membership.documentRevisionId === artifactId) affectedCollections.add(membership.collectionId);
        }
      }
      for (const collectionId of affectedCollections) {
        const existing = [...reconciliationOps.values()].find((operation) =>
          operation.collectionId === collectionId && operation.documentRevisionId === artifactId
          && operation.operationKind === "ArtifactDeletion");
        if (existing) {
          existing.status = "Pending";
          existing.pointsDeleted = 0;
          existing.attempts = 0;
          existing.lastError = undefined;
          existing.completedAt = undefined;
          continue;
        }
        const id = createId();
        reconciliationOps.set(id, {
          id, collectionId, documentRevisionId: artifactId,
          operationKind: "ArtifactDeletion", status: "Pending",
          pointsDeleted: 0, attempts: 0, createdAt: at,
        });
      }
    },
    async saveArtifact(input) {
      artifactsStore.set(input.artifactId, {
        storageKey: input.storageKey,
        sizeBytes: input.sizeBytes,
        bytes: Buffer.alloc(0),
      });
    },

    async removeMembership(input) {
      const col = collections.get(input.collectionId);
      if (!col) throw new Error("collection_not_found");
      if (input.expectedRevision !== undefined && input.expectedRevision !== col.currentRevision) {
        throw new RetrievalError("version_conflict", "Collection revision conflict.");
      }
      let currentMemberships: CollectionMembershipRecord[] = [];
      for (const r of revisions.values()) {
        if (r.collectionId === input.collectionId && r.revisionNumber === col.currentRevision) {
          currentMemberships = memberships.get(r.id) ?? [];
          break;
        }
      }
      const targetMembership = currentMemberships.find(
        (m) => m.id === input.membershipIdOrDocId || m.documentRevisionId === input.membershipIdOrDocId,
      );
      if (!targetMembership) {
        throw new RetrievalError("membership_not_found", "The specified membership was not found in this collection.");
      }

      const nextRevNum = col.currentRevision + 1;
      col.currentRevision = nextRevNum;
      col.updatedAt = input.now;

      const revRecord: CollectionRevisionRecord = {
        id: input.newRevisionId,
        collectionId: input.collectionId,
        revisionNumber: nextRevNum,
        createdAt: input.now,
      };
      revisions.set(revRecord.id, revRecord);

      const remainingMemberships = currentMemberships
        .filter((m) => m.id !== targetMembership.id)
        .map((m) => ({
          ...m,
          collectionRevisionId: revRecord.id,
        }));
      memberships.set(revRecord.id, remainingMemberships);

      reconciliationOps.set(input.reconciliationOperationId, {
        id: input.reconciliationOperationId,
        collectionId: input.collectionId,
        documentRevisionId: targetMembership.documentRevisionId,
        membershipIdentityId: targetMembership.id,
        operationKind: "MembershipRemoval",
        status: "Pending",
        pointsDeleted: 0,
        attempts: 1,
        createdAt: input.now,
      });

      return {
        revision: revRecord,
        removedMembership: targetMembership,
        remainingMemberships,
      };
    },

    async updateReconciliationOperation(input) {
      const op = reconciliationOps.get(input.id);
      if (op) {
        op.status = input.status;
        if (input.pointsDeleted !== undefined) op.pointsDeleted = input.pointsDeleted;
        if (input.attemptsIncrement !== undefined) op.attempts += input.attemptsIncrement;
        if (input.lastError !== undefined) op.lastError = input.lastError ?? undefined;
        if (input.completedAt !== undefined) op.completedAt = input.completedAt ?? undefined;
      }
    },

    async getPendingReconciliationOperations(collectionId) {
      const list: ReconciliationOperationRecord[] = [];
      for (const op of reconciliationOps.values()) {
        if ((!collectionId || op.collectionId === collectionId) && (op.status === "Pending" || op.status === "Failed")) {
          list.push(op);
        }
      }
      return list;
    },

    async getAllReconciliationOperations(collectionId) {
      const list: ReconciliationOperationRecord[] = [];
      for (const op of reconciliationOps.values()) {
        if (op.collectionId === collectionId) {
          list.push(op);
        }
      }
      return list;
    },

    async getReconciliationSummary(collectionId): Promise<{
      pendingOperations: number;
      failedOperations: number;
      lastReconciledAt?: Date | undefined;
    }> {
      let pendingOperations = 0;
      let failedOperations = 0;
      let lastReconciledAt: Date | undefined;
      for (const op of reconciliationOps.values()) {
        if (op.collectionId === collectionId) {
          if (op.status === "Pending") pendingOperations++;
          else if (op.status === "Failed") failedOperations++;
          else if (op.status === "Completed") {
            const completed = op.completedAt ?? op.createdAt;
            if (!lastReconciledAt || completed > lastReconciledAt) {
              lastReconciledAt = completed;
            }
          }
        }
      }
      return {
        pendingOperations,
        failedOperations,
        lastReconciledAt,
      };
    },

    async getDocumentDispositions(documentRevisionIds) {
      const result = new Map<string, string>();
      for (const id of documentRevisionIds) {
        result.set(id, artifactDispositions.get(id) ?? "Available");
      }
      return result;
    },

    async getAllGenerationsForCollection(collectionId) {
      const list: IndexGenerationRecord[] = [];
      for (const gen of indexGenerations.values()) {
        if (gen.collectionId === collectionId) {
          const rev = revisions.get(gen.collectionRevisionId);
          gen.collectionRevisionNumber = rev ? rev.revisionNumber : 0;
          list.push(gen);
        }
      }
      return list;
    },
  };

  const payloadStorage = new Map<string, Buffer>();
  const payloadStore = {
    async writeQuarantine(key: string, content: AsyncIterable<Uint8Array>) {
      const bufs: Buffer[] = [];
      for await (const chunk of content) bufs.push(Buffer.from(chunk));
      payloadStorage.set(key, Buffer.concat(bufs));
    },
    async acceptQuarantine(key: string, digest: string) {
      const content = payloadStorage.get(key) ?? Buffer.alloc(0);
      const dest = `objects/${digest}`;
      payloadStorage.set(dest, content);
      return dest;
    },
    async discardQuarantine(key: string) {
      payloadStorage.delete(key);
    },
    async read(key: string) {
      const data = payloadStorage.get(key) ?? Buffer.alloc(0);
      return (async function* () {
        yield data;
      })();
    },
    async exists(key: string) {
      return payloadStorage.has(key);
    },
    async write(key: string, content: AsyncIterable<Uint8Array>) {
      const bufs: Buffer[] = [];
      for await (const chunk of content) bufs.push(Buffer.from(chunk));
      payloadStorage.set(key, Buffer.concat(bufs));
    },
  };

  const artifacts = {
    async getAvailable(artifactId: string) {
      const failure = artifactFailures.get(artifactId);
      if (failure) throw failure;
      const art = artifactsStore.get(artifactId);
      if (!art) return null;
      const disp = artifactDispositions.get(artifactId) ?? "Available";
      if (disp !== "Available") return null;
      return {
        id: artifactId,
        storageKey: art.storageKey,
        sizeBytes: art.sizeBytes,
        contentDescriptorId: "cd-1",
        disposition: disp as any,
        mediaType: "application/vnd.personal-platform.document-ir+json",
        sha256: "hash",
        createdAt: now,
        resourceVersion: 1,
      };
    },
  } as unknown as ReturnType<typeof import("../src/artifacts/service.js").createArtifactService>;

  const qdrantCollections = new Map<string, QdrantPoint[]>();
  const qdrant: QdrantClient = {
    async createCollection(name: string) {
      qdrantCollections.set(name, []);
    },
    async upsertPoints(name: string, points: QdrantPoint[]) {
      const existing = qdrantCollections.get(name) ?? [];
      existing.push(...points);
      qdrantCollections.set(name, existing);
    },
    async countPoints(name: string, filter?: { must?: Array<{ key: string; match: { value: string } }> }) {
      return (qdrantCollections.get(name) ?? []).filter((point) =>
        !filter?.must || filter.must.every((condition) => point.payload?.[condition.key] === condition.match.value),
      ).length;
    },
    async search(name: string, _queryVector: number[], limit?: number) {
      const points = qdrantCollections.get(name) ?? [];
      const results: QdrantSearchResult[] = points.slice(0, limit).map((p, idx) => ({
        id: p.id,
        score: 0.95 - idx * 0.1,
        payload: p.payload,
      }));
      return results;
    },
    async deletePoints(name: string, selector: { filter?: { must?: Array<{ key: string; match: { value: string } }> }; points?: string[] }) {
      const existing = qdrantCollections.get(name) ?? [];
      if (selector.points) {
        const pointSet = new Set(selector.points);
        qdrantCollections.set(name, existing.filter((p) => !pointSet.has(p.id)));
      } else if (selector.filter?.must) {
        const mustFilters = selector.filter.must;
        qdrantCollections.set(name, existing.filter((p) => {
          return !mustFilters.every((f) => p.payload?.[f.key] === f.match.value);
        }));
      }
    },
    async deleteCollection(name: string) {
      qdrantCollections.delete(name);
      return true;
    },
    async healthCheck() {
      return true;
    },
  } as unknown as QdrantClient;

  const embeddingProvider = new DeterministicTestEmbeddingProvider();
  const rerankProvider = new DeterministicTestRerankProvider();

  const service = createRetrievalService({
    repository,
    artifacts,
    payloadStore,
    qdrant,
    embeddingProvider,
    rerankProvider,
    clock: () => now,
    createId,
  });

  return {
    service,
    repository,
    payloadStorage,
    artifactsStore,
    artifactDispositions,
    artifactFailures,
    qdrant,
    qdrantCollections,
    reconciliationOps,
    rerankProvider,
    addDocument(artifactId: string, document: DocumentIr) {
      const bytes = Buffer.from(JSON.stringify(document));
      const storageKey = `documents/${artifactId}`;
      payloadStorage.set(storageKey, bytes);
      artifactsStore.set(artifactId, { storageKey, sizeBytes: bytes.length, bytes });
      artifactDispositions.set(artifactId, "Available");
    },
    traces,
  };
}

test("createCollection creates valid collection with revision 0 and empty memberships", async () => {
  const { service } = createInMemoryRetrievalFixture();
  const col = await service.createCollection({
    name: "Documents Hub",
    description: "Legal and technical documents",
  });

  assert.equal(col.schemaVersion, "collection-v1");
  assert.equal(col.name, "Documents Hub");
  assert.equal(col.description, "Legal and technical documents");
  assert.equal(col.currentRevision, 0);
  assert.deepEqual(col.memberships, []);
  assert.equal(col.activeIndex, undefined);
  assert.deepEqual(col.allowedActions, [
    "GetCollection",
    "AddDocumentToCollection",
  ]);

  // Reject empty name
  await assert.rejects(
    () => service.createCollection({ name: "   " }),
    (err: unknown) => {
      assert.ok(err instanceof RetrievalError);
      assert.equal(err.code, "invalid_request");
      return true;
    },
  );
});

test("addDocumentToCollection increments revision, chunks Document IR, embeds, and updates active index via CAS", async () => {
  const { service, payloadStorage, artifactsStore } = createInMemoryRetrievalFixture();
  const col = await service.createCollection({ name: "Research Papers" });

  // Store sample Document IR artifact
  const docIr = sampleDocumentIr();
  const docIrBytes = Buffer.from(JSON.stringify(docIr), "utf8");
  const docStorageKey = "objects/doc-ir-1";
  payloadStorage.set(docStorageKey, docIrBytes);
  artifactsStore.set("art-doc-1", {
    storageKey: docStorageKey,
    sizeBytes: docIrBytes.byteLength,
    bytes: docIrBytes,
  });

  // Adding document with expectedRevision: 0 succeeds
  const { collection: updatedCol, membership } = await service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "art-doc-1",
    expectedRevision: 0,
  });

  assert.equal(updatedCol.currentRevision, 1);
  assert.equal(updatedCol.memberships.length, 1);
  assert.equal(membership.documentRevisionId, "art-doc-1");
  assert.ok(membership.chunkSetArtifactId);
  assert.ok(membership.embeddingSetArtifactId);

  // Active index binding is established
  assert.ok(updatedCol.activeIndex);
  assert.equal(updatedCol.activeIndex.generationNumber, 1);
  assert.equal(updatedCol.activeIndex.pointCount, 2);
  assert.equal(updatedCol.activeIndex.embeddingSpaceId, DEFAULT_E5_EMBEDDING_SPACE.id);

  // Verify search on the collection returns hits
  const searchResult = await service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    limit: 2,
  });

  assert.equal(searchResult.hits.length, 2);
  const firstHit = searchResult.hits[0];
  assert.ok(firstHit);
  assert.equal(firstHit.collectionId, col.id);
  assert.equal(firstHit.collectionRevision, 1);
  assert.equal(firstHit.membershipId, membership.id);
  assert.equal(firstHit.documentRevisionId, "art-doc-1");
  assert.equal(firstHit.rank, 1);
  assert.ok(firstHit.score > 0);
  assert.ok(firstHit.text);
  assert.equal(firstHit.pageIndex, 1);

  // Optimistic locking: adding again with expectedRevision: 0 fails
  await assert.rejects(
    () =>
      service.addDocumentToCollection({
        collectionId: col.id,
        documentRevisionId: "art-doc-1",
        expectedRevision: 0,
      }),
    (err: unknown) => {
      assert.ok(err instanceof RetrievalError);
      assert.equal(err.code, "version_conflict");
      return true;
    },
  );

  // Rebuilding index increments generation number to 2
  const newGen = await service.rebuildIndex({
    collectionId: col.id,
    expectedRevision: 1,
  });
  assert.equal(newGen.generationNumber, 2);
  assert.equal(newGen.status, "Active");
  assert.equal(newGen.pointCount, 2);

  const refreshedCol = await service.getCollection(col.id);
  assert.equal(refreshedCol.activeIndex?.generationNumber, 2);

  // Duplicate document rejection: adding the same document revision with correct expectedRevision fails
  await assert.rejects(
    () =>
      service.addDocumentToCollection({
        collectionId: col.id,
        documentRevisionId: "art-doc-1",
        expectedRevision: 1,
      }),
    (err: unknown) => {
      assert.ok(err instanceof RetrievalError);
      assert.equal(err.code, "document_already_in_collection");
      return true;
    },
  );
});

test("chunkDocumentIr splits oversized unpunctuated paragraphs into bounded chunks", () => {
  const longSentence = Array(600).fill("كلمة_طويلة_للاختبار").join(" ");
  const docIr: DocumentIr = {
    schemaVersion: "document-ir-v1",
    pages: [{ index: 1, label: "Page 1", width: 612, height: 792, readingOrder: ["r-1"] }],
    elements: [{ id: "el-1", kind: "Paragraph", textRuns: [{ text: longSentence, source: "EmbeddedText", direction: "RTL" }], regionIds: ["r-1"] }],
    regions: [{ id: "r-1", pageIndex: 1, elementId: "el-1", bounds: { x: 0, y: 0, width: 100, height: 100 }, geometry: "Trusted" }],
  };

  const chunkSet = chunkDocumentIr(docIr, "art-overflow-doc", { maxTokens: 512 });
  assert.ok(chunkSet.chunks.length > 1, `Expected multiple chunks, got ${chunkSet.chunks.length}`);
  for (const chunk of chunkSet.chunks) {
    assert.ok(chunk.tokenEstimate <= 512, `Chunk exceeds maxTokens: ${chunk.tokenEstimate}`);
  }
});

test("a failed Qdrant verification leaves the previous collection revision searchable and permits retry", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-retry", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Retry collection" });
  const realCount = fixture.qdrant.countPoints.bind(fixture.qdrant);
  fixture.qdrant.countPoints = async () => 0;

  await assert.rejects(
    fixture.service.addDocumentToCollection({
      collectionId: collection.id,
      documentRevisionId: "doc-retry",
      expectedRevision: 0,
    }),
    (error: unknown) => error instanceof RetrievalError && error.code === "index_verification_failed",
  );
  const afterFailure = await fixture.service.getCollection(collection.id);
  assert.equal(afterFailure.currentRevision, 0);
  assert.deepEqual(afterFailure.memberships, []);
  assert.equal(afterFailure.activeIndex, undefined);

  fixture.qdrant.countPoints = realCount;
  const result = await fixture.service.addDocumentToCollection({
    collectionId: collection.id,
    documentRevisionId: "doc-retry",
    expectedRevision: 0,
  });
  assert.equal(result.collection.currentRevision, 1);
  assert.equal(result.collection.activeIndex?.pointCount, 2);
});

test("embedding file hashes participate in exact space identity", () => {
  assert.throws(
    () => assertEmbeddingSpacesMatch(DEFAULT_E5_EMBEDDING_SPACE, {
      ...DEFAULT_E5_EMBEDDING_SPACE,
      fileHashes: { ...DEFAULT_E5_EMBEDDING_SPACE.fileHashes, "config.json": "tampered" },
    }),
    (error: unknown) => error instanceof EmbeddingSpaceMismatchError,
  );
});

test("membership mutation requires an explicit expected revision", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-required-version", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Versioned collection" });
  await assert.rejects(
    fixture.service.addDocumentToCollection({
      collectionId: collection.id,
      documentRevisionId: "doc-required-version",
    }),
    (error: unknown) => error instanceof RetrievalError && error.code === "version_conflict",
  );
  assert.equal((await fixture.service.getCollection(collection.id)).currentRevision, 0);
});

test("a missing Document Revision reports artifact unavailability", async () => {
  const fixture = createInMemoryRetrievalFixture();
  const collection = await fixture.service.createCollection({ name: "Missing document" });
  await assert.rejects(
    fixture.service.addDocumentToCollection({
      collectionId: collection.id,
      documentRevisionId: "not-present",
      expectedRevision: 0,
    }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "artifact_not_available",
  );
});

test("a read failure after CAS does not remove the active Qdrant generation", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-read-failure", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "CAS read failure" });
  const originalGetCollection = fixture.repository.getCollection.bind(fixture.repository);
  fixture.repository.getCollection = async (id) => {
    if (await fixture.repository.getActiveIndexBinding(id)) throw new Error("temporary read failure");
    return originalGetCollection(id);
  };
  await assert.rejects(fixture.service.addDocumentToCollection({
    collectionId: collection.id,
    documentRevisionId: "doc-read-failure",
    expectedRevision: 0,
  }), /temporary read failure/);
  fixture.repository.getCollection = originalGetCollection;
  const active = await fixture.repository.getActiveIndexBinding(collection.id);
  assert(active);
  assert.equal(await fixture.qdrant.countPoints(active.generation.qdrantCollectionName), 2);
  assert.equal((await fixture.service.getCollection(collection.id)).currentRevision, 1);
});

test("CAS binding fails when expected active generation conflicts with current state", async () => {
  const { repository } = createInMemoryRetrievalFixture();
  const now = new Date();
  await repository.createCollection({ id: "col-cas-test", name: "CAS", createdAt: now });

  await repository.createIndexGeneration({
    id: "gen-new-1",
    collectionId: "col-cas-test",
    collectionRevisionId: "rev-1",
    generationNumber: 1,
    embeddingSpaceId: DEFAULT_E5_EMBEDDING_SPACE.id,
    embeddingSpace: DEFAULT_E5_EMBEDDING_SPACE,
    qdrantCollectionName: "qdrant-gen-1",
    status: "Building",
    pointCount: 0,
    createdAt: now,
  });

  await repository.createIndexGeneration({
    id: "gen-new-2",
    collectionId: "col-cas-test",
    collectionRevisionId: "rev-2",
    generationNumber: 2,
    embeddingSpaceId: DEFAULT_E5_EMBEDDING_SPACE.id,
    embeddingSpace: DEFAULT_E5_EMBEDDING_SPACE,
    qdrantCollectionName: "qdrant-gen-2",
    status: "Building",
    pointCount: 0,
    createdAt: now,
  });

  // Initially empty binding: expecting "gen-nonexistent" fails CAS
  const failInitial = await repository.bindActiveIndexCas({
    collectionId: "col-cas-test",
    newGenerationId: "gen-new-1",
    expectedGenerationId: "gen-nonexistent",
    expectedRevision: 0,
    boundAt: now,
  });
  assert.equal(failInitial, false);

  // Initially empty binding: expecting null/undefined succeeds
  const successInitial = await repository.bindActiveIndexCas({
    collectionId: "col-cas-test",
    newGenerationId: "gen-new-1",
    expectedGenerationId: undefined,
    expectedRevision: 0,
    boundAt: now,
  });
  assert.equal(successInitial, true);

  // Once bound: expecting undefined/null fails CAS
  const failStale = await repository.bindActiveIndexCas({
    collectionId: "col-cas-test",
    newGenerationId: "gen-new-2",
    expectedGenerationId: undefined,
    expectedRevision: 0,
    boundAt: now,
  });
  assert.equal(failStale, false);

  // Once bound: expecting wrong generation fails CAS
  const failMismatch = await repository.bindActiveIndexCas({
    collectionId: "col-cas-test",
    newGenerationId: "gen-new-2",
    expectedGenerationId: "gen-wrong",
    expectedRevision: 0,
    boundAt: now,
  });
  assert.equal(failMismatch, false);

  // Once bound: expecting current generation succeeds
  const successNext = await repository.bindActiveIndexCas({
    collectionId: "col-cas-test",
    newGenerationId: "gen-new-2",
    expectedGenerationId: "gen-new-1",
    expectedRevision: 0,
    boundAt: now,
  });
  assert.equal(successNext, true);
});

test("POST /collections/:id/memberships returns 409 when document is duplicate", async (t) => {
  const server = createApiServer({
    platform: {
      addDocumentToCollection: async () => {
        throw new RetrievalError("document_already_in_collection", "Document revision is already a member of this collection.");
      },
    } as any,
    queryHealth: async () => ({
      status: "ready",
      services: { api: "available", database: "available", cache: "available" },
      databaseMigration: "0004_collections",
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${(address as any).port}/collections/018f0a00-0000-7000-8000-000000000001/memberships`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-token",
      "content-type": "application/json",
      "idempotency-key": "test-key-dup",
    },
    body: JSON.stringify({
      documentRevisionId: "018f0a00-0000-7000-8000-000000000002",
      expectedRevision: 1,
    }),
  });
  assert.equal(response.status, 409);
  const json = (await response.json()) as any;
  assert.equal(json.error.code, "document_already_in_collection");
});

test("POST /collections/:id/memberships handles RejectedCommandError with 409 and rejection receipt", async (t) => {
  const server = createApiServer({
    platform: {
      addDocumentToCollection: async () => {
        throw new RejectedCommandError({
          rejected: true,
          commandReceipt: {
            schemaVersion: "command-receipt-v1",
            commandId: "cmd-1",
            correlationId: "corr-1",
            status: "Rejected",
            resource: {
              type: "CollectionMembership",
              id: "col-1",
              queryHref: "/collections/col-1",
            },
          },
          problem: {
            code: "document_already_in_collection",
            message: "Document revision is already a member of this collection.",
          },
        });
      },
    } as any,
    queryHealth: async () => ({
      status: "ready",
      services: { api: "available", database: "available", cache: "available" },
      databaseMigration: "0004_collections",
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${(address as any).port}/collections/018f0a00-0000-7000-8000-000000000001/memberships`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-token",
      "content-type": "application/json",
      "idempotency-key": "test-key-dup-2",
    },
    body: JSON.stringify({
      documentRevisionId: "018f0a00-0000-7000-8000-000000000002",
      expectedRevision: 1,
    }),
  });
  assert.equal(response.status, 409);
  const json = (await response.json()) as any;
  assert.equal(json.error.code, "document_already_in_collection");
  assert.equal(json.commandReceipt.status, "Rejected");
});

test("LexicalSpace exact identity verification and mismatch rejection", () => {
  // Identical passes
  assert.doesNotThrow(() => {
    assertLexicalSpacesMatch(DEFAULT_LEXICAL_SPACE, { ...DEFAULT_LEXICAL_SPACE });
  });

  // Mismatch in id
  assert.throws(
    () => {
      assertLexicalSpacesMatch(DEFAULT_LEXICAL_SPACE, {
        ...DEFAULT_LEXICAL_SPACE,
        id: "other-lexical-space",
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof LexicalSpaceMismatchError);
      assert.equal(err.code, "lexical_space_mismatch");
      return true;
    },
  );

  // Mismatch in analyzer
  assert.throws(
    () => {
      assertLexicalSpacesMatch(DEFAULT_LEXICAL_SPACE, {
        ...DEFAULT_LEXICAL_SPACE,
        analyzer: "standard",
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof LexicalSpaceMismatchError);
      return true;
    },
  );

  // Mismatch in k1 parameter
  assert.throws(
    () => {
      assertLexicalSpacesMatch(DEFAULT_LEXICAL_SPACE, {
        ...DEFAULT_LEXICAL_SPACE,
        parameters: { k1: 1.5, b: 0.75 },
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof LexicalSpaceMismatchError);
      return true;
    },
  );

  // Mismatch in normalization
  assert.throws(
    () => {
      assertLexicalSpacesMatch(DEFAULT_LEXICAL_SPACE, {
        ...DEFAULT_LEXICAL_SPACE,
        normalization: ["nfkc"],
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof LexicalSpaceMismatchError);
      return true;
    },
  );
});

test("Arabic text normalization handles diacritics, Alef variants, Yaa, Taa Marbuta, and Tatweel", () => {
  // Tashkeel / diacritics stripped
  const withTashkeel = "مُقَدِّمَةٌ فِي الاِسْتِرْجَاعِ";
  const normalized = normalizeLexicalText(withTashkeel, DEFAULT_LEXICAL_SPACE);
  assert.ok(!/[\u064B-\u065F\u0670]/.test(normalized));

  // Alef normalization (إ, أ, آ, ٱ -> ا)
  assert.equal(normalizeLexicalText("إنسان أمل آفاق", DEFAULT_LEXICAL_SPACE), "انسان امل افاق");

  // Yaa normalization (ى -> ي)
  assert.equal(normalizeLexicalText("مستشفى", DEFAULT_LEXICAL_SPACE), "مستشفي");

  // Taa Marbuta (ة -> ه)
  assert.equal(normalizeLexicalText("مكتبة", DEFAULT_LEXICAL_SPACE), "مكتبه");

  // Tatweel removal
  assert.equal(normalizeLexicalText("بـحـث", DEFAULT_LEXICAL_SPACE), "بحث");

  // BM25 query matches despite differing surface forms and diacritics
  const docs = [
    { id: "doc-1", text: "هَذِهِ مُقَدِّمَةٌ شَامِلَةٌ فِي عِلْمِ اسْتِرْجَاعِ الْمَعْلُومَاتِ" },
    { id: "doc-2", text: "الصفحة الثانية تتناول فهارس قواعد البيانات الموزعة" },
  ];
  const scores = computeBm25Scores("مقدمة استرجاع", docs, DEFAULT_LEXICAL_SPACE);
  assert.ok(scores.length > 0);
  assert.equal(scores[0]?.id, "doc-1");
  assert.ok(scores[0]!.score > 0);
});

test("Deterministic RRF fusion combines ranks and breaks ties stably by chunkId", () => {
  const profile = resolveRetrievalProfile({ profile: "Balanced" });
  assert.equal(profile.fusion.algorithm, "rrf");
  assert.equal(profile.fusion.k, 60);

  // Candidate with rank 1 in vector and rank 1 in lexical gets score 1/61 + 1/61
  const k = 60;
  const scoreBothRank1 = 1 / (k + 1) + 1 / (k + 1);
  const scoreVecOnlyRank1 = 1 / (k + 1);
  assert.ok(scoreBothRank1 > scoreVecOnlyRank1);

  // Tie-breaking: two candidates with identical scores sort by chunkId ascending
  const items = [
    { id: "chunk-z", score: 0.03278688 },
    { id: "chunk-a", score: 0.03278688 },
    { id: "chunk-m", score: 0.03278688 },
  ];
  items.sort((x, y) => {
    if (y.score !== x.score) return y.score - x.score;
    return x.id.localeCompare(y.id);
  });
  assert.deepEqual(items.map((i) => i.id), ["chunk-a", "chunk-m", "chunk-z"]);
});

test("Retrieval Hit reports rank and score of each stage and final score without assuming comparability", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-stages", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Stages Collection" });
  await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-stages",
    expectedRevision: 0,
  });

  const result = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    profile: "Balanced", enableRerank: false,
  });

  assert.ok(result.hits.length > 0);
  const first = result.hits[0]!;
  assert.ok(first.stages, "Expected stages object on hit");
  assert.ok(first.stages.vector, "Expected vector stage on hit");
  assert.equal(typeof first.stages.vector.rank, "number");
  assert.equal(typeof first.stages.vector.score, "number");
  assert.ok(first.stages.fusion, "Expected fusion stage on hit");
  assert.equal(typeof first.stages.fusion.rank, "number");
  assert.equal(typeof first.stages.fusion.score, "number");

  // An explicit rerank bypass reports the upstream fusion rank and score.
  assert.equal(first.score, first.stages.fusion.score);
  assert.equal(first.rank, first.stages.fusion.rank);
  // No rerank scores are invented when the caller explicitly bypasses the model.
  assert.equal(first.stages.rerank, undefined);
});

test("Retrieval Profiles: Fast without rerank, Balanced with MiniLM, Quality with BGE", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-profiles", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Profiles Collection" });
  await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-profiles",
    expectedRevision: 0,
  });

  // 1. Fast Profile: vector only, no rerank
  const fastResult = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    profile: "Fast",
  });
  assert.ok(fastResult.hits.length > 0);
  const fastHit = fastResult.hits[0]!;
  assert.ok(fastHit.stages?.vector);
  assert.equal(fastHit.stages.lexical, undefined);
  assert.equal(fastHit.stages.rerank, undefined);

  // 2. Balanced: hybrid plus the approved independent L6/v6 model.
  const balancedResult = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    profile: "Balanced",
  });
  const balancedHit = balancedResult.hits[0]!;
  assert.ok(balancedHit.stages?.vector);
  assert.ok(balancedHit.stages?.fusion);
  assert.equal(balancedHit.stages.rerank?.ordering?.revision, "minilm-independent-v6-native-with-retrieval-fallback");

  // 3. Quality: hybrid plus native BGE FP32.
  const qualityResult = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    profile: "Quality",
  });
  const qualityHit = qualityResult.hits[0]!;
  assert.ok(qualityHit.stages?.rerank, "Expected rerank stage score on Quality profile hit");
  assert.equal(typeof qualityHit.stages.rerank.rank, "number");
  assert.equal(typeof qualityHit.stages.rerank.score, "number");
  assert.equal(qualityHit.score, qualityHit.stages.rerank.score);
  assert.equal(qualityHit.rank, qualityHit.stages.rerank.rank);

  // 4. Quality with explicit enableRerank: false skips rerank
  const qualityNoRerank = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    profile: "Quality",
    enableRerank: false,
  });
  assert.equal(qualityNoRerank.hits[0]!.stages?.rerank, undefined);

  // 5. Fast remains without rerank even when explicitly requested.
  const fastWithRerank = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    profile: "Fast",
    enableRerank: true,
  });
  assert.equal(fastWithRerank.hits[0]!.stages?.rerank, undefined);
});

test("Top 20 candidate ceiling: BGE reranker evaluates only the top 20 candidates", async () => {
  const fixture = createInMemoryRetrievalFixture();
  // Build a document with 25 distinct elements to generate 25 chunks
  const elements = Array.from({ length: 25 }, (_, i) => ({
    id: `el-${i + 1}`,
    kind: "Paragraph" as const,
    textRuns: [{ text: `مقطع اختباري رقم ${i + 1} لفحص حد العشرين مرشحًا لمرحلة إعادة الترتيب`, source: "EmbeddedText" as const, direction: "RTL" as const }],
    regionIds: [`r-${i + 1}`],
  }));
  const pages = Array.from({ length: 25 }, (_, i) => ({
    index: i + 1,
    width: 612,
    height: 792,
    readingOrder: [`r-${i + 1}`],
  }));
  const regions = Array.from({ length: 25 }, (_, i) => ({
    id: `r-${i + 1}`,
    pageIndex: i + 1,
    elementId: `el-${i + 1}`,
    bounds: { x: 0, y: 0, width: 400, height: 50 },
    geometry: "Trusted" as const,
  }));
  const docIr: DocumentIr = {
    schemaVersion: "document-ir-v1",
    pages,
    elements,
    regions,
  };
  fixture.addDocument("doc-top20", docIr);
  const col = await fixture.service.createCollection({ name: "Top 20 Ceiling Collection" });
  await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-top20",
    expectedRevision: 0,
  });

  // Track rerank input candidates
  let rerankedCandidateCount = 0;
  const originalRerank = fixture.rerankProvider.rerank.bind(fixture.rerankProvider);
  fixture.rerankProvider.rerank = async (input) => {
    rerankedCandidateCount = input.candidates.length;
    return originalRerank(input);
  };

  const result = await fixture.service.search({
    collectionId: col.id,
    query: "مقطع اختباري",
    profile: "Quality",
    limit: 25,
  });

  assert.equal(rerankedCandidateCount, 20, `Expected exactly 20 candidates passed to rerank, got ${rerankedCandidateCount}`);
  assert.equal(result.hits.length, 25);
  // First 20 hits have rerank stage score
  for (let i = 0; i < 20; i++) {
    assert.ok(result.hits[i]!.stages?.rerank, `Hit ${i + 1} should have rerank stage`);
    assert.equal(result.hits[i]!.rank, i + 1);
  }
  // Hits 21-25 retain pre-rerank order and do not have rerank stage score
  for (let i = 20; i < 25; i++) {
    assert.equal(result.hits[i]!.stages?.rerank, undefined, `Hit ${i + 1} beyond top 20 should not have rerank stage`);
    assert.equal(result.hits[i]!.rank, i + 1);
  }
});

test("Reranker failure safe fallback: returns pre-rerank order with clear warning and no fake scores", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-fail-rerank", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Fail Rerank Collection" });
  await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-fail-rerank",
    expectedRevision: 0,
  });

  // First run: without reranker failure (Baseline)
  const baselineResult = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    profile: "Balanced", enableRerank: false,
  });

  // Configure reranker to fail
  fixture.rerankProvider.shouldFail = true;
  fixture.rerankProvider.failureMessage = "BGE worker timeout";

  const fallbackResult = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    profile: "Quality",
  });

  // Does NOT throw; returns results
  assert.ok(fallbackResult.hits.length > 0);
  assert.ok(fallbackResult.warnings, "Expected warnings property on search result");
  assert.ok(
    fallbackResult.warnings.some((w) => w.includes("Rerank stage failed") && w.includes("Falling back to pre-rerank")),
    `Warning message unexpected: ${JSON.stringify(fallbackResult.warnings)}`,
  );

  // Ranks and scores match pre-rerank (Balanced/fusion) results
  assert.deepEqual(
    fallbackResult.hits.map((h) => h.chunkId),
    baselineResult.hits.map((h) => h.chunkId),
  );
  assert.deepEqual(
    fallbackResult.hits.map((h) => h.score),
    baselineResult.hits.map((h) => h.score),
  );

  // NO fake rerank scores
  for (const hit of fallbackResult.hits) {
    assert.equal(hit.stages?.rerank, undefined, "Hit should NOT contain fake rerank stage");
  }
});

test("Retrieval Trace is redacted: records revisions, timings, candidates without full dense vectors", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-trace", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Trace Collection" });
  await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-trace",
    expectedRevision: 0,
  });

  await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    profile: "Quality",
  });

  assert.equal(fixture.traces.length, 1);
  const trace = fixture.traces[0]!;
  assert.ok(trace.id);
  assert.equal(trace.collectionId, col.id);
  assert.ok(trace.collectionRevisionId);
  assert.ok(trace.embeddingSpaceId);
  assert.ok(trace.lexicalSpaceId);
  assert.ok(trace.profileRevision);
  assert.equal(trace.mode, "hybrid");
  assert.ok(trace.timings);
  assert.equal(typeof trace.timings.totalMs, "number");
  assert.ok(trace.candidates && trace.candidates.length > 0);
  assert.equal(trace.candidates[0]!.text.length > 0, true);

  // Redaction check: ensure NO 384-dimensional dense vectors exist in trace or candidates
  const serialized = JSON.stringify(trace);
  assert.ok(!serialized.includes('"vector":['), "Trace should not store raw dense vectors");
  assert.ok(!serialized.includes('"queryVector":['), "Trace should not store full query vector");
});

test("POST /collections/:id/search rejects lexical space mismatch with HTTP 422", async (t) => {
  const server = createApiServer({
    platform: {
      searchCollection: async () => {
        throw new LexicalSpaceMismatchError("Lexical space ID mismatch: expected 'personal-platform-lexical-bm25-v1', received 'invalid-space'");
      },
    } as any,
    queryHealth: async () => ({
      status: "ready",
      services: { api: "available", database: "available", cache: "available" },
      databaseMigration: "0004_collections",
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${(address as any).port}/collections/018f0a00-0000-7000-8000-000000000001/search`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-token",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: "بحث",
      lexicalSpace: {
        id: "invalid-space",
        version: "v1",
        analyzer: "standard",
        tokenizer: "unicode-word",
        normalization: ["nfkc"],
        fields: [{ name: "text", weight: 1.0 }],
        scorer: "bm25",
        parameters: { k1: 1.2, b: 0.75 },
      },
    }),
  });
  assert.equal(response.status, 422);
  const json = (await response.json()) as any;
  assert.equal(json.error.code, "lexical_space_mismatch");
});

test("POST /collections/:id/search rejects invalid profile or mode with HTTP 400", async (t) => {
  let forwardedMinimum: number | undefined;
  let forwardedProfile: string | undefined;
  const server = createApiServer({
    platform: {
      searchCollection: async (input: { minimumVectorScore?: number; profile?: string }) => {
        forwardedMinimum = input.minimumVectorScore;
        forwardedProfile = input.profile;
        return { hits: [], traceId: "t-1" };
      },
    } as any,
    queryHealth: async () => ({
      status: "ready",
      services: { api: "available", database: "available", cache: "available" },
      databaseMigration: "0004_collections",
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === "object");

  // Invalid profile
  const res1 = await fetch(`http://127.0.0.1:${(address as any).port}/collections/018f0a00-0000-7000-8000-000000000001/search`, {
    method: "POST",
    headers: { authorization: "Bearer test-token", "content-type": "application/json" },
    body: JSON.stringify({ query: "بحث", profile: "InvalidProfile" }),
  });
  assert.equal(res1.status, 400);

  // Invalid mode
  const res2 = await fetch(`http://127.0.0.1:${(address as any).port}/collections/018f0a00-0000-7000-8000-000000000001/search`, {
    method: "POST",
    headers: { authorization: "Bearer test-token", "content-type": "application/json" },
    body: JSON.stringify({ query: "بحث", mode: "unsupported_mode" }),
  });
  assert.equal(res2.status, 400);
  for (const minimumVectorScore of [null, "0.8", -1.1, 1.1]) {
    const rejected: Response = await fetch(`http://127.0.0.1:${(address as any).port}/collections/018f0a00-0000-7000-8000-000000000001/search`, {
      method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ query: "بحث", minimumVectorScore }),
    });
    assert.equal(rejected.status, 400);
  }
  const valid = await fetch(`http://127.0.0.1:${(address as any).port}/collections/018f0a00-0000-7000-8000-000000000001/search`, {
    method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" },
    body: JSON.stringify({ query: "بحث", profile: "Quality", minimumVectorScore: 0.8 }),
  });
  assert.equal(valid.status, 200);
  assert.equal(forwardedMinimum, 0.8);
  assert.equal(forwardedProfile, "Quality");
});

test("LexicalSpace mismatch defensively catches missing parameters, normalization, or fields without TypeError", () => {
  // Missing parameters object
  assert.throws(
    () => {
      assertLexicalSpacesMatch(DEFAULT_LEXICAL_SPACE, {
        ...DEFAULT_LEXICAL_SPACE,
        parameters: undefined as any,
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof LexicalSpaceMismatchError);
      assert.equal(err.code, "lexical_space_mismatch");
      return true;
    },
  );

  // Missing normalization array
  assert.throws(
    () => {
      assertLexicalSpacesMatch(DEFAULT_LEXICAL_SPACE, {
        ...DEFAULT_LEXICAL_SPACE,
        normalization: undefined as any,
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof LexicalSpaceMismatchError);
      assert.equal(err.code, "lexical_space_mismatch");
      return true;
    },
  );

  // Missing fields array
  assert.throws(
    () => {
      assertLexicalSpacesMatch(DEFAULT_LEXICAL_SPACE, {
        ...DEFAULT_LEXICAL_SPACE,
        fields: undefined as any,
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof LexicalSpaceMismatchError);
      assert.equal(err.code, "lexical_space_mismatch");
      return true;
    },
  );

  // Field object missing or malformed
  assert.throws(
    () => {
      assertLexicalSpacesMatch(DEFAULT_LEXICAL_SPACE, {
        ...DEFAULT_LEXICAL_SPACE,
        fields: [{ name: "other", weight: 1.0 }],
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof LexicalSpaceMismatchError);
      assert.equal(err.code, "lexical_space_mismatch");
      return true;
    },
  );
});

test("Reranker returning partial or incomplete candidate scores triggers safe fallback with clear warning and NO fake scores", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-partial-rerank", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Partial Rerank Collection" });
  await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-partial-rerank",
    expectedRevision: 0,
  });

  // Baseline pre-rerank (Balanced)
  const baseline = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    profile: "Balanced", enableRerank: false,
  });

  // Inject reranker that omits the score for one candidate
  fixture.rerankProvider.rerank = async (input) => {
    // Return scores for all but the first candidate
    return input.candidates.slice(1).map((c) => ({ chunkId: c.chunkId, score: 0.99 }));
  };

  const result = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    profile: "Quality",
  });

  assert.ok(result.hits.length > 0);
  assert.ok(result.warnings && result.warnings.length > 0);
  assert.ok(result.warnings.some((w) => w.includes("Rerank stage failed") && w.includes("Falling back to pre-rerank")));

  // Pre-rerank scores and ranks preserved
  assert.deepEqual(
    result.hits.map((h) => h.chunkId),
    baseline.hits.map((h) => h.chunkId),
  );
  assert.deepEqual(
    result.hits.map((h) => h.score),
    baseline.hits.map((h) => h.score),
  );

  // NO synthetic or fake rerank scores
  for (const hit of result.hits) {
    assert.equal(hit.stages?.rerank, undefined);
  }
});

test("Arabic text normalization strips zero-width and directional control characters preserving word tokens", () => {
  // Text with zero-width non-joiner (ZWNJ \u200C), zero-width space (\u200B), and LTR mark (\u200E)
  const textWithZeroWidth = "اسـ\u200Cـترجاع \u200Eالمعـ\u200Dـلومات\u200F";
  const tokens = tokenizeLexicalText(textWithZeroWidth, DEFAULT_LEXICAL_SPACE);
  assert.ok(tokens.includes("استرجاع"));
  assert.ok(tokens.includes("المعلومات"));
});

test("resolveRetrievalProfile validates profile and mode inputs and updates fusion weights on mode override", () => {
  // Invalid profile throws invalid_request
  assert.throws(
    () => resolveRetrievalProfile({ profile: "InvalidProfile" as any }),
    (err: unknown) => {
      assert.ok(err instanceof RetrievalError);
      assert.equal(err.code, "invalid_request");
      return true;
    },
  );

  // Invalid mode throws invalid_request
  assert.throws(
    () => resolveRetrievalProfile({ mode: "invalid_mode" as any }),
    (err: unknown) => {
      assert.ok(err instanceof RetrievalError);
      assert.equal(err.code, "invalid_request");
      return true;
    },
  );

  // Fast profile overridden with mode: "hybrid" updates fusion weights to { vector: 1.0, lexical: 1.0 }
  const fastOverridden = resolveRetrievalProfile({ profile: "Fast", mode: "hybrid" });
  assert.equal(fastOverridden.mode, "hybrid");
  assert.deepEqual(fastOverridden.stages, ["vector", "lexical"]);
  assert.equal(fastOverridden.fusion.weights.vector, 1.0);
  assert.equal(fastOverridden.fusion.weights.lexical, 1.0);

  // Balanced profile overridden with mode: "vector" updates fusion weights to { vector: 1.0, lexical: 0.0 }
  const balancedVector = resolveRetrievalProfile({ profile: "Balanced", mode: "vector" });
  assert.equal(balancedVector.mode, "vector");
  assert.deepEqual(balancedVector.stages, ["vector"]);
  assert.equal(balancedVector.fusion.weights.vector, 1.0);
  assert.equal(balancedVector.fusion.weights.lexical, 0.0);
});

test("Quality dispatches only BGE and the default dispatches only MiniLM with new immutable traces", async () => {
  const fixture = createInMemoryRetrievalFixture();
  const providers: unknown[] = [];
  const original = fixture.rerankProvider.rerank.bind(fixture.rerankProvider);
  fixture.rerankProvider.rerank = async input => { providers.push(input.provider); return original(input); };
  fixture.addDocument("doc-bge", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Explicit BGE" });
  await fixture.service.addDocumentToCollection({ collectionId: collection.id,
    documentRevisionId: "doc-bge", expectedRevision: 0 });
  const result = await fixture.service.search({ collectionId: collection.id,
    query: "استرجاع", profile: "Quality" });
  assert.ok(result.hits[0]?.stages?.rerank);
  assert.deepEqual(providers, ["bge-v2-m3"]);
  assert.equal(fixture.traces.at(-1)?.profileId, QUALITY_RETRIEVAL_PROFILE.id);
  assert.equal(fixture.traces.at(-1)?.profileRevision, "retrieval-quality-bge-fp32-v3");
  await fixture.service.search({ collectionId: collection.id, query: "استرجاع",
    profile: "Quality", enableRerank: false });
  assert.equal(providers.length, 1);
  await fixture.service.search({ collectionId: collection.id, query: "استرجاع", profile: "Quality" });
  assert.equal(providers.at(-1), "bge-v2-m3");
  await fixture.service.search({ collectionId: collection.id, query: "استرجاع" });
  assert.equal(providers.at(-1), "minilm-l6");
  assert.equal(resolveRetrievalProfile().revision, BALANCED_RETRIEVAL_PROFILE.revision);
  assert.equal(resolveRetrievalProfile({ profile: "Quality" }).rerank?.modelRevision,
    QUALITY_RETRIEVAL_PROFILE.rerank?.modelRevision);
});

test("missing BGE assets never silently route an explicit BGE request to mMARCO", async () => {
  const provider = createRerankProvider({ pythonPath: "/missing/python",
    bgeModelPath: "/missing/bge", bgeScriptPath: "/missing/bge.py" });
  await assert.rejects(provider.rerank({ provider: "bge-v2-m3", query: "test",
    candidates: [{ chunkId: "one", text: "test" }] }), /Pinned BGE runtime assets are unavailable/);
  await assert.rejects(provider.rerank({ provider: "mmarco-minilm" as any, query: "test",
    candidates: [{ chunkId: "one", text: "test" }] }), /Unknown reranker provider/);
});

test("indexing rejects a mismatched Lexical Space before changing the collection", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-lexical-mismatch", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Lexical validation" });
  const lexicalSpace = { ...DEFAULT_LEXICAL_SPACE, parameters: { k1: 2, b: 0.75 } };
  await assert.rejects(
    fixture.service.addDocumentToCollection({
      collectionId: collection.id,
      documentRevisionId: "doc-lexical-mismatch",
      expectedRevision: 0,
      lexicalSpace,
    }),
    (error: unknown) => error instanceof LexicalSpaceMismatchError,
  );
  assert.equal((await fixture.service.getCollection(collection.id)).currentRevision, 0);
});

test("cached Chunk Set is unavailable after its Artifact is revoked", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-revoked-chunks", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Revoked chunks" });
  const { membership } = await fixture.service.addDocumentToCollection({
    collectionId: collection.id,
    documentRevisionId: "doc-revoked-chunks",
    expectedRevision: 0,
  });
  await fixture.service.search({ collectionId: collection.id, query: "استرجاع", mode: "lexical" });
  fixture.artifactsStore.delete(membership.chunkSetArtifactId);
  await assert.rejects(
    fixture.service.search({ collectionId: collection.id, query: "استرجاع", mode: "lexical" }),
    (error: unknown) => error instanceof Error && error.message.includes("artifact_not_available"),
  );
});

test("removeDocumentFromCollection removes document logically, evicts cache, immediately blocks in search, and records reconciliation", async () => {
  const fixture = createInMemoryRetrievalFixture();
  const doc1 = sampleDocumentIr();
  const doc2 = sampleDocumentIr();
  fixture.addDocument("doc-1", doc1);
  fixture.addDocument("doc-2", doc2);

  const col = await fixture.service.createCollection({ name: "Deletion Test" });
  assert.equal(col.syncStatus, "NoIndex");

  const mem1 = await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-1",
    expectedRevision: 0,
  });

  await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-2",
    expectedRevision: 1,
  });

  const colView = await fixture.service.getCollection(col.id);
  assert.equal(colView.currentRevision, 2);
  assert.equal(colView.memberships.length, 2);
  assert.equal(colView.syncStatus, "Current");
  assert.equal(colView.lag, 0);

  // Search before deletion returns hits for both docs
  const searchBefore = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    mode: "hybrid",
  });
  assert.ok(searchBefore.hits.some((h) => h.documentRevisionId === "doc-1"));
  assert.ok(searchBefore.hits.some((h) => h.documentRevisionId === "doc-2"));

  // Remove doc-1 by membership ID
  const removeResult = await fixture.service.removeDocumentFromCollection({
    collectionId: col.id,
    membershipId: mem1.membership.id,
    expectedRevision: 2,
  });

  assert.equal(removeResult.collection.currentRevision, 3);
  assert.equal(removeResult.collection.memberships.length, 1);
  assert.equal(removeResult.membership.documentRevisionId, "doc-1");
  assert.equal(removeResult.collection.syncStatus, "Lagging");
  assert.equal(removeResult.collection.lag, 1);
  assert.equal(removeResult.collection.indexedRevision, 2);

  // Immediate blocking check:
  // Even if Qdrant points were not yet pruned, candidate filtering drops doc-1 immediately!
  const vectorSearch = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    mode: "vector",
  });
  assert.ok(vectorSearch.hits.every((h) => h.documentRevisionId !== "doc-1"));

  const lexicalSearch = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    mode: "lexical",
  });
  assert.ok(lexicalSearch.hits.every((h) => h.documentRevisionId !== "doc-1"));

  const hybridSearch = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع المتجهات",
    mode: "hybrid",
  });
  assert.ok(hybridSearch.hits.every((h) => h.documentRevisionId !== "doc-1"));

  // Reconciliation operation was recorded
  const ops = await fixture.repository.getAllReconciliationOperations(col.id);
  assert.ok(ops.length > 0);
  assert.equal(ops[0]?.documentRevisionId, "doc-1");

  // Rebuild index brings syncStatus back to Current
  await fixture.service.rebuildIndex({
    collectionId: col.id,
    expectedRevision: 3,
  });
  const rebuiltCol = await fixture.service.getCollection(col.id);
  assert.equal(rebuiltCol.currentRevision, 3);
  assert.equal(rebuiltCol.syncStatus, "Current");
  assert.equal(rebuiltCol.lag, 0);
  assert.equal(rebuiltCol.indexedRevision, 3);
});

test("removeDocumentFromCollection enforces expectedRevision and validates membership existence", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-cas-test", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "CAS Membership" });
  const mem = await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-cas-test",
    expectedRevision: 0,
  });

  await assert.rejects(
    fixture.service.removeDocumentFromCollection({
      collectionId: col.id,
      membershipId: mem.membership.id,
    }),
    (err: unknown) => err instanceof RetrievalError && err.code === "version_conflict",
  );

  // Expected revision conflict
  await assert.rejects(
    fixture.service.removeDocumentFromCollection({
      collectionId: col.id,
      membershipId: mem.membership.id,
      expectedRevision: 99,
    }),
    (err: unknown) => {
      assert.ok(err instanceof RetrievalError);
      assert.equal(err.code, "version_conflict");
      return true;
    },
  );

  // Membership not found
  await assert.rejects(
    fixture.service.removeDocumentFromCollection({
      collectionId: col.id,
      membershipId: "non-existent-membership-id",
      expectedRevision: 1,
    }),
    (err: unknown) => {
      assert.ok(err instanceof RetrievalError);
      assert.equal(err.code, "membership_not_found");
      return true;
    },
  );
});

test("search requireCurrent rejects lagging collection with index_not_current", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-rc-1", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Require Current Test" });
  const mem = await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-rc-1",
    expectedRevision: 0,
  });

  // When current, requireCurrent: true succeeds
  const currentSearch = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع",
    requireCurrent: true,
  });
  assert.ok(currentSearch.hits.length > 0);

  // Now remove document to make collection Lagging
  await fixture.service.removeDocumentFromCollection({
    collectionId: col.id,
    membershipId: mem.membership.id,
    expectedRevision: 1,
  });

  const laggingView = await fixture.service.getCollection(col.id);
  assert.equal(laggingView.syncStatus, "Lagging");

  // requireCurrent: false or undefined still succeeds (omitting deleted docs)
  const nonCurrentSearch = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع",
    requireCurrent: false,
  });
  assert.equal(nonCurrentSearch.hits.length, 0);

  // requireCurrent: true throws index_not_current
  await assert.rejects(
    fixture.service.search({
      collectionId: col.id,
      query: "استرجاع",
      requireCurrent: true,
    }),
    (err: unknown) => {
      assert.ok(err instanceof RetrievalError);
      assert.equal(err.code, "index_not_current");
      return true;
    },
  );
});

test("search immediately excludes artifacts with Deletion Requested or Deleted disposition", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-tombstone-1", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Tombstone Test" });
  await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-tombstone-1",
    expectedRevision: 0,
  });

  const searchBefore = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع",
    mode: "hybrid",
  });
  assert.ok(searchBefore.hits.length > 0);

  // Mark artifact disposition as "Deletion Requested"
  fixture.artifactDispositions.set("doc-tombstone-1", "Deletion Requested");

  // Vector search immediately drops it
  const vectorSearch = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع",
    mode: "vector",
  });
  assert.equal(vectorSearch.hits.length, 0);

  // Lexical search immediately drops it
  const lexicalSearch = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع",
    mode: "lexical",
  });
  assert.equal(lexicalSearch.hits.length, 0);

  // Hybrid search immediately drops it
  const hybridSearch = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع",
    mode: "hybrid",
  });
  assert.equal(hybridSearch.hits.length, 0);
});

test("rebuildIndex creates new isolated generation when changing embedding space without mixing spaces", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-space-1", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Space Change Test" });
  await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-space-1",
    expectedRevision: 0,
    embeddingSpace: DEFAULT_E5_EMBEDDING_SPACE,
  });

  const colBefore = await fixture.service.getCollection(col.id);
  assert.equal(colBefore.activeIndex?.embeddingSpaceId, DEFAULT_E5_EMBEDDING_SPACE.id);

  const newSpace: EmbeddingSpace = {
    id: "test-space-768",
    model: "test/model-768",
    modelRevision: "v1",
    passagePrefix: "passage: ",
    queryPrefix: "query: ",
    dimensions: 768,
    distanceMetric: "Cosine",
    maxTokens: 512,
    pooling: "mean",
    normalization: "l2",
    fileHashes: { "model.bin": "sha256-abc" },
  };

  const rebuildGen = await fixture.service.rebuildIndex({
    collectionId: col.id,
    embeddingSpace: newSpace,
    expectedRevision: 1,
  });

  assert.equal(rebuildGen.embeddingSpaceId, "test-space-768");
  assert.equal(rebuildGen.generationNumber, 2);
  const colAfterRebuild = await fixture.service.getCollection(col.id);
  assert.equal(colAfterRebuild.activeIndex?.embeddingSpaceId, "test-space-768");

  // Search with the new embedding space succeeds
  const searchResult = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع",
    embeddingSpace: newSpace,
    mode: "vector",
  });
  assert.ok(searchResult.hits.length > 0);

  // Search with the old embedding space is rejected with embedding_space_mismatch
  await assert.rejects(
    fixture.service.search({
      collectionId: col.id,
      query: "استرجاع",
      embeddingSpace: DEFAULT_E5_EMBEDDING_SPACE,
      mode: "vector",
    }),
    (err: unknown) => {
      assert.ok(err instanceof EmbeddingSpaceMismatchError);
      return true;
    },
  );
});

test("rebuildIndex keeps previous generation active if expectedRevision CAS fails", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-cas-safety-1", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "CAS Safety Test" });
  await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-cas-safety-1",
    expectedRevision: 0,
  });

  const colGen1 = await fixture.service.getCollection(col.id);
  const gen1Id = colGen1.activeIndex?.generationId;
  assert.ok(gen1Id);

  // Simulate expectedRevision mismatch during rebuildIndex
  await assert.rejects(
    fixture.service.rebuildIndex({
      collectionId: col.id,
      expectedRevision: 999,
    }),
    (err: unknown) => {
      assert.ok(err instanceof RetrievalError);
      assert.equal(err.code, "version_conflict");
      return true;
    },
  );

  // Active generation remains gen 1
  const colAfter = await fixture.service.getCollection(col.id);
  assert.equal(colAfter.activeIndex?.generationId, gen1Id);
});

test("active index compare-and-swap failure reports version_conflict and preserves old binding", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-binding-conflict", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Binding conflict" });
  await fixture.service.addDocumentToCollection({
    collectionId: collection.id, documentRevisionId: "doc-binding-conflict", expectedRevision: 0,
  });
  const binding = await fixture.repository.getActiveIndexBinding(collection.id);
  fixture.repository.bindActiveIndexCas = async () => false;
  await assert.rejects(
    fixture.service.rebuildIndex({ collectionId: collection.id, expectedRevision: 1 }),
    (error: unknown) => error instanceof RetrievalError && error.code === "version_conflict",
  );
  assert.equal((await fixture.repository.getActiveIndexBinding(collection.id))?.generation.id, binding?.generation.id);
});

test("reconcile cleans up pending operations across all collection generations idempotently", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-rec-1", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Reconciliation Test" });
  const mem = await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-rec-1",
    expectedRevision: 0,
  });

  // Rebuild index once so we have multiple generations
  await fixture.service.rebuildIndex({ collectionId: col.id, expectedRevision: 1 });

  // Remove document
  await fixture.service.removeDocumentFromCollection({
    collectionId: col.id,
    membershipId: mem.membership.id,
    expectedRevision: 1,
  });

  // Reconcile
  const result = await fixture.service.reconcile({ collectionId: col.id });
  assert.equal(result.errorsCount, 0);

  // Summary check
  const summary = await fixture.repository.getReconciliationSummary(col.id);
  assert.equal(summary.pendingOperations, 0);
  assert.equal(summary.failedOperations, 0);
});

test("rapid remove and re-add of same document revision preserves new points when reconciliation runs", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-readd", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Rapid Re-add" });
  const mem1 = await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-readd",
    expectedRevision: 0,
  });

  // Remove doc-readd (rev 1 -> 2)
  const removeRes = await fixture.service.removeDocumentFromCollection({
    collectionId: col.id,
    membershipId: mem1.membership.id,
    expectedRevision: 1,
  });
  assert.equal(removeRes.collection.currentRevision, 2);

  // Immediately re-add the exact same document revision (rev 2 -> 3)
  const mem2 = await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-readd",
    expectedRevision: 2,
  });
  assert.equal(mem2.collection.currentRevision, 3);
  assert.notEqual(mem1.membership.id, mem2.membership.id);

  // Run reconciliation for the earlier removal of mem1
  const recResult = await fixture.service.reconcile({ collectionId: col.id });
  assert.equal(recResult.errorsCount, 0);

  // The new membership must STILL be present in Qdrant and searchable!
  const searchResult = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع",
    mode: "hybrid",
  });
  assert.ok(searchResult.hits.length > 0);
  assert.equal(searchResult.hits[0]?.membershipId, mem2.membership.id);
  assert.equal(searchResult.hits[0]?.documentRevisionId, "doc-readd");
});

test("vector search rejects a removed membership even after the document is re-added", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-stale", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Stale membership" });
  const first = await fixture.service.addDocumentToCollection({
    collectionId: collection.id, documentRevisionId: "doc-stale", expectedRevision: 0,
  });
  const originalGeneration = await fixture.repository.getActiveIndexBinding(collection.id);
  const oldPoint = fixture.qdrantCollections.get(originalGeneration!.generation.qdrantCollectionName)![0]!;
  await fixture.service.removeDocumentFromCollection({
    collectionId: collection.id, membershipId: first.membership.id, expectedRevision: 1,
  });
  const second = await fixture.service.addDocumentToCollection({
    collectionId: collection.id, documentRevisionId: "doc-stale", expectedRevision: 2,
  });
  const search = fixture.qdrant.search.bind(fixture.qdrant);
  fixture.qdrant.search = async (name, vector, limit, filter) => [
    { id: oldPoint.id, score: 1, payload: oldPoint.payload },
    ...await search(name, vector, limit, filter),
  ];
  const result = await fixture.service.search({ collectionId: collection.id, query: "استرجاع", mode: "vector" });
  assert.ok(result.hits.length > 0);
  assert.ok(result.hits.every((hit) => hit.membershipId === second.membership.id));
});

test("space change remains usable for later additions and rebuilds", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-space-a", sampleDocumentIr());
  fixture.addDocument("doc-space-b", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Space migration" });
  await fixture.service.addDocumentToCollection({
    collectionId: collection.id, documentRevisionId: "doc-space-a", expectedRevision: 0,
  });
  const newSpace: EmbeddingSpace = { ...DEFAULT_E5_EMBEDDING_SPACE, id: "space-after-change", dimensions: 768 };
  await fixture.service.rebuildIndex({ collectionId: collection.id, expectedRevision: 1, embeddingSpace: newSpace });
  const added = await fixture.service.addDocumentToCollection({
    collectionId: collection.id, documentRevisionId: "doc-space-b", expectedRevision: 1,
  });
  assert.equal(added.collection.activeIndex?.embeddingSpaceId, newSpace.id);
  const rebuilt = await fixture.service.rebuildIndex({ collectionId: collection.id, expectedRevision: 2 });
  assert.equal(rebuilt.pointCount, 4);
});

test("generation allocation failure discards the unpublished collection revision", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-allocation", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Allocation failure" });
  const original = fixture.repository.getNextGenerationNumber.bind(fixture.repository);
  fixture.repository.getNextGenerationNumber = async () => { throw new Error("Generation allocation unavailable"); };
  await assert.rejects(
    fixture.service.addDocumentToCollection({
      collectionId: collection.id, documentRevisionId: "doc-allocation", expectedRevision: 0,
    }),
    /Generation allocation unavailable/,
  );
  fixture.repository.getNextGenerationNumber = original;
  const retry = await fixture.service.addDocumentToCollection({
    collectionId: collection.id, documentRevisionId: "doc-allocation", expectedRevision: 0,
  });
  assert.equal(retry.collection.currentRevision, 1);
});

test("artifact deletion records physical cleanup and reports the number of deleted points", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-artifact-delete", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Artifact cleanup" });
  await fixture.service.addDocumentToCollection({
    collectionId: collection.id, documentRevisionId: "doc-artifact-delete", expectedRevision: 0,
  });
  fixture.artifactDispositions.set("doc-artifact-delete", "Deleted");
  await fixture.service.noteArtifactDeletion("doc-artifact-delete");
  assert.equal((await fixture.service.getCollection(collection.id)).syncStatus, "Lagging");
  const result = await fixture.service.reconcile({ collectionId: collection.id });
  assert.equal(result.reconciledCount, 1);
  assert.equal(result.operations[0]?.pointsDeleted, 2);
  const repeated = await fixture.service.reconcile({ collectionId: collection.id });
  assert.equal(repeated.operations[0]?.pointsDeleted, 2);
});

test("reconciliation preserves points when artifact deletion is restored before cleanup", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-restored", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Restored deletion" });
  await fixture.service.addDocumentToCollection({
    collectionId: collection.id, documentRevisionId: "doc-restored", expectedRevision: 0,
  });
  fixture.artifactDispositions.set("doc-restored", "Deletion Requested");
  await fixture.service.noteArtifactDeletion("doc-restored");
  const duringGrace = await fixture.service.reconcile({ collectionId: collection.id });
  assert.equal(duringGrace.reconciledCount, 0);
  assert.equal(duringGrace.operations[0]?.status, "Pending");
  fixture.artifactDispositions.set("doc-restored", "Available");
  const reconciliation = await fixture.service.reconcile({ collectionId: collection.id });
  assert.equal(reconciliation.errorsCount, 0);
  assert.equal(reconciliation.operations[0]?.pointsDeleted, 0);
  const result = await fixture.service.search({ collectionId: collection.id, query: "استرجاع", mode: "vector" });
  assert.ok(result.hits.length > 0);
});

test("requireCurrent rejects a collection while an index generation is building", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-building", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Building" });
  await fixture.service.addDocumentToCollection({
    collectionId: collection.id, documentRevisionId: "doc-building", expectedRevision: 0,
  });
  const revision = await fixture.repository.getCurrentRevision(collection.id);
  await fixture.repository.createIndexGeneration({
    id: "building-generation", collectionId: collection.id, collectionRevisionId: revision!.id,
    generationNumber: 2, embeddingSpaceId: DEFAULT_E5_EMBEDDING_SPACE.id,
    embeddingSpace: DEFAULT_E5_EMBEDDING_SPACE, qdrantCollectionName: "building-qdrant",
    status: "Building", pointCount: 0, createdAt: new Date(),
  });
  assert.equal((await fixture.service.getCollection(collection.id)).syncStatus, "Building");
  await assert.rejects(
    fixture.service.search({ collectionId: collection.id, query: "استرجاع", requireCurrent: true }),
    (error: unknown) => error instanceof RetrievalError && error.code === "index_not_current",
  );
});

test("requireCurrent rejects a collection with no active index", async () => {
  const fixture = createInMemoryRetrievalFixture();
  const collection = await fixture.service.createCollection({ name: "No index" });
  await assert.rejects(
    fixture.service.search({ collectionId: collection.id, query: "استرجاع", requireCurrent: true }),
    (error: unknown) => error instanceof RetrievalError && error.code === "index_not_current",
  );
});

test("deletion masks immediately even when physical Qdrant cleanup fails; reconcile recovers it", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-cleanup-fail", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Cleanup Fail" });
  const mem = await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-cleanup-fail",
    expectedRevision: 0,
  });

  // Inject failure into Qdrant deletePoints
  const originalDelete = fixture.qdrant.deletePoints;
  fixture.qdrant.deletePoints = async () => {
    throw new Error("Simulated Qdrant connection failure");
  };

  // Remove document - logical mutation succeeds, but physical delete fails
  const removeResult = await fixture.service.removeDocumentFromCollection({
    collectionId: col.id,
    membershipId: mem.membership.id,
    expectedRevision: 1,
  });
  assert.equal(removeResult.collection.currentRevision, 2);
  assert.equal(removeResult.collection.syncStatus, "Lagging");

  // Reconciliation operation recorded as Failed
  const ops = await fixture.repository.getAllReconciliationOperations(col.id);
  assert.ok(ops.length > 0);
  assert.equal(ops[0]?.status, "Failed");
  assert.ok(ops[0]?.lastError?.includes("Simulated Qdrant connection failure"));

  // Search IMMEDIATELY masks the removed document even though physical points were NOT deleted from Qdrant!
  const searchResult = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع",
    mode: "hybrid",
  });
  assert.equal(searchResult.hits.length, 0);

  // Now restore Qdrant deletePoints and run reconcile
  fixture.qdrant.deletePoints = originalDelete;
  const recResult = await fixture.service.reconcile({ collectionId: col.id });
  assert.equal(recResult.reconciledCount, 1);
  assert.equal(recResult.errorsCount, 0);

  const opsAfter = await fixture.repository.getAllReconciliationOperations(col.id);
  assert.equal(opsAfter[0]?.status, "Completed");
  assert.equal(opsAfter[0]?.lastError, undefined);
});

test("concurrent removeDocumentFromCollection on same expectedRevision fails with version_conflict", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-race-1", sampleDocumentIr());
  fixture.addDocument("doc-race-2", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Removal Race" });
  const mem1 = await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-race-1",
    expectedRevision: 0,
  });
  const mem2 = await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-race-2",
    expectedRevision: 1,
  });

  // Attempt concurrent removal with the same expectedRevision: 2
  const p1 = fixture.service.removeDocumentFromCollection({
    collectionId: col.id,
    membershipId: mem1.membership.id,
    expectedRevision: 2,
  });
  const p2 = fixture.service.removeDocumentFromCollection({
    collectionId: col.id,
    membershipId: mem2.membership.id,
    expectedRevision: 2,
  });

  const results = await Promise.allSettled([p1, p2]);
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");

  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  const rejectReason = (rejected[0] as PromiseRejectedResult).reason;
  assert.ok(rejectReason instanceof RetrievalError);
  assert.equal(rejectReason.code, "version_conflict");
});

test("rebuildIndex network failure during point upsert cleans up candidate and keeps previous active generation intact", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-rebuild-fail", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Rebuild Fail" });
  await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-rebuild-fail",
    expectedRevision: 0,
  });

  const initialView = await fixture.service.getCollection(col.id);
  const activeGenId = initialView.activeIndex?.generationId;
  assert.ok(activeGenId);

  // Inject failure during Qdrant upsertPoints
  const originalUpsert = fixture.qdrant.upsertPoints;
  fixture.qdrant.upsertPoints = async () => {
    throw new Error("Simulated Qdrant network failure during upsert");
  };

  await assert.rejects(
    fixture.service.rebuildIndex({
      collectionId: col.id,
      expectedRevision: 1,
    }),
    /Simulated Qdrant network failure during upsert/,
  );

  // Restore upsert
  fixture.qdrant.upsertPoints = originalUpsert;

  // Active generation is STILL intact and searchable
  const viewAfter = await fixture.service.getCollection(col.id);
  assert.equal(viewAfter.activeIndex?.generationId, activeGenId);

  const searchResult = await fixture.service.search({
    collectionId: col.id,
    query: "استرجاع",
    mode: "hybrid",
  });
  assert.ok(searchResult.hits.length > 0);
});

test("reconcile is safe and idempotent across multiple consecutive runs", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-idem-rec", sampleDocumentIr());
  const col = await fixture.service.createCollection({ name: "Idempotent Reconcile" });
  const mem = await fixture.service.addDocumentToCollection({
    collectionId: col.id,
    documentRevisionId: "doc-idem-rec",
    expectedRevision: 0,
  });

  await fixture.service.removeDocumentFromCollection({
    collectionId: col.id,
    membershipId: mem.membership.id,
    expectedRevision: 1,
  });

  const run1 = await fixture.service.reconcile({ collectionId: col.id });
  assert.equal(run1.errorsCount, 0);

  const run2 = await fixture.service.reconcile({ collectionId: col.id });
  assert.equal(run2.reconciledCount, 0);
  assert.equal(run2.errorsCount, 0);

  const summary = await fixture.repository.getReconciliationSummary(col.id);
  assert.equal(summary.pendingOperations, 0);
  assert.equal(summary.failedOperations, 0);
});


test("quarantined documents and chunk sets are omitted from every search mode without hiding adapter failures", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-intact", sampleDocumentIr());
  fixture.addDocument("doc-quarantined", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Restored quarantine" });
  await fixture.service.addDocumentToCollection({ collectionId: collection.id,
    documentRevisionId: "doc-intact", expectedRevision: 0 });
  await fixture.service.addDocumentToCollection({ collectionId: collection.id,
    documentRevisionId: "doc-quarantined", expectedRevision: 1 });
  const revision = await fixture.repository.getCurrentRevision(collection.id);
  const membership = (await fixture.repository.getMemberships(revision!.id))
    .find(member => member.documentRevisionId === "doc-quarantined")!;

  for (const artifactId of ["doc-quarantined", membership.chunkSetArtifactId]) {
    fixture.artifactFailures.set(artifactId, new ArtifactError("artifact_quarantined"));
    for (const mode of ["vector", "lexical", "hybrid"] as const) {
      const results = await fixture.service.search({ collectionId: collection.id, query: "استرجاع", mode });
      assert(results.hits.length > 0, "Intact members remain searchable");
      assert(results.hits.every(hit => hit.documentRevisionId === "doc-intact"));
    }
    fixture.artifactFailures.delete(artifactId);
  }
  fixture.artifactFailures.set("doc-quarantined", new Error("artifact_adapter_unavailable"));
  await assert.rejects(fixture.service.search({ collectionId: collection.id, query: "استرجاع", mode: "lexical" }),
    /artifact_adapter_unavailable/);
});

test("search abstains when an explicit minimum vector relevance rejects every candidate", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-no-answer", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "No-answer regression" });
  await fixture.service.addDocumentToCollection({ collectionId: collection.id,
    documentRevisionId: "doc-no-answer", expectedRevision: 0 });
  const search = fixture.qdrant.search.bind(fixture.qdrant);
  fixture.qdrant.search = async (...args) => (await search(...args)).map(hit => ({ ...hit, score: 0.2 }));
  const result = await fixture.service.search({ collectionId: collection.id,
    query: "What is the subscription price?", profile: "Balanced",
    minimumVectorScore: 0.8 });
  assert.equal(result.hits.length, 0, "Explicit threshold may reject every candidate");
  assert.equal(result.answerSupport.status, "Unverified", "Empty retrieval does not establish NoAnswer");
  assert.deepEqual(fixture.traces.at(-1)?.answerSupport, result.answerSupport);
  assert.equal(fixture.traces.at(-1)?.hitCount, 0);
});

test("explicit relevance uses cosine before fusion/reranking, preserves candidates and accepts the boundary", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-relevance-boundary", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Relevance boundary" });
  await fixture.service.addDocumentToCollection({ collectionId: collection.id,
    documentRevisionId: "doc-relevance-boundary", expectedRevision: 0 });
  const search = fixture.qdrant.search.bind(fixture.qdrant);
  fixture.qdrant.search = async (...args) => (await search(...args)).map((hit, index) => ({ ...hit, score: index === 0 ? 0.8 : 0.79 }));
  for (const profile of ["Fast", "Balanced", "Quality"] as const) {
    const result = await fixture.service.search({ collectionId: collection.id,
      query: "استرجاع", profile, minimumVectorScore: 0.8 });
    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0]?.stages?.vector?.score, 0.8);
    assert.equal(result.hits[0]?.rank, 1);
    const trace = fixture.traces.at(-1)!;
    assert.equal(trace.candidates?.length, 2, "Rejected candidates remain observable");
    assert.deepEqual(trace.relevancePolicy, { revision: "vector-cosine-threshold-v1",
      minimumVectorScore: 0.8, candidateCount: 2, acceptedCount: 1 });
  }
  fixture.rerankProvider.shouldFail = true;
  const fallback = await fixture.service.search({ collectionId: collection.id,
    query: "استرجاع", profile: "Quality", minimumVectorScore: 0.8 });
  assert.equal(fallback.hits.length, 1, "Rerank fallback must preserve relevance filtering");
  assert.ok(fallback.warnings?.length);
  const ordinary = await fixture.service.search({ collectionId: collection.id, query: "استرجاع" });
  assert.equal(ordinary.answerSupport.status, "Unverified");
  assert.equal(fallback.answerSupport.status, "Unverified");
  assert.deepEqual(fixture.traces.at(-1)?.answerSupport, ordinary.answerSupport);
  assert.equal(ordinary.hits.length, 2, "No explicit threshold means unchanged default behaviour");
  assert.equal(fixture.traces.at(-1)?.relevancePolicy, undefined);
});

test("search rejects invalid relevance policies and lexical-only thresholds", async () => {
  const fixture = createInMemoryRetrievalFixture();
  fixture.addDocument("doc-invalid-relevance", sampleDocumentIr());
  const collection = await fixture.service.createCollection({ name: "Invalid relevance" });
  await fixture.service.addDocumentToCollection({ collectionId: collection.id,
    documentRevisionId: "doc-invalid-relevance", expectedRevision: 0 });
  for (const minimumVectorScore of [NaN, Infinity, -1.01, 1.01, "0.8", null]) {
    await assert.rejects(fixture.service.search({ collectionId: collection.id,
      query: "استرجاع", minimumVectorScore } as Parameters<typeof fixture.service.search>[0]),
      (error: unknown) => error instanceof RetrievalError && error.code === "invalid_request");
  }
  await assert.rejects(fixture.service.search({ collectionId: collection.id,
    query: "استرجاع", mode: "lexical", minimumVectorScore: 0.8 }),
    (error: unknown) => error instanceof RetrievalError && error.code === "invalid_request");
});

test("lexical retrieval finds Latin entities attached to Arabic prefixes on either side", () => {
  const documents = [
    { id: "target", text: "External transmission for Lumen-04 needs owner permission." },
    { id: "other", text: "يرسل Rawd-04 المعلومات للخارج بعد موافقة المالك." },
  ];
  const scores = computeBm25Scores("من ياذن لـLumen-04؟", documents);
  assert.equal(scores[0]?.id, "target");
  assert.deepEqual(tokenizeLexicalText("لـLumen-04 وAPIبالعربية"), ["ل", "lumen", "04", "و", "api", "بالعربيه"]);
  assert.equal(computeBm25Scores("Lumen", [{ id: "attached", text: "لـLumen" }])[0]?.id, "attached");
});


test("v2 lexical identity rejects v1 while retaining historical tokenizer behavior", () => {
  assert.deepEqual(tokenizeLexicalText("لـLumen", LEGACY_LEXICAL_SPACE), ["لlumen"]);
  assert.deepEqual(tokenizeLexicalText("لـLumen"), ["ل", "lumen"]);
  assert.throws(() => assertLexicalSpacesMatch(DEFAULT_LEXICAL_SPACE, LEGACY_LEXICAL_SPACE), LexicalSpaceMismatchError);
  assert.equal(resolveRetrievalProfile().revision, "retrieval-balanced-minilm-l6-v6-v1");
  assert.equal(resolveRetrievalProfile().rerank?.provider, "minilm-l6");
});

test("explicit MiniLM uses frozen v6 without losing candidates and records native/upstream ranks", async () => {
  const fixture = createInMemoryRetrievalFixture();
  const providers: unknown[] = [];
  fixture.rerankProvider.rerank = async input => {
    providers.push(input.provider);
    return input.candidates.map((c, index) => ({chunkId:c.chunkId,score:-20+index}));
  };
  fixture.addDocument("doc-minilm", sampleDocumentIr());
  const collection = await fixture.service.createCollection({name:"Explicit MiniLM"});
  await fixture.service.addDocumentToCollection({collectionId:collection.id,documentRevisionId:"doc-minilm",expectedRevision:0});
  const before = await fixture.service.search({collectionId:collection.id,query:"استرجاع",profile:"Balanced",enableRerank:false,limit:20});
  const selected = await fixture.service.search({collectionId:collection.id,query:"استرجاع",profile:"Balanced",limit:20});
  assert.deepEqual(providers,["minilm-l6"]);
  assert.deepEqual(selected.hits.map(h=>h.chunkId),before.hits.map(h=>h.chunkId));
  assert.ok(selected.hits.length);
  for (const hit of selected.hits) {
    assert.equal(hit.stages?.rerank?.ordering?.fallbackApplied,true);
    assert.equal(hit.stages?.rerank?.ordering?.reason,"all-native-scores-below-existing-baseline-floor");
    assert.equal(hit.stages?.rerank?.ordering?.upstreamRank,hit.rank);
  }
  assert.equal(fixture.traces.at(-1)?.profileRevision,"retrieval-balanced-minilm-l6-v6-v1");
});
