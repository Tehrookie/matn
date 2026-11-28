export type ResourceClass = "io" | "light.cpu" | "standard.cpu" | "heavy.cpu";
export type JobPriority = "Interactive" | "Normal" | "Background";

export interface ResourceRequirement {
  resourceClass: ResourceClass;
  cpuCores: number;
  memoryBytes: number;
  temporaryStorageBytes: number;
  adapter: { id: string; revision: string };
  runtimeRevision: string;
  runtimeAssets: Array<{ id: string; revision: string }>;
}

export interface ResourceAllocation {
  resourceClass: ResourceClass;
  cpuCores: number;
  memoryBytes: number;
  temporaryStorageBytes: number;
  headroomMemoryBytes: number;
}

export interface WorkerCapabilitySnapshot {
  schemaVersion: "worker-capability-snapshot-v1";
  workerInstanceId: string;
  executionEnvironment: "Local";
  runtimeRevision: string;
  adapters: Array<{ id: string; revision: string }>;
  runtimeAssets: Array<{ id: string; revision: string }>;
  resourceClasses: ResourceClass[];
  cpuProfile?: "ampere-a1";
  capacity: {
    cpuCores: number;
    memoryBytes: number;
    temporaryStorageBytes: number;
  };
  available: {
    cpuCores: number;
    memoryBytes: number;
    temporaryStorageBytes: number;
  };
  observedAt: string;
}

export type AdmissionReasonCode =
  | "worker_snapshot_invalid"
  | "runtime_revision_unavailable"
  | "adapter_revision_unavailable"
  | "runtime_asset_unavailable"
  | "resource_class_unavailable"
  | "local_heavy_limit"
  | "owner_service_headroom"
  | "cpu_capacity"
  | "temporary_storage_capacity";

export type AdmissionDecision =
  | { admitted: true; allocation: ResourceAllocation }
  | { admitted: false; reason: { code: AdmissionReasonCode; message: string } };

const headroomFraction = 0.25;
const priorityRank: Record<JobPriority, number> = {
  Interactive: 0,
  Normal: 1,
  Background: 2,
};

export const localExecutionRuntimeRevision = "node-22.19.0-python-3.13";

const classResources: Record<ResourceClass, Pick<ResourceRequirement,
  "cpuCores" | "memoryBytes" | "temporaryStorageBytes">> = {
  io: { cpuCores: 0.25, memoryBytes: 256 * 1024 ** 2, temporaryStorageBytes: 512 * 1024 ** 2 },
  "light.cpu": { cpuCores: 0.75, memoryBytes: 384 * 1024 ** 2, temporaryStorageBytes: 256 * 1024 ** 2 },
  "standard.cpu": { cpuCores: 2, memoryBytes: 3 * 1024 ** 3, temporaryStorageBytes: 2 * 1024 ** 3 },
  "heavy.cpu": { cpuCores: 4, memoryBytes: 6 * 1024 ** 3, temporaryStorageBytes: 4 * 1024 ** 3 },
};

export function resourceRequirement(input: {
  resourceClass: ResourceClass;
  adapter: { id: string; revision: string };
  runtimeAssets: Array<{ id: string; revision: string }>;
}): ResourceRequirement {
  return {
    resourceClass: input.resourceClass,
    ...classResources[input.resourceClass],
    adapter: input.adapter,
    runtimeRevision: localExecutionRuntimeRevision,
    runtimeAssets: input.runtimeAssets,
  };
}

function hasRevision(
  installed: Array<{ id: string; revision: string }>,
  required: { id: string; revision: string },
): boolean {
  return installed.some(({ id, revision }) => id === required.id && revision === required.revision);
}

export function effectivePriority(priority: JobPriority, queuedAt: Date, now: Date): number {
  const fiveMinuteWindows = Math.max(0, Math.floor((now.getTime() - queuedAt.getTime()) / 300_000));
  return Math.max(0, priorityRank[priority] - fiveMinuteWindows);
}

export function decideAdmission(input: {
  requirement: ResourceRequirement;
  worker: WorkerCapabilitySnapshot;
  activeAllocations: ResourceAllocation[];
  workerInstanceId: string;
  now: Date;
}): AdmissionDecision {
  const { requirement, worker } = input;
  const observedAt = new Date(worker.observedAt).getTime();
  if (
    worker.workerInstanceId !== input.workerInstanceId
    || !Number.isFinite(observedAt)
    || observedAt > input.now.getTime()
    || input.now.getTime() - observedAt > 5_000
  ) return {
    admitted: false,
    reason: {
      code: "worker_snapshot_invalid",
      message: "Waiting for a fresh capability snapshot from the requesting Worker.",
    },
  };
  if (worker.runtimeRevision !== requirement.runtimeRevision) return {
    admitted: false,
    reason: {
      code: "runtime_revision_unavailable",
      message: "Waiting for a Worker with the required runtime revision.",
    },
  };
  if (!hasRevision(worker.adapters, requirement.adapter)) return {
    admitted: false,
    reason: {
      code: "adapter_revision_unavailable",
      message: "Waiting for a Worker with the required Adapter revision.",
    },
  };
  if (requirement.runtimeAssets.some((asset) => !hasRevision(worker.runtimeAssets, asset))) return {
    admitted: false,
    reason: {
      code: "runtime_asset_unavailable",
      message: "Waiting for a Worker with every required Runtime Asset.",
    },
  };
  if (!worker.resourceClasses.includes(requirement.resourceClass)) return {
    admitted: false,
    reason: {
      code: "resource_class_unavailable",
      message: "Waiting for a Worker that supports the required Resource Class.",
    },
  };
  if (
    requirement.resourceClass === "heavy.cpu"
    && input.activeAllocations.some(({ resourceClass }) => resourceClass === "heavy.cpu")
  ) return {
    admitted: false,
    reason: {
      code: "local_heavy_limit",
      message: "Waiting because one local heavy.cpu allocation is already active.",
    },
  };

  const allocated = input.activeAllocations.reduce(
    (sum, allocation) => ({
      cpuCores: sum.cpuCores + allocation.cpuCores,
      memoryBytes: sum.memoryBytes + allocation.memoryBytes,
      temporaryStorageBytes: sum.temporaryStorageBytes + allocation.temporaryStorageBytes,
    }),
    { cpuCores: 0, memoryBytes: 0, temporaryStorageBytes: 0 },
  );
  const headroomMemoryBytes = Math.ceil(worker.capacity.memoryBytes * headroomFraction);
  const allocatableMemoryBytes = worker.capacity.memoryBytes - headroomMemoryBytes - allocated.memoryBytes;
  if (requirement.memoryBytes > Math.min(worker.available.memoryBytes, allocatableMemoryBytes)) return {
    admitted: false,
    reason: {
      code: "owner_service_headroom",
      message: "Waiting for memory while preserving the 25% Owner-service headroom.",
    },
  };
  // A1 adapters can run at reduced throughput under the dedicated cgroup CPU quota.
  // Keep the submitted requirement and all memory/storage checks for the attempt record.
  const cpuCores = worker.cpuProfile === "ampere-a1"
    ? Math.min(requirement.cpuCores, 1.25) : requirement.cpuCores;
  const allocatableCpuCores = worker.capacity.cpuCores - allocated.cpuCores;
  if (cpuCores > Math.min(worker.available.cpuCores, allocatableCpuCores)) return {
    admitted: false,
    reason: { code: "cpu_capacity", message: "Waiting for CPU capacity." },
  };
  const allocatableTemporaryStorageBytes = worker.capacity.temporaryStorageBytes
    - allocated.temporaryStorageBytes;
  if (
    requirement.temporaryStorageBytes
    > Math.min(worker.available.temporaryStorageBytes, allocatableTemporaryStorageBytes)
  ) return {
    admitted: false,
    reason: {
      code: "temporary_storage_capacity",
      message: "Waiting for temporary storage capacity.",
    },
  };

  return {
    admitted: true,
    allocation: {
      resourceClass: requirement.resourceClass,
      cpuCores,
      memoryBytes: requirement.memoryBytes,
      temporaryStorageBytes: requirement.temporaryStorageBytes,
      headroomMemoryBytes,
    },
  };
}
