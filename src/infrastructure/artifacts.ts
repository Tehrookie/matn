import { createPostgresRetentionRepository, retentionLock, retentionProtection, cancelPolicyDeletion } from "./retention.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ArtifactError } from "../artifacts/service.js";
import type { Pool } from "pg";
import type { PoolClient } from "pg";

import type {
  ArtifactDisplay,
  ArtifactDisplayRecord,
  CollectionArtifactWriter,
  ExecutionArtifactAccess,
  ArtifactDispositionRecord,
  ArtifactRepository,
  AvailableArtifact,
  ConsumableDownload,
  DownloadGrantRecord,
} from "../artifacts/service.js";
import {
  ingestionRequestColumns,
  type IngestionRequestRow,
  toIngestionRequestRecord,
} from "./ingestion-record.js";

interface ArtifactRow {
  id: string;
  storage_key: string;
  media_type: string;
  size_bytes: string;
  sha256: string;
}

interface ArtifactLifecycleRow {
  id: string;
  resource_version: string;
  disposition: "Available" | "Deletion Requested" | "Deleted";
  deletion_requested_at: Date | null;
  purge_eligible_at: Date | null;
}

interface PurgeArtifactRow extends ArtifactLifecycleRow {
  sha256: string;
  storage_key: string;
  payload_deleted_at: Date | null;
  deletion_origin: string | null;
}

interface DownloadGrantRow {
  id: string;
  artifact_id: string;
  client_identity_id: string;
  representation: "original";
  token_digest: string;
  maximum_uses: number;
  maximum_bytes: string;
  expires_at: Date;
  created_at: Date;
}

function availableArtifact(row: ArtifactRow): AvailableArtifact {
  return {
    id: row.id,
    storageKey: row.storage_key,
    mediaType: row.media_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
  };
}

function artifactDisposition(row: ArtifactLifecycleRow): ArtifactDispositionRecord {
  return {
    id: row.id,
    resourceVersion: Number(row.resource_version),
    disposition: row.disposition,
    ...(row.deletion_requested_at === null ? {} : { deletionRequestedAt: row.deletion_requested_at }),
    ...(row.purge_eligible_at === null ? {} : { purgeEligibleAt: row.purge_eligible_at }),
  };
}

function storedArtifactDisposition(value: unknown): ArtifactDispositionRecord {
  if (typeof value !== "object" || value === null) {
    throw new Error("Stored Artifact disposition is invalid.");
  }
  const stored = value as {
    id?: unknown;
    resourceVersion?: unknown;
    disposition?: unknown;
    deletionRequestedAt?: unknown;
    purgeEligibleAt?: unknown;
  };
  if (
    typeof stored.id !== "string"
    || !Number.isSafeInteger(stored.resourceVersion)
    || !["Available", "Deletion Requested", "Deleted"].includes(String(stored.disposition))
  ) throw new Error("Stored Artifact disposition is invalid.");
  return {
    id: stored.id,
    resourceVersion: stored.resourceVersion as number,
    disposition: stored.disposition as ArtifactDispositionRecord["disposition"],
    ...(typeof stored.deletionRequestedAt === "string"
      ? { deletionRequestedAt: new Date(stored.deletionRequestedAt) }
      : {}),
    ...(typeof stored.purgeEligibleAt === "string"
      ? { purgeEligibleAt: new Date(stored.purgeEligibleAt) }
      : {}),
  };
}

function serializedArtifactDisposition(record: ArtifactDispositionRecord) {
  return {
    id: record.id,
    resourceVersion: record.resourceVersion,
    disposition: record.disposition,
    ...(record.deletionRequestedAt
      ? { deletionRequestedAt: record.deletionRequestedAt.toISOString() }
      : {}),
    ...(record.purgeEligibleAt ? { purgeEligibleAt: record.purgeEligibleAt.toISOString() } : {}),
  };
}

function downloadGrant(row: DownloadGrantRow): DownloadGrantRecord {
  return {
    id: row.id,
    artifactId: row.artifact_id,
    clientIdentityId: row.client_identity_id,
    representation: row.representation,
    tokenDigest: row.token_digest,
    maximumUses: row.maximum_uses,
    maximumBytes: Number(row.maximum_bytes),
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

async function insertStoredArtifact(client: PoolClient, input: {
  artifactId: string;
  contentDescriptorId: string;
  storageKey: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
}) {
  await client.query(
    `INSERT INTO artifacts.payload_objects (sha256, storage_key, size_bytes, created_at)
     VALUES ($1, $2, $3, now()) ON CONFLICT (sha256) DO NOTHING`,
    [input.sha256, input.storageKey, input.sizeBytes],
  );
  await client.query(
    `UPDATE artifacts.payload_objects SET storage_key = $2, size_bytes = $3, deleted_at = NULL WHERE sha256 = $1`,
    [input.sha256, input.storageKey, input.sizeBytes],
  );
  await client.query(
    `INSERT INTO artifacts.content_descriptors (id, media_type, size_bytes, sha256, created_at)
     VALUES ($1, $2, $3, $4, now())`,
    [input.contentDescriptorId, input.mediaType, input.sizeBytes, input.sha256],
  );
  await client.query(
    `INSERT INTO artifacts.artifacts (id, content_descriptor_id, disposition, created_at)
     VALUES ($1, $2, 'Available', now())`,
    [input.artifactId, input.contentDescriptorId],
  );
}

async function insertRecoveryAttempt(client: PoolClient, attempt: import("../ingestion/service.js").RecoveryAttemptRecord) {
  await client.query(
    `INSERT INTO ingestion.recovery_attempts
       (id, ingestion_request_id, tool, tool_version, budget, outcome, redacted_evidence,
        recovered_artifact_id, recovered_bundle_id, partial_recovery_report_id, created_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8, $9, $10, $11)`,
    [attempt.id, attempt.ingestionRequestId, attempt.tool, attempt.toolVersion,
      JSON.stringify(attempt.budget), attempt.outcome, JSON.stringify(attempt.redactedEvidence),
      attempt.recoveredArtifactId ?? null, attempt.recoveredBundleId ?? null,
      attempt.partialRecoveryReportId ?? null, attempt.createdAt],
  );
}

export function createPostgresArtifactRepository(pool: Pool): ArtifactRepository & CollectionArtifactWriter {
  return {
    ...createPostgresRetentionRepository(pool),
    async recordCollectionProvenance(input) {
      await pool.query(
        `INSERT INTO artifacts.collection_provenance
           (artifact_id, collection_id, document_revision_id, artifact_kind, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (artifact_id) DO NOTHING`,
        [input.artifactId, input.collectionId, input.documentRevisionId, input.artifactKind, input.createdAt],
      );
    },

    async saveCollectionArtifact(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(retentionLock);
        await client.query(
          `INSERT INTO artifacts.payload_objects (sha256, storage_key, size_bytes, created_at)
           VALUES ($1, $2, $3, $4) ON CONFLICT (sha256) DO NOTHING`,
          [input.sha256, input.storageKey, input.sizeBytes, input.createdAt],
        );
        await client.query(
          `INSERT INTO artifacts.content_descriptors (id, media_type, size_bytes, sha256, created_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [input.contentDescriptorId, input.mediaType, input.sizeBytes, input.sha256, input.createdAt],
        );
        await client.query(
          `INSERT INTO artifacts.artifacts (id, content_descriptor_id, disposition, created_at)
           VALUES ($1, $2, 'Available', $3)`,
          [input.artifactId, input.contentDescriptorId, input.createdAt],
        );
        await client.query(
          `INSERT INTO artifacts.collection_provenance
             (artifact_id, collection_id, document_revision_id, artifact_kind, created_at)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT (artifact_id) DO NOTHING`,
          [input.artifactId, input.collectionId, input.documentRevisionId, input.artifactKind, input.createdAt],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async acceptIngestion(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(retentionLock);
        const locked = await client.query<IngestionRequestRow>(
          `SELECT ${ingestionRequestColumns} FROM ingestion.requests WHERE id = $1 FOR UPDATE`,
          [input.request.id],
        );
        const request = locked.rows[0];
        if (!request) throw new Error("Ingestion Request disappeared.");
        if (request.status === "Accepted") {
          await client.query("COMMIT");
          return toIngestionRequestRecord(request);
        }
        const lockedRequest = toIngestionRequestRecord(request);
        if (lockedRequest.status !== "Uploaded" || !lockedRequest.inspection) {
          throw new Error("Ingestion Request is not ready for acceptance.");
        }
        const inspection = lockedRequest.inspection;

        await client.query(
          `INSERT INTO artifacts.payload_objects (sha256, storage_key, size_bytes, created_at)
           VALUES ($1, $2, $3, now()) ON CONFLICT (sha256) DO NOTHING`,
          [inspection.sha256, input.storageKey, inspection.sizeBytes],
        );
        await client.query(
          `UPDATE artifacts.payload_objects
              SET storage_key = $2, size_bytes = $3, deleted_at = NULL
            WHERE sha256 = $1`,
          [inspection.sha256, input.storageKey, inspection.sizeBytes],
        );
        await client.query(
          `INSERT INTO artifacts.content_descriptors
             (id, media_type, size_bytes, sha256, created_at)
           VALUES ($1, $2, $3, $4, now())`,
          [
            input.contentDescriptorId,
            inspection.mediaType,
            inspection.sizeBytes,
            inspection.sha256,
          ],
        );
        await client.query(
          `INSERT INTO artifacts.artifacts (id, content_descriptor_id, disposition, created_at)
           VALUES ($1, $2, 'Available', now())`,
          [input.artifactId, input.contentDescriptorId],
        );
        await client.query(
          `INSERT INTO artifacts.ingestion_provenance
             (artifact_id, ingestion_request_id, created_at)
           VALUES ($1, $2, now())`,
          [input.artifactId, input.request.id],
        );
        const result = await client.query<IngestionRequestRow>(
          `UPDATE ingestion.requests SET status = 'Accepted', resource_version = resource_version + 1, artifact_id = $2,
              content_descriptor_id = $3, finalized_at = now()
            WHERE id = $1
          RETURNING ${ingestionRequestColumns}`,
          [input.request.id, input.artifactId, input.contentDescriptorId],
        );
        await client.query("COMMIT");
        return toIngestionRequestRecord(result.rows[0]!);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async commitFullPdfRecovery(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(retentionLock);
        const locked = await client.query<IngestionRequestRow>(
          `SELECT ${ingestionRequestColumns} FROM ingestion.requests WHERE id = $1 FOR UPDATE`,
          [input.request.id],
        );
        if (!locked.rows[0] || locked.rows[0].status !== "Quarantined") {
          throw new Error("Ingestion Request is not quarantined for recovery.");
        }
        await insertStoredArtifact(client, input);
        await client.query(
          `INSERT INTO artifacts.ingestion_provenance (artifact_id, ingestion_request_id, created_at)
           VALUES ($1, $2, now())`,
          [input.artifactId, input.request.id],
        );
        const result = await client.query<IngestionRequestRow>(
          `UPDATE ingestion.requests SET status = 'Accepted', resource_version = resource_version + 1,
              artifact_id = $2, content_descriptor_id = $3, finalized_at = now()
            WHERE id = $1 RETURNING ${ingestionRequestColumns}`,
          [input.request.id, input.artifactId, input.contentDescriptorId],
        );
        await insertRecoveryAttempt(client, input.attempt);
        await client.query("COMMIT");
        return toIngestionRequestRecord(result.rows[0]!);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async commitPartialPdfRecovery(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(retentionLock);
        const locked = await client.query<{ status: string }>(
          "SELECT status FROM ingestion.requests WHERE id = $1 FOR UPDATE",
          [input.request.id],
        );
        if (locked.rows[0]?.status !== "Quarantined") {
          throw new Error("Ingestion Request is not quarantined for recovery.");
        }
        for (const page of input.pages) {
          await insertStoredArtifact(client, page);
        }
        await insertStoredArtifact(client, input.bundle);
        await client.query(
          `INSERT INTO artifacts.ingestion_provenance (artifact_id, ingestion_request_id, created_at)
           VALUES ($1, $2, now())`,
          [input.bundle.artifactId, input.request.id],
        );
        for (const member of input.bundle.members) {
          await client.query(
            `INSERT INTO artifacts.artifact_bundles
               (bundle_artifact_id, member_artifact_id, position, kind, metadata)
             VALUES ($1, $2, $3, $4, $5::jsonb)`,
            [input.bundle.artifactId, member.memberArtifactId, member.position,
              member.kind, JSON.stringify(member.metadata ?? {})],
          );
        }
        await client.query(
          `INSERT INTO ingestion.partial_recovery_reports
             (id, recovery_attempt_id, ingestion_request_id, recovered_pages, missing_pages, total_pages, created_at)
           VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)`,
          [input.report.id, input.report.recoveryAttemptId, input.report.ingestionRequestId,
            JSON.stringify(input.report.recoveredPages), JSON.stringify(input.report.missingPages),
            input.report.totalPages ?? null, input.report.createdAt],
        );
        await insertRecoveryAttempt(client, input.attempt);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async findAvailableArtifact(id) {
      const result = await pool.query<ArtifactRow>(
        `SELECT artifact.id, payload.storage_key, descriptor.media_type, descriptor.size_bytes, payload.sha256
           FROM artifacts.artifacts artifact
           JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id
           JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
          WHERE artifact.id = $1 AND artifact.disposition = 'Available'
            AND NOT EXISTS (
              SELECT 1 FROM artifacts.quarantined_artifacts q
               WHERE q.artifact_id = artifact.id AND q.repaired_at IS NULL
            )`,
        [id],
      );
      return result.rows[0] ? availableArtifact(result.rows[0]) : null;
    },

    async findArtifactDisposition(id) {
      const result = await pool.query<ArtifactLifecycleRow>(
        `SELECT id, resource_version, disposition, deletion_requested_at, purge_eligible_at
           FROM artifacts.artifacts WHERE id = $1`,
        [id],
      );
      return result.rows[0] ? artifactDisposition(result.rows[0]) : null;
    },

    async findArtifactDisplay(id) {
      const result = await pool.query<ArtifactLifecycleRow & { display: ArtifactDisplay }>(
        `SELECT a.id, a.resource_version, a.disposition, a.deletion_requested_at, a.purge_eligible_at,
                jsonb_build_object('displayName', coalesce(d.display_name, ''), 'tags', coalesce(d.tags, '{}'),
                  'notes', coalesce(d.notes, ''), 'classifications', coalesce(d.classifications, '{}')) AS display
           FROM artifacts.artifacts a LEFT JOIN artifacts.display_records d ON d.artifact_id = a.id
          WHERE a.id = $1`, [id]);
      const row = result.rows[0];
      return row ? { ...artifactDisposition(row), display: row.display } : null;
    },

    async updateArtifactDisplay(input) {
      const client = await pool.connect();
      // Bind the exact semantic payload, including version, even after later edits.
      const digest = createHash("sha256").update(JSON.stringify({ artifactId: input.artifactId,
        expectedVersion: input.expectedVersion, displayName: input.display.displayName,
        tags: input.display.tags, notes: input.display.notes, classifications: input.display.classifications })).digest("hex");
      try {
        await client.query("BEGIN");
        await client.query(retentionLock);
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",
          [`artifact-display:${input.clientIdentityId}:${input.idempotencyKey}`]);
        const prior = await client.query<{ request_digest: string; result: ArtifactDisplayRecord }>(
          `SELECT request_digest, result FROM artifacts.display_command_results
            WHERE client_identity_id = $1 AND idempotency_key = $2`, [input.clientIdentityId, input.idempotencyKey]);
        if (prior.rows[0]) {
          if (prior.rows[0].request_digest !== digest) throw new ArtifactError("idempotency_key_conflict");
          await client.query("COMMIT");
          return prior.rows[0].result;
        }
        const locked = await client.query<ArtifactLifecycleRow>(
          `SELECT id, resource_version, disposition, deletion_requested_at, purge_eligible_at
             FROM artifacts.artifacts WHERE id = $1 FOR UPDATE`, [input.artifactId]);
        const current = locked.rows[0];
        if (!current) throw new ArtifactError("artifact_not_available");
        if (Number(current.resource_version) !== input.expectedVersion) throw new ArtifactError("version_conflict");
        if (current.disposition !== "Available") throw new ArtifactError("invalid_artifact_state");
        await client.query(
          `INSERT INTO artifacts.display_records (artifact_id, display_name, tags, notes, classifications, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (artifact_id) DO UPDATE SET display_name = EXCLUDED.display_name, tags = EXCLUDED.tags,
             notes = EXCLUDED.notes, classifications = EXCLUDED.classifications, updated_at = EXCLUDED.updated_at`,
          [input.artifactId, input.display.displayName, input.display.tags, input.display.notes, input.display.classifications, input.updatedAt]);
        const updated = await client.query<ArtifactLifecycleRow>(
          `UPDATE artifacts.artifacts SET resource_version = resource_version + 1 WHERE id = $1
           RETURNING id, resource_version, disposition, deletion_requested_at, purge_eligible_at`, [input.artifactId]);
        const record = { ...artifactDisposition(updated.rows[0]!), display: input.display };
        await client.query(
          `INSERT INTO artifacts.display_command_results
             (client_identity_id, idempotency_key, artifact_id, request_digest, result, created_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
          [input.clientIdentityId, input.idempotencyKey, input.artifactId, digest, JSON.stringify(record), input.updatedAt]);
        await client.query("COMMIT");
        return record;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally { client.release(); }
    },

    async quarantineArtifact(input) {
      await pool.query(
        `INSERT INTO artifacts.quarantined_artifacts
           (artifact_id, sha256, storage_key, reason, repair_path, quarantined_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (artifact_id) DO UPDATE SET
           sha256 = EXCLUDED.sha256,
           storage_key = EXCLUDED.storage_key,
           reason = EXCLUDED.reason,
           repair_path = EXCLUDED.repair_path,
           quarantined_at = EXCLUDED.quarantined_at,
           repaired_at = NULL`,
        [input.artifactId, input.sha256, input.storageKey, input.reason, input.repairPath, input.quarantinedAt],
      );
    },

    async findQuarantinedArtifact(artifactId) {
      const result = await pool.query<{
        artifact_id: string;
        sha256: string;
        storage_key: string;
        reason: "missing_payload_file" | "payload_checksum_mismatch" | "unreadable_payload" | "manifest_payload_corrupted";
        repair_path: string;
        quarantined_at: Date;
        repaired_at: Date | null;
        media_type: string | null;
        size_bytes: string | number | null;
      }>(
        `SELECT q.artifact_id, q.sha256, q.storage_key, q.reason, q.repair_path, q.quarantined_at, q.repaired_at,
                cd.media_type, cd.size_bytes
           FROM artifacts.quarantined_artifacts q
           LEFT JOIN artifacts.artifacts a ON a.id = q.artifact_id
           LEFT JOIN artifacts.content_descriptors cd ON cd.id = a.content_descriptor_id
          WHERE q.artifact_id = $1`,
        [artifactId],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        artifactId: row.artifact_id,
        sha256: row.sha256,
        storageKey: row.storage_key,
        reason: row.reason,
        repairPath: row.repair_path,
        quarantinedAt: row.quarantined_at,
        repairedAt: row.repaired_at,
        ...(row.media_type ? { mediaType: row.media_type } : {}),
        ...(row.size_bytes != null ? { sizeBytes: Number(row.size_bytes) } : {}),
      };
    },

    async listQuarantinedArtifacts(limit = 100) {
      const result = await pool.query<{
        artifact_id: string;
        sha256: string;
        storage_key: string;
        reason: "missing_payload_file" | "payload_checksum_mismatch" | "unreadable_payload" | "manifest_payload_corrupted";
        repair_path: string;
        quarantined_at: Date;
        repaired_at: Date | null;
        media_type: string | null;
        size_bytes: string | number | null;
      }>(
        `SELECT q.artifact_id, q.sha256, q.storage_key, q.reason, q.repair_path, q.quarantined_at, q.repaired_at,
                cd.media_type, cd.size_bytes
           FROM artifacts.quarantined_artifacts q
           LEFT JOIN artifacts.artifacts a ON a.id = q.artifact_id
           LEFT JOIN artifacts.content_descriptors cd ON cd.id = a.content_descriptor_id
          WHERE q.repaired_at IS NULL
          ORDER BY q.quarantined_at DESC
          LIMIT $1`,
        [limit],
      );
      return result.rows.map(row => ({
        artifactId: row.artifact_id,
        sha256: row.sha256,
        storageKey: row.storage_key,
        reason: row.reason,
        repairPath: row.repair_path,
        quarantinedAt: row.quarantined_at,
        repairedAt: row.repaired_at,
        ...(row.media_type ? { mediaType: row.media_type } : {}),
        ...(row.size_bytes != null ? { sizeBytes: Number(row.size_bytes) } : {}),
      }));
    },

    async repairQuarantinedArtifact(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(retentionLock);
        const artifact = await client.query<ArtifactLifecycleRow>(
          "SELECT id, resource_version, disposition, deletion_requested_at, purge_eligible_at FROM artifacts.artifacts WHERE id = $1 FOR UPDATE", [input.artifactId],
        );
        const current = artifact.rows[0];
        if (!current) { await client.query("COMMIT"); return { outcome: "not_found" as const }; }
        if (Number(current.resource_version) !== input.expectedVersion) {
          await client.query("COMMIT"); return { outcome: "version_conflict" as const, current: artifactDisposition(current) };
        }
        if (current.disposition !== "Available") { await client.query("COMMIT"); return { outcome: "invalid_state" as const }; }
        // Coordinate publication with shared-object GC and concurrent Artifact deletion.
        const quarantine = await client.query<{ storage_key: string; sha256: string; size_bytes: string }>(
          `SELECT payload.storage_key, descriptor.sha256, descriptor.size_bytes::text
             FROM artifacts.quarantined_artifacts q
             JOIN artifacts.artifacts artifact ON artifact.id = q.artifact_id
             JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id
             JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
            WHERE q.artifact_id = $1 AND q.repaired_at IS NULL AND payload.deleted_at IS NULL
            FOR UPDATE OF q, payload`, [input.artifactId],
        );
        const repair = quarantine.rows[0];
        if (!repair || repair.sha256 !== input.sha256 || Number(repair.size_bytes) !== input.sizeBytes) {
          await client.query("COMMIT"); return { outcome: "invalid_state" as const };
        }
        await input.writePayload(repair.storage_key);
        await client.query("UPDATE artifacts.quarantined_artifacts SET repaired_at = $2 WHERE artifact_id = $1", [input.artifactId, input.repairedAt]);
        const updated = await client.query<ArtifactLifecycleRow>(
          `UPDATE artifacts.artifacts SET resource_version = resource_version + 1 WHERE id = $1
           RETURNING id, resource_version, disposition, deletion_requested_at, purge_eligible_at`, [input.artifactId],
        );
        await client.query("COMMIT");
        return { outcome: "updated" as const, artifact: artifactDisposition(updated.rows[0]!) };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined); throw error;
      } finally { client.release(); }
    },

    async resolveQuarantinedArtifactRepair(artifactId, repairedAt) {
      const result = await pool.query(
        `UPDATE artifacts.quarantined_artifacts
            SET repaired_at = $2
          WHERE artifact_id = $1 AND repaired_at IS NULL`,
        [artifactId, repairedAt],
      );
      return (result.rowCount ?? 0) > 0;
    },

    async createDownloadGrant(grant) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(retentionLock);
        const artifact = await client.query<{ disposition: string }>(
          `SELECT disposition FROM artifacts.artifacts WHERE id = $1
              AND NOT EXISTS (
                SELECT 1 FROM artifacts.quarantined_artifacts q
                 WHERE q.artifact_id = $1 AND q.repaired_at IS NULL
              )
            FOR SHARE`,
          [grant.artifactId],
        );
        if (artifact.rows[0]?.disposition !== "Available") {
          await client.query("COMMIT");
          return null;
        }
        await client.query(
          `INSERT INTO artifacts.download_grants
             (id, artifact_id, client_identity_id, representation, token_digest,
              maximum_uses, maximum_bytes, expires_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (id) DO NOTHING`,
          [
            grant.id,
            grant.artifactId,
            grant.clientIdentityId,
            grant.representation,
            grant.tokenDigest,
            grant.maximumUses,
            grant.maximumBytes,
            grant.expiresAt,
            grant.createdAt,
          ],
        );
        const result = await client.query<DownloadGrantRow>(
          `SELECT id, artifact_id, client_identity_id, representation, token_digest,
                  maximum_uses, maximum_bytes, expires_at, created_at
             FROM artifacts.download_grants WHERE id = $1`,
          [grant.id],
        );
        const row = result.rows[0];
        if (!row) throw new Error("Download Grant could not be resolved.");
        const resolved = downloadGrant(row);
        if (
          resolved.artifactId !== grant.artifactId
          || resolved.clientIdentityId !== grant.clientIdentityId
          || resolved.tokenDigest !== grant.tokenDigest
        ) throw new Error("Download Grant idempotency conflict.");
        await client.query("COMMIT");
        return resolved;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async consumeDownloadGrant(input) {
      const result = await pool.query<ArtifactRow & { artifact_id: string; representation: "original"; maximum_bytes: string }>(
        `WITH consumed AS (
           UPDATE artifacts.download_grants AS download_grant
              SET uses = download_grant.uses + 1
             FROM artifacts.artifacts artifact,
                  artifacts.content_descriptors descriptor,
                  artifacts.payload_objects payload
            WHERE download_grant.id = $1
              AND download_grant.client_identity_id = $2
              AND download_grant.token_digest = $3
              AND download_grant.expires_at > $4
              AND download_grant.uses < download_grant.maximum_uses
              AND artifact.id = download_grant.artifact_id
              AND artifact.disposition = 'Available'
              AND descriptor.id = artifact.content_descriptor_id
              AND payload.sha256 = descriptor.sha256
              AND NOT EXISTS (
                SELECT 1 FROM artifacts.quarantined_artifacts q
                 WHERE q.artifact_id = download_grant.artifact_id AND q.repaired_at IS NULL
              )
              AND COALESCE($5::bigint, descriptor.size_bytes) <= download_grant.maximum_bytes
              AND ($6::bigint IS NULL OR ($6 >= 0 AND $6 < descriptor.size_bytes))
              AND ($7::bigint IS NULL OR ($7 >= $6 AND $7 < descriptor.size_bytes))
          RETURNING download_grant.artifact_id, download_grant.representation,
                    download_grant.maximum_bytes,
                    payload.storage_key, descriptor.media_type, descriptor.size_bytes
         ) SELECT artifact_id AS id, artifact_id, representation, maximum_bytes,
                  storage_key, media_type, size_bytes FROM consumed`,
        [
          input.id,
          input.clientIdentityId,
          input.tokenDigest,
          input.now,
          input.requestedBytes ?? null,
          input.rangeStart ?? null,
          input.rangeEndInclusive ?? null,
        ],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        artifactId: row.artifact_id,
        representation: row.representation,
        storageKey: row.storage_key,
        mediaType: row.media_type,
        sizeBytes: Number(row.size_bytes),
        maximumBytes: Number(row.maximum_bytes),
      } satisfies ConsumableDownload;
    },

    async requestDeletion(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(retentionLock);
        const replay = await client.query<{ command_result: unknown }>(
          `SELECT command_result
             FROM artifacts.deletion_events
            WHERE client_identity_id = $1 AND stage = 'Requested' AND idempotency_key = $2`,
          [input.clientIdentityId, input.idempotencyKey],
        );
        if (replay.rows[0]) {
          await client.query("COMMIT");
          return {
            outcome: "unchanged" as const,
            artifact: storedArtifactDisposition(replay.rows[0].command_result),
          };
        }
        const locked = await client.query<ArtifactLifecycleRow>(
          `SELECT artifact.id, artifact.resource_version, artifact.disposition, artifact.deletion_requested_at,
                  artifact.purge_eligible_at
             FROM artifacts.artifacts artifact
             JOIN artifacts.content_descriptors descriptor
               ON descriptor.id = artifact.content_descriptor_id
             JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
            WHERE artifact.id = $1
            FOR UPDATE OF artifact, payload`,
          [input.artifactId],
        );
        const current = locked.rows[0];
        const concurrentReplay = await client.query<{ command_result: unknown }>(
          `SELECT command_result
             FROM artifacts.deletion_events
            WHERE client_identity_id = $1 AND stage = 'Requested' AND idempotency_key = $2`,
          [input.clientIdentityId, input.idempotencyKey],
        );
        if (concurrentReplay.rows[0]) {
          await client.query("COMMIT");
          return {
            outcome: "unchanged" as const,
            artifact: storedArtifactDisposition(concurrentReplay.rows[0].command_result),
          };
        }
        if (!current) {
          await client.query("COMMIT");
          return { outcome: "not_found" as const };
        }
        if (Number(current.resource_version) !== input.expectedVersion) {
          await client.query("COMMIT");
          return { outcome: "version_conflict" as const, current: artifactDisposition(current) };
        }
        if (current.disposition === "Deleted") {
          await client.query("COMMIT");
          return { outcome: "invalid_state" as const };
        }
        if (current.disposition === "Deletion Requested") {
          const transferred = await client.query<{resource_version:string}>("UPDATE artifacts.artifacts SET deletion_origin='Owner',resource_version=resource_version+1 WHERE id=$1 AND deletion_origin='Policy' RETURNING resource_version", [input.artifactId]);
          if (transferred.rows[0]) {
            current.resource_version=transferred.rows[0].resource_version;
            await client.query(`INSERT INTO artifacts.retention_events(artifact_id,client_identity_id,policy_revision,transition,reason,created_at)
              VALUES($1,$2,'retention-v1','Cancelled','Superseded by explicit Owner deletion',$3)`,[input.artifactId,input.clientIdentityId,input.requestedAt]);
          }
          await client.query(
            `INSERT INTO artifacts.deletion_events
               (artifact_id, client_identity_id, stage, reason, created_at,
                idempotency_key, command_result)
             VALUES ($1, $2, 'Requested', $3, $4, $5, $6::jsonb)`,
            [input.artifactId, input.clientIdentityId, input.reason, input.requestedAt,
              input.idempotencyKey, JSON.stringify(serializedArtifactDisposition(artifactDisposition(current)))],
          );
          await client.query("COMMIT");
          return { outcome: "unchanged" as const, artifact: artifactDisposition(current) };
        }
        const updated = await client.query<ArtifactLifecycleRow>(
          `UPDATE artifacts.artifacts
              SET disposition = 'Deletion Requested', deletion_origin = 'Owner', deletion_requested_at = $2,
                  purge_eligible_at = $3, resource_version = resource_version + 1
            WHERE id = $1
          RETURNING id, resource_version, disposition, deletion_requested_at, purge_eligible_at`,
          [input.artifactId, input.requestedAt, input.purgeEligibleAt],
        );
        await client.query(
          `INSERT INTO artifacts.deletion_events
             (artifact_id, client_identity_id, stage, reason, created_at,
              idempotency_key, command_result)
           VALUES ($1, $2, 'Requested', $3, $4, $5, $6::jsonb)`,
          [input.artifactId, input.clientIdentityId, input.reason, input.requestedAt,
            input.idempotencyKey, JSON.stringify(serializedArtifactDisposition(artifactDisposition(updated.rows[0]!)))],
        );
        await client.query("COMMIT");
        return { outcome: "updated" as const, artifact: artifactDisposition(updated.rows[0]!) };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async restoreArtifact(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(retentionLock);
        const replay = await client.query<{ command_result: unknown }>(
          `SELECT command_result
             FROM artifacts.deletion_events
            WHERE client_identity_id = $1 AND stage = 'Restored' AND idempotency_key = $2`,
          [input.clientIdentityId, input.idempotencyKey],
        );
        if (replay.rows[0]) {
          await client.query("COMMIT");
          return {
            outcome: "unchanged" as const,
            artifact: storedArtifactDisposition(replay.rows[0].command_result),
          };
        }
        const locked = await client.query<ArtifactLifecycleRow>(
          `SELECT artifact.id, artifact.resource_version, artifact.disposition, artifact.deletion_requested_at,
                  artifact.purge_eligible_at
             FROM artifacts.artifacts artifact
             JOIN artifacts.content_descriptors descriptor
               ON descriptor.id = artifact.content_descriptor_id
             JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
            WHERE artifact.id = $1
            FOR UPDATE OF artifact, payload`,
          [input.artifactId],
        );
        const current = locked.rows[0];
        const concurrentReplay = await client.query<{ command_result: unknown }>(
          `SELECT command_result
             FROM artifacts.deletion_events
            WHERE client_identity_id = $1 AND stage = 'Restored' AND idempotency_key = $2`,
          [input.clientIdentityId, input.idempotencyKey],
        );
        if (concurrentReplay.rows[0]) {
          await client.query("COMMIT");
          return {
            outcome: "unchanged" as const,
            artifact: storedArtifactDisposition(concurrentReplay.rows[0].command_result),
          };
        }
        if (!current) {
          await client.query("COMMIT");
          return { outcome: "not_found" as const };
        }
        if (Number(current.resource_version) !== input.expectedVersion) {
          await client.query("COMMIT");
          return { outcome: "version_conflict" as const, current: artifactDisposition(current) };
        }
        if (current.disposition === "Available") {
          await client.query(
            `INSERT INTO artifacts.deletion_events
               (artifact_id, client_identity_id, stage, reason, created_at,
                idempotency_key, command_result)
             VALUES ($1, $2, 'Restored', $3, $4, $5, $6::jsonb)`,
            [input.artifactId, input.clientIdentityId, input.reason, input.restoredAt,
              input.idempotencyKey, JSON.stringify(serializedArtifactDisposition(artifactDisposition(current)))],
          );
          await client.query("COMMIT");
          return { outcome: "unchanged" as const, artifact: artifactDisposition(current) };
        }
        if (current.disposition === "Deleted") {
          await client.query("COMMIT");
          return { outcome: "invalid_state" as const };
        }
        if (!current.purge_eligible_at || input.restoredAt >= current.purge_eligible_at) {
          await client.query("COMMIT");
          return { outcome: "restore_window_expired" as const };
        }
        const updated = await client.query<ArtifactLifecycleRow>(
          `UPDATE artifacts.artifacts
              SET disposition = 'Available', deletion_origin = NULL, deletion_requested_at = NULL,
                  purge_eligible_at = NULL, resource_version = resource_version + 1
            WHERE id = $1
          RETURNING id, resource_version, disposition, deletion_requested_at, purge_eligible_at`,
          [input.artifactId],
        );
        await client.query(
          `INSERT INTO artifacts.deletion_events
             (artifact_id, client_identity_id, stage, reason, created_at,
              idempotency_key, command_result)
           VALUES ($1, $2, 'Restored', $3, $4, $5, $6::jsonb)`,
          [input.artifactId, input.clientIdentityId, input.reason, input.restoredAt,
            input.idempotencyKey, JSON.stringify(serializedArtifactDisposition(artifactDisposition(updated.rows[0]!)))],
        );
        await client.query("COMMIT");
        return { outcome: "updated" as const, artifact: artifactDisposition(updated.rows[0]!) };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async purgeArtifact(input) {
      const client = await pool.connect();
      let logical: {
        artifact: ArtifactDispositionRecord;
        outcome: "updated" | "unchanged";
        sha256: string;
        storageKey: string;
        payloadPurged: boolean;
        shared: boolean;
      };
      try {
        await client.query("BEGIN");
        await client.query(retentionLock);
        const locked = await client.query<PurgeArtifactRow>(
          `SELECT artifact.id, artifact.resource_version, artifact.disposition, artifact.deletion_requested_at,
                  artifact.purge_eligible_at, descriptor.sha256, payload.storage_key,
                  payload.deleted_at AS payload_deleted_at, artifact.deletion_origin
             FROM artifacts.artifacts artifact
             JOIN artifacts.content_descriptors descriptor
               ON descriptor.id = artifact.content_descriptor_id
             JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
            WHERE artifact.id = $1
            FOR UPDATE OF artifact, payload`,
          [input.artifactId],
        );
        const current = locked.rows[0];
        if (!current) {
          await client.query("COMMIT");
          return { outcome: "not_found" as const };
        }
        if (
          input.expectedVersion !== undefined
          && Number(current.resource_version) !== input.expectedVersion
        ) {
          await client.query("COMMIT");
          return { outcome: "version_conflict" as const, current: artifactDisposition(current) };
        }
        if (current.disposition === "Available") {
          await client.query("COMMIT");
          // A protection writer may cancel a Policy request after discovery.
          if (!input.allowBeforeEligibleAt) return { outcome: "unchanged" as const, artifact: artifactDisposition(current), payloadPurged: false };
          return { outcome: "invalid_state" as const };
        }
        if (
          current.disposition === "Deletion Requested"
          && !input.allowBeforeEligibleAt
          && (!current.purge_eligible_at || input.purgedAt < current.purge_eligible_at)
        ) {
          await client.query("COMMIT");
          return { outcome: "not_yet_eligible" as const };
        }

        if (current.deletion_origin === "Policy" && current.disposition === "Deletion Requested") {
          const protection = await retentionProtection(client,input.artifactId,input.purgedAt);
          if (protection) {
            await cancelPolicyDeletion(client,input.artifactId,protection,input.purgedAt);
            const restored = await client.query<ArtifactLifecycleRow>("SELECT * FROM artifacts.artifacts WHERE id=$1",[input.artifactId]);
            await client.query("COMMIT");
            return { outcome: "unchanged" as const, artifact: artifactDisposition(restored.rows[0]!), payloadPurged: false };
          }
        }
        let resultArtifact = artifactDisposition(current);
        let outcome: "updated" | "unchanged" = "unchanged";
        if (current.disposition === "Deletion Requested") {
          const actorId = input.clientIdentityId ?? (await client.query<{ client_identity_id: string }>(
            `SELECT client_identity_id
               FROM artifacts.deletion_events
              WHERE artifact_id = $1 AND stage = 'Requested'
              ORDER BY created_at DESC, id DESC
              LIMIT 1`,
            [input.artifactId],
          )).rows[0]?.client_identity_id;
          if (!actorId && current.deletion_origin !== "Policy") throw new Error("Artifact deletion requester could not be resolved.");
          const updated = await client.query<ArtifactLifecycleRow>(
            `UPDATE artifacts.artifacts
                SET disposition = 'Deleted', resource_version = resource_version + 1
              WHERE id = $1
            RETURNING id, resource_version, disposition, deletion_requested_at, purge_eligible_at`,
            [input.artifactId],
          );
          if (current.deletion_origin === "Policy") await client.query(`INSERT INTO artifacts.retention_events
            (artifact_id,policy_revision,transition,reason,created_at) VALUES($1,'retention-v1','Purged',$2,$3)`,
            [input.artifactId,input.reason,input.purgedAt]);
          else await client.query(
            `INSERT INTO artifacts.deletion_events
               (artifact_id, client_identity_id, stage, reason, created_at)
             VALUES ($1, $2, 'Purged', $3, $4)`,
            [input.artifactId, actorId, input.reason, input.purgedAt],
          );
          resultArtifact = artifactDisposition(updated.rows[0]!);
          outcome = "updated";
        }

        const shared = await client.query(
          `SELECT 1
             FROM artifacts.artifacts artifact
             JOIN artifacts.content_descriptors descriptor
               ON descriptor.id = artifact.content_descriptor_id
            WHERE descriptor.sha256 = $1 AND artifact.disposition <> 'Deleted'
            LIMIT 1`,
          [current.sha256],
        );
        logical = {
          artifact: resultArtifact,
          outcome,
          sha256: current.sha256,
          storageKey: current.storage_key,
          payloadPurged: current.payload_deleted_at !== null,
          shared: Boolean(shared.rowCount),
        };
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }

      if (!logical.shared && !logical.payloadPurged) {
        const payloadClient = await pool.connect();
        try {
          await payloadClient.query("BEGIN");
          // Take the conflicting table lock before a row lock or file removal.
          // Backup's SHARE lock protects the snapshot until pins commit.
          await payloadClient.query("LOCK TABLE artifacts.payload_objects IN ROW EXCLUSIVE MODE");
          const payload = await payloadClient.query<{ deleted_at: Date | null }>(
            `SELECT deleted_at FROM artifacts.payload_objects WHERE sha256 = $1 FOR UPDATE`,
            [logical.sha256],
          );
          const activeReference = await payloadClient.query(
            `SELECT 1
               FROM artifacts.artifacts artifact
               JOIN artifacts.content_descriptors descriptor
                 ON descriptor.id = artifact.content_descriptor_id
              WHERE descriptor.sha256 = $1 AND artifact.disposition <> 'Deleted'
             UNION ALL SELECT 1 FROM execution.checkpoints WHERE sha256=$1
             LIMIT 1`,
            [logical.sha256],
          );
          const pinRes = await payloadClient.query(
            `SELECT 1 FROM artifacts.backup_payload_pins WHERE sha256 = $1 AND expires_at > now() LIMIT 1`,
            [logical.sha256],
          );
          const isPinned = Boolean(pinRes.rowCount);
          if (!activeReference.rowCount && payload.rows[0]?.deleted_at === null && !isPinned) {
            await input.deletePayload(logical.storageKey);
            await payloadClient.query(
              `UPDATE artifacts.payload_objects SET deleted_at = $2 WHERE sha256 = $1`,
              [logical.sha256, input.purgedAt],
            );
            logical.payloadPurged = true;
          } else if (payload.rows[0]?.deleted_at) {
            logical.payloadPurged = true;
          }
          await payloadClient.query("COMMIT");
        } catch (error) {
          await payloadClient.query("ROLLBACK");
          throw error;
        } finally {
          payloadClient.release();
        }
      }
      return {
        outcome: logical.outcome,
        artifact: logical.artifact,
        payloadPurged: logical.payloadPurged,
      };
    },

    async findDueDeletionIds(now, limit) {
      const result = await pool.query<{ id: string }>(
        `SELECT artifact.id
           FROM artifacts.artifacts artifact
           JOIN artifacts.content_descriptors descriptor
             ON descriptor.id = artifact.content_descriptor_id
           JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
          WHERE ((artifact.disposition = 'Deletion Requested' AND artifact.purge_eligible_at <= $1)
             OR (
               artifact.disposition = 'Deleted'
               AND payload.deleted_at IS NULL
               AND NOT EXISTS (
                 SELECT 1
                   FROM artifacts.artifacts active_artifact
                   JOIN artifacts.content_descriptors active_descriptor
                     ON active_descriptor.id = active_artifact.content_descriptor_id
                  WHERE active_descriptor.sha256 = descriptor.sha256
                    AND active_artifact.disposition <> 'Deleted'
               )
             ))
          ORDER BY artifact.purge_eligible_at NULLS LAST, artifact.id
          LIMIT $2`,
        [now, limit],
      );
      return result.rows.map(({ id }) => id);
    },

    async findBundleMembers(bundleArtifactId) {
      const result = await pool.query<{
        member_artifact_id: string;
        position: number;
        kind: string;
        metadata: Record<string, unknown>;
      }>(
        `SELECT member_artifact_id, position, kind, metadata
           FROM artifacts.artifact_bundles
          WHERE bundle_artifact_id = $1
          ORDER BY position ASC`,
        [bundleArtifactId],
      );
      return result.rows.map((row) => ({
        memberArtifactId: row.member_artifact_id,
        position: row.position,
        kind: row.kind,
        ...(row.metadata ? { metadata: row.metadata } : {}),
      }));
    },

    async createArtifactBundle(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(retentionLock);
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`artifact-bundle:${input.artifactId}`]);
        const existing = await client.query<ArtifactRow & { disposition: string; deleted_at: Date | null; quarantined: boolean }>(
          `SELECT a.id, p.storage_key, d.media_type, d.size_bytes, d.sha256, a.disposition, p.deleted_at,
                  EXISTS (SELECT 1 FROM artifacts.quarantined_artifacts q WHERE q.artifact_id = a.id AND q.repaired_at IS NULL) AS quarantined
             FROM artifacts.artifacts a
             JOIN artifacts.content_descriptors d ON d.id = a.content_descriptor_id
             JOIN artifacts.payload_objects p ON p.sha256 = d.sha256
            WHERE a.id = $1 FOR SHARE OF a, p`, [input.artifactId]);
        if (existing.rows[0]) {
          if (existing.rows[0].disposition !== "Available" || existing.rows[0].deleted_at || existing.rows[0].quarantined) {
            throw new ArtifactError("artifact_not_available");
          }
          const members = await client.query<{ member_artifact_id: string; position: number; kind: string; metadata: unknown }>(
            "SELECT member_artifact_id, position, kind, metadata FROM artifacts.artifact_bundles WHERE bundle_artifact_id = $1 ORDER BY position", [input.artifactId]);
          const expected = [...input.members].sort((a, b) => a.position - b.position);
          if (existing.rows[0].media_type !== input.mediaType || members.rows.length !== expected.length
            || members.rows.some((member, i) => member.member_artifact_id !== expected[i]!.memberArtifactId
              || member.position !== expected[i]!.position || member.kind !== (expected[i]!.kind ?? "Member")
              || !isDeepStrictEqual(member.metadata, expected[i]!.metadata ?? {}))) {
            throw new Error("artifact_bundle_identity_conflict");
          }
          await client.query("COMMIT");
          return availableArtifact(existing.rows[0]);
        }
        await insertStoredArtifact(client, {
          artifactId: input.artifactId,
          contentDescriptorId: input.contentDescriptorId,
          storageKey: input.storageKey,
          mediaType: input.mediaType,
          sizeBytes: input.sizeBytes,
          sha256: input.sha256,
        });
        for (const member of input.members) {
          await client.query(
            `INSERT INTO artifacts.artifact_bundles
               (bundle_artifact_id, member_artifact_id, position, kind, metadata)
             VALUES ($1, $2, $3, $4, $5::jsonb)`,
            [input.artifactId, member.memberArtifactId, member.position, member.kind ?? "Member", JSON.stringify(member.metadata ?? {})],
          );
        }
        await client.query("COMMIT");
        return {
          id: input.artifactId,
          storageKey: input.storageKey,
          mediaType: input.mediaType,
          sizeBytes: input.sizeBytes,
          sha256: input.sha256,
        };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

/** Bind Artifacts' interface to the caller's existing transaction. Never commits or rolls back. */
export function createExecutionArtifactAccess(client: Pick<PoolClient, "query">): ExecutionArtifactAccess {
  return {
    async findInput(artifactId) {
      const result = await client.query<ArtifactRow & {
        bundle_member_count: string; available_bundle_member_count: string;
      }>(
        `SELECT artifact.id, payload.storage_key, descriptor.media_type, descriptor.size_bytes, descriptor.sha256,
                (SELECT count(*) FROM artifacts.artifact_bundles member
                  WHERE member.bundle_artifact_id = artifact.id) AS bundle_member_count,
                (SELECT count(*) FROM artifacts.artifact_bundles member
                   JOIN artifacts.artifacts child ON child.id = member.member_artifact_id
                   JOIN artifacts.content_descriptors cd ON cd.id = child.content_descriptor_id
                   JOIN artifacts.payload_objects cp ON cp.sha256 = cd.sha256
                  WHERE member.bundle_artifact_id = artifact.id AND child.disposition = 'Available'
                    AND cp.deleted_at IS NULL AND NOT EXISTS (
                      SELECT 1 FROM artifacts.quarantined_artifacts q
                       WHERE q.artifact_id = child.id AND q.repaired_at IS NULL)) AS available_bundle_member_count
           FROM artifacts.artifacts artifact
           JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id
           JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
          WHERE artifact.id = $1 AND artifact.disposition = 'Available' AND payload.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM artifacts.quarantined_artifacts q
              WHERE q.artifact_id = artifact.id AND q.repaired_at IS NULL)
          FOR SHARE OF artifact, payload`, [artifactId]);
      const row = result.rows[0];
      return row ? { ...availableArtifact(row), bundleMemberCount: Number(row.bundle_member_count),
        availableBundleMemberCount: Number(row.available_bundle_member_count) } : null;
    },
    async findBundlePayloads(artifactId) {
      const result = await client.query<{ storage_key: string; size_bytes: string; sha256: string }>(
        `SELECT payload.storage_key, descriptor.size_bytes, descriptor.sha256
           FROM artifacts.artifact_bundles bundle
           JOIN artifacts.artifacts artifact ON artifact.id = bundle.member_artifact_id
           JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id
           JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
          WHERE bundle.bundle_artifact_id = $1 AND artifact.disposition = 'Available'
            AND NOT EXISTS (SELECT 1 FROM artifacts.quarantined_artifacts q
              WHERE q.artifact_id = artifact.id AND q.repaired_at IS NULL)
            AND payload.deleted_at IS NULL
          ORDER BY bundle.position FOR SHARE OF artifact, payload`, [artifactId]);
      return result.rows.map(row => ({ storageKey: row.storage_key, sizeBytes: Number(row.size_bytes), sha256: row.sha256 }));
    },
    async findOutputStorageKeys(operationRunId, outputs) {
      if (!outputs || typeof outputs !== "object" || Array.isArray(outputs)) return null;
      const ports = Object.values(outputs);
      if (!ports.every(port => Array.isArray(port) && port.every(id => typeof id === "string"))) return null;
      const ids = ports.flat() as string[];
      if (ids.length === 0) return null;
      const result = await client.query<{ storage_key: string | null }>(
        `SELECT payload.storage_key FROM unnest($2::text[]) AS output(artifact_id)
           LEFT JOIN artifacts.operation_provenance provenance
             ON provenance.operation_run_id = $1 AND provenance.artifact_id::text = output.artifact_id
           LEFT JOIN artifacts.artifacts artifact ON artifact.id = provenance.artifact_id
             AND artifact.disposition = 'Available'
             AND NOT EXISTS (SELECT 1 FROM artifacts.quarantined_artifacts q
               WHERE q.artifact_id = artifact.id AND q.repaired_at IS NULL)
           LEFT JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id
           LEFT JOIN artifacts.payload_objects payload ON payload.sha256 = descriptor.sha256
             AND payload.deleted_at IS NULL`, [operationRunId, ids]);
      if (result.rows.length !== ids.length || result.rows.some(row => row.storage_key === null)) return null;
      const imagePayloads = await client.query<{ storage_key: string | null }>(`SELECT p.storage_key
        FROM artifacts.document_image_references r
        LEFT JOIN artifacts.artifacts a ON a.id=r.image_artifact_id AND a.disposition='Available'
          AND NOT EXISTS (SELECT 1 FROM artifacts.quarantined_artifacts q WHERE q.artifact_id=a.id AND q.repaired_at IS NULL)
        LEFT JOIN artifacts.content_descriptors d ON d.id=a.content_descriptor_id
        LEFT JOIN artifacts.payload_objects p ON p.sha256=d.sha256 AND p.deleted_at IS NULL
        WHERE r.document_artifact_id=ANY($1::uuid[])`, [ids]);
      if (imagePayloads.rows.some(row => row.storage_key === null)) return null;
      return [...result.rows, ...imagePayloads.rows].map(row => row.storage_key!);
    },
    async hasOperationProvenance(operationRunId) {
      const result = await client.query(
        "SELECT 1 FROM artifacts.operation_provenance WHERE operation_run_id = $1 LIMIT 1", [operationRunId]);
      return result.rows.length > 0;
    },
    async adoptOperationOutputs(input) {
      for (const output of input.outputs) {
        await client.query(
          `INSERT INTO artifacts.payload_objects (sha256, storage_key, size_bytes, created_at)
           VALUES ($1, $2, $3, $4) ON CONFLICT (sha256) DO NOTHING`,
          [output.sha256, output.storageKey, output.sizeBytes, input.createdAt]);
        await client.query(
          `INSERT INTO artifacts.content_descriptors (id, media_type, size_bytes, sha256, created_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [output.contentDescriptorId, output.mediaType, output.sizeBytes, output.sha256, input.createdAt]);
        await client.query(
          `INSERT INTO artifacts.artifacts (id, content_descriptor_id, disposition, created_at)
           VALUES ($1, $2, 'Available', $3)`, [output.artifactId, output.contentDescriptorId, input.createdAt]);
        await client.query(
          `INSERT INTO artifacts.operation_provenance
             (artifact_id, operation_run_id, input_artifact_id, output_port, created_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [output.artifactId, input.operationRunId, input.inputArtifactId, output.outputPort, input.createdAt]);
      }
      if (input.documentImages) for (const reference of input.documentImages.references) {
        const descriptor = reference.contentDescriptor;
        const verified = await client.query(`SELECT a.id FROM artifacts.artifacts a
          JOIN artifacts.content_descriptors d ON d.id=a.content_descriptor_id
          JOIN artifacts.payload_objects p ON p.sha256=d.sha256
          WHERE a.id=$1 AND a.disposition='Available' AND d.id=$2 AND d.media_type=$3
            AND d.size_bytes=$4 AND d.sha256=$5 AND p.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM artifacts.quarantined_artifacts q WHERE q.artifact_id=a.id AND q.repaired_at IS NULL)
          FOR SHARE OF a,p`, [reference.artifactId,descriptor.id,descriptor.mediaType,descriptor.sizeBytes,descriptor.sha256]);
        if (!verified.rowCount) throw new Error("invalid_document_image_reference");
        await client.query(`INSERT INTO artifacts.document_image_references(document_artifact_id,element_id,image_artifact_id)
          VALUES ($1,$2,$3)`, [input.documentImages.documentArtifactId,reference.elementId,reference.artifactId]);
      }
    },
  };
}
