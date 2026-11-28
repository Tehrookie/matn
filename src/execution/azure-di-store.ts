import type { AzureDisclosurePlan as DisclosurePlan } from "./service.js";

export interface AzureSubmissionStore {
  authorizeRequest(operationRunId: string, action: "Submit" | "Fetch" | "Delete" | "Publish"): Promise<boolean>;
  withAuthorizedRequest<T>(operationRunId: string, action: "Submit" | "Fetch" | "Delete",
    request: () => Promise<T>): Promise<T>;
  approvedPlan(operationRunId: string): Promise<{
    plan: DisclosurePlan; providerRevision: string; modelId: string; resultId: string | null;
  } | null>;
  reserve(operationRunId: string): Promise<boolean>;
  submitted(operationRunId: string, resultId: string): Promise<void>;
  ambiguous(operationRunId: string): Promise<void>;
  completed(operationRunId: string): Promise<void>;
  cleanupPending(operationRunId: string): Promise<void>;
  deleted(operationRunId: string): Promise<void>;
  audit(operationRunId: string, eventType: string, details?: object): Promise<void>;
  usage(operationRunId: string, details: object): Promise<void>;
  pendingDeletion(): Promise<{ operationRunId: string; resultId: string; plan: DisclosurePlan } | null>;
}

