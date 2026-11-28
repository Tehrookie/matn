import type { ListWindowResult } from "../shared/list-pagination.js";
import { readListWindow } from "./list-pagination.js";
import { mapListWindow, type ListWindow } from "../shared/list-pagination.js";
import type { Pool } from "pg";

export interface RestoreRecord {
  id: string;
  clientIdentityId: string;
  backupId: string | null;
  sourceBackupDirectory: string;
  status: "Pending" | "InProgress" | "Completed" | "Failed";
  phase:
    | "Pending"
    | "VerifyingBackup"
    | "RestoringDatabase"
    | "RestoringPayloads"
    | "RestoringSecrets"
    | "ReconcilingExecution"
    | "RebuildingProjections"
    | "Completed"
    | "Failed";
  progressPercent: number;
  resourceVersion: number;
  manifestSummary: Record<string, unknown> | null;
  reconciliationSummary: Record<string, unknown> | null;
  rebuildSummary: Record<string, unknown> | null;
  quarantinedArtifactsCount: number;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

export interface RestoreRepository {
  createRestoreRecord(record: {
    id: string;
    clientIdentityId: string;
    backupId?: string | null;
    sourceBackupDirectory: string;
    status: RestoreRecord["status"];
    phase: RestoreRecord["phase"];
    createdAt: Date;
  }): Promise<boolean>;

  updateRestoreRecord(record: {
    id: string;
    status?: RestoreRecord["status"];
    phase?: RestoreRecord["phase"];
    progressPercent?: number;
    manifestSummary?: Record<string, unknown> | null;
    reconciliationSummary?: Record<string, unknown> | null;
    rebuildSummary?: Record<string, unknown> | null;
    quarantinedArtifactsCount?: number;
    errorCode?: string | null;
    errorMessage?: string | null;
    completedAt?: Date | null;
  }): Promise<void>;

  getRestoreRecord(id: string): Promise<RestoreRecord | null>;
  listRestoreRecordsPage?(window: ListWindow): Promise<ListWindowResult<RestoreRecord>>;
  listRestoreRecords(limit?: number): Promise<RestoreRecord[]>;
}

interface RestoreRow {
  id: string;
  client_identity_id: string;
  backup_id: string | null;
  source_backup_directory: string;
  status: RestoreRecord["status"];
  phase: RestoreRecord["phase"];
  progress_percent: number;
  resource_version: number;
  manifest_summary: Record<string, unknown> | null;
  reconciliation_summary: Record<string, unknown> | null;
  rebuild_summary: Record<string, unknown> | null;
  quarantined_artifacts_count: number;
  error_code: string | null;
  error_message: string | null;
  created_at: Date;
  completed_at: Date | null;
}

function mapRestoreRow(row: RestoreRow): RestoreRecord {
  return {
    id: row.id,
    clientIdentityId: row.client_identity_id,
    backupId: row.backup_id,
    sourceBackupDirectory: row.source_backup_directory,
    status: row.status,
    phase: row.phase,
    progressPercent: row.progress_percent,
    resourceVersion: row.resource_version,
    manifestSummary: row.manifest_summary,
    reconciliationSummary: row.reconciliation_summary,
    rebuildSummary: row.rebuild_summary,
    quarantinedArtifactsCount: row.quarantined_artifacts_count,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

export function createPostgresRestoreRepository(pool: Pool): RestoreRepository {
  return {
    async createRestoreRecord(record) {
      const result = await pool.query(
        `INSERT INTO control_plane.restores
           (id, client_identity_id, backup_id, source_backup_directory, status, phase, progress_percent, resource_version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 0, 1, $7)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [record.id, record.clientIdentityId, record.backupId ?? null,
          record.sourceBackupDirectory, record.status, record.phase, record.createdAt],
      );
      return (result.rowCount ?? 0) > 0;
    },

    async updateRestoreRecord(record) {
      const updates: string[] = ["resource_version = resource_version + 1"];
      const values: unknown[] = [record.id];
      let idx = 2;

      if (record.status !== undefined) {
        updates.push(`status = $${idx++}`);
        values.push(record.status);
      }
      if (record.phase !== undefined) {
        updates.push(`phase = $${idx++}`);
        values.push(record.phase);
      }
      if (record.progressPercent !== undefined) {
        updates.push(`progress_percent = $${idx++}`);
        values.push(record.progressPercent);
      }
      if (record.manifestSummary !== undefined) {
        updates.push(`manifest_summary = $${idx++}`);
        values.push(record.manifestSummary ? JSON.stringify(record.manifestSummary) : null);
      }
      if (record.reconciliationSummary !== undefined) {
        updates.push(`reconciliation_summary = $${idx++}`);
        values.push(record.reconciliationSummary ? JSON.stringify(record.reconciliationSummary) : null);
      }
      if (record.rebuildSummary !== undefined) {
        updates.push(`rebuild_summary = $${idx++}`);
        values.push(record.rebuildSummary ? JSON.stringify(record.rebuildSummary) : null);
      }
      if (record.quarantinedArtifactsCount !== undefined) {
        updates.push(`quarantined_artifacts_count = $${idx++}`);
        values.push(record.quarantinedArtifactsCount);
      }
      if (record.errorCode !== undefined) {
        updates.push(`error_code = $${idx++}`);
        values.push(record.errorCode);
      }
      if (record.errorMessage !== undefined) {
        updates.push(`error_message = $${idx++}`);
        values.push(record.errorMessage);
      }
      if (record.completedAt !== undefined) {
        updates.push(`completed_at = $${idx++}`);
        values.push(record.completedAt);
      }

      const result = await pool.query(
        `UPDATE control_plane.restores SET ${updates.join(", ")} WHERE id = $1`, values,
      );
      if (result.rowCount !== 1) throw new Error("restore_record_not_found");
    },

    async getRestoreRecord(id: string): Promise<RestoreRecord | null> {
      const result = await pool.query<RestoreRow>(
        "SELECT * FROM control_plane.restores WHERE id = $1", [id],
      );
      return result.rows[0] ? mapRestoreRow(result.rows[0]) : null;
    },

    async listRestoreRecordsPage(window: ListWindow) {
      return mapListWindow(await readListWindow<RestoreRow>(pool, window, { table: "control_plane.restores" }), mapRestoreRow);
    },

    async listRestoreRecords(limit = 50): Promise<RestoreRecord[]> {
      const result = await pool.query<RestoreRow>(
        "SELECT * FROM control_plane.restores ORDER BY created_at DESC, id DESC LIMIT $1", [limit],
      );
      return result.rows.map(mapRestoreRow);
    },
  };
}
