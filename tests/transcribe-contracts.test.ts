import { workerControlFixture } from "./support/worker-control.js";
import { normalizeScoringText } from "../src/media/transcribe-normalization.js";
import { WHISPER_MODEL_REVISIONS } from "../src/execution/adapters/whisper-sandbox.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Readable } from "node:stream";
import { CAPABILITY_CONTRACTS, validateWorkflowDefinition } from "../src/workflows/workflow.js";
import { pdfExecutionFingerprint } from "../src/execution/fingerprint.js";
import {
  isValidTranscribeOutput,
  type TranscribeOutput,
} from "../src/media/transcribe.js";
import { selectProvider, type ProviderCandidate } from "../src/providers/selection.js";
import { createExecutionWorker } from "../src/execution/worker.js";
import type { ExecutionClaim, ExecutionRepository, OperationRunView } from "../src/execution/service.js";
import {
  decideAdmission,
  resourceRequirement,
  type WorkerCapabilitySnapshot,
} from "../src/execution/admission-control.js";

test("CAPABILITY_CONTRACTS exposes Transcribe with audio/wav input and transcript + scoringView outputs", () => {
  assert(CAPABILITY_CONTRACTS.Transcribe, "Transcribe contract must exist");

  assert.equal(
    CAPABILITY_CONTRACTS.Transcribe.inputs.inputArtifact,
    "audio/wav",
  );
  assert.equal(
    CAPABILITY_CONTRACTS.Transcribe.outputs.transcript,
    "text/plain; charset=utf-8",
  );
  assert.equal(
    CAPABILITY_CONTRACTS.Transcribe.outputs.scoringView,
    "text/plain; charset=utf-8",
  );
});

test("Workflow definition accepts a pipeline chaining MediaNormalize to Transcribe", () => {
  const definition = {
    name: "normalize-and-transcribe-pipeline",
    description: "Chain MediaNormalize into Transcribe",
    inputs: {
      rawMedia: { mediaType: "application/vnd.personal-platform.media" },
    },
    steps: [
      {
        id: "step-normalize",
        capability: "MediaNormalize" as const,
        inputs: {
          inputArtifact: { from: "workflow_input" as const, name: "rawMedia" },
        },
      },
      {
        id: "step-transcribe",
        capability: "Transcribe" as const,
        inputs: {
          inputArtifact: { from: "step_output" as const, stepId: "step-normalize", outputName: "audio" },
        },
        dependsOn: ["step-normalize"],
      },
    ],
    outputs: {
      transcript: {
        fromStepId: "step-transcribe",
        fromOutputName: "transcript",
        mediaType: "text/plain; charset=utf-8",
      },
      scoringView: {
        fromStepId: "step-transcribe",
        fromOutputName: "scoringView",
        mediaType: "text/plain; charset=utf-8",
      },
    },
  };

  const validated = validateWorkflowDefinition(definition);
  assert.equal(validated.name, "normalize-and-transcribe-pipeline");
  assert.equal(validated.steps.length, 2);
  assert.equal(validated.steps[0]?.capability, "MediaNormalize");
  assert.equal(validated.steps[1]?.capability, "Transcribe");
});

test("Workflow definition rejects incompatible input to Transcribe", () => {
  const definition = {
    name: "invalid-pdf-to-transcribe",
    description: "PDF cannot be fed to Transcribe",
    inputs: {
      inputDoc: { mediaType: "application/pdf" },
    },
    steps: [
      {
        id: "step-transcribe",
        capability: "Transcribe" as const,
        inputs: {
          inputArtifact: { from: "workflow_input" as const, name: "inputDoc" },
        },
      },
    ],
    outputs: {
      transcript: {
        fromStepId: "step-transcribe",
        fromOutputName: "transcript",
        mediaType: "text/plain; charset=utf-8",
      },
    },
  };

  assert.throws(
    () => validateWorkflowDefinition(definition),
    /requires media type 'audio\/wav'/i,
  );
});

test("pdfExecutionFingerprint computes deterministic fingerprints for Transcribe capability", () => {
  const baseInput = {
    capability: "Transcribe" as const,
    contractRevision: "transcribe-v1",
    providerRevision: "local-whisper-large-v3-v1",
    adapter: { id: "faster-whisper-large-v3", revision: "faster-whisper-large-v3-adapter-v1" },
    runtimeRevision: "personal-platform-runtime-v1",
    runtime: {
      package: "faster-whisper-runtime",
      version: "faster-whisper-1.2.1_ctranslate2-4.8.2_onnxruntime-1.30.0",
    },
    effectiveSettings: {
      profile: "Quality",
      model: "large-v3",
      modelRevision: WHISPER_MODEL_REVISIONS["large-v3"],
      computeType: "int8_float32",
      beamSize: 10,
      vad: true,
      vadConfig: "silero-vad-v6",
      resourceClass: "standard.cpu",
    },
    inputPayloadSha256: "wav123sha",
  };

  const fpQuality1 = pdfExecutionFingerprint(baseInput);
  const fpQuality2 = pdfExecutionFingerprint(baseInput);
  assert.equal(fpQuality1, fpQuality2, "Fingerprints with identical inputs and settings must match");

  // Changing modelRevision changes fingerprint
  const fpDiffModelRev = pdfExecutionFingerprint({
    ...baseInput,
    effectiveSettings: { ...baseInput.effectiveSettings, modelRevision: "faster-whisper-small-ct2-v2" },
  });
  assert.notEqual(fpQuality1, fpDiffModelRev, "Different modelRevision must alter fingerprint");

  // Changing computeType changes fingerprint
  const fpDiffCompute = pdfExecutionFingerprint({
    ...baseInput,
    effectiveSettings: { ...baseInput.effectiveSettings, computeType: "float16" },
  });
  assert.notEqual(fpQuality1, fpDiffCompute, "Different computeType must alter fingerprint");

  // Changing vadConfig changes fingerprint
  const fpDiffVadConfig = pdfExecutionFingerprint({
    ...baseInput,
    effectiveSettings: { ...baseInput.effectiveSettings, vadConfig: "silero-vad-v5" },
  });
  assert.notEqual(fpQuality1, fpDiffVadConfig, "Different vadConfig must alter fingerprint");

  // Changing decoding settings changes fingerprint
  const fpDifferentSettings = pdfExecutionFingerprint({
    ...baseInput,
    effectiveSettings: {
      profile: "Quality",
      model: "large-v3",
      modelRevision: WHISPER_MODEL_REVISIONS["large-v3"],
      computeType: "int8_float32",
      beamSize: 1,
      vad: false,
      vadConfig: null,
      resourceClass: "standard.cpu",
    },
  });
  assert.notEqual(fpQuality1, fpDifferentSettings, "Different decoding settings must alter fingerprint");

  // Changing input SHA changes fingerprint
  const fpDiffAudio = pdfExecutionFingerprint({
    ...baseInput,
    inputPayloadSha256: "wav999sha",
  });
  assert.notEqual(fpQuality1, fpDiffAudio, "Different input payload must alter fingerprint");
});

test("normalizeScoringText strictly adheres to Arabic and English normalization rules", () => {
  // Arabic tashkeel / diacritics stripping
  const diacriticsInput = "مَرْحَبًا بِكُمْ فِي مَنَصَّةِ التَّفْرِيغِ";
  assert.equal(normalizeScoringText(diacriticsInput), "مرحبا بكم في منصه التفريغ");

  // Tatweel / Kashida stripping
  const tatweelInput = "مـــــرحــــبـــاً";
  assert.equal(normalizeScoringText(tatweelInput), "مرحبا");

  // Alef variants normalization [إأآٱ] -> ا
  const alefVariantsInput = "إكرام أحمد آمنة ٱستماع";
  assert.equal(normalizeScoringText(alefVariantsInput), "اكرام احمد امنه استماع");

  // Taa Marbuta ة -> ه
  const taaMarbutaInput = "منصة ذكية جديدة";
  assert.equal(normalizeScoringText(taaMarbutaInput), "منصه ذكيه جديده");

  // Alef Maksura ى -> ي
  const alefMaksuraInput = "على حتى إلى موسى";
  assert.equal(normalizeScoringText(alefMaksuraInput), "علي حتي الي موسي");

  // English casing normalization and punctuation removal
  const mixedPunctuationInput = "«Hello, World!» Welcome to AI: Version 1.0 (Testing)... هل أنت مستعد؟ نعم؛ بالتأكيد!";
  assert.equal(
    normalizeScoringText(mixedPunctuationInput),
    "hello world welcome to ai version 1 0 testing هل انت مستعد نعم بالتاكيد",
  );

  // Whitespace collapsing
  const whitespaceInput = "   كلمة    أولى \t\n  كلمة   ثانية   ";
  assert.equal(normalizeScoringText(whitespaceInput), "كلمه اولي كلمه ثانيه");

  // Empty string handling
  assert.equal(normalizeScoringText(""), "");
});

test("ExecutionWorker executes Transcribe capability, stores artifacts, and records evidence", async () => {
  const fakeWavBytes = Buffer.from("RIFF360000WAVEfmt 1000001000000077000000770002001000data1000000000000000000000");

  let quarantineWritten = false;
  let finalizeSuccessCalled = false;
  let finalizeSuccessPayload: any = null;
  let intervalHeartbeatCalls = 0;

  const mockPayloadStore = {
    async exists() { return true; },
    async read() {
      return (async function* () {
        yield fakeWavBytes;
      })();
    },
    async writeQuarantine() {
      quarantineWritten = true;
    },
    async acceptQuarantine(key: string, digest: string) {
      return `storage/${digest}`;
    },
    async discardQuarantine() {},
  };

  const mockClaim: ExecutionClaim = {
    operationRunId: "op-run-1",
    jobId: "job-1",
    attemptId: "att-1",
    capability: "Transcribe",
    leaseToken: "lease-1",
    leaseGeneration: 1,
    leasedUntil: new Date(Date.now() + 60000),
    inputStorageKey: "storage/input-wav",
    inputSizeBytes: fakeWavBytes.byteLength,
    adapterId: "faster-whisper-large-v3",
    adapterRevision: "faster-whisper-large-v3-adapter-v1",
    resourceRequirement: {
      resourceClass: "standard.cpu",
      cpuCores: 2,
      memoryBytes: 1024 * 1024 * 1024,
      temporaryStorageBytes: 1024 * 1024 * 1024,
      adapter: { id: "faster-whisper-large-v3", revision: "faster-whisper-large-v3-adapter-v1" },
      runtimeRevision: "personal-platform-runtime-v1",
      runtimeAssets: [],
    },
    resourceAllocation: {
      resourceClass: "standard.cpu",
      cpuCores: 2,
      memoryBytes: 1024 * 1024 * 1024,
      temporaryStorageBytes: 1024 * 1024 * 1024,
      headroomMemoryBytes: 512 * 1024 * 1024,
    },
    effectiveSettings: {
      profile: "Quality",
      model: "large-v3",
      modelRevision: WHISPER_MODEL_REVISIONS["large-v3"],
      computeType: "int8_float32",
      beamSize: 10,
      vad: true,
      vadConfig: "silero-vad-v6",
      resourceClass: "standard.cpu",
    },
  };

  const mockRepository: Partial<ExecutionRepository> = {
    async claim() {
      return mockClaim;
    },
    async heartbeat(input) {
      if (input.progress === undefined) {
        intervalHeartbeatCalls += 1;
        if (intervalHeartbeatCalls <= 2) throw new Error("Query read timeout");
      }
      return "Continue";
    },
    async beginValidation() {},
    async rejectCandidate() {},
    async failAttempt() {},
    async finalizeSuccess(input) {
      finalizeSuccessCalled = true;
      finalizeSuccessPayload = input;
    },
  };

  const mockDispatcher = {
    async receive() {
      return { operationRunId: "op-run-1", attemptId: "att-1" };
    },
    async acknowledge() {},
  };

  const mockTranscribeOutput: TranscribeOutput = {
    strictTranscript: "مَرْحَبًا بِكُمْ",
    normalizedScoringView: "مرحبا بكم",
    result: {
      schemaVersion: "transcribe-v1",
      transcript: "مَرْحَبًا بِكُمْ",
      normalizedScoringView: "مرحبا بكم",
      segments: [
        { id: 0, start: 0.0, end: 1.5, text: "مَرْحَبًا بِكُمْ" },
      ],
      language: "ar",
      languageProbability: 0.99,
      durationSeconds: 1.5,
      profile: "Quality",
      model: "large-v3",
      computeType: "int8_float32",
      vad: true,
      beamSize: 10,
    },
    evidence: {
      schemaVersion: "transcribe-evidence-v1",
      adapter: { id: "faster-whisper-large-v3", revision: "faster-whisper-large-v3-adapter-v1" },
      runtime: {
        package: "faster-whisper-runtime",
        version: "faster-whisper-1.2.1_ctranslate2-4.8.2_onnxruntime-1.30.0",
        audioDecoder: { id: "pyav", revision: "18.1.0" },
      },
      model: {
        name: "large-v3",
        revision: WHISPER_MODEL_REVISIONS["large-v3"],
        computeType: "int8_float32",
      },
      vad: { enabled: true, config: "silero-vad-v6" },
      beamSize: 10,
      language: "ar",
      languageProbability: 0.99,
      durationSeconds: 1.5,
      segmentCount: 1,
      strictTranscriptSha256: createHash("sha256").update("مَرْحَبًا بِكُمْ").digest("hex"),
      strictTranscriptSizeBytes: Buffer.from("مَرْحَبًا بِكُمْ").byteLength,
      scoringViewSha256: createHash("sha256").update("مرحبا بكم").digest("hex"),
      scoringViewSizeBytes: Buffer.from("مرحبا بكم").byteLength,
      sandboxNetwork: "Denied",
      transcribedAt: new Date().toISOString(),
    },
    warnings: [],
  };
  const expectedOutputSettings = {
    profile: "Quality" as const,
    model: "large-v3" as const,
    modelRevision: WHISPER_MODEL_REVISIONS["large-v3"],
    computeType: "int8_float32" as const,
    beamSize: 10,
    vad: true,
    vadConfig: "silero-vad-v6",
    adapter: { id: "faster-whisper-large-v3", revision: "faster-whisper-large-v3-adapter-v1" },
  };
  assert.equal(isValidTranscribeOutput(mockTranscribeOutput, expectedOutputSettings), true);
  assert.equal(isValidTranscribeOutput({
    ...mockTranscribeOutput,
    result: {
      ...mockTranscribeOutput.result,
      segments: [{ id: 0, start: 1.5, end: 1.0, text: "invalid timestamps" }],
    },
  }, expectedOutputSettings), false);
  assert.equal(isValidTranscribeOutput({
    ...mockTranscribeOutput,
    result: {
      ...mockTranscribeOutput.result,
      durationSeconds: 2,
      segments: [
        { id: 0, start: 0, end: 1.5, text: "first" },
        { id: 1, start: 1.4, end: 2, text: "overlap" },
      ],
    },
    evidence: { ...mockTranscribeOutput.evidence, durationSeconds: 2, segmentCount: 2 },
  }, expectedOutputSettings), false);
  assert.equal(isValidTranscribeOutput({
    ...mockTranscribeOutput,
    evidence: {
      ...mockTranscribeOutput.evidence,
      strictTranscriptSha256: "0".repeat(64),
    },
  }, expectedOutputSettings), false);

  const worker = createExecutionWorker({
    control: workerControlFixture({ repository: mockRepository, dispatcher: mockDispatcher, payloadStore: mockPayloadStore }),
    inspectPdf: async () => ({}),
    transcribeAudio: async () => {
      while (intervalHeartbeatCalls < 3) await new Promise((resolve) => setTimeout(resolve, 1));
      return mockTranscribeOutput;
    },
    clock: () => new Date("2026-09-22T12:00:00Z"),
    createId: () => "id-" + Math.random().toString(36).slice(2, 8),
    workerInstanceId: "worker-1",
    heartbeatIntervalMilliseconds: 1,
  });

  const executed = await worker.runOnce(0);
  assert.equal(executed, true);
  assert.equal(quarantineWritten, true);
  assert.equal(finalizeSuccessCalled, true);
  assert(intervalHeartbeatCalls >= 3);
  assert.equal(finalizeSuccessPayload.primaryMediaType, "text/plain; charset=utf-8");
  assert.equal(finalizeSuccessPayload.additionalOutputs.length, 1);
  assert.equal(finalizeSuccessPayload.additionalOutputs[0].outputPort, "scoringView");
  assert.equal(finalizeSuccessPayload.additionalOutputs[0].mediaType, "text/plain; charset=utf-8");
  assert.equal(finalizeSuccessPayload.normalizedResult.transcript, "مَرْحَبًا بِكُمْ");
  assert.equal(finalizeSuccessPayload.normalizedResult.normalizedScoringView, "مرحبا بكم");
});

test("ExecutionWorker fails closed if transcribeAudio is unavailable or throws", async () => {
  let failedAttemptCode: string | null = null;

  const mockClaim: ExecutionClaim = {
    operationRunId: "op-run-fail-1",
    jobId: "job-fail-1",
    attemptId: "att-fail-1",
    capability: "Transcribe",
    leaseToken: "lease-fail-1",
    leaseGeneration: 1,
    leasedUntil: new Date(Date.now() + 60000),
    inputStorageKey: "storage/input-wav",
    inputSizeBytes: 100,
    adapterId: "faster-whisper-large-v3",
    adapterRevision: "faster-whisper-large-v3-adapter-v1",
    resourceRequirement: {
      resourceClass: "standard.cpu",
      cpuCores: 2,
      memoryBytes: 1024 * 1024 * 1024,
      temporaryStorageBytes: 1024 * 1024 * 1024,
      adapter: { id: "faster-whisper-large-v3", revision: "faster-whisper-large-v3-adapter-v1" },
      runtimeRevision: "personal-platform-runtime-v1",
      runtimeAssets: [],
    },
    resourceAllocation: {
      resourceClass: "standard.cpu",
      cpuCores: 2,
      memoryBytes: 1024 * 1024 * 1024,
      temporaryStorageBytes: 1024 * 1024 * 1024,
      headroomMemoryBytes: 512 * 1024 * 1024,
    },
    effectiveSettings: { profile: "Quality" },
  };

  const mockRepository: Partial<ExecutionRepository> = {
    async claim() { return mockClaim; },
    async heartbeat() { return "Continue"; },
    async failAttempt(input) {
      failedAttemptCode = input.errorCode;
    },
  };

  const mockDispatcher = {
    async receive() { return { operationRunId: "op-run-fail-1", attemptId: "att-fail-1" }; },
    async acknowledge() {},
  };

  const mockPayloadStore = {
    async exists() { return true; },
    async read() {
      return (async function* () { yield Buffer.from("RIFF..."); })();
    },
    async writeQuarantine() {},
    async acceptQuarantine() { return "key"; },
    async discardQuarantine() {},
  };

  const worker = createExecutionWorker({
    control: workerControlFixture({ repository: mockRepository, dispatcher: mockDispatcher, payloadStore: mockPayloadStore }),
    inspectPdf: async () => ({}),
    // transcribeAudio throws sandbox_unavailable
    transcribeAudio: async () => {
      throw new Error("sandbox_unavailable");
    },
    clock: () => new Date(),
    createId: () => "id-" + Math.random().toString(36).slice(2, 8),
    workerInstanceId: "worker-1",
  });

  await worker.runOnce(0);
  assert.equal(failedAttemptCode, "sandbox_unavailable");
});

test("admission control rejects Transcribe when required model runtime asset is unavailable", () => {
  const req = resourceRequirement({
    resourceClass: "heavy.cpu",
    adapter: { id: "faster-whisper-large-v3", revision: "faster-whisper-large-v3-adapter-v1" },
    runtimeAssets: [
      { id: "faster-whisper-runtime", revision: "faster-whisper-1.2.1_ctranslate2-4.8.2_onnxruntime-1.30.0" },
      { id: "whisper-model-large-v3", revision: WHISPER_MODEL_REVISIONS["large-v3"] },
    ],
  });

  // Worker only has base and small models, missing medium
  const workerSnapshot: WorkerCapabilitySnapshot = {
    schemaVersion: "worker-capability-snapshot-v1",
    workerInstanceId: "worker-1",
    executionEnvironment: "Local",
    runtimeRevision: "node-22.19.0-python-3.13",
    adapters: [{ id: "faster-whisper-large-v3", revision: "faster-whisper-large-v3-adapter-v1" }],
    runtimeAssets: [
      { id: "faster-whisper-runtime", revision: "faster-whisper-1.2.1_ctranslate2-4.8.2_onnxruntime-1.30.0" },
    ],
    resourceClasses: ["standard.cpu", "heavy.cpu"],
    capacity: { cpuCores: 8, memoryBytes: 16 * 1024 ** 3, temporaryStorageBytes: 10 * 1024 ** 3 },
    available: { cpuCores: 8, memoryBytes: 16 * 1024 ** 3, temporaryStorageBytes: 10 * 1024 ** 3 },
    observedAt: new Date().toISOString(),
  };

  const decision = decideAdmission({
    requirement: req,
    worker: workerSnapshot,
    activeAllocations: [],
    workerInstanceId: "worker-1",
    now: new Date(),
  });

  assert.equal(decision.admitted, false);
  if (!decision.admitted) {
    assert.equal(decision.reason.code, "runtime_asset_unavailable");
  }

  // When medium model is present, admission succeeds
  workerSnapshot.runtimeAssets.push({
    id: "whisper-model-large-v3",
    revision: WHISPER_MODEL_REVISIONS["large-v3"],
  });

  const admittedDecision = decideAdmission({
    requirement: req,
    worker: workerSnapshot,
    activeAllocations: [],
    workerInstanceId: "worker-1",
    now: new Date(),
  });

  assert.equal(admittedDecision.admitted, true);
});

test("admission control enforces concurrency 1 for heavy.cpu Transcribe Quality profile", () => {
  const req = resourceRequirement({
    resourceClass: "heavy.cpu",
    adapter: { id: "faster-whisper-large-v3", revision: "faster-whisper-large-v3-adapter-v1" },
    runtimeAssets: [
      { id: "faster-whisper-runtime", revision: "faster-whisper-1.2.1_ctranslate2-4.8.2_onnxruntime-1.30.0" },
      { id: "whisper-model-large-v3", revision: WHISPER_MODEL_REVISIONS["large-v3"] },
    ],
  });

  const workerSnapshot: WorkerCapabilitySnapshot = {
    schemaVersion: "worker-capability-snapshot-v1",
    workerInstanceId: "worker-1",
    executionEnvironment: "Local",
    runtimeRevision: "node-22.19.0-python-3.13",
    adapters: [{ id: "faster-whisper-large-v3", revision: "faster-whisper-large-v3-adapter-v1" }],
    runtimeAssets: [
      { id: "faster-whisper-runtime", revision: "faster-whisper-1.2.1_ctranslate2-4.8.2_onnxruntime-1.30.0" },
      { id: "whisper-model-large-v3", revision: WHISPER_MODEL_REVISIONS["large-v3"] },
    ],
    resourceClasses: ["standard.cpu", "heavy.cpu"],
    capacity: { cpuCores: 8, memoryBytes: 16 * 1024 ** 3, temporaryStorageBytes: 10 * 1024 ** 3 },
    available: { cpuCores: 8, memoryBytes: 16 * 1024 ** 3, temporaryStorageBytes: 10 * 1024 ** 3 },
    observedAt: new Date().toISOString(),
  };

  // Another heavy.cpu allocation is already active
  const decision = decideAdmission({
    requirement: req,
    worker: workerSnapshot,
    activeAllocations: [
      {
        resourceClass: "heavy.cpu",
        cpuCores: 4,
        memoryBytes: 6 * 1024 ** 3,
        temporaryStorageBytes: 4 * 1024 ** 3,
        headroomMemoryBytes: 4 * 1024 ** 3,
      },
    ],
    workerInstanceId: "worker-1",
    now: new Date(),
  });

  assert.equal(decision.admitted, false);
  if (!decision.admitted) {
    assert.equal(decision.reason.code, "local_heavy_limit");
  }
});
