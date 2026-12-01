import { createPostgresArtifactRepository } from "./artifacts.js";
import type { Pool } from "pg";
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
  RetrievalError,
} from "../retrieval/types.js";

import type { RetrievalRepository } from "../retrieval/repository.js";
export type { RetrievalRepository } from "../retrieval/repository.js";

export function createPostgresRetrievalRepository(pool: Pool): RetrievalRepository {
  const artifacts = createPostgresArtifactRepository(pool);
  return {
    async createCollection(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        const res = await client.query(
          `INSERT INTO collections.collections (id, name, description, current_revision, created_at, updated_at)
           VALUES ($1, $2, $3, 0, $4, $4)
           ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id
           RETURNING id, name, description, current_revision, created_at, updated_at`,
          [input.id, input.name, input.description ?? null, input.createdAt],
        );
        await client.query("COMMIT");
        const row = res.rows[0];
        return {
          id: row.id,
          name: row.name,
          description: row.description ?? undefined,
          currentRevision: row.current_revision,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async getCollection(id) {
      const res = await pool.query(
        `SELECT id, name, description, current_revision, created_at, updated_at
           FROM collections.collections WHERE id = $1`,
        [id],
      );
      if (res.rowCount === 0) return null;
      const row = res.rows[0];
      return {
        id: row.id,
        name: row.name,
        description: row.description ?? undefined,
        currentRevision: row.current_revision,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    },

    async listCollections() {
      const { rows } = await pool.query<CollectionSummary>(
        `SELECT id, name, current_revision AS "currentRevision"
           FROM collections.collections ORDER BY name, id`,
      );
      return rows;
    },

    async getCurrentRevision(collectionId) {
      const res = await pool.query(
        `SELECT cr.id, cr.collection_id, cr.revision_number, cr.created_at
           FROM collections.collection_revisions cr
           JOIN collections.collections c ON c.id = cr.collection_id AND c.current_revision = cr.revision_number
          WHERE cr.collection_id = $1`,
        [collectionId],
      );
      if (res.rowCount === 0) return null;
      const row = res.rows[0];
      return {
        id: row.id,
        collectionId: row.collection_id,
        revisionNumber: row.revision_number,
        createdAt: row.created_at,
      };
    },

    async getMemberships(collectionRevisionId) {
      const res = await pool.query(
        `SELECT membership_identity_id AS id, collection_id, collection_revision_id, document_revision_id,
                chunk_set_artifact_id, embedding_set_artifact_id, added_at
           FROM collections.collection_memberships
          WHERE collection_revision_id = $1
          ORDER BY added_at ASC`,
        [collectionRevisionId],
      );
      return res.rows.map((row) => ({
        id: row.id,
        collectionId: row.collection_id,
        collectionRevisionId: row.collection_revision_id,
        documentRevisionId: row.document_revision_id,
        chunkSetArtifactId: row.chunk_set_artifact_id,
        embeddingSetArtifactId: row.embedding_set_artifact_id,
        addedAt: row.added_at,
      }));
    },

    async getActiveIndexBinding(collectionId) {
      const res = await pool.query(
        `SELECT b.collection_id, b.index_generation_id, b.binding_version, b.bound_at,
                g.id as gen_id, g.collection_id as gen_collection_id, g.collection_revision_id as gen_collection_revision_id,
                g.generation_number, g.embedding_space_id, g.embedding_space, g.qdrant_collection_name,
                g.status, g.point_count, g.created_at as gen_created_at, g.completed_at as gen_completed_at,
                r.revision_number as gen_revision_number
           FROM collections.active_index_bindings b
           JOIN collections.index_generations g ON g.id = b.index_generation_id
           LEFT JOIN collections.collection_revisions r ON r.id = g.collection_revision_id
          WHERE b.collection_id = $1`,
        [collectionId],
      );
      if (res.rowCount === 0) return null;
      const row = res.rows[0];
      return {
        binding: {
          collectionId: row.collection_id,
          indexGenerationId: row.index_generation_id,
          bindingVersion: row.binding_version,
          boundAt: row.bound_at,
        },
        generation: {
          id: row.gen_id,
          collectionId: row.gen_collection_id,
          collectionRevisionId: row.gen_collection_revision_id,
          collectionRevisionNumber: row.gen_revision_number !== null ? Number(row.gen_revision_number) : undefined,
          generationNumber: row.generation_number,
          embeddingSpaceId: row.embedding_space_id,
          embeddingSpace: row.embedding_space,
          qdrantCollectionName: row.qdrant_collection_name,
          status: row.status,
          pointCount: row.point_count,
          createdAt: row.gen_created_at,
          completedAt: row.gen_completed_at ?? undefined,
        },
      };
    },

    async getIndexGeneration(id) {
      const res = await pool.query(
        `SELECT g.id, g.collection_id, g.collection_revision_id, g.generation_number,
                g.embedding_space_id, g.embedding_space, g.qdrant_collection_name,
                g.status, g.point_count, g.created_at, g.completed_at,
                r.revision_number as gen_revision_number
           FROM collections.index_generations g
           LEFT JOIN collections.collection_revisions r ON r.id = g.collection_revision_id
          WHERE g.id = $1`,
        [id],
      );
      if (res.rowCount === 0) return null;
      const row = res.rows[0];
      return {
        id: row.id,
        collectionId: row.collection_id,
        collectionRevisionId: row.collection_revision_id,
        collectionRevisionNumber: row.gen_revision_number !== null ? Number(row.gen_revision_number) : undefined,
        generationNumber: row.generation_number,
        embeddingSpaceId: row.embedding_space_id,
        embeddingSpace: row.embedding_space,
        qdrantCollectionName: row.qdrant_collection_name,
        status: row.status,
        pointCount: row.point_count,
        createdAt: row.created_at,
        completedAt: row.completed_at ?? undefined,
      };
    },


    async getNextGenerationNumber(collectionId) {
      const res = await pool.query(
        `SELECT COALESCE(MAX(generation_number), 0) + 1 as next_gen
           FROM collections.index_generations
          WHERE collection_id = $1`,
        [collectionId],
      );
      return Number(res.rows[0].next_gen);
    },

    async createRevisionWithMembership(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");

        // Lock collection row
        const colRes = await client.query(
          `SELECT current_revision FROM collections.collections WHERE id = $1 FOR UPDATE`,
          [input.collectionId],
        );
        if (colRes.rowCount === 0) throw new RetrievalError("collection_not_found", "Collection not found.");
        const currentRev = colRes.rows[0].current_revision;

        if (input.expectedRevision !== currentRev) {
          throw new RetrievalError("version_conflict", "Collection current revision does not match expected revision.");
        }

        const nextRevNumber = currentRev + 1;

        // Get current revision ID
        const currRevRes = await client.query(
          `SELECT id FROM collections.collection_revisions
            WHERE collection_id = $1 AND revision_number = $2`,
          [input.collectionId, currentRev],
        );
        const prevRevId = currRevRes.rows[0]?.id;
        // Check if document revision is already a member
        if (prevRevId) {
          const dupRes = await client.query(
            `SELECT 1 FROM collections.collection_memberships
              WHERE collection_revision_id = $1 AND document_revision_id = $2`,
            [prevRevId, input.documentRevisionId],
          );
          if (dupRes.rowCount && dupRes.rowCount > 0) {
            throw new RetrievalError("document_already_in_collection", "Document revision is already a member of this collection.");
          }
        }

        // Insert new revision
        await client.query(
          `INSERT INTO collections.collection_revisions (id, collection_id, revision_number, created_at)
           VALUES ($1, $2, $3, $4)`,
          [input.newRevisionId, input.collectionId, nextRevNumber, input.now],
        );

        // Copy existing memberships from previous revision
        if (prevRevId) {
          await client.query(
            `INSERT INTO collections.collection_memberships
               (id, membership_identity_id, collection_id, collection_revision_id, document_revision_id,
                chunk_set_artifact_id, embedding_set_artifact_id, added_at)
             SELECT gen_random_uuid(), membership_identity_id, collection_id, $1, document_revision_id,
                    chunk_set_artifact_id, embedding_set_artifact_id, added_at
               FROM collections.collection_memberships
              WHERE collection_revision_id = $2`,
            [input.newRevisionId, prevRevId],
          );
        }

        // Insert new membership
        await client.query(
          `INSERT INTO collections.collection_memberships
             (id, membership_identity_id, collection_id, collection_revision_id, document_revision_id,
              chunk_set_artifact_id, embedding_set_artifact_id, added_at)
           VALUES ($1, $1, $2, $3, $4, $5, $6, $7)`,
          [
            input.newMembershipId,
            input.collectionId,
            input.newRevisionId,
            input.documentRevisionId,
            input.chunkSetArtifactId,
            input.embeddingSetArtifactId,
            input.now,
          ],
        );

        // Fetch all memberships for this new revision
        const allRes = await client.query(
          `SELECT membership_identity_id AS id, collection_id, collection_revision_id, document_revision_id,
                  chunk_set_artifact_id, embedding_set_artifact_id, added_at
             FROM collections.collection_memberships
            WHERE collection_revision_id = $1
            ORDER BY added_at ASC`,
          [input.newRevisionId],
        );

        await client.query("COMMIT");

        return {
          revision: {
            id: input.newRevisionId,
            collectionId: input.collectionId,
            revisionNumber: nextRevNumber,
            createdAt: input.now,
          },
          membership: {
            id: input.newMembershipId,
            collectionId: input.collectionId,
            collectionRevisionId: input.newRevisionId,
            documentRevisionId: input.documentRevisionId,
            chunkSetArtifactId: input.chunkSetArtifactId,
            embeddingSetArtifactId: input.embeddingSetArtifactId,
            addedAt: input.now,
          },
          allMemberships: allRes.rows.map((row) => ({
            id: row.id,
            collectionId: row.collection_id,
            collectionRevisionId: row.collection_revision_id,
            documentRevisionId: row.document_revision_id,
            chunkSetArtifactId: row.chunk_set_artifact_id,
            embeddingSetArtifactId: row.embedding_set_artifact_id,
            addedAt: row.added_at,
          })),
        };
      } catch (err: unknown) {
        await client.query("ROLLBACK");
        if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "23505") {
          throw new RetrievalError("version_conflict", "Another collection revision is pending or has committed.");
        }
        throw err;
      } finally {
        client.release();
      }
    },

    async createIndexGeneration(input) {
      await pool.query(
        `INSERT INTO collections.index_generations
           (id, collection_id, collection_revision_id, generation_number,
            embedding_space_id, embedding_space, qdrant_collection_name,
            status, point_count, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          input.id,
          input.collectionId,
          input.collectionRevisionId,
          input.generationNumber,
          input.embeddingSpaceId,
          JSON.stringify(input.embeddingSpace),
          input.qdrantCollectionName,
          input.status,
          input.pointCount,
          input.createdAt,
        ],
      );
      return {
        id: input.id,
        collectionId: input.collectionId,
        collectionRevisionId: input.collectionRevisionId,
        generationNumber: input.generationNumber,
        embeddingSpaceId: input.embeddingSpaceId,
        embeddingSpace: input.embeddingSpace,
        qdrantCollectionName: input.qdrantCollectionName,
        status: input.status,
        pointCount: input.pointCount,
        createdAt: input.createdAt,
      };
    },

    async updateIndexGenerationStatus(input) {
      await pool.query(
        `UPDATE collections.index_generations
            SET status = $1,
                point_count = COALESCE($2, point_count),
                completed_at = COALESCE($3, completed_at)
          WHERE id = $4`,
        [input.status, input.pointCount ?? null, input.completedAt ?? null, input.id],
      );
    },

    async bindActiveIndexCas(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        const collection = await client.query(
          `SELECT current_revision FROM collections.collections WHERE id = $1 FOR UPDATE`,
          [input.collectionId],
        );
        if (collection.rows[0]?.current_revision !== input.expectedRevision) {
          await client.query("ROLLBACK");
          return false;
        }
        const generation = await client.query(
          `SELECT collection_revision_id, status FROM collections.index_generations
            WHERE id = $1 AND collection_id = $2 FOR UPDATE`,
          [input.newGenerationId, input.collectionId],
        );
        if (generation.rows[0]?.status !== "Building"
          || (input.publishRevisionId && generation.rows[0]?.collection_revision_id !== input.publishRevisionId)) {
          await client.query("ROLLBACK");
          return false;
        }
        const currentBinding = await client.query(
          `SELECT collection_id, index_generation_id, binding_version
             FROM collections.active_index_bindings
            WHERE collection_id = $1 FOR UPDATE`,
          [input.collectionId],
        );

        if (currentBinding.rowCount === 0) {
          if (input.expectedGenerationId !== undefined && input.expectedGenerationId !== null) {
            await client.query("ROLLBACK");
            return false;
          }

          // First binding
          await client.query(
            `INSERT INTO collections.active_index_bindings
               (collection_id, index_generation_id, binding_version, bound_at)
             VALUES ($1, $2, 1, $3)`,
            [input.collectionId, input.newGenerationId, input.boundAt],
          );
          await client.query(
            `UPDATE collections.index_generations SET status = 'Active', completed_at = $1 WHERE id = $2`,
            [input.boundAt, input.newGenerationId],
          );
          if (input.publishRevisionId) {
            await client.query(
              `UPDATE collections.collections SET current_revision = current_revision + 1, updated_at = $1 WHERE id = $2`,
              [input.boundAt, input.collectionId],
            );
          }
          await client.query("COMMIT");
          return true;
        }

        const existingGenId = currentBinding.rows[0].index_generation_id;
        if (!input.expectedGenerationId || existingGenId !== input.expectedGenerationId) {
          await client.query("ROLLBACK");
          return false;
        }

        // Compare and swap
        const updateRes = await client.query(
          `UPDATE collections.active_index_bindings
              SET index_generation_id = $1,
                  binding_version = binding_version + 1,
                  bound_at = $2
            WHERE collection_id = $3 AND index_generation_id = $4`,
          [input.newGenerationId, input.boundAt, input.collectionId, existingGenId],
        );

        if (updateRes.rowCount === 0) {
          await client.query("ROLLBACK");
          return false;
        }

        // Mark old generation as Superseded and new generation as Active
        await client.query(
          `UPDATE collections.index_generations SET status = 'Superseded' WHERE id = $1`,
          [existingGenId],
        );
        await client.query(
          `UPDATE collections.index_generations SET status = 'Active', completed_at = $1 WHERE id = $2`,
          [input.boundAt, input.newGenerationId],
        );
        if (input.publishRevisionId) {
          await client.query(
            `UPDATE collections.collections SET current_revision = current_revision + 1, updated_at = $1 WHERE id = $2`,
            [input.boundAt, input.collectionId],
          );
        }

        await client.query("COMMIT");
        return true;
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async discardUnpublishedRevision(collectionId, revisionId) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        await client.query(
          `DELETE FROM collections.index_generations WHERE collection_id = $1 AND collection_revision_id = $2 AND status <> 'Active'`,
          [collectionId, revisionId],
        );
        await client.query(
          `DELETE FROM collections.collection_revisions
            WHERE id = $1 AND collection_id = $2
              AND revision_number > (SELECT current_revision FROM collections.collections WHERE id = $2)`,
          [revisionId, collectionId],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async recordRetrievalTrace(input) {
      await pool.query(
        `INSERT INTO collections.retrieval_traces
           (id, collection_id, collection_revision_id, index_generation_id,
            embedding_space_id, lexical_space_id, profile_id, profile_revision,
            mode, timings, candidates, warnings, query_text, hit_count, hits, created_at, relevance_policy, answer_support)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
        [
          input.id,
          input.collectionId,
          input.collectionRevisionId,
          input.indexGenerationId,
          input.embeddingSpaceId,
          input.lexicalSpaceId ?? null,
          input.profileId ?? null,
          input.profileRevision ?? null,
          input.mode ?? null,
          input.timings ? JSON.stringify(input.timings) : null,
          input.candidates ? JSON.stringify(input.candidates) : null,
          input.warnings ? JSON.stringify(input.warnings) : null,
          input.queryText,
          input.hitCount,
          JSON.stringify(input.hits),
          input.createdAt,
          input.relevancePolicy ? JSON.stringify(input.relevancePolicy) : null,
          JSON.stringify(input.answerSupport),
        ],
      );
    },

    async recordArtifactProvenance(input) {
      return artifacts.recordCollectionProvenance(input);
    },

    async saveArtifact(input) {
      return artifacts.saveCollectionArtifact(input);
    },

    async removeMembership(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");

        const colRes = await client.query(
          `SELECT current_revision FROM collections.collections WHERE id = $1 FOR UPDATE`,
          [input.collectionId],
        );
        if (colRes.rowCount === 0) throw new RetrievalError("collection_not_found", "Collection not found.");
        const currentRev = colRes.rows[0].current_revision;

        if (input.expectedRevision !== undefined && input.expectedRevision !== currentRev) {
          throw new RetrievalError("version_conflict", "Collection current revision does not match expected revision.");
        }

        const currRevRes = await client.query(
          `SELECT id FROM collections.collection_revisions
            WHERE collection_id = $1 AND revision_number = $2`,
          [input.collectionId, currentRev],
        );
        const prevRevId = currRevRes.rows[0]?.id;
        if (!prevRevId) {
          throw new RetrievalError("collection_not_found", "Current collection revision not found.");
        }

        const memRes = await client.query(
          `SELECT id, membership_identity_id, collection_id, collection_revision_id,
                  document_revision_id, chunk_set_artifact_id, embedding_set_artifact_id, added_at
             FROM collections.collection_memberships
            WHERE collection_revision_id = $1
              AND (membership_identity_id = $2 OR document_revision_id = $2)`,
          [prevRevId, input.membershipIdOrDocId],
        );
        if (memRes.rowCount === 0) {
          throw new RetrievalError("membership_not_found", "Membership not found in the current collection revision.");
        }
        const targetMem = memRes.rows[0];

        const nextRevNumber = currentRev + 1;

        await client.query(
          `INSERT INTO collections.collection_revisions (id, collection_id, revision_number, created_at)
           VALUES ($1, $2, $3, $4)`,
          [input.newRevisionId, input.collectionId, nextRevNumber, input.now],
        );

        await client.query(
          `INSERT INTO collections.collection_memberships
             (id, membership_identity_id, collection_id, collection_revision_id, document_revision_id,
              chunk_set_artifact_id, embedding_set_artifact_id, added_at)
           SELECT gen_random_uuid(), membership_identity_id, collection_id, $1, document_revision_id,
                  chunk_set_artifact_id, embedding_set_artifact_id, added_at
             FROM collections.collection_memberships
            WHERE collection_revision_id = $2
              AND membership_identity_id <> $3`,
          [input.newRevisionId, prevRevId, targetMem.membership_identity_id],
        );

        await client.query(
          `INSERT INTO collections.reconciliation_operations
             (id, collection_id, document_revision_id, membership_identity_id, operation_kind, status, created_at)
           VALUES ($1, $2, $3, $4, 'MembershipRemoval', 'Pending', $5)`,
          [
            input.reconciliationOperationId,
            input.collectionId,
            targetMem.document_revision_id,
            targetMem.membership_identity_id,
            input.now,
          ],
        );

        await client.query(
          `UPDATE collections.collections
              SET current_revision = $1, updated_at = $2
            WHERE id = $3`,
          [nextRevNumber, input.now, input.collectionId],
        );

        const remRes = await client.query(
          `SELECT membership_identity_id AS id, collection_id, collection_revision_id, document_revision_id,
                  chunk_set_artifact_id, embedding_set_artifact_id, added_at
             FROM collections.collection_memberships
            WHERE collection_revision_id = $1
            ORDER BY added_at ASC`,
          [input.newRevisionId],
        );

        await client.query("COMMIT");

        return {
          revision: {
            id: input.newRevisionId,
            collectionId: input.collectionId,
            revisionNumber: nextRevNumber,
            createdAt: input.now,
          },
          removedMembership: {
            id: targetMem.membership_identity_id,
            collectionId: targetMem.collection_id,
            collectionRevisionId: targetMem.collection_revision_id,
            documentRevisionId: targetMem.document_revision_id,
            chunkSetArtifactId: targetMem.chunk_set_artifact_id,
            embeddingSetArtifactId: targetMem.embedding_set_artifact_id,
            addedAt: targetMem.added_at,
          },
          remainingMemberships: remRes.rows.map((r) => ({
            id: r.id,
            collectionId: r.collection_id,
            collectionRevisionId: r.collection_revision_id,
            documentRevisionId: r.document_revision_id,
            chunkSetArtifactId: r.chunk_set_artifact_id,
            embeddingSetArtifactId: r.embedding_set_artifact_id,
            addedAt: r.added_at,
          })),
        };
      } catch (err) {
        await client.query("ROLLBACK");
        if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "23505") {
          throw new RetrievalError("version_conflict", "Another collection revision is pending or has committed.");
        }
        throw err;
      } finally {
        client.release();
      }
    },

    async recordArtifactDeletionReconciliation(artifactId, now) {
      await pool.query(
        `INSERT INTO collections.reconciliation_operations
           (id, collection_id, document_revision_id, operation_kind, status, created_at)
         SELECT gen_random_uuid(), collection_id, $1, 'ArtifactDeletion', 'Pending', $2
           FROM (SELECT DISTINCT collection_id
                   FROM collections.collection_memberships
                  WHERE document_revision_id = $1) affected
         ON CONFLICT (collection_id, document_revision_id)
           WHERE operation_kind = 'ArtifactDeletion'
         DO UPDATE SET status = 'Pending', points_deleted = 0, attempts = 0,
                       last_error = NULL, completed_at = NULL, created_at = EXCLUDED.created_at`,
        [artifactId, now],
      );
    },

    async updateReconciliationOperation(input) {
      await pool.query(
        `UPDATE collections.reconciliation_operations
            SET status = $1,
                points_deleted = COALESCE($2, points_deleted),
                attempts = attempts + COALESCE($3, 0),
                last_error = $4,
                completed_at = COALESCE($5, completed_at)
          WHERE id = $6`,
        [
          input.status,
          input.pointsDeleted ?? null,
          input.attemptsIncrement ?? 0,
          input.lastError ?? null,
          input.completedAt ?? null,
          input.id,
        ],
      );
    },

    async getPendingReconciliationOperations(collectionId) {
      const res = await pool.query(
        `SELECT id, collection_id, document_revision_id, membership_identity_id,
                operation_kind, status, points_deleted, attempts, last_error, created_at, completed_at
           FROM collections.reconciliation_operations
          WHERE ($1::uuid IS NULL OR collection_id = $1)
            AND status IN ('Pending', 'Failed')
          ORDER BY created_at ASC`,
        [collectionId ?? null],
      );
      return res.rows.map((r) => ({
        id: r.id,
        collectionId: r.collection_id,
        documentRevisionId: r.document_revision_id,
        membershipIdentityId: r.membership_identity_id ?? undefined,
        operationKind: r.operation_kind,
        status: r.status,
        pointsDeleted: r.points_deleted,
        attempts: r.attempts,
        lastError: r.last_error ?? undefined,
        createdAt: r.created_at,
        completedAt: r.completed_at ?? undefined,
      }));
    },

    async getAllReconciliationOperations(collectionId) {
      const res = await pool.query(
        `SELECT id, collection_id, document_revision_id, membership_identity_id,
                operation_kind, status, points_deleted, attempts, last_error, created_at, completed_at
           FROM collections.reconciliation_operations
          WHERE collection_id = $1
          ORDER BY created_at DESC`,
        [collectionId],
      );
      return res.rows.map((r) => ({
        id: r.id,
        collectionId: r.collection_id,
        documentRevisionId: r.document_revision_id,
        membershipIdentityId: r.membership_identity_id ?? undefined,
        operationKind: r.operation_kind,
        status: r.status,
        pointsDeleted: r.points_deleted,
        attempts: r.attempts,
        lastError: r.last_error ?? undefined,
        createdAt: r.created_at,
        completedAt: r.completed_at ?? undefined,
      }));
    },

    async getReconciliationSummary(collectionId) {
      const res = await pool.query(
        `SELECT COUNT(*) FILTER (WHERE status = 'Pending') AS pending_count,
                COUNT(*) FILTER (WHERE status = 'Failed') AS failed_count,
                MAX(completed_at) AS last_reconciled_at
           FROM collections.reconciliation_operations
          WHERE collection_id = $1`,
        [collectionId],
      );
      const row = res.rows[0];
      return {
        pendingOperations: Number(row?.pending_count ?? 0),
        failedOperations: Number(row?.failed_count ?? 0),
        lastReconciledAt: row?.last_reconciled_at ?? undefined,
      };
    },

    async getDocumentDispositions(documentRevisionIds) {
      if (documentRevisionIds.length === 0) return new Map();
      const res = await pool.query(
        `SELECT id, disposition FROM artifacts.artifacts WHERE id = ANY($1)`,
        [documentRevisionIds],
      );
      const map = new Map<string, string>();
      for (const row of res.rows) {
        map.set(row.id, row.disposition);
      }
      return map;
    },

    async getAllGenerationsForCollection(collectionId) {
      const res = await pool.query(
        `SELECT g.id, g.collection_id, g.collection_revision_id, g.generation_number,
                g.embedding_space_id, g.embedding_space, g.qdrant_collection_name,
                g.status, g.point_count, g.created_at, g.completed_at,
                r.revision_number as collection_revision_number
           FROM collections.index_generations g
           LEFT JOIN collections.collection_revisions r ON r.id = g.collection_revision_id
          WHERE g.collection_id = $1
          ORDER BY g.generation_number ASC`,
        [collectionId],
      );
      return res.rows.map((row) => ({
        id: row.id,
        collectionId: row.collection_id,
        collectionRevisionId: row.collection_revision_id,
        collectionRevisionNumber: row.collection_revision_number !== null ? Number(row.collection_revision_number) : undefined,
        generationNumber: row.generation_number,
        embeddingSpaceId: row.embedding_space_id,
        embeddingSpace: row.embedding_space,
        qdrantCollectionName: row.qdrant_collection_name,
        status: row.status,
        pointCount: row.point_count,
        createdAt: row.created_at,
        completedAt: row.completed_at ?? undefined,
      }));
    },
  };
}
