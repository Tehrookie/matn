import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { executionFingerprint, pdfExecutionFingerprint } from "../src/execution/fingerprint.js";
import { isValidTranscribeOutput, WHISPER_MODEL_REVISIONS, type TranscribeOutput } from "../src/execution/adapters/whisper-sandbox.js";
import { decideAdmission, type ResourceRequirement, type WorkerCapabilitySnapshot } from "../src/execution/admission-control.js";
import { whisperAudioDecoderAsset } from "../src/media/whisper-audio-decoder.js";

for (const adapterId of ["faster-whisper-large-v3"]) {
  test(`${adapterId} excludes cached results without a decoder dependency`, () => {
    const input = {
      capability: "Transcribe" as const,
      contractRevision: "transcribe-v1",
      providerRevision: "unchanged-provider",
      adapter: { id: adapterId, revision: "unchanged-adapter" },
      runtimeRevision: "unchanged-runtime",
      runtime: { package: "faster-whisper-runtime", version: "unchanged-packages" },
      effectiveSettings: { model: "large-v3" },
      inputPayloadSha256: "a".repeat(64),
    };
    const historical = executionFingerprint({
      capability: { id: input.capability, contractRevision: input.contractRevision },
      providerRevision: input.providerRevision,
      adapter: input.adapter,
      runtimeDependencies: { runtimeRevision: input.runtimeRevision, ...input.runtime },
      effectiveSettings: input.effectiveSettings,
      inputs: [{ role: "document", position: 0, payloadSha256: input.inputPayloadSha256 }],
      declaredEffects: {},
    });
    assert.notEqual(pdfExecutionFingerprint(input), historical);
  });

  test(`${adapterId} rejects Raw that cannot identify its audio decoder`, () => {
    const emptyHash = createHash("sha256").update("").digest("hex");
    const adapter = { id: adapterId, revision: "unchanged-adapter" };
    const candidate: TranscribeOutput = {
      strictTranscript: "", normalizedScoringView: "",
      result: {
        schemaVersion: "transcribe-v1", transcript: "", normalizedScoringView: "", segments: [],
        language: "ar", durationSeconds: 1, profile: "Quality", model: "large-v3",
        computeType: "int8_float32", vad: true, beamSize: 10,
      },
      evidence: {
        schemaVersion: "transcribe-evidence-v1", adapter,
        runtime: { package: "faster-whisper-runtime", version: "unchanged-packages" },
        model: { name: "large-v3", revision: WHISPER_MODEL_REVISIONS["large-v3"], computeType: "int8_float32" },
        vad: { enabled: true, config: "silero-vad-v6" }, beamSize: 10,
        language: "ar", durationSeconds: 1, segmentCount: 0,
        strictTranscriptSha256: emptyHash, strictTranscriptSizeBytes: 0,
        scoringViewSha256: emptyHash, scoringViewSizeBytes: 0,
        sandboxNetwork: "Denied", transcribedAt: "2026-10-18T00:00:00Z",
      },
    };
    const expected = {
      profile: "Quality" as const, model: "large-v3", modelRevision: WHISPER_MODEL_REVISIONS["large-v3"],
      computeType: "int8_float32" as const, beamSize: 10, vad: true, vadConfig: "silero-vad-v6", adapter,
    };
    assert.equal(isValidTranscribeOutput(candidate, expected), false);
    const identified: TranscribeOutput = { ...candidate, evidence: { ...candidate.evidence,
      runtime: { ...candidate.evidence.runtime, audioDecoder: whisperAudioDecoderAsset } } };
    assert.equal(isValidTranscribeOutput(identified, expected), true);
    assert.equal(isValidTranscribeOutput({ ...identified, evidence: { ...identified.evidence,
      runtime: { ...identified.evidence.runtime, audioDecoder: { id: "pyav", revision: "19.0.1" } } } }, expected), false);
  });
}

test("new audio jobs reject old or incompatible decoder inventories", () => {
  const now = new Date("2026-10-18T00:00:00Z");
  const requirement: ResourceRequirement = {
    resourceClass: "light.cpu", cpuCores: 1, memoryBytes: 768 * 1024 ** 2,
    temporaryStorageBytes: 256 * 1024 ** 2,
    adapter: { id: "faster-whisper-large-v3", revision: "faster-whisper-large-v3-adapter-v1" },
    runtimeRevision: "node-22.19.0-python-3.13", runtimeAssets: [whisperAudioDecoderAsset],
  };
  const worker: WorkerCapabilitySnapshot = {
    schemaVersion: "worker-capability-snapshot-v1", workerInstanceId: "worker", executionEnvironment: "Local",
    runtimeRevision: requirement.runtimeRevision, adapters: [requirement.adapter], runtimeAssets: [],
    resourceClasses: ["light.cpu"],
    capacity: { cpuCores: 4, memoryBytes: 12 * 1024 ** 3, temporaryStorageBytes: 8 * 1024 ** 3 },
    available: { cpuCores: 4, memoryBytes: 10 * 1024 ** 3, temporaryStorageBytes: 8 * 1024 ** 3 },
    observedAt: now.toISOString(),
  };
  const request = { requirement, worker, activeAllocations: [], workerInstanceId: worker.workerInstanceId, now };
  for (const runtimeAssets of [[], [{ id: "pyav", revision: "19.0.1" }]]) {
    const decision = decideAdmission({ ...request, worker: { ...worker, runtimeAssets } });
    assert.equal(decision.admitted, false);
    if (!decision.admitted) assert.equal(decision.reason.code, "runtime_asset_unavailable");
  }
  assert.equal(decideAdmission({ ...request, worker: { ...worker, runtimeAssets: [whisperAudioDecoderAsset] } }).admitted, true);
});
