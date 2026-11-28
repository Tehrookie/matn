import type { WorkerCapabilitySnapshot } from "./admission-control.js";
import type { ExecutionClaim, ExecutionRepository } from "./service.js";

/** Opaque, Attempt-local references; never payload storage keys or arbitrary Artifact IDs. */
export interface ArtifactReference { reference: string; sizeBytes: number }
export type WorkerClaim = Omit<ExecutionClaim,
  "inputStorageKey" | "inputBundleMembers" | "workerAuthorization" | "inputArtifactId" | "inputSha256"> & {
  input: ArtifactReference;
  inputBundleMembers?: ArtifactReference[];
};
export type WorkerSnapshot = Omit<WorkerCapabilitySnapshot, "available" | "observedAt">;
export interface WorkerAvailability {
  available: WorkerCapabilitySnapshot["available"];
  observedAt: string;
}
type WithoutClaim<K extends keyof ExecutionRepository> =
  ExecutionRepository[K] extends (input: infer I) => unknown ? Omit<I, "claim"> : never;
type Finalization = WithoutClaim<"finalizeSuccess">;
export type CandidatePublication = Omit<Finalization, "outputStorageKey" | "additionalOutputs"> & {
  outputReference: string;
  additionalOutputs?: Array<Omit<NonNullable<Finalization["additionalOutputs"]>[number], "storageKey"> & {
    reference: string;
  }>;
};

/** Bound by Control to one authenticated Instance and one fenced lease. */
export interface ExecutionContext {
  readonly workDirectory: string;
  stageInput(reference: string, fileName: string): Promise<string>;
  stageOutput(source: Uint8Array | { path: string }): Promise<string>;
  heartbeat(input: WithoutClaim<"heartbeat">): Promise<"Continue" | "Cancel" | "Hold">;
  observeControl(): Promise<"Continue" | "Cancel" | "Hold">;
  beginValidation(input: WithoutClaim<"beginValidation">): Promise<void>;
  rejectCandidate(input: WithoutClaim<"rejectCandidate">): Promise<void>;
  failAttempt(input: WithoutClaim<"failAttempt">): Promise<void>;
  publishCandidate(input: CandidatePublication): Promise<void>;
  /** Atomically enters Held only after real state is durably saved. Current models do not support it. */
  checkpoint(input?: import("./checkpoint.js").CheckpointInput): Promise<string>;
  restoreCheckpoint?(): Promise<Uint8Array | null>;
  close(): Promise<void>;
}
export interface WorkerControl {
  register(snapshot: WorkerSnapshot): Promise<void>;
  claim(input: { availability: WorkerAvailability; timeoutSeconds: number }): Promise<
    { received: false } | { received: true; execution: null | { claim: WorkerClaim; context: ExecutionContext } }
  >;
}
