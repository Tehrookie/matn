import { workerControlFixture } from "./support/worker-control.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { Readable } from "node:stream";

import { createApiServer } from "../src/api/server.js";
import type { PlatformInterface } from "../src/control-plane/platform-interface.js";
import {
  applyDocumentIrCorrections,
  documentIrToMarkdown,
  documentIrToRagProjection,
  type DocumentIr,
  type DocumentIrCorrection,
} from "../src/documents/document-ir.js";
import { createExecutionWorker } from "../src/execution/worker.js";
import type {
  ExecutionClaim,
  ExecutionRepository,
  OperationRunView,
} from "../src/execution/service.js";

function mockPlatform(overrides: Partial<PlatformInterface>): PlatformInterface {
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
    attemptPdfRecovery: unused,
    getRecoveryAttempts: unused,
    getRecoveryAttempt: unused,
    getPartialRecoveryReport: unused,
    startOperationRun: unused,
    getOperationRun: unused,
    getOperationRunDiagnostics: unused,
    getOperationRunEvents: unused,
    requestOperationCancellation: unused,
    getProviderCatalog: unused,
    setOwnerDefault: unused,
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

const sampleDocumentIr: DocumentIr = {
  schemaVersion: "document-ir-v1",
  pages: [
    {
      index: 1,
      label: "١",
      width: 595,
      height: 842,
      readingOrder: ["reg-1", "reg-2", "reg-3"],
    },
  ],
  elements: [
    {
      id: "elem-1",
      kind: "Paragraph",
      textRuns: [{ text: "نص عربي أولي", source: "EmbeddedText", direction: "RTL", language: "ar" }],
      regionIds: ["reg-1"],
    },
    {
      id: "elem-2",
      kind: "Unknown",
      textRuns: [{ text: "English Heading", source: "OCR", direction: "LTR", language: "en" }],
      regionIds: ["reg-2"],
      typeHint: { value: "Heading", source: "layout-model", confidence: 0.95 },
    },
    {
      id: "elem-multi",
      kind: "Paragraph",
      textRuns: [
        { text: "Column One", source: "EmbeddedText", regionId: "reg-3", direction: "LTR" },
      ],
      regionIds: ["reg-3"],
    },
  ],
  regions: [
    {
      id: "reg-1",
      elementId: "elem-1",
      pageIndex: 1,
      bounds: { x: 50, y: 50, width: 200, height: 40 },
      geometry: "Trusted",
    },
    {
      id: "reg-2",
      elementId: "elem-2",
      pageIndex: 1,
      bounds: { x: 50, y: 100, width: 200, height: 30 },
      geometry: "Approximate",
    },
    {
      id: "reg-3",
      elementId: "elem-multi",
      pageIndex: 1,
      bounds: { x: 300, y: 50, width: 200, height: 80 },
      geometry: "Trusted",
    },
  ],
};

test("POST /operation-runs accepts top-level canonical corrections for CorrectDocumentIr", async () => {
  let receivedInput: Parameters<PlatformInterface["startOperationRun"]>[0] | undefined;
  const server = createApiServer({
    platform: mockPlatform({
      async startOperationRun(input) {
        receivedInput = input;
        return {
          schemaVersion: "operation-run-v1",
          id: "op-1",
          resourceVersion: 1,
          allowedActions: [],
          capability: "CorrectDocumentIr",
          status: "Queued",
          phase: "Queued",
          warnings: [],
          selectionDecision: {
            reason: "Platform Default",
            provider: "Local Document IR Corrector",
            providerRevision: "local-document-correction-v1",
            adapter: "Document IR Correction Adapter",
            adapterRevision: "document-correction-adapter-v1",
            exclusions: [],
            effectiveSettings: {},
          },
          catalogSnapshot: { revision: "catalog-2026-09-15-t18" },
          resultSource: { kind: "Execution" },
          commandReceipt: {
            schemaVersion: "command-receipt-v1",
            commandId: "cmd-1",
            correlationId: "corr-1",
            status: "Accepted",
            resource: { type: "OperationRun", id: "op-1", queryHref: "/operation-runs/op-1" },
          },
        };
      },
    }),
    queryHealth: async () => ({
      status: "ready",
      services: { api: "available", database: "available", cache: "available" },
      databaseMigration: "0022_document_ir_corrections",
    }),
  });

  server.listen(0);
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;

  const validCorrections: DocumentIrCorrection[] = [
    { type: "UpdateText", elementId: "elem-1", text: "نص عربي مصحح", direction: "RTL", language: "ar" },
    { type: "ConfirmKind", elementId: "elem-2", kind: "Heading" },
    { type: "SetReadingOrder", pageIndex: 1, readingOrder: ["reg-2", "reg-1", "reg-3"] },
  ];

  const response = await fetch(`http://127.0.0.1:${port}/operation-runs`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-owner-token",
      "idempotency-key": "correct-cmd-1",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      capability: "CorrectDocumentIr",
      artifactId: "art-input-ir",
      corrections: validCorrections,
    }),
  });

  assert.equal(response.status, 202);
  assert.equal(receivedInput?.capability, "CorrectDocumentIr");
  assert.equal(receivedInput?.artifactId, "art-input-ir");
  assert.deepEqual(receivedInput?.corrections, validCorrections);
  assert.equal(receivedInput?.runOverride, undefined);

  server.close();
});

test("POST /operation-runs rejects non-canonical corrections and corrections inside runOverride", async () => {
  const server = createApiServer({
    platform: mockPlatform({}),
    queryHealth: async () => ({
      status: "ready",
      services: { api: "available", database: "available", cache: "available" },
      databaseMigration: "0022_document_ir_corrections",
    }),
  });

  server.listen(0);
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;

  // 1. Rejects alias "text"
  const aliasTextResponse = await fetch(`http://127.0.0.1:${port}/operation-runs`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-owner-token",
      "idempotency-key": "cmd-alias-1",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      capability: "CorrectDocumentIr",
      artifactId: "art-1",
      corrections: [{ type: "text", elementId: "elem-1", text: "alias text" }],
    }),
  });
  assert.equal(aliasTextResponse.status, 400);

  // 2. Rejects alias "kind"
  const aliasKindResponse = await fetch(`http://127.0.0.1:${port}/operation-runs`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-owner-token",
      "idempotency-key": "cmd-alias-2",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      capability: "CorrectDocumentIr",
      artifactId: "art-1",
      corrections: [{ type: "kind", elementId: "elem-2", kind: "Heading" }],
    }),
  });
  assert.equal(aliasKindResponse.status, 400);

  // 3. Rejects alias "reading_order"
  const aliasOrderResponse = await fetch(`http://127.0.0.1:${port}/operation-runs`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-owner-token",
      "idempotency-key": "cmd-alias-3",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      capability: "CorrectDocumentIr",
      artifactId: "art-1",
      corrections: [{ type: "reading_order", pageIndex: 1, readingOrder: ["reg-1"] }],
    }),
  });
  assert.equal(aliasOrderResponse.status, 400);

  // 4. Rejects corrections placed inside runOverride.settings
  const runOverrideCorrectionsResponse = await fetch(`http://127.0.0.1:${port}/operation-runs`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-owner-token",
      "idempotency-key": "cmd-override-1",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      capability: "CorrectDocumentIr",
      artifactId: "art-1",
      corrections: [],
      runOverride: {
        providerRevisionId: "01990000-0000-7000-8000-000000000071",
        settings: {
          corrections: [{ type: "UpdateText", elementId: "elem-1", text: "bypassed" }],
        },
      },
    }),
  });
  assert.equal(runOverrideCorrectionsResponse.status, 400);

  // 5. Rejects corrections when capability is not CorrectDocumentIr
  const inspectWithCorrections = await fetch(`http://127.0.0.1:${port}/operation-runs`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-owner-token",
      "idempotency-key": "cmd-inspect-1",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      capability: "InspectPdf",
      artifactId: "art-1",
      corrections: [{ type: "UpdateText", elementId: "elem-1", text: "ignored" }],
    }),
  });
  assert.equal(inspectWithCorrections.status, 400);

  // 6. Rejects alias fields instead of silently discarding them
  const aliasFieldResponse = await fetch(`http://127.0.0.1:${port}/operation-runs`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-owner-token",
      "idempotency-key": "cmd-alias-field-1",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      capability: "CorrectDocumentIr",
      artifactId: "art-1",
      corrections: [{
        type: "UpdateText",
        elementId: "elem-1",
        text: "replacement",
        region_id: "reg-1",
      }],
    }),
  });
  assert.equal(aliasFieldResponse.status, 400);

  // 7. Rejects undocumented top-level settings instead of treating them as a Run Override alias
  const topLevelSettingsResponse = await fetch(`http://127.0.0.1:${port}/operation-runs`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-owner-token",
      "idempotency-key": "cmd-top-level-settings-1",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      capability: "CorrectDocumentIr",
      artifactId: "art-1",
      corrections: [],
      settings: { profile: "unsupported-alias" },
    }),
  });
  assert.equal(topLevelSettingsResponse.status, 400);

  server.close();
});

test("Execution Worker derives new Document IR and rebuilds Markdown and RAG projections without mutating input", async () => {
  const originalDoc = structuredClone(sampleDocumentIr);
  const inputBuffer = Buffer.from(JSON.stringify(originalDoc));
  const storage = new Map<string, Buffer>();
  storage.set("input/document-ir.json", inputBuffer);

  const publishedArtifacts: Array<{
    artifactId: string;
    outputPort: string;
    storageKey: string;
    mediaType: string;
  }> = [];

  const storedCandidateResults: unknown[] = [];

  const claim: ExecutionClaim = {
    operationRunId: "op-run-corr-1",
    jobId: "job-corr-1",
    attemptId: "att-corr-1",
    leaseToken: "lease-1",
    leaseGeneration: 1,
    leasedUntil: new Date(Date.now() + 60_000),
    inputStorageKey: "input/document-ir.json",
    inputSizeBytes: inputBuffer.byteLength,
    capability: "CorrectDocumentIr",
    adapterId: "document-correction",
    adapterRevision: "document-correction-adapter-v1",
    effectiveSettings: {},
    corrections: [
      { type: "UpdateText", elementId: "elem-1", text: "نص عربي تم تصحيحه", direction: "RTL", language: "ar" },
      { type: "ConfirmKind", elementId: "elem-2", kind: "Heading" },
      { type: "SetReadingOrder", pageIndex: 1, readingOrder: ["reg-2", "reg-1", "reg-3"] },
    ],
    resourceRequirement: {
      resourceClass: "light.cpu",
      cpuCores: 1,
      memoryBytes: 128 * 1024 * 1024,
      temporaryStorageBytes: 64 * 1024 * 1024,
      adapter: { id: "document-correction", revision: "document-correction-adapter-v1" },
      runtimeRevision: "node-22.19.0",
      runtimeAssets: [],
    },
    resourceAllocation: {
      resourceClass: "light.cpu",
      cpuCores: 1,
      memoryBytes: 128 * 1024 * 1024,
      temporaryStorageBytes: 64 * 1024 * 1024,
      headroomMemoryBytes: 64 * 1024 * 1024,
    },
  };

  let jobCompleted = false;

  const repository: ExecutionRepository = {
    createOperationRun: async () => { throw new Error("not called"); },
    getOperationRun: async () => null,
    getClientEvents: async () => null,
    requestCancellation: async () => { throw new Error("not called"); },
    reconcile: async () => ({ dispatches: [], retried: 0, cancelled: 0, finalized: 0, failed: 0 }),
    pendingDispatches: async () => [],
    markDispatched: async () => {},
    heartbeat: async () => "Continue",
    beginValidation: async () => {},
    rejectCandidate: async () => {},
    finalizeSuccess: async (input: Parameters<ExecutionRepository["finalizeSuccess"]>[0]) => {
      jobCompleted = true;
      publishedArtifacts.push({
        artifactId: input.outputArtifactId,
        outputPort: "documentIr",
        storageKey: "",
        mediaType: "application/vnd.personal-platform.document-ir+json",
      });
      for (const add of input.additionalOutputs ?? []) {
        publishedArtifacts.push({
          artifactId: add.artifactId,
          outputPort: add.outputPort,
          storageKey: add.storageKey,
          mediaType: add.mediaType,
        });
      }
    },
    failAttempt: async () => {},
    completeFailure: async () => {},
    claim: async () => claim,
  } as unknown as ExecutionRepository;

  const payloadStore = {
    async read(key: string) {
      const buf = storage.get(key);
      if (!buf) throw new Error(`Not found in storage: ${key}`);
      return (async function* () { yield buf; })();
    },
    async writeQuarantine(key: string, content: AsyncIterable<Uint8Array>) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of content) chunks.push(chunk);
      storage.set(key, Buffer.concat(chunks));
    },
    async acceptQuarantine(key: string, digest: string) {
      const buf = storage.get(key);
      if (!buf) throw new Error("not in quarantine");
      const permKey = `accepted/${digest}`;
      storage.set(permKey, buf);
      return permKey;
    },
    async discardQuarantine(key: string) {
      storage.delete(key);
    },
    async delete(key: string) {
      storage.delete(key);
    },
    async write(key: string, content: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of content) chunks.push(chunk);
      storage.set(key, Buffer.concat(chunks));
    },
    async exists(key: string) {
      return storage.has(key);
    },
    prepareAcceptedPayload: async () => ({ storageKey: "", sha256: "" }),
    stageAcceptedPayload: async () => ({ storageKey: "", sha256: "" }),
  };

  const worker = createExecutionWorker({
    control: workerControlFixture({ repository,
    dispatcher: {
      dispatch: async () => {},
      receive: async () => ({ operationRunId: "op-run-corr-1", jobId: "job-corr-1" }),
    },
    payloadStore }),
    inspectPdf: async () => ({}),
    clock: () => new Date("2026-09-15T12:00:00Z"),
    createId: (() => {
      let counter = 0;
      return () => `generated-id-${++counter}`;
    })(),
    workerInstanceId: "worker-test-1",
  });

  const processed = await worker.runOnce(0);
  assert.equal(processed, true);
  assert.equal(jobCompleted, true);

  // Assert published ports: documentIr, markdown, ragProjection
  const ports = publishedArtifacts.map((p) => p.outputPort).sort();
  assert.deepEqual(ports, ["documentIr", "markdown", "ragProjection"]);

  // Verify derived Document IR
  const markdownOutput = publishedArtifacts.find((p) => p.outputPort === "markdown")!;
  const ragOutput = publishedArtifacts.find((p) => p.outputPort === "ragProjection")!;

  const markdownContent = storage.get(markdownOutput.storageKey)!.toString("utf8");
  assert.ok(markdownContent.includes("نص عربي تم تصحيحه"));
  assert.ok(markdownContent.includes("## English Heading"));

  const ragContent = JSON.parse(storage.get(ragOutput.storageKey)!.toString("utf8"));
  assert.equal(ragContent.schemaVersion, "rag-projection-v1");
  assert.equal(ragContent.chunks.length, 1);
  assert.equal(ragContent.chunks[0].pageIndex, 1);
  assert.equal(ragContent.chunks[0].pageLabel, "١");
  assert.deepEqual(ragContent.chunks[0].regionIds, ["reg-2", "reg-1", "reg-3"]);
  // Heading now appears first due to reading order
  assert.equal(
    ragContent.chunks[0].text,
    "## English Heading\n\nنص عربي تم تصحيحه\n\nColumn One",
  );

  // Assert original document IR in storage was NOT mutated
  const originalAfter = JSON.parse(storage.get("input/document-ir.json")!.toString("utf8"));
  assert.deepEqual(originalAfter, originalDoc);
  assert.equal(originalAfter.elements[0]?.textRuns[0]?.text, "نص عربي أولي");
  assert.equal(originalAfter.elements[1]?.kind, "Unknown");
});
