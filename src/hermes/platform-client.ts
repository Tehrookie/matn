import { collectListPages } from "../web/public/list-pages.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ClientEvent } from "../execution/service.js";
import type { ArtifactReadModel } from "../artifacts/service.js";
import type { OperationRunView } from "../execution/service.js";
import type { WorkflowRunView } from "../workflows/service.js";
import type { SelectionRecommendationRecord } from "../experiments/types.js";
import type { OwnerActionRequestRecord } from "../control-plane/platform-interface.js";
import { createUuidV7 } from "../shared/identity.js";

export class PlatformError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode?: number,
  ) {
    super(redactSensitive(message));
    this.name = "PlatformError";
  }
}

export class PlatformAuthorizationError extends PlatformError {
  constructor(code: string, message: string, statusCode?: number) {
    super(code, message, statusCode);
    this.name = "PlatformAuthorizationError";
  }
}

export function redactSensitive(text: string): string {
  if (!text) return text;
  return text
    .replace(/(?:Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/(?:ClientCredential\s+)[^\s"']+/gi, "ClientCredential [REDACTED]")
    .replace(/(\w*(?:credential|secret|token|password|api[_-]?key))["']?\s*[:=]\s*["']?[^"',\s]+["']?/gi, "$1=[REDACTED]");
}

export interface DownloadGrantReceipt {
  id: string;
  token: string;
  artifactId: string;
  expiresAt: string;
  maximumBytes: number;
}

export interface HermesRequestContext {
  causeChain: string[];
  correlationId: string;
  causationId: string;
  signal: AbortSignal;
}

export interface HermesPlatformClient {
  withTaskContext?<T>(context: HermesRequestContext, action: () => Promise<T>): Promise<T>;
  getOperationEvents?(operationRunId: string, afterSequence: number, causeId?: string): Promise<{ events: ClientEvent[]; cursor: number; readModel: OperationRunView }>;
  ensureSession(): Promise<string>;
  getStatus(): Promise<{ status: string; services?: Record<string, string>; databaseMigration?: string | null }>;
  getCapabilities(): Promise<string[]>;

  // Operations
  startOperationRun(input: {
    idempotencyKey: string;
    capability: string;
    artifactId?: string | undefined;
    inputPayload?: unknown;
    parameters?: Record<string, unknown>;
    profileRevisionId?: string;
    runOverride?: { providerRevisionId: string; settings: Record<string, unknown> };
    causeId?: string;
  }): Promise<OperationRunView>;
  getOperationRun(operationRunId: string, causeId?: string): Promise<OperationRunView>;
  cancelOperationRun(operationRunId: string, input: {
    idempotencyKey: string;
    reason?: string;
    causeId?: string;
  }): Promise<OperationRunView>;

  // Workflows
  startWorkflowRun(input: {
    idempotencyKey: string;
    workflowDefinitionId: string;
    inputs: Record<string, string>;
    policies?: Record<string, unknown>;
    causeId?: string;
  }): Promise<WorkflowRunView>;
  getWorkflowRun(workflowRunId: string, causeId?: string): Promise<WorkflowRunView>;
  cancelWorkflowRun(workflowRunId: string, input: {
    idempotencyKey: string;
    reason?: string;
    causeId?: string;
  }): Promise<WorkflowRunView>;
  holdWorkflowRun(workflowRunId: string, input: {
    idempotencyKey: string;
    reason?: string;
    causeId?: string;
  }): Promise<WorkflowRunView>;
  resumeWorkflowRun(workflowRunId: string, input: {
    idempotencyKey: string;
    causeId?: string;
  }): Promise<WorkflowRunView>;
  rerunWorkflowStep(workflowRunId: string, stepId: string, input: {
    idempotencyKey: string;
    causeId?: string;
  }): Promise<WorkflowRunView>;

  // Artifacts & Downloads
  getArtifact(artifactId: string, causeId?: string): Promise<ArtifactReadModel>;
  createDownloadGrant(artifactId: string, input: {
    idempotencyKey: string;
    maximumBytes?: number;
    causeId?: string;
  }): Promise<DownloadGrantReceipt>;
  downloadArtifact(downloadGrantId: string, downloadToken: string, causeId?: string): Promise<{ buffer: Buffer; mediaType: string }>;

  // Recommendations & Action Requests
  createSelectionRecommendation(experimentId: string, input: {
    idempotencyKey: string;
    variantId: string;
    artifactId: string;
    targetPurpose: string;
    reason: string;
    trialId?: string;
    caseId?: string;
    metrics?: Record<string, number>;
    confidence?: number;
    notes?: string;
    causeId?: string;
  }): Promise<SelectionRecommendationRecord>;
  getSelectionRecommendation(experimentId: string, recommendationId: string, causeId?: string): Promise<SelectionRecommendationRecord>;
  getSelectionRecommendations(experimentId: string, causeId?: string): Promise<SelectionRecommendationRecord[]>;

  createOwnerActionRequest(input: {
    idempotencyKey: string;
    actionType: string;
    targetResource: string;
    proposedChange: Record<string, unknown>;
    reason: string;
    metadata?: Record<string, unknown>;
    causeId?: string;
  }): Promise<OwnerActionRequestRecord>;
  getOwnerActionRequest(requestId: string, causeId?: string): Promise<OwnerActionRequestRecord>;
  listOwnerActionRequests(filters?: { status?: string }, causeId?: string): Promise<OwnerActionRequestRecord[]>;

  // Test endpoints for verifying forbidden actions fail
  approveDisclosurePlan(input: {
    operationRunId: string;
    nonce: string;
    expectedVersion: number;
    idempotencyKey: string;
    causeId?: string;
  }): Promise<OperationRunView>;
}

export class HttpHermesPlatformClient implements HermesPlatformClient {
  private readonly context = new AsyncLocalStorage<HermesRequestContext>();

  withTaskContext<T>(context: HermesRequestContext, action: () => Promise<T>): Promise<T> {
    return this.context.run(context, action);
  }

  private requestSignal(): AbortSignal {
    const signal = this.context.getStore()?.signal;
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  private causalHeaders(causeId?: string): Record<string, string> {
    const context = this.context.getStore();
    return {
      "x-cause-id": context?.causationId ?? causeId ?? createUuidV7(),
      ...(context ? { "x-cause-chain": JSON.stringify(context.causeChain) } : {}),
    };
  }

  private readonly apiUrl: string;
  private readonly clientCredential: string;
  private readonly requestTimeoutMs: number;
  private sessionToken: string | null = null;
  private sessionExpiresAt: number = 0;

  constructor(options: { apiUrl: string; clientCredential: string; requestTimeoutMs?: number }) {
    this.apiUrl = options.apiUrl.replace(/\/+$/, "");
    this.clientCredential = options.clientCredential;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000;
  }

  async ensureSession(): Promise<string> {
    const now = Date.now();
    if (this.sessionToken && this.sessionExpiresAt > now + 30_000) {
      return this.sessionToken;
    }

    const idempotencyKey = `hermes-session-${createUuidV7()}`;
    const url = `${this.apiUrl}/owner/sessions`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        signal: this.requestSignal(),
        headers: {
          authorization: `ClientCredential ${this.clientCredential}`,
          "idempotency-key": idempotencyKey,
          ...this.causalHeaders(),
        },
      });
    } catch {
      throw new PlatformError("api_unavailable", "Failed to reach Platform API");
    }

    if (!response.ok) {
      const errorJson = await this.readError(response);
      if (response.status === 401 || response.status === 403) {
        throw new PlatformAuthorizationError(
          errorJson.code ?? "authorization_failed",
          errorJson.message ?? "Failed to open Owner session on platform",
          response.status,
        );
      }
      throw new PlatformError(
        errorJson.code ?? "session_failed",
        errorJson.message ?? `Platform session creation failed with HTTP ${response.status}`,
        response.status,
      );
    }

    const body = (await response.json()) as { sessionToken: string; expiresAt: string };
    this.sessionToken = body.sessionToken;
    this.sessionExpiresAt = new Date(body.expiresAt).getTime();
    return this.sessionToken;
  }

  private async readError(response: Response): Promise<{ code: string; message: string }> {
    try {
      const json = (await response.json()) as { error?: { code?: string; message?: string } };
      return {
        code: json.error?.code ?? `http_${response.status}`,
        message: redactSensitive(json.error?.message ?? `HTTP error ${response.status}`),
      };
    } catch {
      return {
        code: `http_${response.status}`,
        message: `HTTP error ${response.status}`,
      };
    }
  }

  private async request<T>(
    endpoint: string,
    options: {
      method?: string | undefined;
      body?: unknown;
      headers?: Record<string, string> | undefined;
      idempotencyKey?: string | undefined;
      causeId?: string | undefined;
      retryOnExpiredSession?: boolean | undefined;
    } = {},
  ): Promise<T> {
    const sessionToken = await this.ensureSession();
    const url = `${this.apiUrl}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${sessionToken}`,
      ...this.causalHeaders(options.causeId),
      ...options.headers,
    };
    if (options.idempotencyKey) {
      headers["idempotency-key"] = options.idempotencyKey;
    }

    let fetchBody: BodyInit | undefined;
    if (options.body !== undefined) {
      if (Buffer.isBuffer(options.body) || options.body instanceof Uint8Array) {
        fetchBody = new Uint8Array(options.body);
      } else {
        headers["content-type"] = "application/json";
        fetchBody = JSON.stringify(options.body);
      }
    }

    const init: RequestInit = {
      method: options.method ?? "GET",
      signal: this.requestSignal(),
      headers,
      ...(fetchBody !== undefined ? { body: fetchBody } : {}),
    };

    let response: Response;
    try {
      response = await fetch(url, init);
    } catch {
      throw new PlatformError("api_unavailable", "Platform API request failed");
    }

    if (!response.ok) {
      if (response.status === 401 && (options.retryOnExpiredSession ?? true)) {
        this.sessionToken = null;
        this.sessionExpiresAt = 0;
        return this.request<T>(endpoint, { ...options, retryOnExpiredSession: false });
      }

      const err = await this.readError(response);
      if (response.status === 401 || response.status === 403) {
        throw new PlatformAuthorizationError(err.code, err.message, response.status);
      }
      throw new PlatformError(err.code, err.message, response.status);
    }

    if (response.status === 204 || response.headers.get("content-length") === "0") {
      return undefined as T;
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      return (await response.json()) as T;
    }
    return (await response.text()) as unknown as T;
  }

  async getStatus(): Promise<{ status: string; services?: Record<string, string>; databaseMigration?: string | null }> {
    return this.request("/platform/status");
  }

  async getCapabilities(): Promise<string[]> {
    const data = await this.request<{ capabilities: string[] }>("/client/capabilities");
    return data.capabilities;
  }

  async startOperationRun(input: {
    idempotencyKey: string;
    capability: string;
    artifactId?: string | undefined;
    inputPayload?: unknown;
    parameters?: Record<string, unknown>;
    profileRevisionId?: string;
    runOverride?: { providerRevisionId: string; settings: Record<string, unknown> };
    causeId?: string;
  }): Promise<OperationRunView> {
    if (!input.artifactId || input.inputPayload !== undefined || (input.parameters && Object.keys(input.parameters).length > 0)) {
      throw new PlatformError("invalid_operation_input", "Use an Artifact with profileRevisionId or runOverride for operation settings.");
    }
    return this.request<OperationRunView>("/operation-runs", {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      causeId: input.causeId,
      body: {
        capability: input.capability,
        ...(input.artifactId ? { artifactId: input.artifactId } : {}),
        ...(input.inputPayload !== undefined ? { inputPayload: input.inputPayload } : {}),
        ...(input.profileRevisionId ? { profileRevisionId: input.profileRevisionId } : {}),
        ...(input.runOverride ? { runOverride: input.runOverride } : {}),
      },
    });
  }

  async getOperationEvents(operationRunId: string, afterSequence: number, causeId?: string) {
    const data = await this.request<{ events: ClientEvent[]; terminal: boolean; resourceVersion: number }>(
      `/operation-runs/${encodeURIComponent(operationRunId)}/events?cursor=${afterSequence}&format=json`, { causeId });
    const events = data.events.filter((event) => event.sequence > afterSequence);
    const readModel = await this.getOperationRun(operationRunId, causeId);
    return { events, cursor: events.at(-1)?.sequence ?? afterSequence, readModel };
  }

  async getOperationRun(operationRunId: string, causeId?: string): Promise<OperationRunView> {
    return this.request<OperationRunView>(`/operation-runs/${operationRunId}`, { causeId });
  }

  async cancelOperationRun(operationRunId: string, input: {
    idempotencyKey: string;
    reason?: string;
    causeId?: string;
  }): Promise<OperationRunView> {
    return this.request<OperationRunView>(`/operation-runs/${operationRunId}/cancellation-requests`, {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      causeId: input.causeId,
      body: input.reason ? { reason: input.reason } : {},
    });
  }

  async startWorkflowRun(input: {
    idempotencyKey: string;
    workflowDefinitionId: string;
    inputs: Record<string, string>;
    policies?: Record<string, unknown>;
    causeId?: string;
  }): Promise<WorkflowRunView> {
    return this.request<WorkflowRunView>("/workflow-runs", {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      causeId: input.causeId,
      body: {
        workflowDefinitionId: input.workflowDefinitionId,
        inputs: input.inputs,
        ...(input.policies ? { policies: input.policies } : {}),
      },
    });
  }

  async getWorkflowRun(workflowRunId: string, causeId?: string): Promise<WorkflowRunView> {
    return this.request<WorkflowRunView>(`/workflow-runs/${workflowRunId}`, { causeId });
  }

  async cancelWorkflowRun(workflowRunId: string, input: {
    idempotencyKey: string;
    reason?: string;
    causeId?: string;
  }): Promise<WorkflowRunView> {
    return this.request<WorkflowRunView>(`/workflow-runs/${workflowRunId}/cancellation-requests`, {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      causeId: input.causeId,
      body: input.reason ? { reason: input.reason } : {},
    });
  }

  async holdWorkflowRun(workflowRunId: string, input: {
    idempotencyKey: string;
    reason?: string;
    causeId?: string;
  }): Promise<WorkflowRunView> {
    return this.request<WorkflowRunView>(`/workflow-runs/${workflowRunId}/hold`, {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      causeId: input.causeId,
      body: input.reason ? { reason: input.reason } : {},
    });
  }

  async resumeWorkflowRun(workflowRunId: string, input: {
    idempotencyKey: string;
    causeId?: string;
  }): Promise<WorkflowRunView> {
    return this.request<WorkflowRunView>(`/workflow-runs/${workflowRunId}/resume`, {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      causeId: input.causeId,
      body: {},
    });
  }

  async rerunWorkflowStep(workflowRunId: string, stepId: string, input: {
    idempotencyKey: string;
    causeId?: string;
  }): Promise<WorkflowRunView> {
    return this.request<WorkflowRunView>(`/workflow-runs/${workflowRunId}/steps/${stepId}/rerun`, {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      causeId: input.causeId,
      body: {},
    });
  }

  async getArtifact(artifactId: string, causeId?: string): Promise<ArtifactReadModel> {
    return this.request<ArtifactReadModel>(`/artifacts/${artifactId}`, { causeId });
  }

  async createDownloadGrant(artifactId: string, input: {
    idempotencyKey: string;
    maximumBytes?: number;
    causeId?: string;
  }): Promise<DownloadGrantReceipt> {
    return this.request<DownloadGrantReceipt>(`/artifacts/${artifactId}/download-grants`, {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      causeId: input.causeId,
      body: {
        representation: "original",
        maximumBytes: input.maximumBytes ?? 50 * 1024 * 1024,
      },
    });
  }

  async downloadArtifact(downloadGrantId: string, downloadToken: string, causeId?: string): Promise<{ buffer: Buffer; mediaType: string }> {
    const sessionToken = await this.ensureSession();
    const url = `${this.apiUrl}/downloads/${downloadGrantId}`;
    let response: Response;
    try {
      response = await fetch(url, {
        signal: this.requestSignal(),
        headers: {
          authorization: `Bearer ${sessionToken}`,
          "x-download-token": downloadToken,
          ...this.causalHeaders(causeId),
        },
      });
    } catch {
      throw new PlatformError("api_unavailable", "Download request failed");
    }

    if (!response.ok) {
      const err = await this.readError(response);
      if ((response.status === 401 || response.status === 403) && err.code !== "invalid_download_grant") {
        throw new PlatformAuthorizationError(err.code, err.message, response.status);
      }
      throw new PlatformError(err.code, err.message, response.status);
    }

    const mediaType = response.headers.get("content-type") ?? "application/octet-stream";
    const arrayBuffer = await response.arrayBuffer();
    return { buffer: Buffer.from(arrayBuffer), mediaType };
  }

  async createSelectionRecommendation(experimentId: string, input: {
    idempotencyKey: string;
    variantId: string;
    artifactId: string;
    targetPurpose: string;
    reason: string;
    trialId?: string;
    caseId?: string;
    metrics?: Record<string, number>;
    confidence?: number;
    notes?: string;
    causeId?: string;
  }): Promise<SelectionRecommendationRecord> {
    return this.request<SelectionRecommendationRecord>(`/experiments/${experimentId}/recommendations`, {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      causeId: input.causeId,
      body: {
        variantId: input.variantId,
        artifactId: input.artifactId,
        targetPurpose: input.targetPurpose,
        reason: input.reason,
        ...(input.trialId ? { trialId: input.trialId } : {}),
        ...(input.caseId !== undefined ? { caseId: input.caseId } : {}),
        ...(input.metrics ? { metrics: input.metrics } : {}),
        ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
        ...(input.notes ? { notes: input.notes } : {}),
      },
    });
  }

  async getSelectionRecommendation(experimentId: string, recommendationId: string, causeId?: string): Promise<SelectionRecommendationRecord> {
    return this.request<SelectionRecommendationRecord>(`/experiments/${experimentId}/recommendations/${recommendationId}`, {
      causeId,
    });
  }

  async getSelectionRecommendations(experimentId: string, causeId?: string): Promise<SelectionRecommendationRecord[]> {
    return collectListPages<SelectionRecommendationRecord>(`/experiments/${encodeURIComponent(experimentId)}/recommendations`, "recommendations",
      path => this.request<Record<string, unknown>>(path, { causeId }));
  }

  async createOwnerActionRequest(input: {
    idempotencyKey: string;
    actionType: string;
    targetResource: string;
    proposedChange: Record<string, unknown>;
    reason: string;
    metadata?: Record<string, unknown>;
    causeId?: string;
  }): Promise<OwnerActionRequestRecord> {
    return this.request<OwnerActionRequestRecord>("/owner-action-requests", {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      causeId: input.causeId,
      body: {
        actionType: input.actionType,
        targetResource: input.targetResource,
        proposedChange: input.proposedChange,
        reason: input.reason,
        ...(input.metadata ? { metadata: input.metadata } : {}),
      },
    });
  }

  async getOwnerActionRequest(requestId: string, causeId?: string): Promise<OwnerActionRequestRecord> {
    return this.request<OwnerActionRequestRecord>(`/owner-action-requests/${requestId}`, { causeId });
  }

  async listOwnerActionRequests(filters?: { status?: string }, causeId?: string): Promise<OwnerActionRequestRecord[]> {
    const query = filters?.status ? `?status=${encodeURIComponent(filters.status)}` : "";
    return collectListPages<OwnerActionRequestRecord>(`/owner-action-requests${query}`, "requests",
      path => this.request<Record<string, unknown>>(path, { causeId }));
  }

  async approveDisclosurePlan(input: {
    operationRunId: string;
    nonce: string;
    expectedVersion: number;
    idempotencyKey: string;
    causeId?: string;
  }): Promise<OperationRunView> {
    return this.request<OperationRunView>(`/operation-runs/${input.operationRunId}/disclosure-approval`, {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      causeId: input.causeId,
      body: {
        confirmed: true,
        nonce: input.nonce,
        expectedVersion: input.expectedVersion,
      },
    });
  }
}
