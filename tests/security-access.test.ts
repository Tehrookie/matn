import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import type { PlatformAction } from "../src/security/access.js";
import {
  createAccessService,
  type AccessRepository,
} from "../src/security/service.js";

const allActions: PlatformAction[] = [
  "OpenOwnerSession",
  "GetPlatformStatus",
  "GetClientCapabilities",
  "CreateIngestionSession",
  "FetchIngestionSource",
  "UploadIngestionPayload",
  "FinalizeIngestion",
  "GetIngestionRequest",
  "CreateDownloadGrant",
  "DownloadArtifact",
  "RequestArtifactDeletion",
  "RestoreArtifact",
  "PurgeArtifactNow",
];

function unusedRepository(overrides: Partial<AccessRepository>): AccessRepository {
  return {
    findClientByCredentialDigest: async () => null,
    createOwnerSession: async () => undefined,
    findSessionByTokenDigest: async () => null,
    appendAuditEvent: async () => undefined,
    ...overrides,
  };
}

function accessService(repository: AccessRepository) {
  return createAccessService({
    repository,
    catalogActions: allActions,
    clock: () => new Date("2026-09-05T12:00:00.000Z"),
    createId: () => "0199-generated-id",
    deriveSessionToken: () => "owner-session-secret",
  });
}

test("GetClientCapabilities returns the Catalog, Grant, policy, and channel intersection", async () => {
  const access = accessService(unusedRepository({
    findSessionByTokenDigest: async () => ({
      clientIdentityId: "web-identity",
      authorizationGrantId: "web-grant",
      grantedActions: allActions,
      policyActions: ["GetClientCapabilities"],
      channelActions: ["GetPlatformStatus", "GetClientCapabilities"],
      active: true,
    }),
  }));

  const client = await access.authorize({
    sessionToken: "active-session",
    action: "GetClientCapabilities",
    causeChain: ["web-cause", "api-cause"],
  });

  assert.deepEqual(await access.getClientCapabilities(client), {
    clientIdentityId: "web-identity",
    capabilities: ["GetClientCapabilities"],
  });
});

test("Security creates an Owner session with digests and an atomic redacted audit", async () => {
  const sessions: Parameters<AccessRepository["createOwnerSession"]>[0][] = [];
  const auditEvents: Parameters<AccessRepository["createOwnerSession"]>[1][] = [];
  const access = accessService(unusedRepository({
    findClientByCredentialDigest: async (credentialDigest) => {
      assert.equal(
        credentialDigest,
        createHash("sha256").update("web-credential").digest("hex"),
      );
      return {
        clientIdentityId: "web-identity",
        displayName: "Local Web",
        authorizationGrantId: "web-grant",
        grantedActions: allActions,
        policyActions: allActions,
        channelActions: allActions,
      };
    },
    createOwnerSession: async (session, audit) => {
      sessions.push(session);
      auditEvents.push(audit);
    },
  }));

  const client = await access.authorizeClientCredential({
    clientCredential: "web-credential",
    action: "OpenOwnerSession",
    causeChain: ["web-cause", "api-cause"],
  });
  const receipt = await access.createOwnerSession({
    client,
    clientCredential: "web-credential",
    idempotencyKey: "browser-command-1",
    sessionId: "session-id",
    expiresAt: new Date("2026-09-05T12:15:00.000Z"),
  });

  assert.equal(receipt.sessionToken, "owner-session-secret");
  assert.deepEqual(sessions, [{
    id: "session-id",
    clientIdentityId: "web-identity",
    authorizationGrantId: "web-grant",
    tokenDigest: createHash("sha256").update("owner-session-secret").digest("hex"),
    expiresAt: new Date("2026-09-05T12:15:00.000Z"),
  }]);
  assert.deepEqual(auditEvents, [{
    id: "0199-generated-id",
    occurredAt: new Date("2026-09-05T12:00:00.000Z"),
    clientIdentityId: "web-identity",
    authorizationGrantId: "web-grant",
    causeChain: ["web-cause", "api-cause"],
    action: "OpenOwnerSession",
    outcome: "allowed",
  }]);
});

test("a known session invalidated by Grant revocation is rejected and audited", async () => {
  const auditEvents: Parameters<AccessRepository["appendAuditEvent"]>[0][] = [];
  const access = accessService(unusedRepository({
    findSessionByTokenDigest: async () => ({
      clientIdentityId: "web-identity",
      authorizationGrantId: "web-grant",
      grantedActions: ["GetPlatformStatus"],
      policyActions: ["GetPlatformStatus"],
      channelActions: ["GetPlatformStatus"],
      active: false,
    }),
    appendAuditEvent: async (event) => { auditEvents.push(event); },
  }));

  await assert.rejects(access.authorize({
    sessionToken: "revoked-session",
    action: "GetPlatformStatus",
    causeChain: ["web-cause", "api-cause"],
  }), { code: "invalid_owner_session" });
  assert.equal(auditEvents[0]?.outcome, "denied");
  assert.deepEqual(auditEvents[0]?.causeChain, ["web-cause", "api-cause"]);
});

test("OpenOwnerSession is denied when persisted policy omits the Command", async () => {
  const auditEvents: Parameters<AccessRepository["appendAuditEvent"]>[0][] = [];
  const access = accessService(unusedRepository({
    findClientByCredentialDigest: async () => ({
      clientIdentityId: "web-identity",
      displayName: "Local Web",
      authorizationGrantId: "web-grant",
      grantedActions: ["OpenOwnerSession"],
      policyActions: [],
      channelActions: ["OpenOwnerSession"],
    }),
    appendAuditEvent: async (event) => { auditEvents.push(event); },
  }));

  await assert.rejects(access.authorizeClientCredential({
    clientCredential: "web-credential",
    action: "OpenOwnerSession",
    causeChain: ["web-cause", "api-cause"],
  }), { code: "action_not_authorized" });
  assert.equal(auditEvents[0]?.outcome, "denied");
});
