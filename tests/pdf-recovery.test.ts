import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createArtifactService } from "../src/artifacts/service.js";
import { createExecutionService, ExecutionError } from "../src/execution/service.js";
import {
  createIngestionService,
  type IngestionRepository,
  type IngestionRequestRecord,
  type PartialRecoveryReportRecord,
  type PayloadStore,
  type RecoveryAttemptRecord,
} from "../src/ingestion/service.js";
import type { PdfRecoveryResult, RecoverSandboxInput } from "../src/execution/adapters/pdf-sandbox.js";

function createRecoveryHarness(options: {
  mockRunner?: (input: RecoverSandboxInput) => Promise<PdfRecoveryResult>;
} = {}) {
  const requests = new Map<string, IngestionRequestRecord>();
  const recoveryAttempts = new Map<string, RecoveryAttemptRecord>();
  const partialReports = new Map<string, PartialRecoveryReportRecord>();
  const payloads = new Map<string, Buffer>();
  const artifactsMap = new Map<string, { id: string; mediaType: string; storageKey: string; sizeBytes: number }>();
  const bundlesMap = new Map<string, any>();

  const repository: IngestionRepository = {
    async createRequest(record) {
      requests.set(record.id, record);
      return record;
    },
    async findRequest(id) {
      return requests.get(id) ?? null;
    },
    async claimFetch() { return null; },
    async recordUpload(id, upload) {
      const req = requests.get(id)!;
      const updated = { ...req, inspection: upload, status: "Uploaded" as const };
      requests.set(id, updated);
      return updated;
    },
    async recordFetch() { throw new Error("not implemented"); },
    async rejectRequest(id, rejectionCode) {
      const req = requests.get(id)!;
      const updated = { ...req, status: "Rejected" as const, rejectionCode };
      requests.set(id, updated);
      return updated;
    },
    async quarantineRequest(id) {
      const req = requests.get(id)!;
      const updated = { ...req, status: "Quarantined" as const };
      requests.set(id, updated);
      return updated;
    },
    async recordRecoveryAttempt(record) {
      recoveryAttempts.set(record.id, record);
      return record;
    },
    async findRecoveryAttempts(ingestionRequestId) {
      return [...recoveryAttempts.values()].filter(a => a.ingestionRequestId === ingestionRequestId);
    },
    async findRecoveryAttempt(attemptId) {
      return recoveryAttempts.get(attemptId) ?? null;
    },
    async findPartialRecoveryReport(ingestionRequestId) {
      const reports = [...partialReports.values()].filter(r => r.ingestionRequestId === ingestionRequestId);
      return reports.at(-1) ?? null;
    },
  };

  const payloadStore: PayloadStore = {
    async writeQuarantine(key, content) {
      const chunks: Buffer[] = [];
      for await (const chunk of content) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      payloads.set(key, Buffer.concat(chunks));
    },
    async acceptQuarantine(key, digest) {
      const dest = `objects/${digest}`;
      payloads.set(dest, payloads.get(key)!);
      return dest;
    },
    async discardQuarantine(key) {
      payloads.delete(key);
    },
    async read(key) {
      const data = payloads.get(key);
      if (!data) throw new Error("file not found");
      return (async function* () { yield data; })();
    },
    async exists(key) {
      return payloads.has(key);
    },
    async write(key, content) {
      const chunks: Buffer[] = [];
      for await (const chunk of content) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      payloads.set(key, Buffer.concat(chunks));
    },
  };

  const artifactService = {
    async getDisposition(id: string) {
      const a = artifactsMap.get(id);
      return a ? { id, resourceVersion: 1, disposition: "Available" as const } : null;
    },
    async acceptIngestion({ request }: { request: IngestionRequestRecord; storageKey: string }) {
      const updated = { ...request, status: "Accepted" as const, artifactId: "art-orig", contentDescriptorId: "cd-orig" };
      requests.set(request.id, updated);
      return updated;
    },
    async commitFullPdfRecovery(input: Parameters<ReturnType<typeof createArtifactService>["commitFullPdfRecovery"]>[0]) {
      const updated = {
        ...input.request,
        status: "Accepted" as const,
        artifactId: input.artifactId,
        contentDescriptorId: input.contentDescriptorId,
      };
      requests.set(input.request.id, updated);
      artifactsMap.set(input.artifactId, {
        id: input.artifactId,
        mediaType: input.mediaType,
        storageKey: input.storageKey,
        sizeBytes: input.sizeBytes,
      });
      recoveryAttempts.set(input.attempt.id, input.attempt);
      return updated;
    },
    async commitPartialPdfRecovery(input: Parameters<ReturnType<typeof createArtifactService>["commitPartialPdfRecovery"]>[0]) {
      for (const page of input.pages) {
        artifactsMap.set(page.artifactId, {
          id: page.artifactId,
          mediaType: page.mediaType,
          storageKey: page.storageKey,
          sizeBytes: page.sizeBytes,
        });
      }
      artifactsMap.set(input.bundle.artifactId, {
        id: input.bundle.artifactId,
        mediaType: input.bundle.mediaType,
        storageKey: input.bundle.storageKey,
        sizeBytes: input.bundle.sizeBytes,
      });
      bundlesMap.set(input.bundle.artifactId, input.bundle);
      partialReports.set(input.report.id, input.report);
      recoveryAttempts.set(input.attempt.id, input.attempt);
    },
  };

  const ingestionService = createIngestionService({
    repository,
    payloadStore,
    artifacts: artifactService as unknown as ReturnType<typeof createArtifactService>,
    fetchBroker: { fetch: async () => { throw new Error(); } },
    maximumPayloadBytes: 10 * 1024 * 1024,
    clock: () => new Date("2026-09-15T00:00:00.000Z"),
    pdfSandbox: {
      recoverPdf: options.mockRunner ?? (async () => { throw new Error("PDF recovery runner was not configured"); }),
    },
  });

  return {
    requests,
    recoveryAttempts,
    partialReports,
    payloads,
    artifactsMap,
    bundlesMap,
    ingestionService,
    payloadStore,
  };
}

test("FullRecovery: restores all pages, preserves quarantine payload, transitions request to Accepted", async () => {
  const fakePdf = Buffer.from("%PDF-1.7\nrepaired\n%%EOF", "utf8");

  const harness = createRecoveryHarness({
    mockRunner: async (input) => {
      const { writeFile } = await import("node:fs/promises");
      const { join } = await import("node:path");
      const repairedPath = join(input.outputDir, "repaired.pdf");
      await writeFile(repairedPath, fakePdf);
      return {
        tool: input.tool,
        toolVersion: "pikepdf-9.11.0",
        outcome: "FullRecovery",
        fullPdfPath: repairedPath,
        totalPages: 2,
        recoveredPages: [
          { pageIndex: 1, pageLabel: "1", path: repairedPath },
          { pageIndex: 2, pageLabel: "2", path: repairedPath },
        ],
        missingPages: [],
        redactedEvidence: {
          repaired: true,
          warnings: ["recovered xref table"],
        },
      };
    },
  });

  const corruptPayload = Buffer.from("%PDF-1.7 corrupt damaged stream %%EOF");
  const requestId = "req-1";
  const quarantineKey = `quarantine/${requestId}`;
  await harness.payloadStore.writeQuarantine(quarantineKey, (async function* () { yield corruptPayload; })(), 1024 * 1024);

  await harness.ingestionService.createSession({
    id: requestId,
    clientIdentityId: "client-1",
    originalName: "damaged.pdf",
    declaredMediaType: "application/pdf",
    expectedSizeBytes: corruptPayload.length,
    expectedSha256: createHash("sha256").update(corruptPayload).digest("hex"),
  });

  await harness.ingestionService.upload({
    ingestionRequestId: requestId,
    clientIdentityId: "client-1",
    content: (async function* () { yield corruptPayload; })(),
  });

  const attempt = await harness.ingestionService.attemptRecovery({
    ingestionRequestId: requestId,
    clientIdentityId: "client-1",
    tool: "pikepdf",
    budget: { timeoutMilliseconds: 5000 },
  });

  assert.equal(attempt.outcome, "FullRecovery");
  assert.equal(attempt.tool, "pikepdf");
  assert.equal(attempt.toolVersion, "pikepdf-9.11.0");
  assert(attempt.recoveredArtifactId, "Must have recovered artifact id");

  assert(await harness.payloadStore.exists(quarantineKey), "Quarantine payload must remain in storage");

  const request = await harness.ingestionService.get({
    ingestionRequestId: requestId,
    clientIdentityId: "client-1",
  });
  assert.equal(request.status, "Accepted");
  assert.equal(request.artifactId, attempt.recoveredArtifactId);
});

test("Recovery budget is normalized, enforced, and passed to the sandbox", async () => {
  let sandboxInput: RecoverSandboxInput | undefined;
  const harness = createRecoveryHarness({
    mockRunner: async (input) => {
      sandboxInput = input;
      return {
        tool: input.tool,
        toolVersion: "9.11.0",
        outcome: "RecoveryFailed",
        redactedEvidence: { error: "fixture" },
      };
    },
  });
  const payload = Buffer.from("%PDF-1.7 damaged %%EOF");
  await harness.payloadStore.writeQuarantine("quarantine/req-budget", (async function* () { yield payload; })(), 1024);
  await harness.ingestionService.createSession({
    id: "req-budget",
    clientIdentityId: "client-1",
    originalName: "budget.pdf",
    declaredMediaType: "application/pdf",
    expectedSizeBytes: payload.length,
    expectedSha256: createHash("sha256").update(payload).digest("hex"),
  });
  await harness.ingestionService.upload({
    ingestionRequestId: "req-budget",
    clientIdentityId: "client-1",
    content: (async function* () { yield payload; })(),
  });

  const attempt = await harness.ingestionService.attemptRecovery({
    ingestionRequestId: "req-budget",
    clientIdentityId: "client-1",
    budget: { timeoutMilliseconds: 12_000, maxMemoryBytes: 256 * 1024 ** 2, maxPages: 25 },
  });
  assert.deepEqual(attempt.budget, {
    timeoutMilliseconds: 12_000,
    maxMemoryBytes: 256 * 1024 ** 2,
    maxPages: 25,
  });
  assert.equal(sandboxInput?.timeoutMilliseconds, 12_000);
  assert.equal(sandboxInput?.maxMemoryBytes, 256 * 1024 ** 2);
  assert.equal(sandboxInput?.maxPages, 25);
});

test("A persistence failure records RecoveryFailed without adopting the recovered PDF", async () => {
  const recovered = Buffer.from("%PDF-1.7 recovered %%EOF");
  const harness = createRecoveryHarness({
    mockRunner: async (input) => {
      const { writeFile } = await import("node:fs/promises");
      const recoveredPath = (await import("node:path")).join(input.outputDir, "recovered.pdf");
      await writeFile(recoveredPath, recovered);
      return {
        tool: input.tool,
        toolVersion: "9.11.0",
        outcome: "FullRecovery",
        fullPdfPath: recoveredPath,
        redactedEvidence: { repaired: true },
      };
    },
  });
  const original = Buffer.from("%PDF-1.7 damaged %%EOF");
  await harness.payloadStore.writeQuarantine("quarantine/req-persist", (async function* () { yield original; })(), 1024);
  await harness.ingestionService.createSession({
    id: "req-persist",
    clientIdentityId: "client-1",
    originalName: "persist.pdf",
    declaredMediaType: "application/pdf",
    expectedSizeBytes: original.length,
    expectedSha256: createHash("sha256").update(original).digest("hex"),
  });
  await harness.ingestionService.upload({
    ingestionRequestId: "req-persist",
    clientIdentityId: "client-1",
    content: (async function* () { yield original; })(),
  });
  harness.payloadStore.write = async () => { throw new Error("storage unavailable"); };

  const attempt = await harness.ingestionService.attemptRecovery({
    ingestionRequestId: "req-persist",
    clientIdentityId: "client-1",
  });
  assert.equal(attempt.outcome, "RecoveryFailed");
  assert.equal(attempt.redactedEvidence.error, "recovery_persistence_failed");
  assert.equal(harness.recoveryAttempts.size, 1);
  assert.equal(harness.requests.get("req-persist")?.status, "Quarantined");
});

test("PartialRecovery: page loss confirmed creates Recovered Page Bundle and Partial Recovery Report", async () => {
  const page1Pdf = Buffer.from("%PDF-1.7\npage1\n%%EOF", "utf8");

  const harness = createRecoveryHarness({
    mockRunner: async (input) => {
      const { writeFile } = await import("node:fs/promises");
      const { join } = await import("node:path");
      const page1Path = join(input.outputDir, "page_1.pdf");
      await writeFile(page1Path, page1Pdf);
      return {
        tool: input.tool,
        toolVersion: "pikepdf-9.11.0",
        outcome: "PartialRecovery",
        totalPages: 2,
        recoveredPages: [
          { pageIndex: 1, pageLabel: "1", path: page1Path },
        ],
        missingPages: [
          { pageIndex: 2, pageLabel: "2", reason: "corrupted_page_stream" },
        ],
        redactedEvidence: {
          warnings: ["page 2 stream failed CRC"],
        },
      };
    },
  });

  const corruptPayload = Buffer.from("%PDF-1.7 damaged stream %%EOF");
  const requestId = "req-partial-1";
  const quarantineKey = `quarantine/${requestId}`;
  await harness.payloadStore.writeQuarantine(quarantineKey, (async function* () { yield corruptPayload; })(), 1024 * 1024);

  await harness.ingestionService.createSession({
    id: requestId,
    clientIdentityId: "client-1",
    originalName: "partial.pdf",
    declaredMediaType: "application/pdf",
    expectedSizeBytes: corruptPayload.length,
    expectedSha256: createHash("sha256").update(corruptPayload).digest("hex"),
  });

  await harness.ingestionService.upload({
    ingestionRequestId: requestId,
    clientIdentityId: "client-1",
    content: (async function* () { yield corruptPayload; })(),
  });

  const attempt = await harness.ingestionService.attemptRecovery({
    ingestionRequestId: requestId,
    clientIdentityId: "client-1",
    tool: "pikepdf",
  });

  assert.equal(attempt.outcome, "PartialRecovery");
  assert(attempt.recoveredBundleId, "Must have recoveredBundleId");
  assert(attempt.partialRecoveryReportId, "Must have partialRecoveryReportId");

  const req = await harness.ingestionService.get({
    ingestionRequestId: requestId,
    clientIdentityId: "client-1",
  });
  assert.equal(req.status, "Quarantined");

  const report = await harness.ingestionService.getPartialRecoveryReport({
    ingestionRequestId: requestId,
    clientIdentityId: "client-1",
  });
  assert.equal(report.recoveredPages.length, 1);
  assert.equal(report.recoveredPages[0]?.pageIndex, 1);
  assert.equal(report.missingPages.length, 1);
  assert.equal(report.missingPages[0]?.pageIndex, 2);
  assert.equal(report.missingPages[0]?.reason, "corrupted_page_stream");

  const bundle = harness.artifactsMap.get(attempt.recoveredBundleId!);
  assert(bundle);
  assert.equal(bundle.mediaType, "application/vnd.personal-platform.recovered-page-bundle+json");
});

test("ValidationIncomplete: distinguished from confirmed loss and does not adopt full PDF", async () => {
  const harness = createRecoveryHarness({
    mockRunner: async (input) => {
      return {
        tool: input.tool,
        toolVersion: "pikepdf-9.11.0",
        outcome: "ValidationIncomplete",
        totalPages: 5,
        redactedEvidence: {
          reason: "independent_validation_indeterminate",
          warnings: ["parser warned unknown structure"],
        },
      };
    },
  });

  const corruptPayload = Buffer.from("%PDF-1.7 indeterminate %%EOF");
  const requestId = "req-inc-1";
  const quarantineKey = `quarantine/${requestId}`;
  await harness.payloadStore.writeQuarantine(quarantineKey, (async function* () { yield corruptPayload; })(), 1024 * 1024);

  await harness.ingestionService.createSession({
    id: requestId,
    clientIdentityId: "client-1",
    originalName: "indeterminate.pdf",
    declaredMediaType: "application/pdf",
    expectedSizeBytes: corruptPayload.length,
    expectedSha256: createHash("sha256").update(corruptPayload).digest("hex"),
  });
  await harness.ingestionService.upload({
    ingestionRequestId: requestId,
    clientIdentityId: "client-1",
    content: (async function* () { yield corruptPayload; })(),
  });

  const attempt = await harness.ingestionService.attemptRecovery({
    ingestionRequestId: requestId,
    clientIdentityId: "client-1",
  });

  assert.equal(attempt.outcome, "ValidationIncomplete");
  assert.equal(attempt.recoveredArtifactId, undefined);
  assert.equal(attempt.recoveredBundleId, undefined);

  const req = await harness.ingestionService.get({
    ingestionRequestId: requestId,
    clientIdentityId: "client-1",
  });
  assert.equal(req.status, "Quarantined");
});

test("Downstream Operation Run rejects Recovered Page Bundle unless acceptPartial: true", async () => {
  let createdRun: any = null;
  const executionService = createExecutionService({
    repository: {
      async createOperationRun(input) {
        if (!input.acceptPartial) {
          throw new ExecutionError("partial_output_not_accepted");
        }
        createdRun = input;
        return {
          view: {
            schemaVersion: "operation-run-v1",
            id: input.operationRunId,
            resourceVersion: 1,
            allowedActions: [],
            capability: input.capability,
            status: "Queued",
            phase: "Queued",
            warnings: [],
            selectionDecision: {
              reason: "Platform Default",
              provider: "local",
              providerRevision: "1",
              adapter: "digital-pdf",
              adapterRevision: "1",
              exclusions: [],
              effectiveSettings: {},
            },
            catalogSnapshot: { revision: "snap-1" },
            resultSource: { kind: "Execution" },
          },
          message: { operationRunId: input.operationRunId, jobId: input.jobId },
        };
      },
      async findReusableCachedResult() { return null; },
      async getOperationRun() { return null; },
      async getClientEvents() { return null; },
      async pendingDispatches() { return []; },
      async markDispatched() {},
      async requestCancellation() { throw new Error(); },
      async heartbeat() { return "Continue"; },
      async reconcile() { return { dispatches: [], retried: 0, cancelled: 0, finalized: 0, failed: 0 }; },
      async claim() { return null; },
      async beginValidation() {},
      async rejectCandidate() {},
      async failAttempt() {},
      async finalizeSuccess() {},
    },
    dispatcher: {
      async dispatch() {},
      async receive() { return null; },
    },
    clock: () => new Date(),
    createId: () => "id-1",
  });

  await assert.rejects(
    executionService.start({
      clientIdentityId: "client-1",
      operationRunId: "run-1",
      capability: "InspectPdf",
      artifactId: "bundle-artifact-id",
      commandId: "cmd-1",
      causality: { correlationId: "c1", causationId: "c1" },
    }),
    (err: unknown) => {
      assert(err instanceof ExecutionError);
      assert.equal(err.code, "partial_output_not_accepted");
      return true;
    },
  );

  const run = await executionService.start({
    clientIdentityId: "client-1",
    operationRunId: "run-2",
    capability: "InspectPdf",
    artifactId: "bundle-artifact-id",
    commandId: "cmd-2",
    causality: { correlationId: "c2", causationId: "c2" },
    acceptPartial: true,
  });

  assert.equal(run.id, "run-2");
  assert.equal(createdRun.acceptPartial, true);
});
