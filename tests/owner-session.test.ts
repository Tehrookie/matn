import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";

import { createApiServer } from "../src/api/server.js";
import type { PlatformStatusQuery } from "../src/control-plane/status.js";
import {
  AccessDeniedError,
  type OwnerSessionReceipt,
  type PlatformAccess,
} from "../src/security/access.js";

interface TestAccess {
  openOwnerSession(input: {
    clientCredential: string;
    idempotencyKey: string;
    causeChain: string[];
  }): Promise<OwnerSessionReceipt>;
  authorize: PlatformAccess["authorize"];
  getClientCapabilities: PlatformAccess["getClientCapabilities"];
}

function createTestApiServer(dependencies: {
  queryStatus: PlatformStatusQuery;
  access: TestAccess;
}) {
  return createApiServer({
    platform: {
      openOwnerSession: ({ clientCredential, idempotencyKey, context }) => (
        dependencies.access.openOwnerSession({
          clientCredential,
          idempotencyKey,
          causeChain: context.causeChain,
        })
      ),
      async getClientCapabilities({ sessionToken, context }) {
        const client = await dependencies.access.authorize({
          sessionToken,
          action: "GetClientCapabilities",
          causeChain: context.causeChain,
        });
        return dependencies.access.getClientCapabilities(client);
      },
      async getPlatformStatus({ sessionToken, context }) {
        await dependencies.access.authorize({
          sessionToken,
          action: "GetPlatformStatus",
          causeChain: context.causeChain,
        });
        return dependencies.queryStatus();
      },
      async createIngestionSession() { throw new Error("ingestion was not requested"); },
      async fetchIngestionSource() { throw new Error("ingestion was not requested"); },
      async uploadIngestionPayload() { throw new Error("ingestion was not requested"); },
      async finalizeIngestion() { throw new Error("ingestion was not requested"); },
      async getIngestionRequest() { throw new Error("ingestion was not requested"); },
      async createDownloadGrant() { throw new Error("download was not requested"); },
      async downloadArtifact() { throw new Error("download was not requested"); },
      async setArtifactPin() { throw new Error("unused"); },
      async previewArtifactRetention() { throw new Error("unused"); },
      async getArtifactDisplay(): Promise<never> { throw new Error("unexpected display query"); },
      async updateArtifactDisplay(): Promise<never> { throw new Error("unexpected display command"); },
      async getArtifact() { throw new Error("artifact was not requested"); },
      async requestArtifactDeletion() { throw new Error("deletion was not requested"); },
      async restoreArtifact() { throw new Error("restoration was not requested"); },
      async startOperationRun() { throw new Error("execution was not requested"); },
      async getOperationRun() { throw new Error("execution was not requested"); },
      async getOperationRunDiagnostics() { throw new Error("execution was not requested"); },
      async getOperationRunEvents() { throw new Error("execution was not requested"); },
      async requestOperationCancellation() { throw new Error("execution was not requested"); },
      async getProviderCatalog() { throw new Error("provider catalog was not requested"); },
      async setOwnerDefault() { throw new Error("provider default was not requested"); },
      async purgeArtifactNow() { throw new Error("purge was not requested"); },
      async attemptPdfRecovery() { throw new Error("recovery was not requested"); },
      async getRecoveryAttempts() { throw new Error("recovery was not requested"); },
      async getRecoveryAttempt() { throw new Error("recovery was not requested"); },
      async getPartialRecoveryReport() { throw new Error("recovery was not requested"); },
      async publishWorkflowDefinition() { throw new Error("workflow was not requested"); },
      async getWorkflowDefinition() { throw new Error("workflow was not requested"); },
      async startWorkflowRun() { throw new Error("workflow was not requested"); },
      async getWorkflowRun() { throw new Error("workflow was not requested"); },
      async cancelWorkflowRun() { throw new Error("workflow was not requested"); },
      async holdWorkflowRun() { throw new Error("workflow was not requested"); },
      async resumeWorkflowRun() { throw new Error("workflow was not requested"); },
      async rerunWorkflowStep() { throw new Error("workflow was not requested"); },
      async restoreWorkflowStepResult() { throw new Error("workflow was not requested"); },
      async createCollection() { throw new Error("retrieval was not requested"); },
      async getCollection() { throw new Error("retrieval was not requested"); },
      async listCollections() { throw new Error("retrieval was not requested"); },
      async addDocumentToCollection() { throw new Error("retrieval was not requested"); },
      async removeDocumentFromCollection() { throw new Error("retrieval was not requested"); },
      async rebuildCollectionIndex() { throw new Error("retrieval was not requested"); },
      async reconcileCollectionIndex() { throw new Error("retrieval was not requested"); },
      async searchCollection() { throw new Error("retrieval was not requested"); },
      async createExperiment() { throw new Error("experiments was not requested"); },
      async getExperiment() { throw new Error("experiments was not requested"); },
      async startExperiment() { throw new Error("experiments was not requested"); },
      async cancelExperiment() { throw new Error("experiments was not requested"); },
      async createManualReview() { throw new Error("experiments was not requested"); },
      async getManualReview() { throw new Error("experiments was not requested"); },
      async recordManualJudgment() { throw new Error("experiments was not requested"); },
      async createResultSelection() { throw new Error("experiments was not requested"); },
      async getResultSelections() { throw new Error("experiments was not requested"); },
      async createPromotionProposal() { throw new Error("promotion was not requested"); },
      async getPromotionProposal() { throw new Error("promotion was not requested"); },
      async applyPromotion() { throw new Error("promotion was not requested"); },
      async applyResultSelection() { throw new Error("result selection was not requested"); },
      async getCorpusRevision() { throw new Error("corpus was not requested"); },
      async registerCorpusCase() { throw new Error("corpus was not requested"); },
      async createCorpusReport() { throw new Error("corpus was not requested"); },
      async getCorpusReport() { throw new Error("corpus was not requested"); },
      async publishCorpusReport() { throw new Error("corpus was not requested"); },
      async recordCaseAdjudication() { throw new Error("corpus was not requested"); },
    },
    queryHealth: dependencies.queryStatus,
  });
}

test("Platform Interface rejects a query without an Owner session", async (context) => {
  const server = createTestApiServer({
    queryStatus: async () => {
      throw new Error("unauthorized query reached its handler");
    },
    access: {
      openOwnerSession: async () => {
        throw new Error("session command was not requested");
      },
      authorize: async () => {
        throw new Error("missing credentials must be rejected at the transport boundary");
      },
      getClientCapabilities: async () => {
        throw new Error("capabilities query was not requested");
      },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());

  const address = server.address();
  assert(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/platform/status`);

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), {
    error: {
      code: "authentication_required",
      message: "An active Owner session is required.",
    },
  });
});

test("Owner session does not accept Client Identity from the request body", async (context) => {
  const server = createTestApiServer({
    queryStatus: async () => {
      throw new Error("status query was not requested");
    },
    access: {
      openOwnerSession: async () => {
        throw new Error("an identity-bearing payload must be rejected");
      },
      authorize: async () => {
        throw new Error("authorization was not requested");
      },
      getClientCapabilities: async () => {
        throw new Error("capabilities query was not requested");
      },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());

  const address = server.address();
  assert(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/owner/sessions`, {
    method: "POST",
    headers: {
      authorization: "ClientCredential local-web-credential",
      "content-type": "application/json",
    },
    body: JSON.stringify({ clientIdentityId: "chosen-by-caller" }),
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: {
      code: "invalid_request",
      message: "Owner session requests do not accept a body.",
    },
  });
});

test("Owner opens a short-lived session from the Web Client Identity credential", async (context) => {
  const received: Array<{
    clientCredential: string;
    idempotencyKey: string;
    causeChain: string[];
  }> = [];
  const server = createTestApiServer({
    queryStatus: async () => {
      throw new Error("status query was not requested");
    },
    access: {
      openOwnerSession: async (input) => {
        received.push(input);
        return {
          sessionToken: "opaque-session-token",
          expiresAt: "2026-09-05T12:15:00.000Z",
          clientIdentity: {
            id: "0199-identity",
            displayName: "Local Web",
          },
        };
      },
      authorize: async () => {
        throw new Error("authorization was not requested");
      },
      getClientCapabilities: async () => {
        throw new Error("capabilities query was not requested");
      },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());

  const address = server.address();
  assert(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/owner/sessions`, {
    method: "POST",
    headers: {
      authorization: "ClientCredential local-web-credential",
      "idempotency-key": "browser-command-1",
      "x-cause-id": "0199a1f0-6c00-7000-8000-000000000001",
    },
  });

  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    sessionToken: "opaque-session-token",
    expiresAt: "2026-09-05T12:15:00.000Z",
    clientIdentity: {
      id: "0199-identity",
      displayName: "Local Web",
    },
  });
  assert.equal(received.length, 1);
  assert.equal(received[0]?.clientCredential, "local-web-credential");
  assert.equal(received[0]?.idempotencyKey, "browser-command-1");
  assert.equal(received[0]?.causeChain[0], "0199a1f0-6c00-7000-8000-000000000001");
  assert.match(received[0]?.causeChain[1] ?? "", /^[0-9a-f-]{36}$/);
});

test("Owner session Command reports a valid credential outside its Grant as forbidden", async (context) => {
  const server = createTestApiServer({
    queryStatus: async () => { throw new Error("status query was not requested"); },
    access: {
      openOwnerSession: async () => {
        throw new AccessDeniedError("action_not_authorized");
      },
      authorize: async () => { throw new Error("query was not requested"); },
      getClientCapabilities: async () => { throw new Error("query was not requested"); },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());

  const address = server.address();
  assert(address && typeof address === "object");
  const response = await fetch(`http://127.0.0.1:${address.port}/owner/sessions`, {
    method: "POST",
    headers: {
      authorization: "ClientCredential valid-but-ungranted",
      "idempotency-key": "browser-command-2",
    },
  });

  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, "action_not_authorized");
});

test("Owner reads the Web Client Identity capabilities through its active session", async (context) => {
  const server = createTestApiServer({
    queryStatus: async () => {
      throw new Error("status query was not requested");
    },
    access: {
      openOwnerSession: async () => {
        throw new Error("session command was not requested");
      },
      authorize: async ({ causeChain }) => ({
        clientIdentityId: "web-identity",
        authorizationGrantId: "web-grant",
        causeChain,
        availableActions: ["GetPlatformStatus", "GetClientCapabilities"],
      }),
      getClientCapabilities: async (client) => ({
        clientIdentityId: client.clientIdentityId,
        capabilities: client.availableActions,
      }),
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());

  const address = server.address();
  assert(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/client/capabilities`, {
    headers: {
      authorization: "Bearer active-owner-session",
      "x-cause-id": "0199-capabilities-cause",
    },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    clientIdentityId: "web-identity",
    capabilities: ["GetPlatformStatus", "GetClientCapabilities"],
  });
});

test("Platform Interface safely rejects a session invalidated by Grant revocation", async (context) => {
  const server = createTestApiServer({
    queryStatus: async () => {
      throw new Error("revoked session reached its query handler");
    },
    access: {
      openOwnerSession: async () => {
        throw new Error("session command was not requested");
      },
      authorize: async () => {
        throw new AccessDeniedError("invalid_owner_session");
      },
      getClientCapabilities: async () => {
        throw new Error("capabilities query was not requested");
      },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());

  const address = server.address();
  assert(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/platform/status`, {
    headers: { authorization: "Bearer revoked-session" },
  });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), {
    error: {
      code: "invalid_owner_session",
      message: "The Owner session is invalid, expired, or revoked.",
    },
  });
});
