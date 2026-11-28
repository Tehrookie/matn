/**
 * Hermes Channel Adapter
 *
 * A thin channel adapter executing Owner-directed operations and workflows strictly within
 * a scoped, least-privilege Authorization Grant.
 *
 * Key Architectural Invariants:
 * 1. Thin channel: delegates execution to the Platform Interface; does not coordinate execution directly.
 * 2. Scoped authorization: strictly forbids ApproveDisclosurePlan, SetOwnerDefault, and ApplyOwnerPromotion.
 * 3. Recommendation pattern: when defaults or policies need modification, Hermes creates a Selection Recommendation
 *    or an Owner Action Request instead of mutating state directly.
 * 4. Causal tracking: links every action to an authenticated Owner request (ownerRequestId) via correlationId,
 *    causationId, and causeChain.
 * 5. Grant narrowing/revocation: respects runtime grant changes; never restores revoked privileges across restarts.
 * 6. Audit & security: strictly redacts credentials and tokens from logs and error payloads.
 */

import type { HermesConfig } from "./config.js";
import type { HermesPlatformClient } from "./platform-client.js";
import { PlatformAuthorizationError, PlatformError, redactSensitive } from "./platform-client.js";
import type { HermesTransport } from "./transport.js";
import type { HermesTask, HermesTaskOutcome, HermesTaskStatus } from "./types.js";
import { createUuidV7 } from "../shared/identity.js";

export interface HermesLogger {
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
  debug?(message: string, meta?: Record<string, unknown>): void;
}

export interface HermesAdapterOptions {
  config: HermesConfig;
  platform: HermesPlatformClient;
  transport?: HermesTransport | undefined;
  clock?: (() => Date) | undefined;
  pollIntervalMs?: number | undefined;
  logger?: HermesLogger | undefined;
}

export class HermesAdapter {
  private readonly config: HermesConfig;
  private readonly platform: HermesPlatformClient;
  private readonly transport: HermesTransport | undefined;
  private readonly clock: () => Date;
  private readonly pollIntervalMs: number;
  private readonly logger: HermesLogger | undefined;
  private running: boolean = false;
  private pollPromise: Promise<void> | null = null;
  private readonly abortControllers: Map<string, AbortController> = new Map();

  constructor(options: HermesAdapterOptions) {
    this.config = options.config;
    this.platform = options.platform;
    this.transport = options.transport;
    this.clock = options.clock ?? (() => new Date());
    this.pollIntervalMs = options.pollIntervalMs ?? options.config.pollIntervalMs ?? 1000;
    this.logger = options.logger;
  }

  /**
   * Starts the transport polling loop if a transport was provided.
   */
  async start(): Promise<void> {
    if (this.running || !this.transport) return;
    this.running = true;
    this.pollPromise = this.runPollLoop();
  }

  /**
   * Gracefully stops the adapter and any in-flight task polling.
   */
  async stop(): Promise<void> {
    this.running = false;
    for (const controller of this.abortControllers.values()) {
      controller.abort();
    }
    this.abortControllers.clear();
    if (this.pollPromise) {
      await this.pollPromise;
      this.pollPromise = null;
    }
  }

  private async runPollLoop(): Promise<void> {
    let pendingOutcome: HermesTaskOutcome | undefined;
    while (this.running && this.transport) {
      try {
        if (!pendingOutcome) {
          const task = await this.transport.pollNextTask();
          if (task) pendingOutcome = await this.dispatchTask(task);
          else await this.delay(this.pollIntervalMs);
        }
        if (pendingOutcome) {
          await this.transport.publishOutcome(pendingOutcome);
          pendingOutcome = undefined;
        }
      } catch (error) {
        if (!this.running) break;
        // Transport error or network interruption: sleep before next poll
        await this.delay(this.pollIntervalMs);
      }
    }
  }

  private async delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Processes an incoming Owner task, derives causal chain, invokes Platform Interface,
   * handles disclosure and error redaction, and publishes outcome.
   */
  async processTask(task: HermesTask): Promise<HermesTaskOutcome> {
    const outcome = await this.dispatchTask(task);
    if (this.transport) await this.transport.publishOutcome(outcome);
    return outcome;
  }

  private async dispatchTask(task: HermesTask): Promise<HermesTaskOutcome> {
    if (!task.ownerRequestId || !task.taskId) throw new Error("authenticated_owner_request_required");
    const correlationId = task.correlationId ?? task.causeChain?.[0] ?? task.ownerRequestId;
    const causationId = task.causationId ?? task.ownerRequestId;
    const causeChain = [...(task.causeChain ?? [])];
    if (causeChain[0] !== correlationId) causeChain.unshift(correlationId);
    if (!causeChain.includes(task.ownerRequestId)) causeChain.push(task.ownerRequestId);
    if (causeChain.at(-1) !== causationId) causeChain.push(causationId);
    const controller = new AbortController();
    this.abortControllers.set(task.taskId, controller);
    const context = { correlationId, causationId, causeChain, signal: controller.signal };
    const execute = () => this.executeTask(task, context);
    return this.platform.withTaskContext ? this.platform.withTaskContext(context, execute) : execute();
  }

  private async executeTask(task: HermesTask, context: import("./platform-client.js").HermesRequestContext): Promise<HermesTaskOutcome> {
    const { correlationId, causationId, causeChain } = context;
    const causeId = causationId;
    const idempotencyKey = task.idempotencyKey ?? `hermes-task-${task.taskId}`;
    try {
      if (context.signal.aborted) {
        throw new Error("task_cancelled_before_execution");
      }

      let data: unknown;
      let status: HermesTaskStatus = "succeeded";

      switch (task.kind) {
        case "run_operation": {
          const run = await this.platform.startOperationRun({
            idempotencyKey,
            capability: task.capability,
            ...(task.artifactId ? { artifactId: task.artifactId } : {}),
            ...(task.inputPayload !== undefined ? { inputPayload: task.inputPayload } : {}),
            ...(task.parameters ? { parameters: task.parameters } : {}),
            ...(task.profileRevisionId ? { profileRevisionId: task.profileRevisionId } : {}),
            ...(task.runOverride ? { runOverride: task.runOverride } : {}),
            causeId,
          });
          data = run;
          if (run.status === "AwaitingApproval") {
            status = "awaiting_approval";
            // Create an Owner Action Request alerting that approval is required
            try {
              await this.platform.createOwnerActionRequest({
                idempotencyKey: `hermes-disclosure-request-${run.id}`,
                actionType: "ApproveDisclosurePlan",
                targetResource: `operation_runs/${run.id}`,
                proposedChange: { operationRunId: run.id, reason: "Disclosure plan requires Owner confirmation" },
                reason: `Operation ${run.id} requires Owner disclosure approval. Hermes cannot self-approve.`,
                causeId,
              });
            } catch (err: unknown) {
              this.logger?.warn?.("Failed to create owner action request for awaiting disclosure approval", {
                runId: run.id,
                error: this.sanitizeErrorMessage(err instanceof Error ? err.message : String(err)),
              });
            }
          }
          break;
        }

        case "run_workflow": {
          data = await this.platform.startWorkflowRun({
            idempotencyKey,
            workflowDefinitionId: task.workflowDefinitionId,
            inputs: task.inputs,
            ...(task.policies ? { policies: task.policies } : {}),
            causeId,
          });
          break;
        }

        case "get_operation_events": {
          if (!this.platform.getOperationEvents) throw new Error("operation_events_not_supported");
          try {
            data = await this.platform.getOperationEvents(task.operationRunId, task.afterSequence ?? 0, causeId);
          } catch (error) {
            if (!(error instanceof PlatformError) || error.code !== "cursor_expired") throw error;
            const readModel = await this.platform.getOperationRun(task.operationRunId, causeId);
            data = { events: [], cursor: readModel.resourceVersion, readModel, resynchronized: true };
          }
          break;
        }

        case "get_operation": {
          data = await this.platform.getOperationRun(task.operationRunId, causeId);
          break;
        }

        case "get_workflow": {
          data = await this.platform.getWorkflowRun(task.workflowRunId, causeId);
          break;
        }

        case "cancel_operation": {
          data = await this.platform.cancelOperationRun(task.operationRunId, {
            idempotencyKey,
            reason: task.reason ?? "Cancelled by Owner request via Hermes",
            causeId,
          });
          break;
        }

        case "cancel_workflow": {
          data = await this.platform.cancelWorkflowRun(task.workflowRunId, {
            idempotencyKey,
            reason: task.reason ?? "Cancelled by Owner request via Hermes",
            causeId,
          });
          break;
        }

        case "hold_workflow": {
          data = await this.platform.holdWorkflowRun(task.workflowRunId, {
            idempotencyKey,
            reason: task.reason ?? "Held by Owner request via Hermes",
            causeId,
          });
          break;
        }

        case "resume_workflow": {
          data = await this.platform.resumeWorkflowRun(task.workflowRunId, {
            idempotencyKey,
            causeId,
          });
          break;
        }

        case "rerun_step": {
          data = await this.platform.rerunWorkflowStep(task.workflowRunId, task.stepId, {
            idempotencyKey,
            causeId,
          });
          break;
        }

        case "get_artifact": {
          data = await this.platform.getArtifact(task.artifactId, causeId);
          break;
        }

        case "download_artifact": {
          const grantReceipt = await this.platform.createDownloadGrant(task.artifactId, {
            idempotencyKey,
            ...(task.maximumBytes !== undefined ? { maximumBytes: task.maximumBytes } : {}),
            causeId,
          });
          const downloaded = await this.platform.downloadArtifact(grantReceipt.id, grantReceipt.token, causeId);
          data = {
            grantReceipt: { id: grantReceipt.id, artifactId: grantReceipt.artifactId, expiresAt: grantReceipt.expiresAt, maximumBytes: grantReceipt.maximumBytes },
            contentBase64: downloaded.buffer.toString("base64"),
            mediaType: downloaded.mediaType,
            byteSize: downloaded.buffer.byteLength,
          };
          break;
        }

        case "create_recommendation": {
          data = await this.platform.createSelectionRecommendation(task.experimentId, {
            idempotencyKey,
            variantId: task.variantId ?? task.candidateResultId,
            artifactId: task.artifactId ?? task.candidateResultId,
            targetPurpose: task.targetPurpose ?? "experiment_selection",
            reason: task.reason,
            ...(task.trialId ? { trialId: task.trialId } : {}),
            ...(task.caseId !== undefined ? { caseId: task.caseId } : {}),
            ...(task.metrics ? { metrics: task.metrics } : {}),
            ...(task.confidence !== undefined ? { confidence: task.confidence } : {}),
            ...(task.notes ? { notes: task.notes } : {}),
            causeId,
          });
          break;
        }

        case "get_recommendation": {
          data = await this.platform.getSelectionRecommendation(task.experimentId, task.recommendationId, causeId);
          break;
        }

        case "list_recommendations": {
          data = await this.platform.getSelectionRecommendations(task.experimentId, causeId);
          break;
        }

        case "create_owner_action_request": {
          data = await this.platform.createOwnerActionRequest({
            idempotencyKey,
            actionType: task.actionType,
            targetResource: task.targetResource ? `${task.targetResource.type}/${task.targetResource.id}` : "platform",
            proposedChange: task.proposedPayload ?? {},
            reason: task.reason,
            ...(task.metadata ? { metadata: task.metadata } : {}),
            causeId,
          });
          break;
        }

        case "get_owner_action_request": {
          data = await this.platform.getOwnerActionRequest(task.requestId, causeId);
          break;
        }

        case "list_owner_action_requests": {
          data = await this.platform.listOwnerActionRequests(task.status ? { status: task.status } : undefined, causeId);
          break;
        }

        default: {
          const exhaustiveCheck: never = task;
          throw new Error(`Unsupported task kind: ${(exhaustiveCheck as { kind?: string }).kind}`);
        }
      }

      const outcome: HermesTaskOutcome = {
        taskId: task.taskId,
        ownerRequestId: task.ownerRequestId,
        status,
        data,
        correlationId,
        causationId,
        causeChain,
        completedAt: this.clock().toISOString(),
      };

      return outcome;
    } catch (err: unknown) {
      const isAuthError = err instanceof PlatformAuthorizationError;
      const isPlatformError = err instanceof PlatformError;
      const code = isPlatformError ? err.code : "hermes_task_failed";
      const message = err instanceof Error ? err.message : String(err);
      const statusCode = isPlatformError ? err.statusCode : undefined;

      const outcome: HermesTaskOutcome = {
        taskId: task.taskId,
        ownerRequestId: task.ownerRequestId,
        status: isAuthError ? "rejected" : "failed",
        error: {
          code,
          message: this.sanitizeErrorMessage(message),
          ...(statusCode !== undefined ? { statusCode } : {}),
        },
        correlationId,
        causationId,
        causeChain,
        completedAt: this.clock().toISOString(),
      };

      return outcome;
    } finally {
      this.abortControllers.delete(task.taskId);
    }
  }

  /**
   * Sanitizes and redacts all secrets, client credentials, and raw tokens.
   */
  private sanitizeErrorMessage(msg: string): string {
    return redactSensitive(msg.split(this.config.clientCredential).join("[REDACTED]"));
  }
}
