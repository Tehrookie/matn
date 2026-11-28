import type { ListWindow, ListWindowResult } from "../shared/list-pagination.js";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import {
  computeKeyFingerprint,
  verifyEnvelopeDecryption,
  decryptSecretEnvelope,
  assertNoPlaintextSecrets,
  type EncryptedSecretItem,
} from "./secrets.js";

export type BackupStatus = "Pending" | "InProgress" | "Completed" | "Failed";
export type BackupVerificationStatus = "Passed" | "Failed";

export interface BackupVerificationChecks {
  databaseSnapshot: boolean;
  payloadFiles: boolean;
  secretsStore: boolean;
  manifestIntegrity: boolean;
  exclusions: boolean;
  noSecretLeaks: boolean;
}

export interface BackupVerificationReport {
  status: BackupVerificationStatus;
  verifiedAt: string;
  checks: BackupVerificationChecks;
  missingFiles: string[];
  corruptedFiles: string[];
  reasons: string[];
}

export interface ManifestFileEntry {
  path: string;
  sizeBytes: number;
  sha256: string;
}

export interface ManifestPayloadEntry {
  sha256: string;
  storageKey: string;
  sizeBytes: number;
}

export interface BackupSecretsMetadata {
  algorithm: string;
  keyFingerprint: string | null;
  secretsCount: number;
  plaintextKeyIncluded: boolean;
  recoveryPolicy: "owner_managed_key";
  references: Array<{ name: string; revision: string; purpose: string }>;
}

export interface BackupManifest {
  backupId: string;
  schemaVersion: "backup-manifest-v1";
  databaseSchemaVersion: string;
  applicationVersion: string;
  createdAt: string;
  completedAt: string;
  status: BackupStatus;
  totalSizeBytes: number;
  excludedSubsystems: string[];
  files: ManifestFileEntry[];
  payloads: ManifestPayloadEntry[];
  secrets: BackupSecretsMetadata;
  verification?: BackupVerificationReport;
}

export interface BackupRecord {
  id: string;
  clientIdentityId: string;
  status: BackupStatus;
  resourceVersion: number;
  backupDirectory: string;
  totalSizeBytes: number | null;
  payloadsCount: number | null;
  databaseSchemaVersion: string | null;
  applicationVersion: string | null;
  verificationStatus: BackupVerificationStatus | null;
  verificationDetails: BackupVerificationReport | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

export interface LivePayloadObject {
  sha256: string;
  storageKey: string;
  sizeBytes: number;
}

export interface BackupRepository {
  createBackupRecord(record: {
    id: string;
    clientIdentityId: string;
    backupDirectory: string;
    status: BackupStatus;
    createdAt: Date;
  }): Promise<boolean | void>;
  updateBackupRecord(record: {
    id: string;
    status: BackupStatus;
    totalSizeBytes?: number | null;
    payloadsCount?: number | null;
    databaseSchemaVersion?: string | null;
    applicationVersion?: string | null;
    verificationStatus?: BackupVerificationStatus | null;
    verificationDetails?: BackupVerificationReport | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    completedAt?: Date | null;
  }): Promise<void>;
  getBackupRecord(backupId: string): Promise<BackupRecord | null>;
  listBackupRecordsPage?(window: ListWindow): Promise<ListWindowResult<BackupRecord>>;
  listBackupRecords(limit?: number): Promise<BackupRecord[]>;
  takeConsistentSnapshot(input: {
    backupId: string;
    outputDirectory: string;
    pinExpiryMs: number;
  }): Promise<{
    databaseSchemaVersion: string;
    livePayloads: LivePayloadObject[];
    databaseFiles: string[];
    encryptedSecrets?: { references: Array<{ name: string; revision: string; purpose: string }>; secrets: EncryptedSecretItem[] };
  }>;
  releasePins(backupId: string): Promise<void>;
  refreshPins?(backupId: string, pinExpiryMs: number): Promise<void>;
  getEncryptedSecrets(): Promise<{
    references: Array<{ name: string; revision: string; purpose: string }>;
    secrets: EncryptedSecretItem[];
  }>;
}

export interface PayloadFileCopier {
  copyPayload(storageKey: string, destinationPath: string): Promise<{ sizeBytes: number; sha256: string }>;
}

export class BackupError extends Error {
  constructor(
    readonly code:
      | "backup_not_found"
      | "backup_in_progress"
      | "backup_failed"
      | "backup_verification_failed"
      | "invalid_recovery_key"
      | "invalid_backup_state",
    message?: string,
    readonly details?: unknown,
  ) {
    super(message ?? code);
    this.name = "BackupError";
  }
}

function safeRelativePath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && !path.includes("\\")
    && !path.includes("\0") && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

async function inspectFile(filePath: string, forbidden: string[] = []): Promise<{ sizeBytes: number; sha256: string; leaked: boolean }> {
  const hash = createHash("sha256");
  const patterns = forbidden.filter(value => value.length > 0).map(value => Buffer.from(value));
  const overlap = Math.max(1_024, ...patterns.map(value => value.length));
  let tail = Buffer.alloc(0);
  let sizeBytes = 0;
  let leaked = false;
  for await (const chunk of createReadStream(filePath)) {
    const bytes = Buffer.from(chunk);
    sizeBytes += bytes.length;
    hash.update(bytes);
    const window = Buffer.concat([tail, bytes]);
    if (patterns.some(pattern => window.includes(pattern)) || assertNoPlaintextSecrets(window.toString("utf8")).leaked) leaked = true;
    tail = window.subarray(Math.max(0, window.length - overlap));
  }
  return { sizeBytes, sha256: hash.digest("hex"), leaked };
}

async function computeFileSha256(filePath: string): Promise<{ sizeBytes: number; sha256: string }> {
  return inspectFile(filePath);
}

export function createBackupService(dependencies: {
  repository: BackupRepository;
  copier: PayloadFileCopier;
  backupStorageRoot: string;
  clock: () => Date;
  createId: (now?: number) => string;
  applicationVersion?: string | undefined;
  defaultRecoveryKey?: string | undefined;
  pinExpiryMs?: number | undefined;
}) {
  const applicationVersion = dependencies.applicationVersion ?? "0.1.0";
  const pinExpiryMs = dependencies.pinExpiryMs ?? 60 * 60 * 1_000;

  async function verifyBackupDirectory(
    backupDir: string,
    recoveryKeyHex?: string,
  ): Promise<BackupVerificationReport> {
    const manifestPath = join(backupDir, "manifest.json");
    const reasons: string[] = [];
    const missingFiles: string[] = [];
    const corruptedFiles: string[] = [];

    const checks: BackupVerificationChecks = {
      databaseSnapshot: false,
      payloadFiles: false,
      secretsStore: false,
      manifestIntegrity: false,
      exclusions: true,
      noSecretLeaks: true,
    };

    let manifestRaw: string;
    try {
      manifestRaw = await readFile(manifestPath, "utf8");
    } catch {
      reasons.push("manifest_missing");
      return {
        status: "Failed",
        verifiedAt: dependencies.clock().toISOString(),
        checks,
        missingFiles: ["manifest.json"],
        corruptedFiles: [],
        reasons,
      };
    }

    let manifest: BackupManifest;
    const effectiveKey = recoveryKeyHex ?? dependencies.defaultRecoveryKey;
    const forbiddenPlaintexts = effectiveKey ? [effectiveKey, effectiveKey.toLowerCase(), effectiveKey.toUpperCase()] : [];
    try {
      manifest = JSON.parse(manifestRaw) as BackupManifest;
      const validFile = (entry: ManifestFileEntry) => entry && safeRelativePath(entry.path)
        && Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes >= 0 && /^[a-f0-9]{64}$/.test(entry.sha256);
      if (!manifest || manifest.schemaVersion !== "backup-manifest-v1"
        || !Array.isArray(manifest.files) || !manifest.files.every(validFile)
        || new Set(manifest.files.map(entry => entry.path)).size !== manifest.files.length
        || !Array.isArray(manifest.payloads) || !manifest.payloads.every(entry => entry && safeRelativePath(entry.storageKey)
          && validFile({ path: `payloads/${entry.storageKey}`, sizeBytes: entry.sizeBytes, sha256: entry.sha256 }))
        || new Set(manifest.payloads.map(entry => entry.storageKey)).size !== manifest.payloads.length
        || !manifest.secrets || manifest.secrets.plaintextKeyIncluded !== false
        || !Array.isArray(manifest.secrets.references) || !Array.isArray(manifest.excludedSubsystems)) throw new Error("invalid manifest");
    } catch {
      return { status: "Failed", verifiedAt: dependencies.clock().toISOString(), checks,
        missingFiles, corruptedFiles: ["manifest.json"], reasons: ["manifest_invalid_json"] };
    }

    const entries = new Map(manifest.files.map(entry => [entry.path, entry]));
    const required = ["database/snapshot.sql", "database/tables.json", "secrets/encrypted-secrets.json"];
    for (const path of entries.keys()) {
      const allowed = required.includes(path) || /^database\/migrations\/[a-zA-Z0-9_]+\.sql$/.test(path) || path.startsWith("payloads/");
      if (!allowed) { checks.exclusions = false; reasons.push("forbidden_file_in_backup"); }
    }
    if (required.some(path => !entries.has(path)) || entries.has("manifest.json")) reasons.push("manifest_required_files_invalid");
    for (const payload of manifest.payloads) {
      const entry = entries.get(`payloads/${payload.storageKey}`);
      if (!entry || entry.sha256 !== payload.sha256 || entry.sizeBytes !== payload.sizeBytes) reasons.push("payload_manifest_mismatch");
    }
    if ([...entries.keys()].some(path => path.startsWith("payloads/")
      && !manifest.payloads.some(payload => path === `payloads/${payload.storageKey}`))) reasons.push("payload_manifest_mismatch");

    // Build a closed inventory first: reject symlinks, unexpected files and even empty transient directories.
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
          if (entry.isSymbolicLink()) throw new Error("symlink");
          if (entry.isDirectory()) {
            if (!expectedDirectories.has(path)) { checks.exclusions = false; reasons.push("unexpected_directory"); }
            await scan(join(directory, entry.name), path + "/");
          } else if (entry.isFile()) {
            actualFiles.add(path);
            if (path !== "manifest.json" && !entries.has(path)) { checks.exclusions = false; reasons.push("unexpected_file"); }
          } else throw new Error("unsupported entry");
        }
      };
      if (!(await lstat(manifestPath)).isFile()) throw new Error("invalid manifest file");
      await scan(backupDir);
    } catch {
      checks.exclusions = false;
      reasons.push("backup_inventory_invalid");
      // Never follow an untrusted inventory while checking file contents.
      return { status: "Failed", verifiedAt: dependencies.clock().toISOString(), checks, missingFiles, corruptedFiles, reasons };
    }

    try {
      const secretsRaw = await readFile(join(backupDir, "secrets/encrypted-secrets.json"), "utf8");
      const secretsData = JSON.parse(secretsRaw) as { algorithm: string; keyFingerprint: string | null;
        references?: BackupSecretsMetadata["references"]; secrets: EncryptedSecretItem[] };
      if (secretsData.algorithm !== "aes-256-gcm" || !Array.isArray(secretsData.secrets)
        || manifest.secrets.algorithm !== secretsData.algorithm || manifest.secrets.secretsCount !== secretsData.secrets.length
        || manifest.secrets.keyFingerprint !== secretsData.keyFingerprint) throw new Error("invalid secrets store");
      if (secretsData.references && JSON.stringify(secretsData.references) !== JSON.stringify(manifest.secrets.references)) throw new Error("secret reference mismatch");
      if (effectiveKey && secretsData.keyFingerprint !== computeKeyFingerprint(effectiveKey)) throw new Error("key mismatch");
      if (secretsData.secrets.length && !effectiveKey) throw new Error("missing recovery key");
      for (const secret of secretsData.secrets) {
        if (!effectiveKey || !verifyEnvelopeDecryption(effectiveKey, secret.envelopeBase64)) throw new Error("invalid envelope");
        forbiddenPlaintexts.push(decryptSecretEnvelope(effectiveKey, secret.envelopeBase64));
        if (!manifest.secrets.references.some(ref => ref.name === secret.name && ref.revision === secret.revision && ref.purpose === secret.purpose)) throw new Error("reference mismatch");
      }
      if (manifest.secrets.references.some(ref => !secretsData.secrets.some(secret => secret.name === ref.name && secret.revision === ref.revision))) throw new Error("missing referenced secret");
      checks.secretsStore = true;
    } catch {
      reasons.push("secrets_store_invalid");
    }

    checks.manifestIntegrity = true;
    for (const [path, entry] of entries) {
      try {
        if (!actualFiles.has(path)) throw new Error("missing file");
        const inspected = await inspectFile(join(backupDir, path), forbiddenPlaintexts);
        if (inspected.sizeBytes !== entry.sizeBytes || inspected.sha256 !== entry.sha256) {
          corruptedFiles.push(path); checks.manifestIntegrity = false;
        }
        if (inspected.leaked) { checks.noSecretLeaks = false; reasons.push("secret_leak_detected"); }
      } catch {
        missingFiles.push(path); checks.manifestIntegrity = false;
      }
    }
    if ((await inspectFile(manifestPath, forbiddenPlaintexts)).leaked) { checks.noSecretLeaks = false; reasons.push("secret_leak_detected"); }
    checks.payloadFiles = manifest.payloads.every(payload => !missingFiles.includes(`payloads/${payload.storageKey}`)
      && !corruptedFiles.includes(`payloads/${payload.storageKey}`));
    try {
      const sql = await readFile(join(backupDir, "database/snapshot.sql"), "utf8");
      const tables = JSON.parse(await readFile(join(backupDir, "database/tables.json"), "utf8")) as Record<string, unknown[]>;
      if (!sql.trim() || !tables || Array.isArray(tables) || typeof tables !== "object"
        || Object.values(tables).some(rows => !Array.isArray(rows))) throw new Error("invalid snapshot");
      const liveRows = tables["artifacts.payload_objects"] as Array<{ sha256: string; storage_key: string; size_bytes: string | number; deleted_at: unknown }> | undefined;
      if (liveRows) {
        const live = liveRows.filter(row => row.deleted_at === null);
        if (live.length !== manifest.payloads.length || live.some(row => !manifest.payloads.some(payload => payload.sha256 === row.sha256
          && payload.storageKey === row.storage_key && payload.sizeBytes === Number(row.size_bytes)))) throw new Error("live payload mismatch");
      }
      checks.databaseSnapshot = true;
    } catch {
      reasons.push("database_snapshot_invalid");
    }

    const overallPassed =
      checks.databaseSnapshot &&
      checks.payloadFiles &&
      checks.secretsStore &&
      checks.manifestIntegrity &&
      checks.exclusions &&
      checks.noSecretLeaks &&
      missingFiles.length === 0 &&
      corruptedFiles.length === 0 &&
      reasons.length === 0;

    return {
      status: overallPassed ? "Passed" : "Failed",
      verifiedAt: dependencies.clock().toISOString(),
      checks,
      missingFiles,
      corruptedFiles,
      reasons,
    };
  }

  return {
    async create(input: {
      id?: string | undefined;
      clientIdentityId: string;
      backupDirectory?: string | undefined;
      recoveryKey?: string | undefined;
    }): Promise<BackupRecord> {
      const backupId = input.id ?? dependencies.createId();
      if (!safeRelativePath(backupId) || backupId.includes("/")) throw new BackupError("invalid_backup_state");
      const outputDir = resolve(dependencies.backupStorageRoot, backupId);
      if (input.backupDirectory !== undefined && resolve(input.backupDirectory) !== outputDir) throw new BackupError("invalid_backup_state");
      const createdAt = dependencies.clock();
      const effectiveKey = input.recoveryKey ?? dependencies.defaultRecoveryKey;

      if (effectiveKey !== undefined && !/^[a-f0-9]{64}$/i.test(effectiveKey)) throw new BackupError("invalid_recovery_key");
      const claimed = await dependencies.repository.createBackupRecord({
        id: backupId,
        clientIdentityId: input.clientIdentityId,
        backupDirectory: outputDir,
        status: "InProgress",
        createdAt,
      });

      if (claimed === false) {
        const existing = await dependencies.repository.getBackupRecord(backupId);
        if (existing?.status === "Completed") return existing;
        throw new BackupError(existing?.status === "InProgress" ? "backup_in_progress" : "invalid_backup_state");
      }
      let directoryCreated = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let refreshInFlight = Promise.resolve();
      let leaseFailed = false;
      try {
        await mkdir(dependencies.backupStorageRoot, { recursive: true, mode: 0o700 });
        await mkdir(outputDir, { mode: 0o700 });
        directoryCreated = true;
        if (dependencies.repository.refreshPins) {
          heartbeat = setInterval(() => {
            refreshInFlight = refreshInFlight.then(() => dependencies.repository.refreshPins!(backupId, pinExpiryMs))
              .catch(() => { leaseFailed = true; });
          }, Math.max(10, Math.floor(pinExpiryMs / 3)));
          heartbeat.unref();
        }
        // 1. Take consistent database snapshot and pin live payloads
        const snapshot = await dependencies.repository.takeConsistentSnapshot({
          backupId,
          outputDirectory: outputDir,
          pinExpiryMs,
        });

        // 2. Copy live payloads to backup directory
        const payloadEntries: ManifestPayloadEntry[] = [];
        const manifestFiles: ManifestFileEntry[] = [];
        const seenStorageKeys = new Set<string>();

        for (const p of snapshot.livePayloads) {
          if (seenStorageKeys.has(p.storageKey)) {
            continue;
          }
          seenStorageKeys.add(p.storageKey);

          if (!safeRelativePath(p.storageKey)) throw new BackupError("invalid_backup_state");
          if (leaseFailed) throw new BackupError("backup_failed");
          const destPath = join(outputDir, "payloads", p.storageKey);
          await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });

          const copied = await dependencies.copier.copyPayload(p.storageKey, destPath);
          if (copied.sha256 !== p.sha256 || copied.sizeBytes !== p.sizeBytes) {
            throw new BackupError(
              "backup_verification_failed",
              `Payload copy sha256 mismatch for ${p.storageKey}: expected ${p.sha256}, got ${copied.sha256}`,
            );
          }
          payloadEntries.push({
            sha256: p.sha256,
            storageKey: p.storageKey,
            sizeBytes: copied.sizeBytes,
          });
          manifestFiles.push({
            path: `payloads/${p.storageKey}`.replace(/\\/g, "/"),
            sizeBytes: copied.sizeBytes,
            sha256: copied.sha256,
          });
        }

        // Add database files to manifest
        for (const dbRelPath of snapshot.databaseFiles) {
          const fullPath = join(outputDir, dbRelPath);
          const { sizeBytes, sha256 } = await computeFileSha256(fullPath);
          manifestFiles.push({
            path: dbRelPath.replace(/\\/g, "/"),
            sizeBytes,
            sha256,
          });
        }

        // 3. Encrypted secrets store
        const secretsData = snapshot.encryptedSecrets ?? await dependencies.repository.getEncryptedSecrets();
        const keyFingerprint = effectiveKey ? computeKeyFingerprint(effectiveKey) : null;

        // If secrets exist and recovery key is available, verify decryption
        if (effectiveKey && secretsData.secrets.length > 0) {
          for (const s of secretsData.secrets) {
            if (!verifyEnvelopeDecryption(effectiveKey, s.envelopeBase64)) {
              throw new BackupError("invalid_recovery_key", `Recovery key cannot decrypt secret ${s.name}`);
            }
          }
        }

        const secretsStorePayload = {
          schemaVersion: "secrets-v1",
          algorithm: "aes-256-gcm",
          keyFingerprint,
          secretsCount: secretsData.secrets.length,
          plaintextKeyIncluded: false,
          recoveryPolicy: "owner_managed_key" as const,
          references: secretsData.references,
          secrets: secretsData.secrets,
        };

        const secretsFileRel = "secrets/encrypted-secrets.json";
        const secretsFileFull = join(outputDir, secretsFileRel);
        await mkdir(dirname(secretsFileFull), { recursive: true });
        await writeFile(secretsFileFull, JSON.stringify(secretsStorePayload, null, 2), "utf8");

        const secretsStat = await computeFileSha256(secretsFileFull);
        manifestFiles.push({
          path: secretsFileRel,
          sizeBytes: secretsStat.sizeBytes,
          sha256: secretsStat.sha256,
        });

        // 4. Calculate total size
        const totalSizeBytes = manifestFiles.reduce((acc, f) => acc + f.sizeBytes, 0);

        // 5. Generate and write manifest
        const completedAt = dependencies.clock();
        const manifest: BackupManifest = {
          backupId,
          schemaVersion: "backup-manifest-v1",
          databaseSchemaVersion: snapshot.databaseSchemaVersion,
          applicationVersion,
          createdAt: createdAt.toISOString(),
          completedAt: completedAt.toISOString(),
          status: "InProgress",
          totalSizeBytes,
          excludedSubsystems: ["redis", "celery", "qdrant", "staging", "quarantine", "workers"],
          files: manifestFiles,
          payloads: payloadEntries,
          secrets: {
            algorithm: "aes-256-gcm",
            keyFingerprint,
            secretsCount: secretsData.secrets.length,
            plaintextKeyIncluded: false,
            recoveryPolicy: "owner_managed_key",
            references: secretsData.references,
          },
        };

        const manifestPath = join(outputDir, "manifest.json");
        await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

        // 6. Post-creation physical verification
        const verification = await verifyBackupDirectory(outputDir, effectiveKey);

        // Write verification report into manifest
        manifest.verification = verification;
        manifest.status = verification.status === "Passed" ? "Completed" : "Failed";
        if (leaseFailed) throw new BackupError("backup_failed");
        await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

        if (verification.status !== "Passed") {
          await dependencies.repository.updateBackupRecord({
            id: backupId,
            status: "Failed",
            totalSizeBytes,
            payloadsCount: payloadEntries.length,
            databaseSchemaVersion: snapshot.databaseSchemaVersion,
            applicationVersion,
            verificationStatus: "Failed",
            verificationDetails: verification,
            errorCode: "backup_verification_failed",
            errorMessage: verification.reasons.join(", "),
            completedAt,
          });
          throw new BackupError(
            "backup_verification_failed",
            `Backup verification failed: ${verification.reasons.join(", ")}`,
            verification,
          );
        }

        // All checks passed! Update record to Completed
        await dependencies.repository.updateBackupRecord({
          id: backupId,
          status: "Completed",
          totalSizeBytes,
          payloadsCount: payloadEntries.length,
          databaseSchemaVersion: snapshot.databaseSchemaVersion,
          applicationVersion,
          verificationStatus: "Passed",
          verificationDetails: verification,
          completedAt,
        });

        const record = await dependencies.repository.getBackupRecord(backupId);
        if (!record) throw new BackupError("backup_not_found");
        return record;
      } catch (error) {
        // Ensure failed state recorded if not already
        const safeError = new BackupError(error instanceof BackupError ? error.code : "backup_failed");
        const redactedMessage = safeError.code;
        if (directoryCreated) await rm(outputDir, { recursive: true, force: true }).catch(() => undefined);
        await dependencies.repository.updateBackupRecord({
          id: backupId,
          status: "Failed",
          errorCode: safeError.code,
          errorMessage: redactedMessage,
          completedAt: dependencies.clock(),
        }).catch(() => undefined);
        throw safeError;
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        await refreshInFlight;
        // ALWAYS release pins upon backup completion or failure
        await dependencies.repository.releasePins(backupId).catch(() => undefined);
      }
    },

    async get(backupId: string): Promise<BackupRecord | null> {
      return dependencies.repository.getBackupRecord(backupId);
    },

    async listPage(window: ListWindow) {
      if (!dependencies.repository.listBackupRecordsPage) throw new Error("backup_pagination_unavailable");
      return dependencies.repository.listBackupRecordsPage(window);
    },

    async list(limit = 50): Promise<BackupRecord[]> {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new BackupError("invalid_backup_state");
      return dependencies.repository.listBackupRecords(limit);
    },

    async verify(backupDir: string, recoveryKey?: string | undefined): Promise<BackupVerificationReport> {
      return verifyBackupDirectory(backupDir, recoveryKey);
    },
  };
}
