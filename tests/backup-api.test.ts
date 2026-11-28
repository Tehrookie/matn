import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createApiServer } from "../src/api/server.js";
import { createPlatformInterface } from "../src/control-plane/platform-interface.js";
import { unavailableDomainServices } from "./support/domain-services.js";

function fixture() {
  const domain = unavailableDomainServices();
  const digests: string[] = [];
  domain.backup.get = async () => null;
  domain.backup.listPage = async () => ({ items: [], boundary: "0", positions: [] });
  const queryStatus = async () => ({
    status: "ready" as const,
    databaseMigration: "0043_verified_backup",
    services: { api: "available" as const, database: "available" as const, cache: "available" as const },
  });
  const unavailable = async (): Promise<never> => { throw new Error("unexpected action"); };
  const platform = createPlatformInterface({
    ...domain,
    access: {
      authorizeClientCredential: unavailable,
      createOwnerSession: unavailable,
      getClientCapabilities: unavailable,
      authorize: async () => ({
        clientIdentityId: "owner", authorizationGrantId: "grant", causeChain: [],
        availableActions: ["CreateBackup", "GetBackup", "ListBackups"],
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
  return { platform, digests, queryStatus };
}

test("Backup HTTP validation rejects malformed requests and missing backups return 404", async (context) => {
  const { platform, queryStatus, digests } = fixture();
  const server = createApiServer({ platform, queryHealth: queryStatus });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/backups`;
  const headers = { authorization: "Bearer owner", "idempotency-key": "backup-command", "content-type": "application/json" };
  for (const body of ["{", "null", "[]", '"key"', '{"recoveryKey":42}', '{"recoveryKey":"bad"}', '{"backupDirectory":"/tmp"}']) {
    const response = await fetch(url, { method: "POST", headers, body });
    assert.equal(response.status, 400, body);
    assert.equal((await response.json() as { error: { code: string } }).error.code, "invalid_request");
  }
  assert.equal(digests.length, 0, "invalid requests must not create command records");
  for (const limit of ["0", "-1", "101", "1.5", "2junk", "", "1e1"]) {
    const response = await fetch(`${url}?limit=${limit}`, { headers });
    assert.equal(response.status, 400, limit);
  }
  for (const limit of ["1", "100"]) {
    assert.equal((await fetch(`${url}?limit=${limit}`, { headers })).status, 200);
  }
  const missing = await fetch(`${url}/0199aabb-0000-7000-8000-000000000001`, { headers });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json() as { error: { code: string } }).error.code, "backup_not_found");
});

test("Backup idempotency distinguishes recovery keys while normalizing hexadecimal case", async () => {
  const { platform, digests } = fixture();
  const input = { sessionToken: "owner", idempotencyKey: "same-command", context: { causeChain: [] } };
  for (const recoveryKey of ["ab".repeat(32), "AB".repeat(32), "cd".repeat(32)]) {
    await assert.rejects(platform.createBackup!({ ...input, recoveryKey }), /digest captured/);
  }
  assert.equal(digests[0], digests[1]);
  assert.notEqual(digests[0], digests[2]);
  await assert.rejects(platform.createBackup!({ ...input, backupDirectory: "/tmp" }), /managed by the platform/);
  await assert.rejects(platform.createBackup!({ ...input, recoveryKey: "wrong" }), /64 hexadecimal/);
  await assert.rejects(platform.listBackups!({ sessionToken: "owner", limit: 101, context: input.context }), /Invalid list limit/);
  assert.equal(digests.length, 3);
});
