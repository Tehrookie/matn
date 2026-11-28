import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createApiServer } from "../src/api/server.js";
import { createPlatformInterface } from "../src/control-plane/platform-interface.js";
import { unavailableDomainServices } from "./support/domain-services.js";
import type { RestoreRecord } from "../src/infrastructure/restore.js";

function fixture() {
  const domain = unavailableDomainServices();
  const digests: string[] = [];

  const mockRestoreRecord: RestoreRecord = {
    id: "0199aabb-0000-7000-8000-000000000001",
    clientIdentityId: "client-owner-1",
    resourceVersion: 1,
    backupId: "bk-001",
    status: "Completed",
    phase: "Completed",
    progressPercent: 100,
    sourceBackupDirectory: "/var/lib/personal-platform/backups/bk-001",
    manifestSummary: { payloadsCount: 2 },
    reconciliationSummary: { leasesFenced: 0 },
    quarantinedArtifactsCount: 0,
    rebuildSummary: {
      collectionsRebuilt: 1,
      workflowsReconciled: 0,
      experimentsReconciled: 0,
      dispatchedIntents: 0,
    },
    errorCode: null,
    errorMessage: null,
    createdAt: new Date("2026-10-02T00:00:00Z"),
    completedAt: new Date("2026-10-02T00:01:00Z"),
  };

  domain.restore.get = async (id: string) => (id === mockRestoreRecord.id ? mockRestoreRecord : null);
  domain.restore.listPage = async () => ({ items: [mockRestoreRecord], boundary: "1", positions: ["1"] });
  domain.restore.restore = async () => mockRestoreRecord;

  const queryStatus = async () => ({
    status: "ready" as const,
    databaseMigration: "0045_bounded_asr_timestamps",
    services: { api: "available" as const, database: "available" as const, cache: "available" as const },
  });

  const unavailable = async (): Promise<never> => {
    throw new Error("unexpected action");
  };

  const platform = createPlatformInterface({
    ...domain,
    access: {
      authorizeClientCredential: unavailable,
      createOwnerSession: unavailable,
      getClientCapabilities: unavailable,
      authorize: async () => ({
        clientIdentityId: "owner",
        authorizationGrantId: "grant",
        causeChain: [],
        availableActions: ["RestoreBackup", "GetRestore", "ListRestores", "CreateBackup", "GetBackup"],
      }),
    },
    queryStatus,
    repository: {
      resolveCommand: async (input) => {
        digests.push(input.requestDigest!);
        throw new Error("digest captured");
      },
      completeCommand: unavailable,
    },
    clock: () => new Date("2026-10-02T00:00:00Z"),
    createId: () => "0199aabb-0000-7000-8000-000000000001",
  });

  return { platform, digests, queryStatus, mockRestoreRecord };
}

test("Restore HTTP validation rejects malformed requests and missing restores return 404", async (context) => {
  const { platform, queryStatus, digests } = fixture();
  const server = createApiServer({ platform, queryHealth: queryStatus });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());

  const address = server.address();
  assert(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const headers = {
    authorization: "Bearer owner",
    "idempotency-key": "restore-command-1",
    "content-type": "application/json",
  };

  // Malformed POST bodies rejected
  for (const body of ["{", "null", "[]", '"key"', '{"recoveryKey":42}', '{"recoveryKey":"not-hex"}']) {
    const response = await fetch(`${baseUrl}/restores`, { method: "POST", headers, body });
    assert.equal(response.status, 400, body);
    assert.equal((await response.json() as { error: { code: string } }).error.code, "invalid_request");
  }
  assert.equal(digests.length, 0, "invalid requests must not create command records");

  // Invalid query parameter limits rejected
  for (const limit of ["0", "-1", "101", "1.5", "invalid", ""]) {
    const response = await fetch(`${baseUrl}/restores?limit=${limit}`, { headers });
    assert.equal(response.status, 400, limit);
  }

  // Valid limit returns 200
  for (const limit of ["1", "50", "100"]) {
    const response = await fetch(`${baseUrl}/restores?limit=${limit}`, { headers });
    assert.equal(response.status, 200);
  }

  // Missing restore returns 404
  const missing = await fetch(`${baseUrl}/restores/0199aabb-0000-7000-8000-000000000999`, { headers });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json() as { error: { code: string } }).error.code, "restore_not_found");

  // Existing restore returns 200
  const existing = await fetch(`${baseUrl}/restores/0199aabb-0000-7000-8000-000000000001`, { headers });
  assert.equal(existing.status, 200);
  const json = await existing.json() as RestoreRecord;
  assert.equal(json.id, "0199aabb-0000-7000-8000-000000000001");
  assert.equal(json.status, "Completed");
  assert.equal("sourceBackupDirectory" in json, false);
});

test("Restore idempotency distinguishes recovery keys while normalizing hexadecimal case", async () => {
  const { platform, digests } = fixture();
  const input = {
    sessionToken: "owner",
    idempotencyKey: "restore-command-idemp",
    backupId: "0199aabb-0000-7000-8000-000000000001",
    context: { causeChain: [] },
  };

  for (const recoveryKey of ["ab".repeat(32), "AB".repeat(32), "cd".repeat(32)]) {
    await assert.rejects(platform.restoreBackup!({ ...input, recoveryKey }), /digest captured/);
  }

  assert.equal(digests[0], digests[1]);
  assert.notEqual(digests[0], digests[2]);
  await assert.rejects(platform.restoreBackup!({ ...input, recoveryKey: "wrong-format" }), /64 hexadecimal/);
  await assert.rejects(platform.listRestores!({ sessionToken: "owner", limit: 101, context: input.context }), /Invalid list limit/);
  assert.equal(digests.length, 3);
});
