import assert from "node:assert/strict";
import test from "node:test";

import {
  decideAdmission,
  effectivePriority,
  type ResourceRequirement,
  type WorkerCapabilitySnapshot,
} from "../src/execution/admission-control.js";

const gibibyte = 1024 ** 3;

const requirement: ResourceRequirement = {
  resourceClass: "light.cpu",
  cpuCores: 1,
  memoryBytes: 768 * 1024 ** 2,
  temporaryStorageBytes: 256 * 1024 ** 2,
  adapter: { id: "pypdf", revision: "pypdf-adapter-v1" },
  runtimeRevision: "node-22-python-3.13",
  runtimeAssets: [{ id: "pypdf", revision: "5.9.0" }],
};

const worker: WorkerCapabilitySnapshot = {
  schemaVersion: "worker-capability-snapshot-v1",
  workerInstanceId: "worker-1",
  executionEnvironment: "Local",
  runtimeRevision: "node-22-python-3.13",
  adapters: [{ id: "pypdf", revision: "pypdf-adapter-v1" }],
  runtimeAssets: [{ id: "pypdf", revision: "5.9.0" }],
  resourceClasses: ["io", "light.cpu", "standard.cpu", "heavy.cpu"],
  capacity: {
    cpuCores: 4,
    memoryBytes: 12 * gibibyte,
    temporaryStorageBytes: 8 * gibibyte,
  },
  available: {
    cpuCores: 4,
    memoryBytes: 10 * gibibyte,
    temporaryStorageBytes: 8 * gibibyte,
  },
  observedAt: "2026-09-08T00:00:00.000Z",
};

const admissionContext = {
  workerInstanceId: worker.workerInstanceId,
  now: new Date(worker.observedAt),
};

test("admission reserves Owner-service headroom and records the exact allocation", () => {
  assert.deepEqual(decideAdmission({
    requirement,
    worker,
    activeAllocations: [],
    ...admissionContext,
  }), {
    admitted: true,
    allocation: {
      resourceClass: "light.cpu",
      cpuCores: 1,
      memoryBytes: 768 * 1024 ** 2,
      temporaryStorageBytes: 256 * 1024 ** 2,
      headroomMemoryBytes: 3 * gibibyte,
    },
  });

  assert.deepEqual(decideAdmission({
    requirement: { ...requirement, memoryBytes: 9 * gibibyte + 1 },
    worker,
    activeAllocations: [],
    ...admissionContext,
  }), {
    admitted: false,
    reason: {
      code: "owner_service_headroom",
      message: "Waiting for memory while preserving the 25% Owner-service headroom.",
    },
  });
});

test("admission rejects incompatible Worker Capability Snapshots before a lease", () => {
  const cases: Array<[WorkerCapabilitySnapshot, string]> = [
    [{ ...worker, runtimeRevision: "node-23-python-3.13" }, "runtime_revision_unavailable"],
    [{ ...worker, adapters: [] }, "adapter_revision_unavailable"],
    [{ ...worker, runtimeAssets: [] }, "runtime_asset_unavailable"],
    [{ ...worker, resourceClasses: ["io"] }, "resource_class_unavailable"],
  ];

  for (const [candidate, code] of cases) {
    const decision = decideAdmission({
      requirement,
      worker: candidate,
      activeAllocations: [],
      ...admissionContext,
    });
    assert.equal(decision.admitted, false);
    if (!decision.admitted) assert.equal(decision.reason.code, code);
  }
});

test("admission permits only one local heavy.cpu allocation", () => {
  const heavyRequirement: ResourceRequirement = {
    ...requirement,
    resourceClass: "heavy.cpu",
    cpuCores: 4,
    memoryBytes: 6 * gibibyte,
  };
  const decision = decideAdmission({
    requirement: heavyRequirement,
    worker,
    ...admissionContext,
    activeAllocations: [{
      resourceClass: "heavy.cpu",
      cpuCores: 4,
      memoryBytes: 6 * gibibyte,
      temporaryStorageBytes: 256 * 1024 ** 2,
      headroomMemoryBytes: 3 * gibibyte,
    }],
  });
  assert.equal(decision.admitted, false);
  if (!decision.admitted) assert.equal(decision.reason.code, "local_heavy_limit");
});

test("admission rejects stale or mismatched Worker Capability Snapshots", () => {
  for (const candidate of [
    { ...worker, workerInstanceId: "another-worker" },
    { ...worker, observedAt: "2026-09-07T23:59:54.999Z" },
    { ...worker, observedAt: "2026-09-08T00:00:00.001Z" },
  ]) {
    const decision = decideAdmission({
      requirement,
      worker: candidate,
      activeAllocations: [],
      ...admissionContext,
    });
    assert.equal(decision.admitted, false);
    if (!decision.admitted) assert.equal(decision.reason.code, "worker_snapshot_invalid");
  }
});

test("waiting Background work ages into the Interactive scheduling lane", () => {
  const now = new Date("2026-09-08T00:20:00.000Z");
  assert.equal(effectivePriority("Interactive", new Date("2026-09-08T00:19:00.000Z"), now), 0);
  assert.equal(effectivePriority("Normal", new Date("2026-09-08T00:14:59.000Z"), now), 0);
  assert.equal(effectivePriority("Background", new Date("2026-09-08T00:09:59.000Z"), now), 0);
  assert.equal(effectivePriority("Background", new Date("2026-09-08T00:14:59.000Z"), now), 1);
});

test("Ampere A1 reserves CPU under its quota and retains the other admission guards", () => {
  const heavy = { ...requirement, resourceClass: "heavy.cpu" as const, cpuCores: 4,
    memoryBytes: 6 * gibibyte, temporaryStorageBytes: 4 * gibibyte };
  const ampere: WorkerCapabilitySnapshot = { ...worker, cpuProfile: "ampere-a1",
    capacity: { ...worker.capacity, cpuCores: 1.5, memoryBytes: 8.5 * gibibyte },
    available: { ...worker.available, cpuCores: 1.4, memoryBytes: 8 * gibibyte } };
  const decide = (candidate: WorkerCapabilitySnapshot) =>
    decideAdmission({ ...admissionContext, requirement: heavy, worker: candidate, activeAllocations: [] });
  const decision = decide(ampere);
  assert(decision.admitted);
  assert.equal(decision.allocation.cpuCores, 1.25);
  assert.equal(decision.allocation.memoryBytes, heavy.memoryBytes);
  assert.equal(decision.allocation.temporaryStorageBytes, heavy.temporaryStorageBytes);
  assert.equal(heavy.cpuCores, 4);

  const { cpuProfile: _profile, ...legacy } = ampere;
  assert.equal(decide(legacy).admitted, false);
  assert.equal(decide({ ...ampere, available: { ...ampere.available, cpuCores: 1.2 } }).admitted, false);
  assert.equal(decide({ ...ampere, available: { ...ampere.available, memoryBytes: 5 * gibibyte } }).admitted, false);
  assert.equal(decide({ ...ampere, available: { ...ampere.available, temporaryStorageBytes: 3 * gibibyte } }).admitted, false);
});
