import { readListWindow } from "./list-pagination.js";
import { mapListWindow, type ListWindow } from "../shared/list-pagination.js";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Pool } from "pg";

import type {
  BackupRecord,
  BackupRepository,
  BackupStatus,
  LivePayloadObject,
  PayloadFileCopier,
} from "../backup/service.js";
import type { EncryptedSecretItem } from "../backup/secrets.js";

const ORDERED_DATABASE_TABLES = [
  "public.schema_migrations",
  "security.client_identities",
  "security.client_credentials",
  "security.authorization_grants",
  "security.authorization_policies",
  "security.owner_sessions",
  "security.secret_references",
  "security.encrypted_secrets",
  "security.easy_mode_grants",
  "control_plane.audit_events",
  "control_plane.command_receipts",
  "control_plane.owner_action_requests",
  "artifacts.payload_objects",
  "artifacts.content_descriptors",
  "artifacts.artifacts",
  "artifacts.ingestion_provenance",
  "artifacts.download_grants",
  "artifacts.deletion_events",
  "artifacts.artifact_bundles",
  "artifacts.document_image_references",
  "artifacts.quarantined_artifacts",
  "ingestion.requests",
  "ingestion.recovery_attempts",
  "ingestion.partial_recovery_reports",
  "providers.capabilities",
  "providers.adapters",
  "providers.providers",
  "providers.provider_revisions",
  "providers.capability_bindings",
  "providers.catalog_snapshots",
  "providers.platform_defaults",
  "providers.profiles",
  "providers.profile_revisions",
  "providers.owner_default_revisions",
  "providers.owner_defaults",
  "providers.provider_operational_availability",
  "providers.current_catalog_snapshots",
  "providers.platform_default_revisions",
  "execution.operation_runs",
  "execution.jobs",
  "execution.selection_decisions",
  "execution.dispatch_intents",
  "execution.job_attempts",
  "execution.checkpoints",
  "execution.raw_evidence",
  "execution.candidate_results",
  "execution.output_manifests",
  "artifacts.operation_provenance",
  "execution.client_events",
  "execution.control_requests",
  "execution.worker_capability_snapshots",
  "execution.result_cache_entries",
  "execution.disclosure_plans",
  "execution.external_submissions",
  "execution.external_audit",
  "workflows.workflow_definitions",
  "workflows.workflow_definition_revisions",
  "workflows.workflow_runs",
  "workflows.workflow_step_instances",
  "workflows.workflow_step_generations",
  "workflows.workflow_output_manifests",
  "collections.collections",
  "collections.collection_revisions",
  "collections.collection_memberships",
  "collections.index_generations",
  "collections.active_index_bindings",
  "collections.retrieval_traces",
  "artifacts.collection_provenance",
  "collections.reconciliation_operations",
  "experiments.experiments",
  "experiments.trials",
  "experiments.result_selections",
  "experiments.promotion_proposals",
  "experiments.promotion_applications",
  "experiments.corpus_case_materializations",
  "experiments.corpus_reports",
  "experiments.case_adjudications",
  "experiments.selection_recommendations",
  "control_plane.backups",
  "control_plane.restores",
];

function sqlIdentifier(value: string): string {
  return `"${value.replace(/"/g, '\"\"')}"`;
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

interface BackupRow {
  id: string;
  client_identity_id: string;
  status: BackupStatus;
  resource_version: number;
  backup_directory: string;
  total_size_bytes: string | null;
  payloads_count: number | null;
  database_schema_version: string | null;
  application_version: string | null;
  verification_status: "Passed" | "Failed" | null;
  verification_details: Record<string, unknown> | null;
  error_code: string | null;
  error_message: string | null;
  created_at: Date;
  completed_at: Date | null;
}

function mapBackupRecordRow(row: BackupRow): BackupRecord {
  return {
    id: row.id,
    clientIdentityId: row.client_identity_id,
    status: row.status,
    resourceVersion: row.resource_version,
    backupDirectory: row.backup_directory,
    totalSizeBytes: row.total_size_bytes ? Number(row.total_size_bytes) : null,
    payloadsCount: row.payloads_count,
    databaseSchemaVersion: row.database_schema_version,
    applicationVersion: row.application_version,
    verificationStatus: row.verification_status,
    verificationDetails: row.verification_details as BackupRecord["verificationDetails"],
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

export function createPostgresBackupRepository(pool: Pool): BackupRepository {
  return {
    async createBackupRecord(record) {
      const result = await pool.query(
        `INSERT INTO control_plane.backups
           (id, client_identity_id, backup_directory, status, resource_version, created_at)
         VALUES ($1, $2, $3, $4, 1, $5)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [record.id, record.clientIdentityId, record.backupDirectory, record.status, record.createdAt],
      );
      return result.rowCount === 1;
    },

    async updateBackupRecord(record) {
      const updates: string[] = ["resource_version = resource_version + 1"];
      const values: unknown[] = [record.id];
      let idx = 2;

      if (record.status !== undefined) {
        updates.push(`status = $${idx++}`);
        values.push(record.status);
      }
      if (record.totalSizeBytes !== undefined) {
        updates.push(`total_size_bytes = $${idx++}`);
        values.push(record.totalSizeBytes);
      }
      if (record.payloadsCount !== undefined) {
        updates.push(`payloads_count = $${idx++}`);
        values.push(record.payloadsCount);
      }
      if (record.databaseSchemaVersion !== undefined) {
        updates.push(`database_schema_version = $${idx++}`);
        values.push(record.databaseSchemaVersion);
      }
      if (record.applicationVersion !== undefined) {
        updates.push(`application_version = $${idx++}`);
        values.push(record.applicationVersion);
      }
      if (record.verificationStatus !== undefined) {
        updates.push(`verification_status = $${idx++}`);
        values.push(record.verificationStatus);
      }
      if (record.verificationDetails !== undefined) {
        updates.push(`verification_details = $${idx++}`);
        values.push(record.verificationDetails ? JSON.stringify(record.verificationDetails) : null);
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

      await pool.query(
        `UPDATE control_plane.backups
            SET ${updates.join(", ")}
          WHERE id = $1`,
        values,
      );
    },

    async getBackupRecord(backupId: string): Promise<BackupRecord | null> {
      const result = await pool.query<BackupRow>(
        `SELECT id, client_identity_id, status, resource_version, backup_directory,
                total_size_bytes, payloads_count, database_schema_version, application_version,
                verification_status, verification_details, error_code, error_message,
                created_at, completed_at
           FROM control_plane.backups
          WHERE id = $1`,
        [backupId],
      );
      const row = result.rows[0];
      if (!row) return null;
      return mapBackupRecordRow(row);
    },

    async listBackupRecordsPage(window: ListWindow) {
      return mapListWindow(await readListWindow<BackupRow>(pool, window, { table: "control_plane.backups" }), mapBackupRecordRow);
    },

    async listBackupRecords(limit = 50): Promise<BackupRecord[]> {
      const result = await pool.query<BackupRow>(
        `SELECT id, client_identity_id, status, resource_version, backup_directory,
                total_size_bytes, payloads_count, database_schema_version, application_version,
                verification_status, verification_details, error_code, error_message,
                created_at, completed_at
           FROM control_plane.backups
          ORDER BY created_at DESC
          LIMIT $1`,
        [limit],
      );
      return result.rows.map(mapBackupRecordRow);
    },

    async takeConsistentSnapshot(input: {
      backupId: string;
      outputDirectory: string;
      pinExpiryMs: number;
    }): Promise<{
      databaseSchemaVersion: string;
      livePayloads: LivePayloadObject[];
      databaseFiles: string[];
      encryptedSecrets: { references: Array<{ name: string; revision: string; purpose: string }>; secrets: EncryptedSecretItem[] };
    }> {
      const client = await pool.connect();
      let databaseSchemaVersion = "initial";
      const livePayloads: LivePayloadObject[] = [];
      const rawTables: Record<string, string> = {};
      let migrationNames: string[] = [];
      let encryptedSecrets: { references: Array<{ name: string; revision: string; purpose: string }>; secrets: EncryptedSecretItem[] } = { references: [], secrets: [] };
      const sqlStatements: string[] = [
        "-- Personal Platform Consistent Database Snapshot",
        `-- Backup ID: ${input.backupId}`,
        `-- Snapshot Time: ${new Date().toISOString()}`,
        "BEGIN;",
        "SET standard_conforming_strings = on;",
      ];

      try {
        await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        // Acquire before the first snapshot read: physical GC takes a conflicting
        // row update lock. Pins become visible atomically when this lock releases.
        await client.query("LOCK TABLE artifacts.payload_objects IN SHARE MODE");

        // 1. Schema migration version
        const migRes = await client.query<{ name: string }>(
          "SELECT name FROM public.schema_migrations ORDER BY name",
        );
        migrationNames = migRes.rows.map((row) => row.name);
        if (migRes.rows.length > 0) {
          databaseSchemaVersion = migRes.rows[migRes.rows.length - 1]!.name;
        }

        // 2. Query live payload objects inside the consistent snapshot
        const payloadsRes = await client.query<{
          sha256: string;
          storage_key: string;
          size_bytes: string;
        }>(
          `SELECT sha256, storage_key, size_bytes
             FROM artifacts.payload_objects
            WHERE deleted_at IS NULL
            ORDER BY sha256`,
        );
        for (const row of payloadsRes.rows) {
          livePayloads.push({
            sha256: row.sha256,
            storageKey: row.storage_key,
            sizeBytes: Number(row.size_bytes),
          });
        }

        const expiresAt = new Date(Date.now() + input.pinExpiryMs);
        await client.query(
          `INSERT INTO artifacts.backup_payload_pins (backup_id, sha256, pinned_at, expires_at)
           SELECT $1, sha256, now(), $2 FROM artifacts.payload_objects WHERE deleted_at IS NULL
           ON CONFLICT (backup_id, sha256) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
          [input.backupId, expiresAt],
        );

        const tableResult = await client.query<{ table_schema: string; table_name: string }>(
          `SELECT table_schema, table_name FROM information_schema.tables
            WHERE table_type = 'BASE TABLE'
              AND table_schema IN ('public', 'security', 'control_plane', 'artifacts', 'ingestion',
                                   'providers', 'execution', 'workflows', 'collections', 'experiments', 'platform')
              AND NOT (table_schema = 'artifacts' AND table_name = 'backup_payload_pins')
            ORDER BY table_schema, table_name`,
        );
        const tables = tableResult.rows.map((row) => `${row.table_schema}.${row.table_name}`);
        tables.sort((left, right) => {
          const leftIndex = ORDERED_DATABASE_TABLES.indexOf(left);
          const rightIndex = ORDERED_DATABASE_TABLES.indexOf(right);
          return (leftIndex < 0 ? Number.MAX_SAFE_INTEGER : leftIndex)
            - (rightIndex < 0 ? Number.MAX_SAFE_INTEGER : rightIndex);
        });
        const foreignKeys = await client.query<{ table_name: string; constraint_name: string; definition: string }>(
          `SELECT conrelid::regclass::text AS table_name, conname AS constraint_name,
                  pg_get_constraintdef(oid) AS definition
             FROM pg_constraint WHERE contype = 'f' AND conrelid = ANY($1::regclass[])
             ORDER BY conrelid, conname`,
          [tables],
        );
        const userTriggers = await client.query<{ table_name: string; trigger_name: string; enabled: string }>(
          `SELECT tgrelid::regclass::text AS table_name, tgname AS trigger_name, tgenabled AS enabled
             FROM pg_trigger WHERE NOT tgisinternal AND tgrelid = ANY($1::regclass[])
             ORDER BY tgrelid, tgname`, [tables]);
        // Snapshot replay restores facts, not new admission/retention transitions.
        // Disable only user triggers in the isolated import transaction; FKs are
        // separately rebuilt and checked below. Preserve each original mode.
        for (const trigger of userTriggers.rows) {
          sqlStatements.push(`ALTER TABLE ${trigger.table_name} DISABLE TRIGGER ${sqlIdentifier(trigger.trigger_name)};`);
        }
        // Data import targets a database initialized with the bundled migrations.
        // Removing/reinstating FKs inside one transaction supports cyclic links;
        // constraints are fully checked again before commit.
        for (const foreignKey of foreignKeys.rows) {
          sqlStatements.push(`ALTER TABLE ${foreignKey.table_name} DROP CONSTRAINT ${sqlIdentifier(foreignKey.constraint_name)};`);
        }
        sqlStatements.push(`TRUNCATE TABLE ${tables.map((table) => table.split(".").map(sqlIdentifier).join(".")).join(", ")} CASCADE;`);
        for (const tableName of tables) {
          const qualifiedName = tableName.split(".").map(sqlIdentifier).join(".");
          const rowsRes = tableName === "control_plane.backups"
            ? await client.query<{ row_json: string }>(`SELECT row_to_json(snapshot_row)::text AS row_json FROM (SELECT * FROM ${qualifiedName} WHERE id != $1) snapshot_row`, [input.backupId])
            : await client.query<{ row_json: string }>(`SELECT row_to_json(snapshot_row)::text AS row_json FROM ${qualifiedName} snapshot_row`);
          // Preserve PostgreSQL JSON text without a JavaScript parse/stringify:
          // timestamps retain microseconds and bigint/numeric values stay exact.
          const rawRows = `[${rowsRes.rows.map(row => row.row_json).join(",")}]`;
          rawTables[tableName] = rawRows;
          if (rowsRes.rows.length > 0) {
            const json = sqlLiteral(rawRows);
            sqlStatements.push(`INSERT INTO ${qualifiedName} OVERRIDING SYSTEM VALUE SELECT * FROM json_populate_recordset(NULL::${qualifiedName}, ${json});`);
          }
        }
        const sequenceColumns = await client.query<{ table_schema: string; table_name: string; column_name: string; sequence_name: string }>(
          `SELECT table_schema, table_name, column_name,
                  pg_get_serial_sequence(format('%I.%I', table_schema, table_name), column_name) AS sequence_name
             FROM information_schema.columns
            WHERE table_schema IN ('public', 'security', 'control_plane', 'artifacts', 'ingestion',
                                   'providers', 'execution', 'workflows', 'collections', 'experiments', 'platform')
              AND (is_identity = 'YES' OR column_default LIKE 'nextval(%')`,
        );
        for (const column of sequenceColumns.rows) {
          const table = `${column.table_schema}.${column.table_name}`;
          if (!tables.includes(table) || !column.sequence_name) continue;
          const qualifiedName = table.split(".").map(sqlIdentifier).join(".");
          const columnName = sqlIdentifier(column.column_name);
          // Sequence values are non-MVCC; restore from the captured rows instead.
          sqlStatements.push(`SELECT setval(${sqlLiteral(column.sequence_name)}, COALESCE(MAX(${columnName}), 1), MAX(${columnName}) IS NOT NULL) FROM ${qualifiedName};`);
        }
        for (const trigger of userTriggers.rows) {
          const mode = trigger.enabled === "D" ? "DISABLE" : trigger.enabled === "A" ? "ENABLE ALWAYS"
            : trigger.enabled === "R" ? "ENABLE REPLICA" : "ENABLE";
          sqlStatements.push(`ALTER TABLE ${trigger.table_name} ${mode} TRIGGER ${sqlIdentifier(trigger.trigger_name)};`);
        }
        for (const foreignKey of foreignKeys.rows) {
          sqlStatements.push(`ALTER TABLE ${foreignKey.table_name} ADD CONSTRAINT ${sqlIdentifier(foreignKey.constraint_name)} ${foreignKey.definition};`);
        }
        const references = JSON.parse(rawTables["security.secret_references"]!) as Array<{ name: string; revision: string; purpose: string }>;
        const envelopes = JSON.parse(rawTables["security.encrypted_secrets"]!) as Array<{ name: string; ciphertext_envelope: string }>;
        const envelopesByName = new Map(envelopes.map((row) => [row.name, row.ciphertext_envelope]));
        if (!envelopesByName.has("azure-di-primary") && process.env.AZURE_DI_KEY_ENVELOPE) {
          envelopesByName.set("azure-di-primary", process.env.AZURE_DI_KEY_ENVELOPE);
        }
        // Migration 0034 reserves this reference even when Azure is unconfigured.
        // Its relational row remains in the dump; encrypted-store metadata lists
        // only configured values. Any other absent value is an incomplete backup.
        const configuredReferences = references.filter((reference) =>
          reference.name !== "azure-di-primary" || envelopesByName.has(reference.name),
        );
        encryptedSecrets = {
          references: configuredReferences,
          secrets: configuredReferences.map((reference) => {
            const envelopeBase64 = envelopesByName.get(reference.name);
            if (!envelopeBase64) throw new Error("backup_secret_envelope_missing");
            return { ...reference, envelopeBase64 };
          }),
        };

        // Export may take longer than the lease; restart it immediately before
        // pins become visible and the table lock permits physical GC again.
        await client.query(
          "UPDATE artifacts.backup_payload_pins SET expires_at = clock_timestamp() + ($2 * interval '1 millisecond') WHERE backup_id = $1",
          [input.backupId, input.pinExpiryMs],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }

      sqlStatements.push("COMMIT;");

      // 5. Write database snapshot files to outputDirectory
      const dbDir = join(input.outputDirectory, "database");
      await mkdir(dbDir, { recursive: true });

      const sqlPath = join(dbDir, "snapshot.sql");
      await writeFile(sqlPath, sqlStatements.join("\n"), "utf8");

      const jsonPath = join(dbDir, "tables.json");
      const tablesJson = `{\n${Object.entries(rawTables).map(([table, rawRows]) =>
        `  ${JSON.stringify(table)}: ${rawRows}`).join(",\n")}\n}`;
      await writeFile(jsonPath, tablesJson, "utf8");

      const databaseFiles = ["database/snapshot.sql", "database/tables.json"];
      const migrationsDir = join(dbDir, "migrations");
      await mkdir(migrationsDir, { recursive: true, mode: 0o700 });
      for (const name of migrationNames) {
        if (!/^[a-zA-Z0-9_]+$/.test(name)) throw new Error("backup_migration_name_invalid");
        const source = await readFile(new URL(`./migrations/${name}.sql`, import.meta.url));
        const destination = `database/migrations/${name}.sql`;
        await writeFile(join(input.outputDirectory, destination), source, { mode: 0o600 });
        databaseFiles.push(destination);
      }
      return { databaseSchemaVersion, livePayloads, databaseFiles, encryptedSecrets };
    },

    async refreshPins(backupId: string, pinExpiryMs: number) {
      await pool.query(
        "UPDATE artifacts.backup_payload_pins SET expires_at = clock_timestamp() + ($2 * interval '1 millisecond') WHERE backup_id = $1",
        [backupId, pinExpiryMs],
      );
    },

    async releasePins(backupId: string) {
      await pool.query(
        "DELETE FROM artifacts.backup_payload_pins WHERE backup_id = $1",
        [backupId],
      );
    },

    async getEncryptedSecrets(): Promise<{
      references: Array<{ name: string; revision: string; purpose: string }>;
      secrets: EncryptedSecretItem[];
    }> {
      const refsRes = await pool.query<{ name: string; revision: string; purpose: string }>(
        "SELECT name, revision, purpose FROM security.secret_references ORDER BY name",
      );
      const references = refsRes.rows;

      const secretsRes = await pool.query<{ name: string; ciphertext_envelope: string }>(
        "SELECT name, ciphertext_envelope FROM security.encrypted_secrets",
      );
      const secretsMap = new Map<string, string>();
      for (const row of secretsRes.rows) {
        secretsMap.set(row.name, row.ciphertext_envelope);
      }

      // Check environment fallback for azure-di-primary
      if (!secretsMap.has("azure-di-primary") && process.env.AZURE_DI_KEY_ENVELOPE) {
        secretsMap.set("azure-di-primary", process.env.AZURE_DI_KEY_ENVELOPE);
      }

      const secrets: EncryptedSecretItem[] = [];
      for (const ref of references) {
        const envelope = secretsMap.get(ref.name);
        if (envelope) {
          secrets.push({
            name: ref.name,
            revision: ref.revision,
            purpose: ref.purpose,
            envelopeBase64: envelope,
          });
        }
      }

      return { references, secrets };
    },
  };
}

export function createFilePayloadCopier(payloadStorageRoot: string): PayloadFileCopier {
  return {
    async copyPayload(storageKey: string, destinationPath: string): Promise<{ sizeBytes: number; sha256: string }> {
      const sourcePath = join(payloadStorageRoot, storageKey);
      await mkdir(dirname(destinationPath), { recursive: true });

      let sizeBytes = 0;
      const hasher = createHash("sha256");

      const hashTransform = new Transform({
        transform(chunk, _encoding, callback) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          sizeBytes += buf.byteLength;
          hasher.update(buf);
          callback(null, chunk);
        },
      });

      await pipeline(createReadStream(sourcePath), hashTransform, createWriteStream(destinationPath));
      return { sizeBytes, sha256: hasher.digest("hex") };
    },
  };
}
