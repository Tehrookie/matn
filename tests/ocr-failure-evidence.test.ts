import { workerControlFixture } from "./support/worker-control.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { access, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ocrScannedPdfWithSurya, PdfProcessorFailure } from "../src/execution/adapters/pdf-sandbox.js";
import { createExecutionWorker } from "../src/execution/worker.js";
import type { ExecutionClaim, ExecutionRepository } from "../src/execution/service.js";

test("Surya process failure carries private diagnostics before Worker scratch cleanup", async () => {
  // Only the process-boundary failure seam is isolated here; Docker acceptance
  // separately exercises the installed sandbox and durable database path.
  const dir = await mkdtemp(join(tmpdir(), "ocr-failure-test-"));
  const previous = process.env.PDF_SANDBOX_LAUNCHER;
  try {
    const launcher = join(dir, "launcher");
    const evidence = { schemaVersion: "surya-failure-evidence-v1", type: "TimeoutError",
      message: "timed out", phase: "Inference", pageIndex: 1 };
    await writeFile(launcher, `#!${process.execPath}\nimport('node:fs').then(fs => { fs.writeFileSync(${JSON.stringify(join(dir, "surya-failure.json"))}, ${JSON.stringify(JSON.stringify(evidence))}); process.exit(65); });\n`, { mode: 0o700 });
    process.env.PDF_SANDBOX_LAUNCHER = launcher;
    await assert.rejects(ocrScannedPdfWithSurya({ inputPath: join(dir, "input.pdf"),
      outputPath: join(dir, "raw.json"), searchablePdfPath: join(dir, "output.pdf"),
      usagePath: join(dir, "usage.json"), profile: "Quality" }), (error: unknown) => {
      assert(error instanceof Error);
      assert.equal(error.message, "ocr_failed"); // private diagnostic text never becomes public error
      assert.deepEqual((error as Error & { rawEvidence?: unknown }).rawEvidence, evidence);
      return true;
    });
  } finally {
    if (previous === undefined) delete process.env.PDF_SANDBOX_LAUNCHER;
    else process.env.PDF_SANDBOX_LAUNCHER = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Worker hands private OCR failure evidence to durable repository before deleting scratch", async () => {
  const diagnostic = { schemaVersion: "surya-failure-evidence-v1", type: "ValueError", message: "ocr_text_missing" };
  const bytes = Buffer.from("input");
  let scratch: string | undefined;
  let saved: Parameters<ExecutionRepository["failAttempt"]>[0] | undefined;
  const claim = { operationRunId: "run", jobId: "job", attemptId: "attempt", leaseToken: "lease",
    leaseGeneration: 1, leasedUntil: new Date(Date.now() + 60_000), inputStorageKey: "input", inputSizeBytes: bytes.length,
    capability: "OcrScannedPdf", adapterId: "surya-2-gguf", adapterRevision: "surya-2-gguf-adapter-v1",
    effectiveSettings: { profile: "Quality" },
    resourceRequirement: { resourceClass: "heavy.cpu", cpuCores: 4, memoryBytes: 6 * 1024 ** 3,
      temporaryStorageBytes: 4 * 1024 ** 3, adapter: { id: "surya-2-gguf", revision: "surya-2-gguf-adapter-v1" },
      runtimeRevision: "node-22.19.0-python-3.13", runtimeAssets: [] },
    resourceAllocation: { resourceClass: "heavy.cpu", cpuCores: 4, memoryBytes: 6 * 1024 ** 3,
      temporaryStorageBytes: 4 * 1024 ** 3, headroomMemoryBytes: 1024 ** 3 } } satisfies ExecutionClaim;
  const repository = {
    claim: async () => claim,
    heartbeat: async () => "Continue",
    failAttempt: async (input: Parameters<ExecutionRepository["failAttempt"]>[0]) => {
      assert(scratch); await access(scratch); // still present at durable write boundary
      saved = input;
    },
    finalizeSuccess: async () => { assert.fail("failed processor must not publish results"); },
    rejectCandidate: async () => { assert.fail("no Candidate Result exists on processor failure"); },
  } as unknown as ExecutionRepository;
  const worker = createExecutionWorker({ control: workerControlFixture({ repository,
    dispatcher: { dispatch: async () => {}, receive: async () => ({ operationRunId: "run", jobId: "job" }) },
    payloadStore: { read: async () => (async function* () { yield bytes; })() } }),
    inspectPdf: async () => { assert.fail("not an inspection"); },
    ocrProcessors: new Map([["surya-2-gguf", async input => {
      scratch = dirname(input.inputPath);
      throw new PdfProcessorFailure("ocr_failed", diagnostic);
    }]]),
    clock: () => new Date(), createId: () => "evidence-id", workerInstanceId: "test-worker",
  });
  assert.equal(await worker.runOnce(0), true);
  assert(saved);
  assert.deepEqual(saved.failureEvidence, { id: "evidence-id", evidence: diagnostic });
  assert.equal(saved.errorCode, "ocr_failed");
  assert(scratch);
  await assert.rejects(access(scratch));
});

test("OCR failure reader refuses symlink diagnostics and keeps the public error generic", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ocr-failure-private-"));
  const previous = process.env.PDF_SANDBOX_LAUNCHER;
  try {
    const launcher = join(dir, "launcher");
    const secret = join(dir, "private.json");
    await writeFile(secret, JSON.stringify({ schemaVersion: "surya-failure-evidence-v1", message: "private contents" }));
    await writeFile(launcher, `#!${process.execPath}\nimport('node:fs').then(fs => { fs.symlinkSync(${JSON.stringify(secret)}, ${JSON.stringify(join(dir, "surya-failure.json"))}); process.exit(65); });\n`, { mode: 0o700 });
    process.env.PDF_SANDBOX_LAUNCHER = launcher;
    await assert.rejects(ocrScannedPdfWithSurya({ inputPath: join(dir, "input.pdf"), outputPath: join(dir, "raw.json"),
      searchablePdfPath: join(dir, "output.pdf"), usagePath: join(dir, "usage.json"), profile: "Quality" }), (error: unknown) => {
      assert(error instanceof Error);
      assert.equal(error.message, "ocr_failed");
      assert(error instanceof PdfProcessorFailure);
      assert.equal((error.rawEvidence as { diagnosticStatus: string }).diagnosticStatus, "Unavailable");
      assert.equal(JSON.stringify(error.rawEvidence).includes("private contents"), false);
      return true;
    });
  } finally {
    if (previous === undefined) delete process.env.PDF_SANDBOX_LAUNCHER;
    else process.env.PDF_SANDBOX_LAUNCHER = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
