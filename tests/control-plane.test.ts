import assert from "node:assert/strict";
import test from "node:test";

import {
  createPlatformInterface,
  type ControlPlaneRepository,
} from "../src/control-plane/platform-interface.js";
import type { PlatformAccess } from "../src/security/access.js";
import { IngestionError } from "../src/ingestion/service.js";
import { unavailableDomainServices } from "./support/domain-services.js";

test("Control Plane scopes OpenOwnerSession idempotency to Client Identity and Command", async () => {
  let stored: { resourceId: string; expiresAt: Date } | undefined;
  const repository: ControlPlaneRepository = {
    completeCommand: async ({ result }) => result,
    resolveCommand: async (input) => {
      stored ??= { resourceId: input.resourceId, expiresAt: input.expiresAt };
      return stored;
    },
  };
  const sessionIds: string[] = [];
  const access: PlatformAccess = {
    authorizeClientCredential: async ({ causeChain }) => ({
      clientIdentityId: "web-identity",
      authorizationGrantId: "web-grant",
      displayName: "Local Web",
      causeChain,
      availableActions: ["OpenOwnerSession"],
    }),
    createOwnerSession: async ({ sessionId, expiresAt }) => {
      sessionIds.push(sessionId);
      return {
        sessionToken: `${sessionId}-token`,
        expiresAt: expiresAt.toISOString(),
        clientIdentity: { id: "web-identity", displayName: "Local Web" },
      };
    },
    authorize: async () => { throw new Error("query was not requested"); },
    getClientCapabilities: async () => { throw new Error("query was not requested"); },
  };
  let generatedIds = 0;
  const platform = createPlatformInterface({
    ...unavailableDomainServices(),
    access,
    queryStatus: async () => { throw new Error("status was not requested"); },
    repository,
    clock: () => new Date("2026-09-05T12:00:00.000Z"),
    createId: () => `session-${++generatedIds}`,
  });

  const input = {
    clientCredential: "web-credential",
    idempotencyKey: "browser-command-1",
    context: { causeChain: ["web-cause", "api-cause"] },
  };
  const first = await platform.openOwnerSession(input);
  const retry = await platform.openOwnerSession(input);

  assert.equal(first.sessionToken, retry.sessionToken);
  assert.deepEqual(sessionIds, ["session-1", "session-1"]);
});

test("CreateIngestionSession replay resolves the same Ingestion Request", async () => {
  let stored: { resourceId: string; expiresAt: Date } | undefined;
  const repository: ControlPlaneRepository = {
    completeCommand: async ({ result }) => result,
    async resolveCommand(input) {
      stored ??= { resourceId: input.resourceId, expiresAt: input.expiresAt };
      return stored;
    },
  };
  const access: PlatformAccess = {
    authorizeClientCredential: async () => { throw new Error("credential was not requested"); },
    createOwnerSession: async () => { throw new Error("session was not requested"); },
    authorize: async ({ causeChain }) => ({
      clientIdentityId: "web-identity",
      authorizationGrantId: "web-grant",
      causeChain,
      availableActions: ["CreateIngestionSession"],
    }),
    getClientCapabilities: async () => { throw new Error("capabilities were not requested"); },
  };
  const domain = unavailableDomainServices();
  const requestIds: string[] = [];
  domain.ingestion.createSession = async (input) => {
    requestIds.push(input.id);
    return {
      schemaVersion: "ingestion-request-v1",
      id: input.id,
      resourceVersion: 1,
      allowedActions: ["UploadIngestionPayload"],
      status: "AwaitingUpload",
      originalName: input.originalName,
      declaredMediaType: input.declaredMediaType,
      expectedSizeBytes: input.expectedSizeBytes,
      expectedSha256: input.expectedSha256,
    };
  };
  let generated = 0;
  const platform = createPlatformInterface({
    ...domain,
    access,
    queryStatus: async () => { throw new Error("status was not requested"); },
    repository,
    clock: () => new Date("2026-09-05T12:00:00.000Z"),
    createId: () => `request-${++generated}`,
  });
  const input = {
    sessionToken: "owner-session",
    idempotencyKey: "ingestion-command-1",
    originalName: "invoice.pdf",
    declaredMediaType: "application/pdf",
    expectedSizeBytes: 14,
    expectedSha256: "d5db70fbccdd8ccc6a553604b79a09cd33083b401340d546efa08a52142c972e",
    context: { causeChain: ["web-cause", "api-cause"] },
  };

  const first = await platform.createIngestionSession(input);
  const retry = await platform.createIngestionSession(input);

  assert.equal(first.id, retry.id);
  assert.deepEqual(requestIds, ["request-1", "request-1"]);
});

test("FetchIngestionSource is authorized and replayed with the same Ingestion Request ID", async () => {
  let stored: { resourceId: string; expiresAt: Date } | undefined;
  const repository: ControlPlaneRepository = {
    completeCommand: async ({ result }) => result,
    async resolveCommand(input) {
      assert.equal(input.commandType, "FetchIngestionSource");
      stored ??= { resourceId: input.resourceId, expiresAt: input.expiresAt };
      return stored;
    },
  };
  const actions: string[] = [];
  const access: PlatformAccess = {
    authorizeClientCredential: async () => { throw new Error("credential was not requested"); },
    createOwnerSession: async () => { throw new Error("session was not requested"); },
    authorize: async ({ action, causeChain }) => {
      actions.push(action);
      return {
        clientIdentityId: "web-identity",
        authorizationGrantId: "web-grant",
        causeChain,
        availableActions: ["FetchIngestionSource"],
      };
    },
    getClientCapabilities: async () => { throw new Error("capabilities were not requested"); },
  };
  const domain = unavailableDomainServices();
  const requestIds: string[] = [];
  domain.ingestion.fetch = async (input) => {
    requestIds.push(input.id);
    return {
      schemaVersion: "ingestion-request-v1",
      id: input.id,
      resourceVersion: 3,
      allowedActions: [],
      status: "Accepted",
      originalName: input.originalName,
      declaredMediaType: input.declaredMediaType,
    };
  };
  let generated = 0;
  const platform = createPlatformInterface({
    ...domain,
    access,
    queryStatus: async () => { throw new Error("status was not requested"); },
    repository,
    clock: () => new Date("2026-09-05T12:00:00.000Z"),
    createId: () => `fetch-request-${++generated}`,
  });
  const input = {
    sessionToken: "owner-session",
    idempotencyKey: "fetch-command-1",
    sourceUrl: "https://documents.example/report.pdf",
    originalName: "report.pdf",
    declaredMediaType: "application/pdf",
    context: { causeChain: ["web-cause", "api-cause"] },
  };

  const first = await platform.fetchIngestionSource(input);
  const retry = await platform.fetchIngestionSource(input);

  assert.equal(first.id, retry.id);
  assert.deepEqual(requestIds, ["fetch-request-1", "fetch-request-1"]);
  assert.deepEqual(actions, ["FetchIngestionSource", "FetchIngestionSource"]);
});

test("a concurrent FetchIngestionSource stays pending instead of persisting a terminal rejection", async () => {
  let completed = false;
  const repository: ControlPlaneRepository = {
    completeCommand: async ({ result }) => {
      completed = true;
      return result;
    },
    resolveCommand: async (input) => ({
      resourceId: input.resourceId,
      expiresAt: input.expiresAt,
      ...(input.commandId ? { commandId: input.commandId } : {}),
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
    }),
  };
  const access: PlatformAccess = {
    authorizeClientCredential: async () => { throw new Error("credential was not requested"); },
    createOwnerSession: async () => { throw new Error("session was not requested"); },
    authorize: async ({ causeChain }) => ({
      clientIdentityId: "web-identity",
      authorizationGrantId: "web-grant",
      causeChain,
      availableActions: ["FetchIngestionSource"],
    }),
    getClientCapabilities: async () => { throw new Error("capabilities were not requested"); },
  };
  const domain = unavailableDomainServices();
  domain.ingestion.fetch = async () => {
    throw new IngestionError("fetch_in_progress", "shared-request");
  };
  const platform = createPlatformInterface({
    ...domain,
    access,
    queryStatus: async () => { throw new Error("status was not requested"); },
    repository,
    clock: () => new Date("2026-09-05T12:00:00.000Z"),
    createId: () => "shared-request",
  });

  await assert.rejects(platform.fetchIngestionSource({
    sessionToken: "owner-session",
    idempotencyKey: "fetch-command-pending",
    sourceUrl: "https://documents.example/report.pdf",
    originalName: "report.pdf",
    declaredMediaType: "application/pdf",
    context: { causeChain: ["web-cause", "api-cause"] },
  }), (error: unknown) => error instanceof IngestionError && error.code === "fetch_in_progress");
  assert.equal(completed, false);
});
