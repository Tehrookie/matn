import type { ListWindow } from "../shared/list-pagination.js";
import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import type { Pool, PoolClient } from "pg";

import {
  computeKeyFingerprint,
  verifyEnvelopeDecryption,
  decryptSecretEnvelope,
  assertNoPlaintextSecrets,
  type EncryptedSecretItem,
} from "./secrets.js";
import type { BackupManifest, ManifestFileEntry, ManifestPayloadEntry } from "./service.js";
import type { RestoreRecord, RestoreRepository } from "../infrastructure/restore.js";
import type { ArtifactRepository } from "../artifacts/service.js";
import type { DispatchMessage } from "../execution/service.js";
import { createPostgresExecutionRepository } from "../infrastructure/execution.js";

export class RestoreError extends Error {
  constructor(
    readonly code:
      | "invalid_recovery_key"
      | "backup_not_found"
      | "restore_not_found"
      | "manifest_verification_failed"
      | "backup_corrupted"
      | "restore_in_progress"
      | "invalid_restore_state"
      | "database_restore_failed"
      | "payload_restore_failed"
      | "reconciliation_failed"
      | "projection_rebuild_failed"
      | "restore_failed",
    message?: string,
    readonly details?: unknown,
  ) {
    super(message ?? code);
    this.name = "RestoreError";
  }
}

function safeRelativePath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

async function inspectFile(
  filePath: string,
  forbidden: string[] = [],
): Promise<{ sizeBytes: number; sha256: string; leaked: boolean }> {
  const hash = createHash("sha256");
  const patterns = forbidden.filter((value) => value.length > 0).map((value) => Buffer.from(value));
  const overlap = Math.max(1_024, ...patterns.map((value) => value.length));
  let tail = Buffer.alloc(0);
  let sizeBytes = 0;
  let leaked = false;
  for await (const chunk of createReadStream(filePath)) {
    const bytes = Buffer.from(chunk);
    sizeBytes += bytes.length;
    hash.update(bytes);
    const window = Buffer.concat([tail, bytes]);
    if (
      patterns.some((pattern) => window.includes(pattern)) ||
      assertNoPlaintextSecrets(window.toString("utf8")).leaked
    ) {
      leaked = true;
    }
    tail = window.subarray(Math.max(0, window.length - overlap));
  }
  return { sizeBytes, sha256: hash.digest("hex"), leaked };
}

export interface RestoreServiceDependencies {
  repository: RestoreRepository;
  artifactRepository: ArtifactRepository;
  pool: Pool;
  payloadStorageRoot: string;
  backupStorageRoot: string;
  clock: () => Date;
  createId: () => string;
  defaultRecoveryKey?: string | undefined;
  applicationVersion?: string | undefined;
  targetPreflight?: (() => Promise<void>) | undefined;
  dispatcher?: { dispatch(message: DispatchMessage): Promise<void> } | undefined;
  retrieval?: {
    rebuildIndex(input: { collectionId: string; expectedRevision?: number }): Promise<unknown>;
    reconcile(input: { collectionId?: string }): Promise<unknown>;
  } | undefined;
  workflows?: { reconcile(limit?: number): Promise<number> } | undefined;
  experiments?: { reconcile(limit?: number): Promise<number> } | undefined;
}

export function createRestoreService(dependencies: RestoreServiceDependencies) {
  const applicationVersion = dependencies.applicationVersion ?? "0.1.0";

  async function verifyBackupForRestore(
    backupDir: string,
    recoveryKeyHex?: string,
    options: { allowQuarantinedPayloads?: boolean } = {},
  ): Promise<{
    manifest: BackupManifest;
    secrets: EncryptedSecretItem[];
  }> {
    const manifestPath = join(backupDir, "manifest.json");

    let manifestRaw: string;
    try {
      manifestRaw = await readFile(manifestPath, "utf8");
    } catch {
      throw new RestoreError("backup_not_found", "Backup manifest is missing or unreadable.");
    }

    let manifest: BackupManifest;
    try {
      manifest = JSON.parse(manifestRaw) as BackupManifest;
      const validFile = (entry: ManifestFileEntry) =>
        entry &&
        safeRelativePath(entry.path) &&
        Number.isSafeInteger(entry.sizeBytes) &&
        entry.sizeBytes >= 0 &&
        /^[a-f0-9]{64}$/.test(entry.sha256);

      if (
        !manifest ||
        manifest.schemaVersion !== "backup-manifest-v1" ||
        !Array.isArray(manifest.files) ||
        !manifest.files.every(validFile) ||
        new Set(manifest.files.map((e) => e.path)).size !== manifest.files.length ||
        !Array.isArray(manifest.payloads) ||
        !manifest.payloads.every(
          (e) =>
            e &&
            safeRelativePath(e.storageKey) &&
            validFile({
              path: `payloads/${e.storageKey}`,
              sizeBytes: e.sizeBytes,
              sha256: e.sha256,
            }),
        ) ||
        new Set(manifest.payloads.map((e) => e.storageKey)).size !== manifest.payloads.length ||
        !manifest.secrets ||
        manifest.secrets.plaintextKeyIncluded !== false ||
        !Array.isArray(manifest.secrets.references) ||
        !Array.isArray(manifest.excludedSubsystems)
      ) {
        throw new Error("Invalid manifest schema");
      }
    } catch {
      throw new RestoreError("manifest_verification_failed", "Backup manifest schema is invalid.");
    }

    if (manifest.status !== "Completed" || !manifest.applicationVersion || !manifest.databaseSchemaVersion) {
      throw new RestoreError("manifest_verification_failed");
    }

    if (manifest.applicationVersion !== applicationVersion) {
      throw new RestoreError("manifest_verification_failed", "Backup application version is not supported by this runtime.");
    }

    const runtimeMigrations = (await readdir(new URL("../infrastructure/migrations/", import.meta.url)))
      .filter((name) => name.endsWith(".sql")).sort();
    const archivedMigrations = manifest.files.filter((entry) => entry.path.startsWith("database/migrations/"))
      .map((entry) => entry.path.slice("database/migrations/".length)).sort();
    if (archivedMigrations.length === 0
      || archivedMigrations.some((name, index) => name !== runtimeMigrations[index])
      || archivedMigrations.at(-1)?.replace(/\.sql$/, "") !== manifest.databaseSchemaVersion) {
      throw new RestoreError("manifest_verification_failed", "Incompatible database schema or migration inventory.");
    }
    for (const name of archivedMigrations) {
      const sql = await readFile(new URL(`../infrastructure/migrations/${name}`, import.meta.url));
      const entry = manifest.files.find((file) => file.path === `database/migrations/${name}`)!;
      if (entry.sha256 !== createHash("sha256").update(sql).digest("hex")) {
        throw new RestoreError("manifest_verification_failed", "Migration does not match the installed runtime.");
      }
    }
    for (const payload of manifest.payloads) {
      const entry = manifest.files.find((file) => file.path === `payloads/${payload.storageKey}`);
      if (!entry || entry.sha256 !== payload.sha256 || entry.sizeBytes !== payload.sizeBytes) {
        throw new RestoreError("manifest_verification_failed", "Payload inventory disagrees with file inventory.");
      }
    }
    if (manifest.files.filter((entry) => entry.path.startsWith("payloads/")).length !== manifest.payloads.length) {
      throw new RestoreError("manifest_verification_failed", "Incomplete payload inventory.");
    }

    const effectiveKey = recoveryKeyHex ?? dependencies.defaultRecoveryKey;
    if (effectiveKey && !/^[a-f0-9]{64}$/i.test(effectiveKey)) {
      throw new RestoreError("invalid_recovery_key", "Recovery key must be 64 hexadecimal characters.");
    }

    const forbiddenPlaintexts = effectiveKey
      ? [effectiveKey, effectiveKey.toLowerCase(), effectiveKey.toUpperCase()]
      : [];

    const entries = new Map(manifest.files.map((e) => [e.path, e]));
    const required = ["database/snapshot.sql", "database/tables.json", "secrets/encrypted-secrets.json"];
    for (const req of required) {
      if (!entries.has(req)) {
        throw new RestoreError("manifest_verification_failed", `Required backup file missing: ${req}`);
      }
    }

    // Closed inventory scan: reject symlinks and unexpected files
    const actualFiles = new Set<string>();
    const expectedDirectories = new Set<string>();
    for (const path of entries.keys()) {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) expectedDirectories.add(parts.slice(0, i).join("/"));
    }

    try {
      const scan = async (directory: string, prefix = "") => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const path = prefix + entry.name;
          if (entry.isSymbolicLink()) throw new Error("symlink_detected");
          if (entry.isDirectory()) {
            if (!expectedDirectories.has(path)) throw new Error("unexpected_directory");
            await scan(join(directory, entry.name), path + "/");
          } else if (entry.isFile()) {
            actualFiles.add(path);
            if (path !== "manifest.json" && !entries.has(path)) throw new Error("unexpected_file");
          } else {
            throw new Error("unsupported_filesystem_entry");
          }
        }
      };
      if (!(await lstat(manifestPath)).isFile()) throw new Error("manifest_not_a_file");
      await scan(backupDir);
    } catch (err) {
      throw new RestoreError(
        "manifest_verification_failed",
        `Backup filesystem inventory invalid: ${(err as Error).message}`,
      );
    }

    // Verify secrets store decryption with recovery key
    let verifiedSecrets: EncryptedSecretItem[] = [];
    try {
      const secretsRaw = await readFile(join(backupDir, "secrets/encrypted-secrets.json"), "utf8");
      const secretsData = JSON.parse(secretsRaw) as {
        algorithm: string;
        keyFingerprint: string | null;
        references?: Array<{ name: string; revision: string; purpose: string }>;
        secrets: EncryptedSecretItem[];
      };
      if (
        secretsData.algorithm !== "aes-256-gcm" ||
        !Array.isArray(secretsData.secrets) ||
        manifest.secrets.algorithm !== secretsData.algorithm ||
        manifest.secrets.secretsCount !== secretsData.secrets.length ||
        manifest.secrets.keyFingerprint !== secretsData.keyFingerprint
      ) {
        throw new Error("invalid_secrets_format");
      }
      if (effectiveKey && secretsData.keyFingerprint !== computeKeyFingerprint(effectiveKey)) {
        throw new RestoreError("invalid_recovery_key", "Recovery key fingerprint mismatch.");
      }
      if (secretsData.secrets.length > 0 && !effectiveKey) {
        throw new RestoreError("invalid_recovery_key", "Recovery key is required to decrypt backup secrets.");
      }
      for (const secret of secretsData.secrets) {
        if (!effectiveKey || !verifyEnvelopeDecryption(effectiveKey, secret.envelopeBase64)) {
          throw new RestoreError("invalid_recovery_key", `Recovery key cannot decrypt secret: ${secret.name}`);
        }
        forbiddenPlaintexts.push(decryptSecretEnvelope(effectiveKey, secret.envelopeBase64));
      }
      verifiedSecrets = secretsData.secrets;
    } catch (err) {
      if (err instanceof RestoreError) throw err;
      throw new RestoreError("manifest_verification_failed", "Secrets store invalid or corrupt.");
    }

    // Verify file checksums, sizes, and leak checks
    for (const [path, entry] of entries) {
      if (!actualFiles.has(path)) {
        if (options.allowQuarantinedPayloads && path.startsWith("payloads/")) {
          continue;
        }
        throw new RestoreError("backup_corrupted", `File listed in manifest is missing on disk: ${path}`);
      }
      let inspected: Awaited<ReturnType<typeof inspectFile>>;
      try {
        inspected = await inspectFile(join(backupDir, path), forbiddenPlaintexts);
      } catch (error) {
        if (options.allowQuarantinedPayloads && path.startsWith("payloads/")) continue;
        throw new RestoreError("backup_corrupted");
      }
      if (inspected.leaked) {
        throw new RestoreError("manifest_verification_failed", "Secret or key leak detected in backup archive.");
      }
      if (inspected.sizeBytes !== entry.sizeBytes || inspected.sha256 !== entry.sha256) {
        if (options.allowQuarantinedPayloads && path.startsWith("payloads/")) {
          continue;
        }
        throw new RestoreError("backup_corrupted", `Checksum or size mismatch for file: ${path}`);
      }
    }

    const manifestCheck = await inspectFile(manifestPath, forbiddenPlaintexts);
    if (manifestCheck.leaked) {
      throw new RestoreError("manifest_verification_failed", "Secret or key leak detected in manifest.");
    }

    return { manifest, secrets: verifiedSecrets };
  }

  return {
    async restore(input: {
      id?: string | undefined;
      clientIdentityId: string;
      backupId?: string | undefined;
      backupDirectory?: string | undefined;
      recoveryKey?: string | undefined;
      targetDatabasePool?: Pool | undefined;
      targetPayloadStorageRoot?: string | undefined;
    }): Promise<RestoreRecord> {
      const restoreId = input.id ?? dependencies.createId();
      if (!safeRelativePath(restoreId) || restoreId.includes("/")) {
        throw new RestoreError("invalid_restore_state", "Invalid restore ID.");
      }

      let sourceBackupDir: string;
      if (input.backupDirectory) {
        sourceBackupDir = resolve(input.backupDirectory);
      } else if (input.backupId) {
        if (!safeRelativePath(input.backupId)) {
          throw new RestoreError("backup_not_found", "Invalid backup ID.");
        }
        sourceBackupDir = resolve(dependencies.backupStorageRoot, input.backupId);
      } else {
        throw new RestoreError("invalid_restore_state", "Either backupId or backupDirectory must be provided.");
      }

      const effectiveRecoveryKey = input.recoveryKey ?? dependencies.defaultRecoveryKey;
      if (effectiveRecoveryKey !== undefined && !/^[a-f0-9]{64}$/i.test(effectiveRecoveryKey)) {
        throw new RestoreError("invalid_recovery_key", "Recovery key must be 64 hexadecimal characters.");
      }

      if ((input.targetDatabasePool && input.targetDatabasePool !== dependencies.pool)
        || (input.targetPayloadStorageRoot && resolve(input.targetPayloadStorageRoot) !== resolve(dependencies.payloadStorageRoot))) {
        throw new RestoreError("invalid_restore_state", "Target must match the scoped restore services.");
      }
      const targetPool = dependencies.pool;
      const targetPayloadRoot = resolve(dependencies.payloadStorageRoot);
      const createdAt = dependencies.clock();

      const claimed = await dependencies.repository.createRestoreRecord({
        id: restoreId,
        clientIdentityId: input.clientIdentityId,
        backupId: input.backupId ?? null,
        sourceBackupDirectory: sourceBackupDir,
        status: "InProgress",
        phase: "VerifyingBackup",
        createdAt,
      });

      if (claimed === false) {
        const existing = await dependencies.repository.getRestoreRecord(restoreId);
        if (existing?.status === "Completed") return existing;
        throw new RestoreError(
          existing?.status === "InProgress" ? "restore_in_progress" : "invalid_restore_state",
        );
      }

      let quarantinedCount = 0;
      let destinationLock: PoolClient | undefined;
      let payloadLockPath: string | undefined;

      try {
        // Phase 1: Verifying Backup
        await dependencies.repository.updateRestoreRecord({
          id: restoreId,
          phase: "VerifyingBackup",
          progressPercent: 10,
        });

        const { manifest, secrets } = await verifyBackupForRestore(
          sourceBackupDir,
          effectiveRecoveryKey,
          { allowQuarantinedPayloads: true },
        );

        const manifestSummary = {
          backupId: manifest.backupId,
          databaseSchemaVersion: manifest.databaseSchemaVersion,
          applicationVersion: manifest.applicationVersion,
          filesCount: manifest.files.length,
          payloadsCount: manifest.payloads.length,
          secretsCount: manifest.secrets.secretsCount,
        };

        if (dependencies.targetPreflight) await dependencies.targetPreflight();

        // Hold a connection-scoped lock for the whole restore, including payloads and projections.
        destinationLock = await targetPool.connect();
        const locked = await destinationLock.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock(hashtext('platform-clean-restore')) AS locked",
        );
        if (!locked.rows[0]?.locked) throw new RestoreError("restore_in_progress");
        const occupied = await destinationLock.query(
          `SELECT 1 FROM information_schema.tables
            WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema') LIMIT 1`,
        );
        if (occupied.rowCount) throw new RestoreError("invalid_restore_state", "Destination database must be empty.");
        await mkdir(targetPayloadRoot, { recursive: true, mode: 0o700 });
        if (!(await lstat(targetPayloadRoot)).isDirectory() || await realpath(targetPayloadRoot) !== targetPayloadRoot || (await readdir(targetPayloadRoot)).length !== 0) {
          throw new RestoreError("invalid_restore_state", "Destination payload directory must be empty and not a symlink.");
        }
        payloadLockPath = join(targetPayloadRoot, ".restore-lock");
        try {
          await mkdir(payloadLockPath);
        } catch {
          payloadLockPath = undefined;
          throw new RestoreError("restore_in_progress");
        }

        // Phase 2: Restoring Database
        await dependencies.repository.updateRestoreRecord({
          id: restoreId,
          phase: "RestoringDatabase",
          progressPercent: 30,
          manifestSummary,
        });

        const client = await targetPool.connect();
        try {
          // Initialize migrations table
          await client.query(
            "CREATE TABLE IF NOT EXISTS public.schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
          );

          // Apply migrations from the backup archive in lexicographical order
          const migrationFiles = manifest.files
            .filter((f) => f.path.startsWith("database/migrations/") && f.path.endsWith(".sql"))
            .sort((a, b) => a.path.localeCompare(b.path));

          for (const mig of migrationFiles) {
            const migName = mig.path.replace(/^database\/migrations\//, "").replace(/\.sql$/, "");
            const alreadyApplied = await client.query(
              "SELECT 1 FROM public.schema_migrations WHERE name = $1",
              [migName],
            );
            if (alreadyApplied.rowCount) continue;
            const sqlContent = await readFile(join(sourceBackupDir, mig.path), "utf8");
            await client.query("BEGIN");
            try {
              await client.query(sqlContent);
              await client.query(
                "INSERT INTO public.schema_migrations (name) VALUES ($1)",
                [migName],
              );
              await client.query("COMMIT");
            } catch (err) {
              await client.query("ROLLBACK");
              throw err;
            }
          }

          // Execute snapshot.sql (which truncates destination tables, inserts typed JSON records,
          // restores sequences with setval, and reinstates foreign keys in a single transaction).
          const snapshotSql = await readFile(join(sourceBackupDir, "database/snapshot.sql"), "utf8");
          await client.query(snapshotSql);

          // PostgreSQL compares the original JSON text itself so bigint and timestamps retain fidelity.
          const tablesJsonContent = await readFile(join(sourceBackupDir, "database/tables.json"), "utf8");
          const expectedTables: unknown = JSON.parse(tablesJsonContent);
          if (!expectedTables || typeof expectedTables !== "object" || Array.isArray(expectedTables)) {
            throw new RestoreError("database_restore_failed");
          }
          for (const [table, rows] of Object.entries(expectedTables)) {
            if (!/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/.test(table) || !Array.isArray(rows)) {
              throw new RestoreError("database_restore_failed");
            }
            const qualified = table.split(".").map((part) => `"${part}"`).join(".");
            const check = await client.query<{ matches: boolean }>(
              `WITH actual AS (SELECT to_jsonb(row_data) AS value FROM ${qualified} row_data),
                    expected AS (SELECT value FROM jsonb_array_elements($1::jsonb -> $2))
               SELECT NOT EXISTS (
                 (SELECT value FROM actual EXCEPT ALL SELECT value FROM expected)
                 UNION ALL
                 (SELECT value FROM expected EXCEPT ALL SELECT value FROM actual)
               ) AS matches`,
              [tablesJsonContent, table],
            );
            if (!check.rows[0]?.matches) throw new RestoreError("database_restore_failed", "Restored table fidelity mismatch.");
          }
          // A previous compatible backup may predate the restore/quarantine tables.
          const installed = (await readdir(new URL("../infrastructure/migrations/", import.meta.url)))
            .filter((name) => name.endsWith(".sql")).sort();
          for (const name of installed) {
            const applied = await client.query("SELECT 1 FROM public.schema_migrations WHERE name = $1", [name.replace(/\.sql$/, "")]);
            if (applied.rowCount) continue;
            await client.query("BEGIN");
            try {
              await client.query(await readFile(new URL(`../infrastructure/migrations/${name}`, import.meta.url), "utf8"));
              await client.query("INSERT INTO public.schema_migrations (name) VALUES ($1)", [name.replace(/\.sql$/, "")]);
              await client.query("COMMIT");
            } catch (error) {
              await client.query("ROLLBACK");
              throw error;
            }
          }
          const payloads = await client.query<{ sha256: string; storage_key: string; size_bytes: string }>(
            "SELECT sha256, storage_key, size_bytes::text FROM artifacts.payload_objects WHERE deleted_at IS NULL",
          );
          if (payloads.rows.length !== manifest.payloads.length || payloads.rows.some((row) =>
            !manifest.payloads.some((payload) => payload.sha256 === row.sha256
              && payload.storageKey === row.storage_key && String(payload.sizeBytes) === row.size_bytes))) {
            throw new RestoreError("manifest_verification_failed", "Database payload inventory does not match the manifest.");
          }
        } finally {
          client.release();
        }

        // Phase 3: Restoring Payloads
        await dependencies.repository.updateRestoreRecord({
          id: restoreId,
          phase: "RestoringPayloads",
          progressPercent: 55,
        });

        await mkdir(targetPayloadRoot, { recursive: true, mode: 0o700 });

        for (const payload of manifest.payloads) {
          if (!safeRelativePath(payload.storageKey)) {
            throw new RestoreError("payload_restore_failed", "Unsafe storage key in manifest.");
          }

          const sourcePath = join(sourceBackupDir, "payloads", payload.storageKey);
          const destPath = resolve(targetPayloadRoot, payload.storageKey);

          // Enforce isolation: destination path must reside strictly inside targetPayloadRoot
          if (!destPath.startsWith(`${resolve(targetPayloadRoot)}${sep}`)) {
            throw new RestoreError("payload_restore_failed", "Payload destination outside target root.");
          }

          await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });

          let defectReason: "missing_payload_file" | "payload_checksum_mismatch" | "unreadable_payload" | null = null;
          try {
            await access(sourcePath, constants.R_OK);
          } catch (accessErr: any) {
            defectReason = accessErr.code === "ENOENT" ? "missing_payload_file" : "unreadable_payload";
          }

          if (!defectReason) {
            try {
              const hash = createHash("sha256");
              let size = 0;
              const hashTransform = new Transform({
                transform(chunk, _encoding, callback) {
                  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                  size += buf.byteLength;
                  hash.update(buf);
                  callback(null, chunk);
                },
              });

              await pipeline(createReadStream(sourcePath), hashTransform, createWriteStream(destPath, { flags: "wx", mode: 0o600 }));
              const calculatedSha = hash.digest("hex");

              if (calculatedSha !== payload.sha256 || size !== payload.sizeBytes) {
                defectReason = "payload_checksum_mismatch";
                await rm(destPath, { force: true });
              }
            } catch {
              defectReason = "unreadable_payload";
              await rm(destPath, { force: true });
            }
          }

          if (defectReason !== null) {
            // Missing or corrupted payload: Quarantine affected artifact(s)!
            // DO NOT change disposition to Deleted (per requirements and CONTEXT.md)!
            const affectedRes = await targetPool.query<{
              artifact_id: string;
              ingestion_request_id: string | null;
            }>(
              `SELECT artifact.id AS artifact_id, prov.ingestion_request_id
                 FROM artifacts.artifacts artifact
                 JOIN artifacts.content_descriptors descriptor ON descriptor.id = artifact.content_descriptor_id
                 LEFT JOIN artifacts.ingestion_provenance prov ON prov.artifact_id = artifact.id
                WHERE descriptor.sha256 = $1`,
              [payload.sha256],
            );

            for (const row of affectedRes.rows) {
              const repairPath = `/artifacts/${row.artifact_id}/repair`;

              if (!dependencies.artifactRepository.quarantineArtifact) throw new RestoreError("payload_restore_failed");
              {
                await dependencies.artifactRepository.quarantineArtifact({
                  artifactId: row.artifact_id,
                  sha256: payload.sha256,
                  storageKey: payload.storageKey,
                  reason: defectReason,
                  repairPath,
                  quarantinedAt: dependencies.clock(),
                });
                quarantinedCount++;
              }
            }
          }
        }

        // Phase 4: Restoring Secrets
        await dependencies.repository.updateRestoreRecord({
          id: restoreId,
          phase: "RestoringSecrets",
          progressPercent: 70,
          quarantinedArtifactsCount: quarantinedCount,
        });

        for (const secret of secrets) {
          const restored = await targetPool.query<{ ciphertext_envelope: string }>(
            "SELECT ciphertext_envelope FROM security.encrypted_secrets WHERE name = $1", [secret.name],
          );
          if (!restored.rows[0]) {
            await targetPool.query(
              "INSERT INTO security.encrypted_secrets (name, ciphertext_envelope, created_at, updated_at) VALUES ($1, $2, $3, $3)",
              [secret.name, secret.envelopeBase64, dependencies.clock()],
            );
          } else if (restored.rows[0].ciphertext_envelope !== secret.envelopeBase64) {
            throw new RestoreError("database_restore_failed", "Restored secret does not match the verified envelope.");
          }
        }

        // Verify active secret usability with recovery key
        if (effectiveRecoveryKey && secrets.length > 0) {
          for (const s of secrets) {
            const plaintext = decryptSecretEnvelope(effectiveRecoveryKey, s.envelopeBase64);
            if (!plaintext || plaintext.length === 0) {
              throw new RestoreError("invalid_recovery_key", `Decrypted secret is empty: ${s.name}`);
            }
          }
        }

        // Phase 5: Reconciling Execution
        await dependencies.repository.updateRestoreRecord({
          id: restoreId,
          phase: "ReconcilingExecution",
          progressPercent: 85,
        });

        let dispatchesCount = 0;
        const reconciliationSummary = { retriedCount: 0, failedCount: 0, cancelledCount: 0, finalizedCount: 0, dispatchesCount: 0 };
        try {
          const now = dependencies.clock();
          // Expire every restored lease, even one whose original deadline is still in the future.
          // The canonical reconciler records transitions/events and clears resource reservations.
          await targetPool.query("UPDATE execution.jobs SET leased_until = $1 WHERE status IN ('Running', 'Leased')", [new Date(now.getTime() - 1)]);
          const executionRepository = createPostgresExecutionRepository(targetPool, {
            payloadExists: async (key) => {
              try { await access(join(targetPayloadRoot, key)); return true; } catch { return false; }
            },
          });
          for (;;) {
            const reconciled = await executionRepository.reconcile({ now, limit: 100 });
            reconciliationSummary.retriedCount += reconciled.retried;
            reconciliationSummary.failedCount += reconciled.failed;
            reconciliationSummary.cancelledCount += reconciled.cancelled;
            reconciliationSummary.finalizedCount += reconciled.finalized;
            if (reconciled.retried + reconciled.failed + reconciled.cancelled + reconciled.finalized === 0) break;
          }
          await targetPool.query("UPDATE execution.jobs SET lease_token = NULL, leased_until = NULL WHERE status <> 'Running'");
          if (dependencies.experiments) await dependencies.experiments.reconcile();
          if (dependencies.workflows) await dependencies.workflows.reconcile();
          // Replay the durable Outbox only after state repair. Workers must remain stopped until readiness.
          const queuedIntents = await targetPool.query<{ message: DispatchMessage }>(
            `SELECT intent.message FROM execution.dispatch_intents intent JOIN execution.jobs job ON job.id = intent.job_id
              WHERE job.status = 'Queued' AND job.deadline_at >= $1 AND job.cancellation_requested_at IS NULL
                AND (job.retry_available_at IS NULL OR job.retry_available_at <= $1)
              ORDER BY intent.created_at`, [now],
          );
          if (queuedIntents.rows.length > 0 && !dependencies.dispatcher) throw new Error("dispatcher_unavailable");
          for (const row of queuedIntents.rows) {
            await dependencies.dispatcher!.dispatch(row.message);
            await executionRepository.markDispatched(row.message.jobId, now);
            dispatchesCount++;
          }
          reconciliationSummary.dispatchesCount = dispatchesCount;
        } catch {
          throw new RestoreError("reconciliation_failed");
        }

        // Phase 6: Rebuilding Projections
        await dependencies.repository.updateRestoreRecord({
          id: restoreId,
          phase: "RebuildingProjections",
          progressPercent: 95,
          reconciliationSummary,
        });

        // Fence historical builders from the previous process so they cannot keep current queries unavailable.
        await targetPool.query("UPDATE collections.index_generations SET status = 'Failed' WHERE status = 'Building'");
        let collectionsRebuiltCount = 0;
        if (dependencies.retrieval) {
          const collectionsRes = await targetPool.query<{ id: string; current_revision: number }>(
            "SELECT id, current_revision FROM collections.collections WHERE current_revision > 0",
          );

          for (const col of collectionsRes.rows) {
            try {
              await dependencies.retrieval.rebuildIndex({
                collectionId: col.id,
                expectedRevision: col.current_revision,
              });
              const reconciled = await dependencies.retrieval.reconcile({ collectionId: col.id });
              if (reconciled && typeof reconciled === "object" && "errorsCount" in reconciled && reconciled.errorsCount !== 0) {
                throw new RestoreError("projection_rebuild_failed");
              }
              collectionsRebuiltCount++;
            } catch {
              throw new RestoreError("projection_rebuild_failed");
            }
          }
        }

        else {
          const collections = await targetPool.query("SELECT 1 FROM collections.collections WHERE current_revision > 0 LIMIT 1");
          if (collections.rowCount) throw new RestoreError("projection_rebuild_failed");
        }

        const rebuildSummary = {
          collectionsRebuilt: collectionsRebuiltCount,
          collectionsRebuiltCount,
        };

        // Phase 7: Completed
        const completedAt = dependencies.clock();
        await dependencies.repository.updateRestoreRecord({
          id: restoreId,
          status: "Completed",
          phase: "Completed",
          progressPercent: 100,
          rebuildSummary,
          quarantinedArtifactsCount: quarantinedCount,
          completedAt,
        });

        const record = await dependencies.repository.getRestoreRecord(restoreId);
        if (!record) throw new RestoreError("restore_failed", "Failed to load completed restore record.");
        return record;
      } catch (error) {
        const safeError =
          error instanceof RestoreError ? error : new RestoreError("restore_failed", (error as Error).message);
        await dependencies.repository
          .updateRestoreRecord({
            id: restoreId,
            status: "Failed",
            phase: "Failed",
            errorCode: safeError.code,
            errorMessage: safeError.code,
            completedAt: dependencies.clock(),
          })
          .catch(() => undefined);
        throw new RestoreError(safeError.code);
      } finally {
        if (payloadLockPath) await rm(payloadLockPath, { recursive: true, force: true });
        if (destinationLock) {
          await destinationLock.query("SELECT pg_advisory_unlock(hashtext('platform-clean-restore'))").catch(() => undefined);
          destinationLock.release();
        }
      }
    },

    async get(restoreId: string): Promise<RestoreRecord | null> {
      return dependencies.repository.getRestoreRecord(restoreId);
    },

    async listPage(window: ListWindow) {
      if (!dependencies.repository.listRestoreRecordsPage) throw new Error("restore_pagination_unavailable");
      return dependencies.repository.listRestoreRecordsPage(window);
    },

    async list(limit = 50): Promise<RestoreRecord[]> {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new RestoreError("invalid_restore_state", "Limit must be an integer between 1 and 100.");
      }
      return dependencies.repository.listRestoreRecords(limit);
    },

    async verify(backupDir: string, recoveryKey?: string | undefined) {
      return verifyBackupForRestore(backupDir, recoveryKey);
    },
  };
}
