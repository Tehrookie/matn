import type { CloudTranscribeDisclosurePlan, ExecutionClaim } from "./service.js";
import type { TranscribeOutput } from "../media/transcribe.js";

export interface CloudSubmission {
  state: string;
  evidenceRetained: boolean;
  remoteFileId: string | null;
  remoteJobId: string | null;
  terminalStatus: string | null;
  result: TranscribeOutput | null;
  fileDeleted: boolean;
  jobDeleted: boolean;
}
export interface CloudTranscribeStore {
  approvedPlan(operationRunId: string): Promise<CloudTranscribeDisclosurePlan>;
  reserve(operationRunId: string): Promise<boolean>;
  get(operationRunId: string): Promise<CloudSubmission | null>;
  remote(operationRunId: string, ids: {
    fileId?: string;
    jobId?: string;
    terminalStatus?: string;
  }): Promise<void>;
  complete(operationRunId: string, result: TranscribeOutput): Promise<void>;
  fail(operationRunId: string, evidence: unknown): Promise<void>;
  deleted(operationRunId: string, kind: "file" | "job", httpStatus: 204 | 404): Promise<void>;
  pendingCleanup(): Promise<string[]>;
  pendingReconciliation(): Promise<string[]>;
  reconciled(operationRunId: string, status: "completed" | "error", evidence: unknown): Promise<void>;
  checkedReconciliation(operationRunId: string): Promise<void>;
  request<T>(operationRunId: string, claim: Pick<ExecutionClaim, "operationRunId" | "jobId" | "attemptId" | "leaseToken" | "leaseGeneration"> | undefined, action: "Send" | "Fetch" | "Delete" | "Reconcile", send: (receipt: (details: {
    httpStatus: number;
    path: string;
    bodyOmitted?: boolean;
  }) => Promise<void>) => Promise<T>, requestPath?: string): Promise<T>;
}
