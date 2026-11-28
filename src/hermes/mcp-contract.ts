import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation/types.js";
import type { HermesTaskKind } from "./types.js";

export const maximumMcpDownloadBytes = 16 * 1024 * 1024;
const uuid: JsonSchemaType = { type: "string", pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$" };
const text: JsonSchemaType = { type: "string", minLength: 1, maxLength: 4000 };
const fields: Record<string, JsonSchemaType> = {
  artifactId: uuid, operationRunId: uuid, workflowRunId: uuid, workflowDefinitionId: uuid,
  experimentId: uuid, recommendationId: uuid, requestId: uuid, trialId: uuid,
  variantId: text, candidateResultId: text, capability: text, profileRevisionId: uuid,
  stepId: { ...text, pattern: "^[A-Za-z0-9_.:-]+$", not: { enum: [".", ".."] } },
  afterSequence: { type: "integer", minimum: 0 },
  maximumBytes: { type: "integer", minimum: 1, maximum: maximumMcpDownloadBytes },
  inputs: { type: "object", additionalProperties: uuid }, policies: { type: "object" },
  runOverride: { type: "object", properties: { providerRevisionId: uuid, settings: { type: "object" } }, required: ["providerRevisionId", "settings"], additionalProperties: false },
  reason: text, actionType: text, title: text, description: text, proposedPayload: { type: "object" }, metadata: { type: "object" },
  targetResource: { type: "object", properties: { type: text, id: text }, required: ["type", "id"], additionalProperties: false },
  caseId: text, targetPurpose: text, notes: text, status: text,
  metrics: { type: "object", additionalProperties: { type: "number" } }, confidence: { type: "number" },
};

// The channel contract is an allowlist, not an arbitrary HTTP/shell execution tool.
const tasks: Record<HermesTaskKind, { required: string[]; optional?: string[] }> = {
  run_operation: { required: ["capability", "artifactId"], optional: ["profileRevisionId", "runOverride"] },
  run_workflow: { required: ["workflowDefinitionId", "inputs"], optional: ["policies"] },
  get_operation: { required: ["operationRunId"] },
  get_operation_events: { required: ["operationRunId"], optional: ["afterSequence"] },
  cancel_operation: { required: ["operationRunId"], optional: ["reason"] },
  get_workflow: { required: ["workflowRunId"] },
  cancel_workflow: { required: ["workflowRunId"], optional: ["reason"] },
  hold_workflow: { required: ["workflowRunId"], optional: ["reason"] },
  resume_workflow: { required: ["workflowRunId"] },
  rerun_step: { required: ["workflowRunId", "stepId"] },
  get_artifact: { required: ["artifactId"] },
  download_artifact: { required: ["artifactId"], optional: ["maximumBytes"] },
  create_recommendation: { required: ["experimentId", "candidateResultId", "reason"], optional: ["variantId", "artifactId", "trialId", "caseId", "targetPurpose", "metrics", "confidence", "notes"] },
  get_recommendation: { required: ["experimentId", "recommendationId"] },
  list_recommendations: { required: ["experimentId"] },
  create_owner_action_request: { required: ["actionType", "title", "description", "reason"], optional: ["targetResource", "proposedPayload", "metadata"] },
  get_owner_action_request: { required: ["requestId"] },
  list_owner_action_requests: { required: [], optional: ["status"] },
};

export const hermesMcpInputSchema: JsonSchemaType & Tool["inputSchema"] = {
  type: "object", properties: {
    task: { oneOf: Object.entries(tasks).map(([kind, { required, optional = [] }]) => ({
      type: "object", properties: { kind: { const: kind }, ...Object.fromEntries([...required, ...optional].map(key => [key, fields[key]!])) },
      required: ["kind", ...required], additionalProperties: false,
    })) },
    task_id: { ...text, maxLength: 200, description: "Unique stable call ID. Reuse it AND owner_request_id only for an identical retry; use a new task_id for a changed command." },
    owner_request_id: { ...uuid, description: "Correlation UUID for the Owner request. Omit to generate one; reuse returned ownerRequestId in subsequent calls and identical retries." },
  }, required: ["task", "task_id"], additionalProperties: false,
};

export const hermesMcpTool: Tool = {
  name: "platform_task",
  description: "Execute an Owner-directed task through personal-platform's restricted Hermes channel. Run InspectPdf with run_operation, follow get_operation/get_operation_events, and download an output Artifact. download_artifact saves verified bytes locally and returns localPath, sha256, byteSize; maximum 16 MiB. It does not send the file to Telegram. Use create_owner_action_request for Owner decisions; approval, defaults and policies cannot be changed by this tool. Every request checks current Platform authorization. Keep ownerRequestId for follow-up calls and task_id for identical retries. Report real outcomes; do not invent IDs or results.",
  inputSchema: hermesMcpInputSchema,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
};
