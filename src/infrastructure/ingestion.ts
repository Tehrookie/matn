import { readListWindow } from "./list-pagination.js";
import { mapListWindow, type ListWindow } from "../shared/list-pagination.js";
import type { Pool } from "pg";

import type {
  IngestionRepository,
  IngestionRequestRecord,
  PartialRecoveryReportRecord,
  RecoveryAttemptRecord,
} from "../ingestion/service.js";
import {
  ingestionRequestColumns,
  type IngestionRequestRow,
  toIngestionRequestRecord,
} from "./ingestion-record.js";

export function createPostgresIngestionRepository(pool: Pool): IngestionRepository {
  async function findRequest(id: string): Promise<IngestionRequestRecord | null> {
    const result = await pool.query<IngestionRequestRow>(
      `SELECT ${ingestionRequestColumns} FROM ingestion.requests WHERE id = $1`,
      [id],
    );
    return result.rows[0] ? toIngestionRequestRecord(result.rows[0]) : null;
  }

  return {
    async createRequest(record) {
      await pool.query(
        `INSERT INTO ingestion.requests
           (id, client_identity_id, status, original_name, declared_media_type,
            expected_size_bytes, expected_sha256, quarantine_key, source_url_sha256, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (id) DO NOTHING`,
        [
          record.id,
          record.clientIdentityId,
          record.status,
          record.originalName,
          record.declaredMediaType,
          record.expectedSizeBytes ?? null,
          record.expectedSha256 ?? null,
          record.quarantineKey,
          record.sourceUrlSha256 ?? null,
          record.createdAt,
        ],
      );
      const resolved = await findRequest(record.id);
      if (!resolved) throw new Error("Ingestion Request could not be resolved.");
      return resolved;
    },

    findRequest,

    async claimFetch(id) {
      const result = await pool.query<IngestionRequestRow>(
        `UPDATE ingestion.requests
            SET status = 'Fetching', resource_version = resource_version + 1
          WHERE id = $1 AND status = 'AwaitingFetch'
        RETURNING ${ingestionRequestColumns}`,
        [id],
      );
      return result.rows[0] ? toIngestionRequestRecord(result.rows[0]) : null;
    },

    async recordUpload(id, upload) {
      const result = await pool.query<IngestionRequestRow>(
        `UPDATE ingestion.requests
            SET status = 'Uploaded', resource_version = resource_version + 1,
                actual_size_bytes = $2, actual_sha256 = $3,
                detected_media_type = $4, uploaded_at = now()
          WHERE id = $1 AND status = 'AwaitingUpload'
        RETURNING ${ingestionRequestColumns}`,
        [id, upload.sizeBytes, upload.sha256, upload.mediaType],
      );
      if (!result.rows[0]) throw new Error("Ingestion upload state changed.");
      return toIngestionRequestRecord(result.rows[0]);
    },

    async recordFetch(id, inspection) {
      const result = await pool.query<IngestionRequestRow>(
        `UPDATE ingestion.requests
            SET status = 'Uploaded', resource_version = resource_version + 1,
                expected_size_bytes = $2, expected_sha256 = $3,
                actual_size_bytes = $2, actual_sha256 = $3,
                detected_media_type = $4, uploaded_at = now()
          WHERE id = $1 AND status = 'Fetching'
        RETURNING ${ingestionRequestColumns}`,
        [id, inspection.sizeBytes, inspection.sha256, inspection.mediaType],
      );
      if (!result.rows[0]) throw new Error("Ingestion fetch state changed.");
      return toIngestionRequestRecord(result.rows[0]);
    },

    async rejectRequest(id, rejectionCode) {
      const result = await pool.query<IngestionRequestRow>(
        `UPDATE ingestion.requests
            SET status = 'Rejected', resource_version = resource_version + 1,
                rejection_code = $2, finalized_at = now()
          WHERE id = $1 AND status IN ('AwaitingFetch', 'Fetching', 'Uploaded')
        RETURNING ${ingestionRequestColumns}`,
        [id, rejectionCode],
      );
      if (!result.rows[0]) {
        const resolved = await findRequest(id);
        if (resolved?.status === "Rejected") return resolved;
        throw new Error("Ingestion rejection state changed.");
      }
      return toIngestionRequestRecord(result.rows[0]);
    },

    async quarantineRequest(id) {
      const result = await pool.query<IngestionRequestRow>(
        `UPDATE ingestion.requests
            SET status = 'Quarantined', resource_version = resource_version + 1
          WHERE id = $1 AND status IN ('Uploaded', 'Rejected', 'Quarantined')
        RETURNING ${ingestionRequestColumns}`,
        [id],
      );
      if (!result.rows[0]) {
        const resolved = await findRequest(id);
        if (resolved?.status === "Quarantined") return resolved;
        throw new Error("Ingestion quarantine state changed.");
      }
      return toIngestionRequestRecord(result.rows[0]);
    },

    async recordRecoveryAttempt(record) {
      const result = await pool.query<RecoveryAttemptRow>(
        `INSERT INTO ingestion.recovery_attempts
           (id, ingestion_request_id, tool, tool_version, budget, outcome, redacted_evidence,
            recovered_artifact_id, recovered_bundle_id, partial_recovery_report_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          record.id,
          record.ingestionRequestId,
          record.tool,
          record.toolVersion,
          JSON.stringify(record.budget),
          record.outcome,
          JSON.stringify(record.redactedEvidence),
          record.recoveredArtifactId ?? null,
          record.recoveredBundleId ?? null,
          record.partialRecoveryReportId ?? null,
          record.createdAt,
        ],
      );
      return toRecoveryAttemptRecord(result.rows[0]!);
    },

    async findRecoveryAttemptsPage(ingestionRequestId: string, window: ListWindow) {
      return mapListWindow(await readListWindow<RecoveryAttemptRow>(pool, window, { table: "ingestion.recovery_attempts", where: "ingestion_request_id = $1", values: [ingestionRequestId] }), toRecoveryAttemptRecord);
    },

    async findRecoveryAttempts(ingestionRequestId) {
      const result = await pool.query<RecoveryAttemptRow>(
        `SELECT *
           FROM ingestion.recovery_attempts
          WHERE ingestion_request_id = $1
          ORDER BY created_at ASC`,
        [ingestionRequestId],
      );
      return result.rows.map(toRecoveryAttemptRecord);
    },

    async findRecoveryAttempt(attemptId) {
      const result = await pool.query<RecoveryAttemptRow>(
        `SELECT *
           FROM ingestion.recovery_attempts
          WHERE id = $1`,
        [attemptId],
      );
      return result.rows[0] ? toRecoveryAttemptRecord(result.rows[0]) : null;
    },

    async findPartialRecoveryReport(ingestionRequestId) {
      const result = await pool.query<PartialRecoveryReportRow>(
        `SELECT *
           FROM ingestion.partial_recovery_reports
          WHERE ingestion_request_id = $1
          ORDER BY created_at DESC
          LIMIT 1`,
        [ingestionRequestId],
      );
      return result.rows[0] ? toPartialRecoveryReportRecord(result.rows[0]) : null;
    },
  };
}

interface RecoveryAttemptRow {
  id: string;
  ingestion_request_id: string;
  tool: string;
  tool_version: string;
  budget: unknown;
  outcome: string;
  redacted_evidence: unknown;
  recovered_artifact_id: string | null;
  recovered_bundle_id: string | null;
  partial_recovery_report_id: string | null;
  created_at: string | Date;
}

interface PartialRecoveryReportRow {
  id: string;
  recovery_attempt_id: string;
  ingestion_request_id: string;
  recovered_pages: unknown;
  missing_pages: unknown;
  total_pages: number | null;
  created_at: string | Date;
}

function toRecoveryAttemptRecord(row: RecoveryAttemptRow): RecoveryAttemptRecord {
  return {
    id: row.id,
    ingestionRequestId: row.ingestion_request_id,
    tool: row.tool as RecoveryAttemptRecord["tool"],
    toolVersion: row.tool_version,
    budget: typeof row.budget === "string" ? JSON.parse(row.budget) : (row.budget as RecoveryAttemptRecord["budget"]),
    outcome: row.outcome as RecoveryAttemptRecord["outcome"],
    redactedEvidence: typeof row.redacted_evidence === "string" ? JSON.parse(row.redacted_evidence) : (row.redacted_evidence as Record<string, unknown>),
    ...(row.recovered_artifact_id ? { recoveredArtifactId: row.recovered_artifact_id } : {}),
    ...(row.recovered_bundle_id ? { recoveredBundleId: row.recovered_bundle_id } : {}),
    ...(row.partial_recovery_report_id ? { partialRecoveryReportId: row.partial_recovery_report_id } : {}),
    createdAt: new Date(row.created_at),
  };
}

function toPartialRecoveryReportRecord(row: PartialRecoveryReportRow): PartialRecoveryReportRecord {
  return {
    id: row.id,
    recoveryAttemptId: row.recovery_attempt_id,
    ingestionRequestId: row.ingestion_request_id,
    recoveredPages: typeof row.recovered_pages === "string" ? JSON.parse(row.recovered_pages) : (row.recovered_pages as PartialRecoveryReportRecord["recoveredPages"]),
    missingPages: typeof row.missing_pages === "string" ? JSON.parse(row.missing_pages) : (row.missing_pages as PartialRecoveryReportRecord["missingPages"]),
    ...(row.total_pages !== null && row.total_pages !== undefined ? { totalPages: row.total_pages } : {}),
    createdAt: new Date(row.created_at),
  };
}
