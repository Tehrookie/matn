import assert from "node:assert/strict";
import test from "node:test";
import { executionFingerprint, pdfExecutionFingerprint } from "../src/execution/fingerprint.js";
import { decideAdmission, type ResourceRequirement, type WorkerCapabilitySnapshot } from "../src/execution/admission-control.js";
import { ocrNormalizerAsset, suryaNormalizerAsset } from "../src/execution/ocr-normalizer.js";

test("Surya normalization repair cannot reuse old output under the same approved model settings", () => {
  for (const id of ["surya-2-gguf"]) {
    const input = { capability: "OcrScannedPdf" as const, contractRevision: "ocr-scanned-pdf-v1",
      providerRevision: "approved-model-revision", adapter: { id, revision: `${id}-adapter-v1` },
      runtimeRevision: "node-22.19.0-python-3.13", runtime: { package: "surya-runtime", version: "unchanged-model" },
      effectiveSettings: { profile: "Quality", languages: ["ara", "eng"], jobs: 1 }, inputPayloadSha256: "a".repeat(64) };
    const historical = executionFingerprint({ capability: { id: input.capability, contractRevision: input.contractRevision },
      providerRevision: input.providerRevision, adapter: input.adapter,
      runtimeDependencies: { runtimeRevision: input.runtimeRevision, ...input.runtime }, effectiveSettings: input.effectiveSettings,
      inputs: [{ role: "document", position: 0, payloadSha256: input.inputPayloadSha256 }], declaredEffects: {} });
    assert.notEqual(pdfExecutionFingerprint(input), historical, id);
    assert.deepEqual(ocrNormalizerAsset(id), suryaNormalizerAsset);
  }
  assert.equal(ocrNormalizerAsset("paddleocr-local-fast"), undefined);
});

test("a Worker with the old Surya runtime cannot lease the repaired normalization path", () => {
  const now = new Date("2026-10-17T15:45:00Z");
  const requirement: ResourceRequirement = { resourceClass: "light.cpu", cpuCores: 1, memoryBytes: 768 * 1024 ** 2,
    temporaryStorageBytes: 256 * 1024 ** 2, adapter: { id: "surya-2-gguf", revision: "surya-2-gguf-adapter-v1" },
    runtimeRevision: "node-22.19.0-python-3.13", runtimeAssets: [suryaNormalizerAsset] };
  const worker: WorkerCapabilitySnapshot = { schemaVersion: "worker-capability-snapshot-v1", workerInstanceId: "worker",
    executionEnvironment: "Local", runtimeRevision: requirement.runtimeRevision, adapters: [requirement.adapter], runtimeAssets: [],
    resourceClasses: ["light.cpu"], capacity: { cpuCores: 4, memoryBytes: 12 * 1024 ** 3, temporaryStorageBytes: 8 * 1024 ** 3 },
    available: { cpuCores: 4, memoryBytes: 10 * 1024 ** 3, temporaryStorageBytes: 8 * 1024 ** 3 }, observedAt: now.toISOString() };
  const request = { requirement, worker, activeAllocations: [], workerInstanceId: worker.workerInstanceId, now };
  const blocked = decideAdmission(request);
  assert.equal(blocked.admitted, false);
  if (!blocked.admitted) assert.equal(blocked.reason.code, "runtime_asset_unavailable");
  assert.equal(decideAdmission({ ...request, worker: { ...worker, runtimeAssets: [suryaNormalizerAsset] } }).admitted, true);
});
