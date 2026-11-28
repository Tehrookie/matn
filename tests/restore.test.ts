import assert from "node:assert/strict";
import { createHash, randomBytes, createCipheriv } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Pool, PoolClient } from "pg";

import {
  createRestoreService,
  RestoreError,
} from "../src/backup/restore-service.js";
import {
  computeKeyFingerprint,
} from "../src/backup/secrets.js";
import type { BackupManifest, ManifestFileEntry } from "../src/backup/service.js";
import type { RestoreRecord, RestoreRepository } from "../src/infrastructure/restore.js";
import type { ArtifactRepository, QuarantinedArtifactRecord } from "../src/artifacts/service.js";
import type { DispatchMessage } from "../src/execution/service.js";

function fakePayloadData(content: string) {
  const bytes = Buffer.from(content, "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256, sizeBytes: bytes.byteLength };
}

async function createValidBackupArchive(dir: string, recoveryKey?: string) {
  const p1 = fakePayloadData("valid payload content 1");
  const p2 = fakePayloadData("valid payload content 2");

  const payloadDir = join(dir, "payloads");
  const dbDir = join(dir, "database");
  const migDir = join(dbDir, "migrations");
  const secDir = join(dir, "secrets");
  await mkdir(payloadDir, { recursive: true });
  await mkdir(migDir, { recursive: true });
  await mkdir(secDir, { recursive: true });

  const p1Path = join(payloadDir, `${p1.sha256}.bin`);
  const p2Path = join(payloadDir, `${p2.sha256}.bin`);
  await writeFile(p1Path, p1.bytes);
  await writeFile(p2Path, p2.bytes);

  const migrationEntries: ManifestFileEntry[] = [];
  const runtimeMigrations = new URL("../src/infrastructure/migrations/", import.meta.url);
  for (const name of (await readdir(runtimeMigrations)).filter(name => name.endsWith(".sql")).sort()) {
    const content = await readFile(new URL(name, runtimeMigrations));
    await writeFile(join(migDir, name), content);
    migrationEntries.push({ path: `database/migrations/${name}`, sizeBytes: content.byteLength,
      sha256: createHash("sha256").update(content).digest("hex") });
  }

  const snapshotContent = "-- SNAPSHOT DATA\nINSERT INTO test_table VALUES ('row1') ON CONFLICT DO NOTHING;\n";
  const tablesContent = JSON.stringify({ "public.test_table": [{ id: "row1" }] });
  await writeFile(join(dbDir, "snapshot.sql"), snapshotContent);
  await writeFile(join(dbDir, "tables.json"), tablesContent);

  let keyFingerprint: string | null = null;
  let secretsContent: string;
  if (recoveryKey) {
    keyFingerprint = computeKeyFingerprint(recoveryKey);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(recoveryKey, "hex"), iv);
    const encrypted = Buffer.concat([cipher.update("secret-azure-token-value", "utf8"), cipher.final()]);
    const envelope = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
    secretsContent = JSON.stringify({
      schemaVersion: "secrets-v1",
      algorithm: "aes-256-gcm",
      keyFingerprint,
      references: [{ name: "azure-di-key", revision: "rev-1", purpose: "azure_document_intelligence" }],
      secrets: [
        {
          name: "azure-di-key",
          revision: "rev-1",
          purpose: "azure_document_intelligence",
          envelopeBase64: envelope,
        },
      ],
    });
  } else {
    secretsContent = JSON.stringify({
      schemaVersion: "secrets-v1",
      algorithm: "aes-256-gcm",
      keyFingerprint: null,
      references: [],
      secrets: [],
    });
  }
  await writeFile(join(secDir, "encrypted-secrets.json"), secretsContent);

  const files: ManifestFileEntry[] = [
    ...migrationEntries,
    {
      path: "database/snapshot.sql",
      sizeBytes: Buffer.byteLength(snapshotContent),
      sha256: createHash("sha256").update(snapshotContent).digest("hex"),
    },
    {
      path: "database/tables.json",
      sizeBytes: Buffer.byteLength(tablesContent),
      sha256: createHash("sha256").update(tablesContent).digest("hex"),
    },
    {
      path: "secrets/encrypted-secrets.json",
      sizeBytes: Buffer.byteLength(secretsContent),
      sha256: createHash("sha256").update(secretsContent).digest("hex"),
    },
    {
      path: `payloads/${p1.sha256}.bin`,
      sizeBytes: p1.sizeBytes,
      sha256: p1.sha256,
    },
    {
      path: `payloads/${p2.sha256}.bin`,
      sizeBytes: p2.sizeBytes,
      sha256: p2.sha256,
    },
  ];

  const manifest: BackupManifest = {
    schemaVersion: "backup-manifest-v1",
    backupId: "bk-fixture-01",
    createdAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    status: "Completed",
    applicationVersion: "0.1.0",
    databaseSchemaVersion: migrationEntries.at(-1)!.path.split("/").at(-1)!.replace(/\.sql$/, ""),
    totalSizeBytes: files.reduce((acc, f) => acc + f.sizeBytes, 0),
    excludedSubsystems: ["redis", "qdrant"],
    files,
    payloads: [
      { storageKey: `${p1.sha256}.bin`, sizeBytes: p1.sizeBytes, sha256: p1.sha256 },
      { storageKey: `${p2.sha256}.bin`, sizeBytes: p2.sizeBytes, sha256: p2.sha256 },
    ],
    secrets: {
      algorithm: "aes-256-gcm",
      keyFingerprint,
      secretsCount: recoveryKey ? 1 : 0,
      plaintextKeyIncluded: false,
      recoveryPolicy: "owner_managed_key",
      references: recoveryKey
        ? [{ name: "azure-di-key", revision: "rev-1", purpose: "azure_document_intelligence" }]
        : [],
    },
  };

  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return { manifest, files, p1, p2, p1Path, p2Path, snapshotContent, tablesContent, secretsContent };
}

test("RestoreService pre-flight verification checks manifest, file fingerprints, and leaks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "restore-verify-check-"));
  try {
    const recoveryKey = "ab".repeat(32);
    const { p1Path, p1 } = await createValidBackupArchive(dir, recoveryKey);

    const dummyRepo: RestoreRepository = {
      async createRestoreRecord() { return true; },
      async updateRestoreRecord() {},
      async getRestoreRecord() { return null; },
      async listRestoreRecords() { return []; },
    };
    const dummyArtifactRepo = {
      async quarantineArtifact() {},
      async findQuarantinedArtifact() { return null; },
      async listQuarantinedArtifacts() { return []; },
      async resolveQuarantinedArtifactRepair() { return true; },
    } as unknown as ArtifactRepository;

    const service = createRestoreService({
      repository: dummyRepo,
      artifactRepository: dummyArtifactRepo,
      pool: {} as Pool,
      payloadStorageRoot: "/tmp/payloads",
      backupStorageRoot: dir,
      clock: () => new Date(),
      createId: () => "restore-01",
    });

    // 1. Valid backup with correct recovery key passes verification
    const verified = await service.verify(dir, recoveryKey);
    assert.ok(verified.manifest);
    assert.equal(verified.manifest.schemaVersion, "backup-manifest-v1");
    assert.equal(verified.secrets.length, 1);
    assert.equal(verified.secrets[0]!.name, "azure-di-key");

    // 2. Wrong recovery key fails secrets store check
    const wrongKey = "cd".repeat(32);
    await assert.rejects(
      service.verify(dir, wrongKey),
      (err: any) => err instanceof RestoreError && err.code === "invalid_recovery_key",
    );

    // 3. Corrupted payload file fails verification
    await writeFile(p1Path, Buffer.from("corrupted payload data"));
    await assert.rejects(
      service.verify(dir, recoveryKey),
      (err: any) => err instanceof RestoreError && err.code === "backup_corrupted",
    );
    // Restore p1
    await writeFile(p1Path, p1.bytes);

    // 4. Missing database file fails verification
    await rm(join(dir, "database", "snapshot.sql"));
    await assert.rejects(
      service.verify(dir, recoveryKey),
      (err: any) => err instanceof RestoreError && (err.code === "backup_corrupted" || err.code === "manifest_verification_failed"),
    );
    // Recreate snapshot.sql
    await writeFile(join(dir, "database", "snapshot.sql"), "-- SQL SNAPSHOT");

    // 5. Uncatalogued unexpected file fails closed inventory
    await writeFile(join(dir, "rogue.txt"), "should not be here");
    await assert.rejects(
      service.verify(dir, recoveryKey),
      (err: any) => err instanceof RestoreError && err.code === "manifest_verification_failed",
    );
    await rm(join(dir, "rogue.txt"));

    // 6. Plaintext secret leak detection in files
    const leakedContent = `-- LEAK: Ocp-Apim-Subscription-Key: 1234567890abcdef1234567890abcdef`;
    await writeFile(join(dir, "database", "snapshot.sql"), leakedContent);
    await assert.rejects(
      service.verify(dir, recoveryKey),
      (err: any) => err instanceof RestoreError && (err.code === "manifest_verification_failed" || err.code === "backup_corrupted"),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("RestoreService full restoration flow with mock database, execution reconciler, and quarantine handling", async () => {
  const backupDir = await mkdtemp(join(tmpdir(), "restore-full-backup-"));
  const targetPayloads = await mkdtemp(join(tmpdir(), "restore-full-payloads-"));

  try {
    const recoveryKey = "ee".repeat(32);
    const fixture = await createValidBackupArchive(backupDir, recoveryKey);

    // Intentionally corrupt payload p2 in backup to verify quarantine behavior
    await writeFile(fixture.p2Path, Buffer.from("corrupt p2 payload bytes"));

    let restoreRecord: RestoreRecord | null = null;
    const quarantinedItems: QuarantinedArtifactRecord[] = [];
    const dispatchedMessages: DispatchMessage[] = [];
    const clientQueries: string[] = [];
    let poolQueryCount = 0;
    let rebuildIndexCalled = false;
    let reconcileRetrievalCalled = false;
    let workflowReconcileCalled = false;
    let experimentReconcileCalled = false;

    const repository: RestoreRepository = {
      async createRestoreRecord(record) {
        restoreRecord = {
          ...record,
          backupId: record.backupId ?? null,
          resourceVersion: 1,
          progressPercent: 0,
          manifestSummary: null,
          reconciliationSummary: null,
          quarantinedArtifactsCount: 0,
          rebuildSummary: null,
          errorCode: null,
          errorMessage: null,
          completedAt: null,
        };
        return true;
      },
      async updateRestoreRecord(update) {
        if (restoreRecord) {
          restoreRecord = {
            ...restoreRecord,
            status: update.status ?? restoreRecord.status,
            phase: update.phase ?? restoreRecord.phase,
            progressPercent: update.progressPercent ?? restoreRecord.progressPercent,
            manifestSummary: update.manifestSummary !== undefined ? update.manifestSummary : restoreRecord.manifestSummary,
            reconciliationSummary: update.reconciliationSummary !== undefined ? update.reconciliationSummary : restoreRecord.reconciliationSummary,
            quarantinedArtifactsCount: update.quarantinedArtifactsCount ?? restoreRecord.quarantinedArtifactsCount,
            rebuildSummary: update.rebuildSummary ?? restoreRecord.rebuildSummary,
            errorCode: update.errorCode ?? restoreRecord.errorCode,
            errorMessage: update.errorMessage ?? restoreRecord.errorMessage,
            completedAt: update.completedAt ?? restoreRecord.completedAt,
          };
        }
      },
      async getRestoreRecord(id) {
        return restoreRecord && restoreRecord.id === id ? restoreRecord : null;
      },
      async listRestoreRecords() {
        return restoreRecord ? [restoreRecord] : [];
      },
    };

    const artifactRepository = {
      async quarantineArtifact(record: any) {
        quarantinedItems.push({
          artifactId: record.artifactId,
          sha256: record.sha256,
          storageKey: record.storageKey,
          reason: record.reason,
          repairPath: record.repairPath,
          quarantinedAt: record.quarantinedAt,
          repairedAt: null,
        });
      },
      async findQuarantinedArtifact(id: string) {
        return quarantinedItems.find((q) => q.artifactId === id && q.repairedAt === null) ?? null;
      },
      async listQuarantinedArtifacts() {
        return quarantinedItems.filter((q) => q.repairedAt === null);
      },
      async resolveQuarantinedArtifactRepair(id: string, date: Date) {
        const item = quarantinedItems.find((q) => q.artifactId === id);
        if (item) item.repairedAt = date;
        return Boolean(item);
      },
    } as unknown as ArtifactRepository;

    const mockClient = {
      async query(sql: string, _params?: unknown[]) {
        clientQueries.push(typeof sql === "string" ? sql : (sql as any).text);
        if (sql.includes("pg_try_advisory_lock")) return { rowCount: 1, rows: [{ locked: true }] };
        if (sql.includes("information_schema.tables")) return { rowCount: 0, rows: [] };
        if (sql.includes("AS matches")) return { rowCount: 1, rows: [{ matches: true }] };
        if (sql.includes("FROM artifacts.payload_objects WHERE deleted_at IS NULL")) {
          return { rowCount: 2, rows: fixture.manifest.payloads.map(payload => ({
            sha256: payload.sha256, storage_key: payload.storageKey, size_bytes: String(payload.sizeBytes),
          })) };
        }
        if (sql.includes("SELECT") || sql.includes("FROM execution.jobs")) return { rowCount: 0, rows: [] };
        return { rowCount: 1, rows: [] };
      },
      release() {},
    } as unknown as PoolClient;

    const mockPool = {
      async connect() {
        return mockClient;
      },
      async query(sql: string, _params?: unknown[]) {
        poolQueryCount++;
        const sqlText = typeof sql === "string" ? sql : (sql as any).text;

        // When checking for affected artifacts for corrupted payload:
        if (sqlText.includes("FROM artifacts.artifacts artifact") && sqlText.includes("descriptor.sha256 = $1")) {
          return {
            rowCount: 1,
            rows: [
              {
                artifact_id: "art-corrupt-02",
                ingestion_request_id: "ing-req-99",
              },
            ],
          };
        }

        // When checking table row counts
        if (sqlText.includes("COUNT(*)::int AS count FROM")) {
          return { rowCount: 1, rows: [{ count: 1 }] };
        }

        if (sqlText.includes("FROM security.encrypted_secrets")) {
          return { rowCount: 1, rows: [{ ciphertext_envelope:
            (JSON.parse(fixture.secretsContent) as { secrets: Array<{ envelopeBase64: string }> }).secrets[0]!.envelopeBase64 }] };
        }

        // When querying collections for projection rebuilding
        if (sqlText.includes("FROM collections.collections")) {
          return {
            rowCount: 1,
            rows: [{ id: "col-01", current_revision: 1 }],
          };
        }

        // When querying unfinalized candidate results
        if (sqlText.includes("FROM execution.candidate_results")) {
          return {
            rowCount: 1,
            rows: [
              {
                id: "cand-01",
                operation_run_id: "op-01",
                output_name: "documentIr",
                artifact_id: "art-01",
              },
            ],
          };
        }

        // When querying queued intents to redispatch
        if (sqlText.includes("FROM execution.dispatch_intents")) {
          return {
            rowCount: 1,
            rows: [
              {
                message: {
                  jobId: "job-01",
                  jobType: "pdf-ocr",
                  operationRunId: "op-queued-01",
                },
              },
            ],
          };
        }

        return { rowCount: 0, rows: [] };
      },
    } as unknown as Pool;

    const service = createRestoreService({
      repository,
      artifactRepository,
      pool: mockPool,
      payloadStorageRoot: targetPayloads,
      backupStorageRoot: backupDir,
      clock: () => new Date("2026-10-02T13:00:00.000Z"),
      createId: () => "restore-rec-001",
      defaultRecoveryKey: recoveryKey,
      dispatcher: {
        async dispatch(msg) {
          dispatchedMessages.push(msg);
        },
      },
      retrieval: {
        async rebuildIndex({ collectionId }) {
          rebuildIndexCalled = true;
          return { collectionId, indexedCount: 1 };
        },
        async reconcile() {
          reconcileRetrievalCalled = true;
          return { errorsCount: 0 };
        },
      },
      workflows: {
        async reconcile() {
          workflowReconcileCalled = true;
          return 1;
        },
      },
      experiments: {
        async reconcile() {
          experimentReconcileCalled = true;
          return 1;
        },
      },
    });

    const result = await service.restore({
      clientIdentityId: "owner-client-1",
      backupDirectory: backupDir,
      recoveryKey,
    });

    // Verify restore record completion
    assert.equal(result.id, "restore-rec-001");
    assert.equal(result.status, "Completed");
    assert.equal(result.phase, "Completed");
    assert.equal(result.progressPercent, 100);

    // Verify quarantine behavior:
    // Corrupt p2 payload was quarantined, repair path exposed
    assert.equal(result.quarantinedArtifactsCount, 1);
    assert.equal(quarantinedItems.length, 1);
    assert.equal(quarantinedItems[0]!.artifactId, "art-corrupt-02");
    assert.equal(quarantinedItems[0]!.reason, "payload_checksum_mismatch");
    assert.equal(
      quarantinedItems[0]!.repairPath,
      "/artifacts/art-corrupt-02/repair",
    );

    // Verify valid p1 payload was copied
    const p1Dest = join(targetPayloads, `${fixture.p1.sha256}.bin`);
    const p1Content = await readFile(p1Dest);
    assert.deepEqual(p1Content, fixture.p1.bytes);

    // Verify execution reconciler behavior:
    // Dispatched intents redispatched
    assert.equal(dispatchedMessages.length, 1);
    assert.equal(dispatchedMessages[0]!.operationRunId, "op-queued-01");

    // Verify projection rebuilding:
    assert.equal(rebuildIndexCalled, true);
    assert.equal(reconcileRetrievalCalled, true);
    assert.equal(workflowReconcileCalled, true);
    assert.equal(experimentReconcileCalled, true);

    // Verify rebuild summary in record
    assert.ok(result.rebuildSummary);
    assert.equal((result.rebuildSummary as any).collectionsRebuilt, 1);
  } finally {
    await rm(backupDir, { recursive: true, force: true });
    await rm(targetPayloads, { recursive: true, force: true });
  }
});

test("RestoreService fails safely with invalid recovery key and records Failed status", async () => {
  const dir = await mkdtemp(join(tmpdir(), "restore-fail-test-"));
  try {
    const recoveryKey = "33".repeat(32);
    const wrongKey = "44".repeat(32);
    await createValidBackupArchive(dir, recoveryKey);

    let savedRecord: RestoreRecord | null = null;
    const repository: RestoreRepository = {
      async createRestoreRecord(r) {
        savedRecord = {
          ...r,
          backupId: r.backupId ?? null,
          resourceVersion: 1,
          progressPercent: 0,
          manifestSummary: null,
          reconciliationSummary: null,
          quarantinedArtifactsCount: 0,
          rebuildSummary: null,
          errorCode: null,
          errorMessage: null,
          completedAt: null,
        };
        return true;
      },
      async updateRestoreRecord(u) {
        if (savedRecord) savedRecord = { ...savedRecord, ...u } as any;
      },
      async getRestoreRecord() { return savedRecord; },
      async listRestoreRecords() { return savedRecord ? [savedRecord] : []; },
    };

    const service = createRestoreService({
      repository,
      artifactRepository: {
        async quarantineArtifact() {},
        async findQuarantinedArtifact() { return null; },
        async listQuarantinedArtifacts() { return []; },
        async resolveQuarantinedArtifactRepair() { return true; },
      } as unknown as ArtifactRepository,
      pool: {} as Pool,
      payloadStorageRoot: "/tmp/payloads",
      backupStorageRoot: dir,
      clock: () => new Date(),
      createId: () => "res-fail-01",
    });

    await assert.rejects(
      service.restore({ clientIdentityId: "owner-client-1", backupDirectory: dir, recoveryKey: wrongKey }),
      (err: any) => {
        assert(err instanceof RestoreError);
        assert.equal(err.code, "invalid_recovery_key");
        return true;
      },
    );

    assert.equal(savedRecord!.status, "Failed");
    assert.equal(savedRecord!.errorCode, "invalid_recovery_key");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
