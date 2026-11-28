import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresRestoreRepository } from "../src/infrastructure/restore.js";

const record = {
  id: "01900000-0000-7000-8000-000000000001",
  clientIdentityId: "01900000-0000-7000-8000-000000000002",
  sourceBackupDirectory: "/backups/example",
  status: "InProgress" as const,
  phase: "VerifyingBackup" as const,
  createdAt: new Date("2026-10-02T00:00:00Z"),
};

for (const code of ["42P01", "3F000", "23503"]) {
  test(`restore audit fails closed when PostgreSQL rejects persistence (${code})`, async () => {
    const failure = Object.assign(new Error("database unavailable"), { code });
    const pool = { query: async () => { throw failure; } } as unknown as Pool;
    const repository = createPostgresRestoreRepository(pool);
    await assert.rejects(repository.createRestoreRecord(record), error => error === failure);
    await assert.rejects(repository.updateRestoreRecord({ id: record.id, status: "Completed" }), error => error === failure);
    await assert.rejects(repository.getRestoreRecord(record.id), error => error === failure);
    await assert.rejects(repository.listRestoreRecords(), error => error === failure);
  });
}

test("restore queries use persisted audit state even after a successful claim", async () => {
  let claimed = false;
  const pool = { query: async () => {
    if (!claimed) {
      claimed = true;
      return { rowCount: 1, rows: [{ id: record.id }] };
    }
    return { rowCount: 0, rows: [] };
  } } as unknown as Pool;
  const repository = createPostgresRestoreRepository(pool);
  assert.equal(await repository.createRestoreRecord(record), true);
  assert.equal(await repository.getRestoreRecord(record.id), null);
  assert.deepEqual(await repository.listRestoreRecords(), []);
  await assert.rejects(repository.updateRestoreRecord({ id: record.id, status: "Completed" }), /restore_record_not_found/);
});
