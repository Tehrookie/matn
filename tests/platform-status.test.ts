import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";

import { createApiServer } from "../src/api/server.js";
import { createPlatformInterface } from "../src/control-plane/platform-interface.js";
import { createPlatformStatusQuery } from "../src/control-plane/status.js";
import type { PlatformAccess } from "../src/security/access.js";
import { unavailableDomainServices } from "./support/domain-services.js";

function authorizedAccess(): PlatformAccess {
  return {
    authorizeClientCredential: async () => {
      throw new Error("session command was not requested");
    },
    createOwnerSession: async () => {
      throw new Error("session command was not requested");
    },
    authorize: async ({ causeChain }) => ({
      clientIdentityId: "local-web",
      authorizationGrantId: "local-web-grant",
      causeChain,
      availableActions: ["GetPlatformStatus", "GetClientCapabilities"],
    }),
    getClientCapabilities: async () => {
      throw new Error("capabilities query was not requested");
    },
  };
}

function testPlatform(queryStatus: ReturnType<typeof createPlatformStatusQuery>) {
  return createPlatformInterface({
    ...unavailableDomainServices(),
    queryStatus,
    access: authorizedAccess(),
    repository: {
      completeCommand: async ({ result }) => result,
      resolveCommand: async () => {
        throw new Error("command was not requested");
      },
    },
    clock: () => new Date("2026-09-05T12:00:00.000Z"),
    createId: () => "unused-id",
  });
}

test("Owner can read the platform status through the Platform Interface", async (context) => {
  const queryStatus = createPlatformStatusQuery({
    database: {
      check: async () => ({ status: "available", migration: "0001_initial" }),
    },
    cache: {
      check: async () => ({ status: "available" }),
    },
  });
  const server = createApiServer({
    platform: testPlatform(queryStatus),
    queryHealth: queryStatus,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());

  const address = server.address();
  assert(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/platform/status`, {
    headers: { authorization: "Bearer active-owner-session" },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "ready",
    services: {
      api: "available",
      database: "available",
      cache: "available",
    },
    databaseMigration: "0001_initial",
  });
});

test("Platform Interface reports not ready when a required service is unavailable", async (context) => {
  const queryStatus = createPlatformStatusQuery({
    database: {
      check: async () => ({ status: "unavailable" }),
    },
    cache: {
      check: async () => ({ status: "available" }),
    },
  });
  const server = createApiServer({
    platform: testPlatform(queryStatus),
    queryHealth: queryStatus,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());

  const address = server.address();
  assert(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/platform/status`, {
    headers: { authorization: "Bearer active-owner-session" },
  });

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    status: "not_ready",
    services: {
      api: "available",
      database: "unavailable",
      cache: "available",
    },
    databaseMigration: null,
  });
});
