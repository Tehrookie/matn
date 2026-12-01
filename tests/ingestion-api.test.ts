import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";

import { createApiServer } from "../src/api/server.js";
import type { PlatformInterface } from "../src/control-plane/platform-interface.js";
import { IngestionError, IngestionFetchError } from "../src/ingestion/service.js";

function platform(overrides: Partial<PlatformInterface>): PlatformInterface {
  const unused = async (): Promise<never> => { throw new Error("unexpected Platform Interface action"); };
  return {
    openOwnerSession: unused,
    getClientCapabilities: unused,
    getPlatformStatus: unused,
    createIngestionSession: unused,
    fetchIngestionSource: unused,
    uploadIngestionPayload: unused,
    finalizeIngestion: unused,
    getIngestionRequest: unused,
    createDownloadGrant: unused,
    downloadArtifact: unused,
    getArtifact: unused,
    setArtifactPin: unused,
    previewArtifactRetention: unused,
    getArtifactDisplay: unused,
    updateArtifactDisplay: unused,
    requestArtifactDeletion: unused,
    restoreArtifact: unused,
    purgeArtifactNow: unused,
    startOperationRun: unused,
    getOperationRun: unused,
    getOperationRunDiagnostics: unused,
    getOperationRunEvents: unused,
    requestOperationCancellation: unused,
    getProviderCatalog: unused,
    setOwnerDefault: unused,
    attemptPdfRecovery: unused,
    getRecoveryAttempts: unused,
    getRecoveryAttempt: unused,
    getPartialRecoveryReport: unused,
    publishWorkflowDefinition: unused,
    getWorkflowDefinition: unused,
    startWorkflowRun: unused,
    getWorkflowRun: unused,
    cancelWorkflowRun: unused,
    holdWorkflowRun: unused,
    resumeWorkflowRun: unused,
    rerunWorkflowStep: unused,
    restoreWorkflowStepResult: unused,
    createCollection: unused,
    getCollection: unused,
    listCollections: unused,
    addDocumentToCollection: unused,
    removeDocumentFromCollection: unused,
    rebuildCollectionIndex: unused,
    reconcileCollectionIndex: unused,
    searchCollection: unused,
    createExperiment: unused,
    getExperiment: unused,
    startExperiment: unused,
    cancelExperiment: unused,
    createManualReview: unused,
    getManualReview: unused,
    recordManualJudgment: unused,
    createResultSelection: unused,
    getResultSelections: unused,
    createPromotionProposal: unused,
    getPromotionProposal: unused,
    applyPromotion: unused,
    applyResultSelection: unused,
    getCorpusRevision: unused,
    registerCorpusCase: unused,
    createCorpusReport: unused,
    getCorpusReport: unused,
    publishCorpusReport: unused,
    recordCaseAdjudication: unused,
    ...overrides,
  };
}

test("CreateIngestionSession accepts metadata without accepting a storage path", async (context) => {
  const received: Parameters<PlatformInterface["createIngestionSession"]>[0][] = [];
  const server = createApiServer({
    platform: platform({
      async createIngestionSession(input) {
        received.push(input);
        return {
          schemaVersion: "ingestion-request-v1",
          id: "0199-ingestion",
          resourceVersion: 1,
          allowedActions: ["UploadIngestionPayload"],
          status: "AwaitingUpload",
          originalName: "invoice.pdf",
          declaredMediaType: "application/pdf",
          expectedSizeBytes: 34,
          expectedSha256: "45a0c9cb285de42be92202ecf987556bbed9edd6095dae9e4152cb1f477977ce",
        };
      },
    }),
    queryHealth: async () => ({
      status: "ready",
      services: { api: "available", database: "available", cache: "available" },
      databaseMigration: "0003_ingestion_artifacts",
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/ingestion-sessions`, {
    method: "POST",
    headers: {
      authorization: "Bearer owner-session",
      "content-type": "application/json",
      "idempotency-key": "upload-command-1",
    },
    body: JSON.stringify({
      originalName: "invoice.pdf",
      declaredMediaType: "application/pdf",
      expectedSizeBytes: 34,
      expectedSha256: "45a0c9cb285de42be92202ecf987556bbed9edd6095dae9e4152cb1f477977ce",
      storagePath: "/tmp/chosen-by-caller",
    }),
  });

  assert.equal(response.status, 201);
  assert.equal(received.length, 1);
  assert.equal("storagePath" in received[0]!, false);
  assert.deepEqual(await response.json(), {
    schemaVersion: "ingestion-request-v1",
    id: "0199-ingestion",
    resourceVersion: 1,
    allowedActions: ["UploadIngestionPayload"],
    status: "AwaitingUpload",
    originalName: "invoice.pdf",
    declaredMediaType: "application/pdf",
    expectedSizeBytes: 34,
    expectedSha256: "45a0c9cb285de42be92202ecf987556bbed9edd6095dae9e4152cb1f477977ce",
  });
});

test("Ingestion payload and Artifact range remain streamed at the HTTP boundary", async (context) => {
  const uploadedChunks: Buffer[] = [];
  const server = createApiServer({
    platform: platform({
      async uploadIngestionPayload(input) {
        for await (const chunk of input.content) uploadedChunks.push(Buffer.from(chunk));
        return {
          schemaVersion: "ingestion-request-v1",
          id: input.ingestionRequestId,
          resourceVersion: 2,
          allowedActions: ["FinalizeIngestion"],
          status: "Uploaded",
          originalName: "invoice.pdf",
          declaredMediaType: "application/pdf",
          expectedSizeBytes: 10,
          expectedSha256: "0".repeat(64),
          actualSizeBytes: 10,
          actualSha256: "0".repeat(64),
          detectedMediaType: "application/pdf",
        };
      },
      async downloadArtifact(input) {
        assert.deepEqual(input.range, { start: 2, endInclusive: 5 });
        return {
          statusCode: 206,
          mediaType: "application/pdf",
          sizeBytes: 4,
          contentRange: "bytes 2-5/10",
          content: (async function* () {
            yield Buffer.from("23");
            yield Buffer.from("45");
          })(),
        };
      },
    }),
    queryHealth: async () => ({
      status: "ready",
      services: { api: "available", database: "available", cache: "available" },
      databaseMigration: "0003_ingestion_artifacts",
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const upload = await fetch(`${baseUrl}/ingestion-requests/ingestion-1/content`, {
    method: "PUT",
    headers: {
      authorization: "Bearer owner-session",
      "idempotency-key": "upload-content-command-1",
    },
    body: Buffer.from("0123456789"),
  });
  assert.equal(upload.status, 200);
  assert.deepEqual(Buffer.concat(uploadedChunks), Buffer.from("0123456789"));

  const download = await fetch(`${baseUrl}/downloads/download-1`, {
    headers: {
      authorization: "Bearer owner-session",
      "x-download-token": "download-secret",
      range: "bytes=2-5",
    },
  });
  assert.equal(download.status, 206);
  assert.equal(download.headers.get("content-range"), "bytes 2-5/10");
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), Buffer.from("2345"));

  const invalidRepresentation = await fetch(`${baseUrl}/artifacts/artifact-1/download-grants`, {
    method: "POST",
    headers: {
      authorization: "Bearer owner-session",
      "content-type": "application/json",
      "idempotency-key": "download-command-invalid",
    },
    body: JSON.stringify({ representation: "preview", maximumBytes: 4 }),
  });
  assert.equal(invalidRepresentation.status, 400);

  const malformedRange = await fetch(`${baseUrl}/downloads/download-2`, {
    headers: {
      authorization: "Bearer owner-session",
      "x-download-token": "download-secret",
      range: "bytes=4-",
    },
  });
  assert.equal(malformedRange.status, 416);
});

test("remote ingestion exposes accepted Artifacts and safe structured fetch failures", async (context) => {
  const hostileContentCanary = "HOSTILE-CONTENT-CANARY-DO-NOT-EXPOSE";
  const received: Parameters<PlatformInterface["fetchIngestionSource"]>[0][] = [];
  const server = createApiServer({
    platform: platform({
      async fetchIngestionSource(input) {
        received.push(input);
        if (input.sourceUrl.includes("metadata")) {
          const error = new IngestionFetchError("fetch_address_blocked", "0199-blocked-request");
          error.message = hostileContentCanary;
          throw error;
        }
        if (input.sourceUrl.includes("busy")) {
          throw new IngestionError("fetch_in_progress", "0199-busy-request");
        }
        return {
          schemaVersion: "ingestion-request-v1",
          id: "0199-fetched-request",
          resourceVersion: 3,
          allowedActions: [],
          status: "Accepted",
          originalName: input.originalName,
          declaredMediaType: input.declaredMediaType,
          expectedSizeBytes: 14,
          expectedSha256: "d5db70fbccdd8ccc6a553604b79a09cd33083b401340d546efa08a52142c972e",
          actualSizeBytes: 14,
          actualSha256: "d5db70fbccdd8ccc6a553604b79a09cd33083b401340d546efa08a52142c972e",
          detectedMediaType: "application/pdf",
          artifactId: "0199-artifact",
        };
      },
    }),
    queryHealth: async () => ({
      status: "ready",
      services: { api: "available", database: "available", cache: "available" },
      databaseMigration: "0004_fetch_broker",
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const accepted = await fetch(`${baseUrl}/ingestion-fetches`, {
    method: "POST",
    headers: {
      authorization: "Bearer owner-session",
      "content-type": "application/json",
      "idempotency-key": "fetch-command-1",
    },
    body: JSON.stringify({
      sourceUrl: "https://documents.example/report.pdf",
      originalName: "report.pdf",
      declaredMediaType: "application/pdf",
    }),
  });
  assert.equal(accepted.status, 201);
  assert.equal((await accepted.json()).status, "Accepted");
  assert.equal(received[0]?.sourceUrl, "https://documents.example/report.pdf");

  const blocked = await fetch(`${baseUrl}/ingestion-fetches`, {
    method: "POST",
    headers: {
      authorization: "Bearer owner-session",
      "content-type": "application/json",
      "idempotency-key": "fetch-command-2",
    },
    body: JSON.stringify({
      sourceUrl: "http://metadata/latest",
      originalName: "metadata",
      declaredMediaType: "application/octet-stream",
    }),
  });
  assert.equal(blocked.status, 422);
  const blockedBody = await blocked.text();
  assert.equal(blockedBody.includes(hostileContentCanary), false);
  assert.deepEqual(JSON.parse(blockedBody), {
    error: {
      code: "fetch_address_blocked",
      message: "The remote source could not be fetched safely.",
      ingestionRequestId: "0199-blocked-request",
    },
  });

  const busy = await fetch(`${baseUrl}/ingestion-fetches`, {
    method: "POST",
    headers: {
      authorization: "Bearer owner-session",
      "content-type": "application/json",
      "idempotency-key": "fetch-command-3",
    },
    body: JSON.stringify({
      sourceUrl: "https://busy.example/report.pdf",
      originalName: "report.pdf",
      declaredMediaType: "application/pdf",
    }),
  });
  assert.equal(busy.status, 409);
  assert.deepEqual(await busy.json(), {
    error: {
      code: "fetch_in_progress",
      message: "The Ingestion Request could not be processed.",
      ingestionRequestId: "0199-busy-request",
    },
  });
});

test("Provider catalog and Owner Default are exposed through authenticated Platform Interface routes", async (context) => {
  const defaults: Parameters<PlatformInterface["setOwnerDefault"]>[0][] = [];
  const server = createApiServer({
    platform: platform({
      async getProviderCatalog(input) {
        assert.equal(input.sessionToken, "owner-session");
        assert.equal(input.capability, "InspectPdf");
        return {
          schemaVersion: "provider-catalog-v1",
          capability: {
            id: "InspectPdf",
            displayName: "Inspect PDF",
            contractRevision: "inspect-pdf-v1",
          },
          catalogSnapshot: { id: "snapshot-1", revision: "catalog-1" },
          providers: [],
          profiles: [],
          defaults: {
            platform: { providerRevisionId: "01990000-0000-7000-8000-000000000002", revision: 0 },
          },
        };
      },
      async setOwnerDefault(input) {
        defaults.push(input);
        return {
          schemaVersion: "owner-default-v1",
          id: "owner-default-1",
          capability: input.capability,
          revision: 1,
          providerRevisionId: input.providerRevisionId,
          reason: input.reason,
          catalogSnapshot: { id: "snapshot-2", revision: "catalog-owner-default-InspectPdf-1" },
          createdAt: "2026-09-09T00:00:00.000Z",
        };
      },
    }),
    queryHealth: async () => ({
      status: "ready",
      services: { api: "available", database: "available", cache: "available" },
      databaseMigration: "0014_provider_selection_management",
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === "object");
  const baseUrl = "http://127.0.0.1:" + address.port;

  const catalog = await fetch(baseUrl + "/provider-catalog?capability=InspectPdf", {
    headers: { authorization: "Bearer owner-session" },
  });
  assert.equal(catalog.status, 200);
  assert.equal((await catalog.json()).schemaVersion, "provider-catalog-v1");

  const changed = await fetch(baseUrl + "/owner-defaults/InspectPdf", {
    method: "PUT",
    headers: {
      authorization: "Bearer owner-session",
      "content-type": "application/json",
      "idempotency-key": "owner-default-command-1",
    },
    body: JSON.stringify({
      providerRevisionId: "01990000-0000-7000-8000-000000000002",
      expectedRevision: 0,
      reason: "Prefer this Provider for routine inspection.",
    }),
  });
  assert.equal(changed.status, 200);
  assert.equal(defaults.length, 1);
  assert.deepEqual({
    capability: defaults[0]?.capability,
    providerRevisionId: defaults[0]?.providerRevisionId,
    expectedRevision: defaults[0]?.expectedRevision,
    reason: defaults[0]?.reason,
  }, {
    capability: "InspectPdf",
    providerRevisionId: "01990000-0000-7000-8000-000000000002",
    expectedRevision: 0,
    reason: "Prefer this Provider for routine inspection.",
  });
});
