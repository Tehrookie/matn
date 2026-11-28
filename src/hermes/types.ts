import type { OperationRunView } from "../execution/service.js";
import type { WorkflowRunView } from "../workflows/service.js";
import type { ArtifactReadModel } from "../artifacts/service.js";
import type { SelectionRecommendationRecord } from "../experiments/types.js";
import type { OwnerActionRequestRecord } from "../control-plane/platform-interface.js";

export type HermesTaskKind =
  | "run_operation"
  | "run_workflow"
  | "get_operation_events"
  | "get_operation"
  | "get_workflow"
  | "cancel_operation"
  | "cancel_workflow"
  | "hold_workflow"
  | "resume_workflow"
  | "rerun_step"
  | "get_artifact"
  | "download_artifact"
  | "create_recommendation"
  | "get_recommendation"
  | "list_recommendations"
  | "create_owner_action_request"
  | "get_owner_action_request"
  | "list_owner_action_requests";

export interface HermesTaskBase {
  taskId: string;
  ownerRequestId: string;
  correlationId?: string;
  causationId?: string;
  causeChain?: string[];
  idempotencyKey?: string;
}

export interface RunOperationTask extends HermesTaskBase {
  kind: "run_operation";
  capability: string;
  artifactId?: string;
  inputPayload?: unknown;
  parameters?: Record<string, unknown>;
  profileRevisionId?: string;
  runOverride?: { providerRevisionId: string; settings: Record<string, unknown> };
}

export interface RunWorkflowTask extends HermesTaskBase {
  kind: "run_workflow";
  workflowDefinitionId: string;
  inputs: Record<string, string>;
  policies?: Record<string, unknown>;
}

export interface GetOperationEventsTask extends HermesTaskBase {
  kind: "get_operation_events";
  operationRunId: string;
  afterSequence?: number;
}

export interface GetOperationTask extends HermesTaskBase {
  kind: "get_operation";
  operationRunId: string;
}

export interface GetWorkflowTask extends HermesTaskBase {
  kind: "get_workflow";
  workflowRunId: string;
}

export interface CancelOperationTask extends HermesTaskBase {
  kind: "cancel_operation";
  operationRunId: string;
  reason?: string;
}

export interface CancelWorkflowTask extends HermesTaskBase {
  kind: "cancel_workflow";
  workflowRunId: string;
  reason?: string;
}

export interface HoldWorkflowTask extends HermesTaskBase {
  kind: "hold_workflow";
  workflowRunId: string;
  reason?: string;
}

export interface ResumeWorkflowTask extends HermesTaskBase {
  kind: "resume_workflow";
  workflowRunId: string;
}

export interface RerunStepTask extends HermesTaskBase {
  kind: "rerun_step";
  workflowRunId: string;
  stepId: string;
}

export interface GetArtifactTask extends HermesTaskBase {
  kind: "get_artifact";
  artifactId: string;
}

export interface DownloadArtifactTask extends HermesTaskBase {
  kind: "download_artifact";
  artifactId: string;
  maximumBytes?: number;
}

export interface CreateRecommendationTask extends HermesTaskBase {
  kind: "create_recommendation";
  experimentId: string;
  candidateResultId: string;
  variantId?: string;
  artifactId?: string;
  trialId?: string;
  caseId?: string;
  targetPurpose?: string;
  reason: string;
  metrics?: Record<string, number>;
  confidence?: number;
  notes?: string;
}

export interface GetRecommendationTask extends HermesTaskBase {
  kind: "get_recommendation";
  experimentId: string;
  recommendationId: string;
}

export interface ListRecommendationsTask extends HermesTaskBase {
  kind: "list_recommendations";
  experimentId: string;
}

export interface CreateOwnerActionRequestTask extends HermesTaskBase {
  kind: "create_owner_action_request";
  actionType: string;
  title: string;
  description: string;
  targetResource?: { type: string; id: string };
  proposedPayload?: Record<string, unknown>;
  reason: string;
  metadata?: Record<string, unknown>;
}

export interface GetOwnerActionRequestTask extends HermesTaskBase {
  kind: "get_owner_action_request";
  requestId: string;
}

export interface ListOwnerActionRequestsTask extends HermesTaskBase {
  kind: "list_owner_action_requests";
  status?: string;
}

export type HermesTask =
  | RunOperationTask
  | RunWorkflowTask
  | GetOperationEventsTask
  | GetOperationTask
  | GetWorkflowTask
  | CancelOperationTask
  | CancelWorkflowTask
  | HoldWorkflowTask
  | ResumeWorkflowTask
  | RerunStepTask
  | GetArtifactTask
  | DownloadArtifactTask
  | CreateRecommendationTask
  | GetRecommendationTask
  | ListRecommendationsTask
  | CreateOwnerActionRequestTask
  | GetOwnerActionRequestTask
  | ListOwnerActionRequestsTask;

export type HermesTaskStatus = "succeeded" | "failed" | "rejected" | "awaiting_approval";

export interface HermesTaskError {
  code: string;
  message: string;
  statusCode?: number;
}

export interface HermesTaskOutcome {
  taskId: string;
  ownerRequestId: string;
  status: HermesTaskStatus;
  data?: unknown;
  error?: HermesTaskError;
  correlationId: string;
  causationId: string;
  causeChain: string[];
  completedAt: string;
}
