import assert from "node:assert/strict";
import { createHash, randomBytes, createCipheriv } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createBackupService,
  BackupError,
  type BackupManifest,
  type BackupRepository,
  type PayloadFileCopier,
  type BackupRecord,
  type BackupStatus,
  type LivePayloadObject,
} from "../src/backup/service.js";
import {
  computeKeyFingerprint,
  verifyEnvelopeDecryption,
  assertNoPlaintextSecrets,
} from "../src/backup/secrets.js";
import { createPostgresArtifactRepository } from "../src/infrastructure/artifacts.js";
import { createPlatformInterface } from "../src/control-plane/platform-interface.js";
import { AccessDeniedError, type PlatformAccess } from "../src/security/access.js";
import { unavailableDomainServices } from "./support/domain-services.js";

function fakePayloadData(content: string) {
  const bytes = Buffer.from(content, "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256, sizeBytes: bytes.byteLength };
}

test("computeKeyFingerprint generates deterministic SHA-256 fingerprint", () => {
  const keyHex = randomBytes(32).toString("hex");
  const fp1 = computeKeyFingerprint(keyHex);
  const fp2 = computeKeyFingerprint(keyHex);
  assert.equal(fp1, fp2);
  assert.equal(fp1, createHash("sha256").update(keyHex.toLowerCase(), "utf8").digest("hex"));
});

test("verifyEnvelopeDecryption succeeds with correct recovery key and fails with wrong key", () => {
  const keyHex = randomBytes(32).toString("hex");
  const wrongKeyHex = randomBytes(32).toString("hex");

  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(keyHex, "hex"), iv);
  const plaintext = "test-secret-value-12345";
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  // Format: [iv(12) + tag(16) + ciphertext]
  const envelope = Buffer.concat([iv, tag, ciphertext]);
  const envelopeBase64 = envelope.toString("base64");

  // Correct key succeeds
  const verified = verifyEnvelopeDecryption(keyHex, envelopeBase64);
  assert.equal(verified, true);

  // Wrong key fails
  const wrongResult = verifyEnvelopeDecryption(wrongKeyHex, envelopeBase64);
  assert.equal(wrongResult, false);

  // Tampered envelope fails
  const tamperedEnvelope = Buffer.from(envelope);
  tamperedEnvelope[15] = (tamperedEnvelope[15] ?? 0) ^ 0xff; // Corrupt auth tag byte
  const tamperedResult = verifyEnvelopeDecryption(keyHex, tamperedEnvelope.toString("base64"));
  assert.equal(tamperedResult, false);
});

test("assertNoPlaintextSecrets detects exposed recovery key or plaintext subscription key", () => {
  const keyHex = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

  // Clean content passes
  const clean = assertNoPlaintextSecrets("clean content without secrets", [keyHex]);
  assert.equal(clean.leaked, false);

  // Leaked recovery key is detected
  const leakedKey = assertNoPlaintextSecrets(`manifest with key ${keyHex}`, [keyHex]);
  assert.equal(leakedKey.leaked, true);

  // Leaked azure subscription key pattern is detected
  const leakedPattern = assertNoPlaintextSecrets(`Ocp-Apim-Subscription-Key: 1234567890abcdef1234567890abcdef`);
  assert.equal(leakedPattern.leaked, true);
});

test("BackupService.verify validates intact backup and rejects missing, corrupted, or excluded files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "backup-verify-check-"));
  try {
    const p1 = fakePayloadData("payload content 1");
    const p2 = fakePayloadData("payload content 2");

    const payloadDir = join(dir, "payloads");
    const dbDir = join(dir, "database");
    const secDir = join(dir, "secrets");
    await mkdir(payloadDir, { recursive: true });
    await mkdir(dbDir, { recursive: true });
    await mkdir(secDir, { recursive: true });

    const p1Path = join(payloadDir, `${p1.sha256}.bin`);
    const p2Path = join(payloadDir, `${p2.sha256}.bin`);
    await writeFile(p1Path, p1.bytes);
    await writeFile(p2Path, p2.bytes);

    const snapshotContent = "-- SQL DUMP\nCREATE TABLE test (id text);";
    const tablesContent = JSON.stringify({ "test": [{ id: "1" }] });
    await writeFile(join(dbDir, "snapshot.sql"), snapshotContent);
    await writeFile(join(dbDir, "tables.json"), tablesContent);

    const secretsContent = JSON.stringify({
      schemaVersion: "encrypted-secrets-v1",
      algorithm: "aes-256-gcm",
      keyFingerprint: null,
      secrets: [],
    });
    await writeFile(join(secDir, "encrypted-secrets.json"), secretsContent);

    const files = [
      { path: "database/snapshot.sql", sizeBytes: Buffer.byteLength(snapshotContent), sha256: createHash("sha256").update(snapshotContent).digest("hex") },
      { path: "database/tables.json", sizeBytes: Buffer.byteLength(tablesContent), sha256: createHash("sha256").update(tablesContent).digest("hex") },
      { path: "secrets/encrypted-secrets.json", sizeBytes: Buffer.byteLength(secretsContent), sha256: createHash("sha256").update(secretsContent).digest("hex") },
      { path: `payloads/${p1.sha256}.bin`, sizeBytes: p1.sizeBytes, sha256: p1.sha256 },
      { path: `payloads/${p2.sha256}.bin`, sizeBytes: p2.sizeBytes, sha256: p2.sha256 },
    ];

    const manifest: BackupManifest = {
      backupId: "backup-test-1",
      schemaVersion: "backup-manifest-v1",
      databaseSchemaVersion: "0043_verified_backup",
      applicationVersion: "0.1.0",
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      status: "Completed",
      totalSizeBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0),
      excludedSubsystems: ["redis", "celery", "qdrant", "staging", "workers"],
      files,
      payloads: [
        { sha256: p1.sha256, storageKey: `${p1.sha256}.bin`, sizeBytes: p1.sizeBytes },
        { sha256: p2.sha256, storageKey: `${p2.sha256}.bin`, sizeBytes: p2.sizeBytes },
      ],
      secrets: {
        algorithm: "aes-256-gcm",
        keyFingerprint: null,
        secretsCount: 0,
        plaintextKeyIncluded: false,
        recoveryPolicy: "owner_managed_key",
        references: [],
      },
    };

    await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));

    const dummyRepo: BackupRepository = {
      async createBackupRecord() {},
      async updateBackupRecord() {},
      async getBackupRecord() { return null; },
      async listBackupRecords() { return []; },
      async takeConsistentSnapshot() { return { databaseSchemaVersion: "0043_verified_backup", livePayloads: [], databaseFiles: [] }; },
      async releasePins() {},
      async getEncryptedSecrets() { return { references: [], secrets: [] }; },
    };
    const dummyCopier: PayloadFileCopier = {
      async copyPayload() { return { sizeBytes: 0, sha256: "" }; },
    };

    const service = createBackupService({
      repository: dummyRepo,
      copier: dummyCopier,
      backupStorageRoot: dir,
      clock: () => new Date(),
      createId: () => "id",
    });

    // 1. Valid backup directory verifies successfully
    const report1 = await service.verify(dir);
    assert.equal(report1.status, "Passed");
    assert.equal(report1.checks.manifestIntegrity, true);
    assert.equal(report1.checks.databaseSnapshot, true);
    assert.equal(report1.checks.payloadFiles, true);
    assert.equal(report1.checks.secretsStore, true);
    assert.equal(report1.checks.exclusions, true);

    // 2. Corrupted payload file (tampered bytes) fails verification
    await writeFile(p1Path, Buffer.from("tampered bytes!"));
    const report2 = await service.verify(dir);
    assert.equal(report2.status, "Failed");
    assert.ok(report2.corruptedFiles.length > 0);
    // Restore p1
    await writeFile(p1Path, p1.bytes);

    // 3. Missing relational snapshot file fails verification
    await rm(join(dbDir, "snapshot.sql"));
    const report3 = await service.verify(dir);
    assert.equal(report3.status, "Failed");
    assert.ok(report3.missingFiles.includes("database/snapshot.sql"));
    // Restore snapshot.sql
    await writeFile(join(dbDir, "snapshot.sql"), snapshotContent);

    // 4. Excluded directory present (e.g. redis or quarantine) fails verification
    const redisDir = join(dir, "redis");
    await mkdir(redisDir);
    await writeFile(join(redisDir, "dump.rdb"), "redis data");
    const report4 = await service.verify(dir);
    assert.equal(report4.status, "Failed");
    assert.equal(report4.checks.exclusions, false);
    await rm(redisDir, { recursive: true, force: true });

    // A closed inventory rejects unexpected files and empty transient directories.
    await writeFile(join(dir, "unlisted.txt"), "not in manifest");
    assert.equal((await service.verify(dir)).status, "Failed");
    await rm(join(dir, "unlisted.txt"));
    await mkdir(join(dir, "staging"));
    assert.equal((await service.verify(dir)).status, "Failed");
    await rm(join(dir, "staging"), { recursive: true });

    // Malformed manifest structure and traversal paths fail safely rather than throwing.
    await writeFile(join(dir, "manifest.json"), JSON.stringify({ schemaVersion: "backup-manifest-v1" }));
    assert.equal((await service.verify(dir)).status, "Failed");
    await writeFile(join(dir, "manifest.json"), JSON.stringify({ ...manifest, files: [{ ...files[0], path: "../escape.sql" }] }));
    assert.equal((await service.verify(dir)).status, "Failed");
    await writeFile(join(dir, "manifest.json"), JSON.stringify({ ...manifest, files: files.filter(file => file.path !== "database/tables.json") }));
    assert.equal((await service.verify(dir)).status, "Failed");
    await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));

    // A checksum-valid database leak must still fail secret inspection.
    const recoveryKey = "01".repeat(32);
    const leakedDatabase = JSON.stringify({ test: [{ note: recoveryKey }] });
    const fingerprint = computeKeyFingerprint(recoveryKey);
    const keyedSecrets = JSON.stringify({ schemaVersion: "secrets-v1", algorithm: "aes-256-gcm", keyFingerprint: fingerprint, secrets: [] });
    await writeFile(join(dbDir, "tables.json"), leakedDatabase);
    await writeFile(join(secDir, "encrypted-secrets.json"), keyedSecrets);
    const leakedManifest = { ...manifest, secrets: { ...manifest.secrets, keyFingerprint: fingerprint }, files: files.map(file => {
      const content = file.path === "database/tables.json" ? leakedDatabase : file.path === "secrets/encrypted-secrets.json" ? keyedSecrets : null;
      return content === null ? file : { ...file, sizeBytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex") };
    }) };
    await writeFile(join(dir, "manifest.json"), JSON.stringify(leakedManifest));
    const leakedReport = await service.verify(dir, recoveryKey);
    assert.equal(leakedReport.checks.manifestIntegrity, true);
    assert.equal(leakedReport.checks.noSecretLeaks, false);
    assert.equal(leakedReport.status, "Failed");
    await writeFile(join(dbDir, "tables.json"), tablesContent);
    await writeFile(join(secDir, "encrypted-secrets.json"), secretsContent);
    await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));

    // Symlinks cannot redirect verification outside the backup.
    await rm(p1Path);
    await symlink(p2Path, p1Path);
    assert.equal((await service.verify(dir)).status, "Failed");
    await rm(p1Path);
    await writeFile(p1Path, p1.bytes);

    // 5. Corrupted manifest JSON fails verification
    await writeFile(join(dir, "manifest.json"), "{ invalid json ");
    const report5 = await service.verify(dir);
    assert.equal(report5.status, "Failed");
    assert.ok(report5.reasons.includes("manifest_invalid_json"));

    // 6. Missing manifest fails verification
    await rm(join(dir, "manifest.json"));
    const report6 = await service.verify(dir);
    assert.equal(report6.status, "Failed");
    assert.ok(report6.reasons.includes("manifest_missing"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("BackupService executes full verified backup workflow, pins payloads, and creates manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "backup-service-test-"));
  try {
    const p1 = fakePayloadData("shared content 1");
    const p2 = fakePayloadData("distinct content 2");

    let pinsReleased = false;
    let savedBackup: BackupRecord | null = null;

    const repository: BackupRepository = {
      async createBackupRecord(record) {
        savedBackup = {
          ...record,
          resourceVersion: 1,
          totalSizeBytes: null,
          payloadsCount: null,
          databaseSchemaVersion: null,
          applicationVersion: null,
          verificationStatus: null,
          verificationDetails: null,
          errorCode: null,
          errorMessage: null,
          completedAt: null,
        };
      },
      async updateBackupRecord(record) {
        if (savedBackup) {
          savedBackup = {
            ...savedBackup,
            status: record.status,
            totalSizeBytes: record.totalSizeBytes ?? savedBackup.totalSizeBytes,
            payloadsCount: record.payloadsCount ?? savedBackup.payloadsCount,
            databaseSchemaVersion: record.databaseSchemaVersion ?? savedBackup.databaseSchemaVersion,
            applicationVersion: record.applicationVersion ?? savedBackup.applicationVersion,
            verificationStatus: record.verificationStatus ?? savedBackup.verificationStatus,
            verificationDetails: record.verificationDetails ?? savedBackup.verificationDetails,
            errorCode: record.errorCode ?? savedBackup.errorCode,
            errorMessage: record.errorMessage ?? savedBackup.errorMessage,
            completedAt: record.completedAt ?? savedBackup.completedAt,
          };
        }
      },
      async getBackupRecord(backupId) {
        return savedBackup?.id === backupId ? savedBackup : null;
      },
      async listBackupRecords() {
        return savedBackup ? [savedBackup] : [];
      },
      async takeConsistentSnapshot(input) {
        const dbDir = join(input.outputDirectory, "database");
        await mkdir(dbDir, { recursive: true });
        await writeFile(join(dbDir, "snapshot.sql"), "-- SQL SNAPSHOT");
        await writeFile(join(dbDir, "tables.json"), "{}");
        return {
          databaseSchemaVersion: "0043_verified_backup",
          livePayloads: [
            { sha256: p1.sha256, storageKey: `${p1.sha256}.bin`, sizeBytes: p1.sizeBytes },
            // Shared payload test: duplicate payload object
            { sha256: p1.sha256, storageKey: `${p1.sha256}.bin`, sizeBytes: p1.sizeBytes },
            { sha256: p2.sha256, storageKey: `${p2.sha256}.bin`, sizeBytes: p2.sizeBytes },
          ],
          databaseFiles: ["database/snapshot.sql", "database/tables.json"],
        };
      },
      async releasePins() {
        pinsReleased = true;
      },
      async getEncryptedSecrets() {
        return {
          references: [],
          secrets: [],
        };
      },
    };

    const copier: PayloadFileCopier = {
      async copyPayload(storageKey, destinationPath) {
        if (storageKey.includes(p1.sha256)) {
          await writeFile(destinationPath, p1.bytes);
          return { sizeBytes: p1.sizeBytes, sha256: p1.sha256 };
        }
        await writeFile(destinationPath, p2.bytes);
        return { sizeBytes: p2.sizeBytes, sha256: p2.sha256 };
      },
    };

    const service = createBackupService({
      repository,
      copier,
      backupStorageRoot: root,
      applicationVersion: "0.1.0",
      clock: () => new Date("2026-10-02T12:00:00.000Z"),
      createId: () => "bk-test-01",
    });

    const result = await service.create({
      clientIdentityId: "client-1",
    });

    assert.equal(result.id, "bk-test-01");
    assert.equal(result.status, "Completed");
    assert.equal(result.verificationStatus, "Passed");
    assert.equal(result.payloadsCount, 2); // Deduplicated 2 unique payloads
    assert.equal(pinsReleased, true); // Pins released upon completion

    // Inspect manifest on disk
    const manifestPath = join(root, "bk-test-01", "manifest.json");
    const manifestJson = JSON.parse(await readFile(manifestPath, "utf8")) as BackupManifest;
    assert.equal(manifestJson.schemaVersion, "backup-manifest-v1");
    assert.equal(manifestJson.payloads.length, 2);
    assert.equal(manifestJson.databaseSchemaVersion, "0043_verified_backup");

    // List backups returns completed backup
    const list = await service.list();
    assert.equal(list.length, 1);
    assert.equal(list[0]!.id, "bk-test-01");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("BackupService on copy failure releases pins and transitions to Failed status with redacted error", async () => {
  const root = await mkdtemp(join(tmpdir(), "backup-fail-test-"));
  try {
    let pinsReleased = false;
    let savedBackup: BackupRecord | null = null;

    const repository: BackupRepository = {
      async createBackupRecord(record) {
        savedBackup = {
          ...record,
          resourceVersion: 1,
          totalSizeBytes: null,
          payloadsCount: null,
          databaseSchemaVersion: null,
          applicationVersion: null,
          verificationStatus: null,
          verificationDetails: null,
          errorCode: null,
          errorMessage: null,
          completedAt: null,
        };
      },
      async updateBackupRecord(record) {
        if (savedBackup) {
          savedBackup = {
            ...savedBackup,
            status: record.status,
            errorCode: record.errorCode ?? savedBackup.errorCode,
            errorMessage: record.errorMessage ?? savedBackup.errorMessage,
            completedAt: record.completedAt ?? savedBackup.completedAt,
          };
        }
      },
      async getBackupRecord() { return savedBackup; },
      async listBackupRecords() { return savedBackup ? [savedBackup] : []; },
      async takeConsistentSnapshot(input) {
        const dbDir = join(input.outputDirectory, "database");
        await mkdir(dbDir, { recursive: true });
        await writeFile(join(dbDir, "snapshot.sql"), "-- SQL SNAPSHOT");
        await writeFile(join(dbDir, "tables.json"), "{}");
        return {
          databaseSchemaVersion: "0043_verified_backup",
          livePayloads: [{ sha256: "missing-sha", storageKey: "missing.bin", sizeBytes: 100 }],
          databaseFiles: ["database/snapshot.sql", "database/tables.json"],
        };
      },
      async releasePins() {
        pinsReleased = true;
      },
      async getEncryptedSecrets() {
        return { references: [], secrets: [] };
      },
    };

    const copier: PayloadFileCopier = {
      async copyPayload() {
        throw new Error("Disk full or payload missing sensitive-password-123");
      },
    };

    const service = createBackupService({
      repository,
      copier,
      backupStorageRoot: root,
      applicationVersion: "0.1.0",
      clock: () => new Date(),
      createId: () => "bk-fail-01",
    });

    await assert.rejects(async () => {
      await service.create({ clientIdentityId: "client-1" });
    }, (err: any) => err instanceof BackupError);

    assert.equal(pinsReleased, true, "Pins must be released even on failure");
    assert.equal(savedBackup!.status, "Failed");
    // Verify sensitive string was redacted
    assert.equal(savedBackup!.errorMessage?.includes("sensitive-password-123"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Payload Pinning in ArtifactsRepository skips payload deletion while pinned, allowing logical deletion", async () => {
  const queryLogs: string[] = [];
  let deletePayloadCalled = false;

  const mockClient = {
    async query(text: string, values?: any[]) {
      queryLogs.push(text);
      if (text.includes("FOR UPDATE OF artifact, payload")) {
        return {
          rows: [
            {
              id: "art-1",
              resource_version: 1,
              disposition: "Deletion Requested",
              deletion_requested_at: new Date(Date.now() - 100_000),
              purge_eligible_at: new Date(Date.now() - 50_000),
              sha256: "pinned-sha256-hash",
              storage_key: "payloads/pinned.bin",
              payload_deleted_at: null,
            },
          ],
        };
      }
      if (text.includes("artifacts.backup_payload_pins")) {
        // Return 1 row to simulate active pin
        return { rowCount: 1, rows: [{ 1: 1 }] };
      }
      if (text.includes("SELECT 1 FROM artifacts.artifacts artifact")) {
        // No other active reference
        return { rowCount: 0, rows: [] };
      }
      if (text.includes("SELECT deleted_at FROM artifacts.payload_objects")) {
        return { rowCount: 1, rows: [{ deleted_at: null }] };
      }
      if (text.includes("UPDATE artifacts.artifacts") && text.includes("disposition = 'Deleted'")) {
        return {
          rows: [
            {
              id: "art-1",
              resource_version: 2,
              disposition: "Deleted",
              deletion_requested_at: new Date(),
              purge_eligible_at: new Date(),
            },
          ],
        };
      }
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };

  const mockPool: any = {
    async connect() {
      return mockClient;
    },
    async query(text: string, values?: any[]) {
      return mockClient.query(text, values);
    },
  };

  const payloadStorage = {
    exists: async () => true,
    remove: async () => {},
  };

  const repo = createPostgresArtifactRepository(mockPool);

  const result = await repo.purgeArtifact({
    artifactId: "art-1",
    clientIdentityId: "test-client",
    reason: "Retention expired",
    purgedAt: new Date(),
    allowBeforeEligibleAt: true,
    deletePayload: async () => {
      deletePayloadCalled = true;
    },
  });

  assert.equal(result.outcome, "updated");
  if (result.outcome === "updated") {
    assert.equal(result.artifact.disposition, "Deleted");
    assert.equal(result.payloadPurged, false); // Payload was NOT purged due to active pin
  }
  assert.equal(deletePayloadCalled, false, "Physical payload must NOT be deleted while pin is active");
});

test("PlatformInterface authorizes Owner and rejects unauthorized caller or Hermes", async () => {
  const domain = unavailableDomainServices();
  const mockBackupRecord: BackupRecord = {
    id: "bk-auth-1",
    clientIdentityId: "owner-identity",
    resourceVersion: 1,
    status: "Completed",
    backupDirectory: "/tmp/backup",
    createdAt: new Date(),
    completedAt: new Date(),
    databaseSchemaVersion: "0043_verified_backup",
    applicationVersion: "0.1.0",
    totalSizeBytes: 1024,
    payloadsCount: 1,
    verificationStatus: "Passed",
    verificationDetails: null,
    errorCode: null,
    errorMessage: null,
  };

  domain.backup = {
    create: async () => mockBackupRecord,
    get: async () => mockBackupRecord,
    list: async () => [mockBackupRecord],
    listPage: async () => ({ items: [mockBackupRecord], boundary: "1", positions: ["1"] }),
    verify: async () => ({
      status: "Passed",
      verifiedAt: new Date().toISOString(),
      checks: { databaseSnapshot: true, payloadFiles: true, secretsStore: true, manifestIntegrity: true, exclusions: true, noSecretLeaks: true },
      missingFiles: [],
      corruptedFiles: [],
      reasons: [],
    }),
  };

  const access: PlatformAccess = {
    authorizeClientCredential: async () => { throw new Error("not needed"); },
    createOwnerSession: async () => { throw new Error("not needed"); },
    authorize: async ({ sessionToken, action }) => {
      if (sessionToken === "bad-token") {
        throw new AccessDeniedError("invalid_owner_session");
      }
      if (sessionToken === "hermes-token") {
        if (action === "CreateBackup" || action === "GetBackup" || action === "ListBackups") {
          throw new AccessDeniedError("action_not_authorized");
        }
      }
      return {
        clientIdentityId: "owner-identity",
        authorizationGrantId: "owner-grant",
        causeChain: ["owner-req"],
        availableActions: ["CreateBackup", "GetBackup", "ListBackups"],
      };
    },
    getClientCapabilities: async () => { throw new Error("not needed"); },
  };

  const platform = createPlatformInterface({
    ...domain,
    access,
    queryStatus: async () => ({
      status: "ready",
      databaseMigration: "0043_verified_backup",
      services: { api: "available", database: "available", cache: "available" },
    }),
    repository: {
      completeCommand: async ({ result }) => result,
      resolveCommand: async () => ({
        resourceId: "bk-cmd-1",
        expiresAt: new Date(Date.now() + 60_000),
      }),
    },
    clock: () => new Date(),
    createId: () => "bk-cmd-1",
  });

  assert(platform.createBackup);

  // 1. Owner can create backup
  const created = await platform.createBackup({
    sessionToken: "owner-token",
    idempotencyKey: "idem-1",
    context: { causeChain: ["chain-1"] },
  });
  assert.equal(created.backup.id, "bk-auth-1");
  assert.equal(created.backup.status, "Completed");

  // 2. Unauthenticated / invalid token fails with 401 / invalid_owner_session
  await assert.rejects(async () => {
    await platform.createBackup!({
      sessionToken: "bad-token",
      idempotencyKey: "idem-2",
      context: { causeChain: ["chain-2"] },
    });
  }, (err: any) => err instanceof AccessDeniedError && err.code === "invalid_owner_session");

  // 3. Hermes token fails with 403 / action_not_authorized
  await assert.rejects(async () => {
    await platform.createBackup!({
      sessionToken: "hermes-token",
      idempotencyKey: "idem-3",
      context: { causeChain: ["chain-3"] },
    });
  }, (err: any) => err instanceof AccessDeniedError && err.code === "action_not_authorized");
});
