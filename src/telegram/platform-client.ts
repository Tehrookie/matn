import type { ArtifactReadModel } from "../artifacts/service.js";
import type { OperationRunView } from "../execution/service.js";
import { createUuidV7 } from "../shared/identity.js";
import type { WorkflowDefinitionPayload } from "../workflows/workflow.js";
import type { WorkflowRunView } from "../workflows/service.js";

export class PlatformError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode?: number,
  ) {
    super(message);
    this.name = "PlatformError";
  }
}

export class PlatformAuthorizationError extends PlatformError {
  constructor(code: string, message: string, statusCode?: number) {
    super(code, message, statusCode);
    this.name = "PlatformAuthorizationError";
  }
}

export interface IngestionSessionView {
  id: string;
  sourceType?: string | undefined;
  status: string;
  artifactId?: string | undefined;
  artifact?: { id: string } | undefined;
  rejectionCode?: string | undefined;
  statusReason?: {
    code: string;
    message: string;
  } | undefined;
}

export interface DownloadGrantReceipt {
  id: string;
  token: string;
  artifactId: string;
  expiresAt: string;
  maximumBytes: number;
}

export type PdfExtractionMode = "digital" | "ocr";

export interface PlatformClient {
  getArtifact(artifactId: string): Promise<ArtifactReadModel>;
  ensureSession(): Promise<string>;
  getStatus(): Promise<{ status: string; services?: Record<string, string> | undefined; databaseMigration?: string | null | undefined }>;
  getCapabilities(): Promise<string[]>;
  createIngestionSession(input: {
    idempotencyKey: string;
    mediaType: string;
    byteSize: number;
    sha256: string;
    filename?: string | undefined;
  }): Promise<IngestionSessionView>;
  uploadPayload(sessionId: string, payload: Buffer, idempotencyKey: string, mediaType?: string | undefined): Promise<void>;
  finalizeIngestion(sessionId: string, idempotencyKey: string): Promise<void>;
  getIngestionRequest(sessionId: string): Promise<IngestionSessionView>;
  waitForIngestion(sessionId: string, timeoutMilliseconds?: number | undefined): Promise<string>;
  ensureDefaultPdfWorkflow(mode?: PdfExtractionMode): Promise<string>;
  startWorkflowRun(input: {
    idempotencyKey: string;
    workflowDefinitionId: string;
    inputs: Record<string, string>;
    policies?: Record<string, unknown> | undefined;
  }): Promise<WorkflowRunView>;
  getWorkflowRun(workflowRunId: string): Promise<WorkflowRunView>;
  cancelWorkflowRun(workflowRunId: string, idempotencyKey: string, reason?: string | undefined): Promise<WorkflowRunView>;
  holdWorkflowRun(workflowRunId: string, idempotencyKey: string, reason?: string | undefined): Promise<WorkflowRunView>;
  resumeWorkflowRun(workflowRunId: string, idempotencyKey: string): Promise<WorkflowRunView>;
  rerunWorkflowStep(workflowRunId: string, stepId: string, idempotencyKey: string): Promise<WorkflowRunView>;
  getOperationRun(operationRunId: string): Promise<OperationRunView>;
  approveDisclosurePlan(input: {
    operationRunId: string;
    nonce: string;
    expectedVersion: number;
    idempotencyKey: string;
  }): Promise<OperationRunView>;
  cancelOperationRun(
    operationRunId: string,
    idempotencyKey: string,
    reason?: string | undefined,
    disclosureDecision?: { nonce: string; expectedVersion: number } | undefined,
  ): Promise<OperationRunView>;
  createDownloadGrant(artifactId: string, idempotencyKey: string, maximumBytes?: number | undefined): Promise<DownloadGrantReceipt>;
  downloadArtifact(downloadGrantId: string, downloadToken: string): Promise<{ buffer: Buffer; mediaType: string }>;
}

export const DEFAULT_PDF_WORKFLOW_DEFINITION_ID = "018f0000-0000-7000-8000-000000000063";

export const OCR_PDF_WORKFLOW_DEFINITION_ID = "019a0000-0000-7000-8000-000000000163";

export const OCR_LAYOUT_PROVIDER_REVISION_ID = "019c0000-0000-7000-8000-000000000521";

const PDF_WORKFLOWS = {
  digital: { id: DEFAULT_PDF_WORKFLOW_DEFINITION_ID, capability: "ExtractDigitalPdf", displayName: "PDF to Markdown Pipeline" },
  ocr: { id: OCR_PDF_WORKFLOW_DEFINITION_ID, capability: "OcrScannedPdf", displayName: "Scanned PDF to Markdown Pipeline" },
} as const;

function pdfWorkflowDefinition(mode: PdfExtractionMode): WorkflowDefinitionPayload {
  return {
    name: `${mode}-pdf-to-markdown-pipeline`,
    description: `PDF to Markdown using ${PDF_WORKFLOWS[mode].capability}`,
    inputs: {
      inputPdf: { mediaType: "application/pdf" },
    },
    steps: [
      {
        id: "step-extract",
        capability: PDF_WORKFLOWS[mode].capability,
        ...(mode === "ocr" ? { runOverride: { providerRevisionId: OCR_LAYOUT_PROVIDER_REVISION_ID, settings: {} } } : {}),
        inputs: {
          inputArtifact: { from: "workflow_input", name: "inputPdf" },
        },
      },
      {
        id: "step-derive",
        checkpoint: true,
        capability: "DeriveMarkdown",
        inputs: {
          inputArtifact: { from: "step_output", stepId: "step-extract", outputName: "documentIr" },
        },
        dependsOn: ["step-extract"],
      },
    ],
    outputs: {
      documentIr: {
        fromStepId: "step-extract",
        fromOutputName: "documentIr",
        mediaType: "application/vnd.ppp.document-ir+json",
      },
      markdown: {
        fromStepId: "step-derive",
        fromOutputName: "markdown",
        mediaType: "text/markdown; charset=utf-8",
      },
    },
  };
}

export class HttpPlatformClient implements PlatformClient {
  private readonly apiUrl: string;
  private readonly clientCredential: string;
  private sessionToken: string | null = null;
  private sessionExpiresAt: number = 0;

  constructor(options: { apiUrl: string; clientCredential: string }) {
    this.apiUrl = options.apiUrl.replace(/\/+$/, "");
    this.clientCredential = options.clientCredential;
  }

  async ensureSession(): Promise<string> {
    const now = Date.now();
    if (this.sessionToken && this.sessionExpiresAt > now + 30_000) {
      return this.sessionToken;
    }

    const idempotencyKey = `telegram-session-${createUuidV7()}`;
    const url = `${this.apiUrl}/owner/sessions`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        signal: AbortSignal.timeout(30_000),
        headers: {
          authorization: `ClientCredential ${this.clientCredential}`,
          "idempotency-key": idempotencyKey,
          "x-cause-id": createUuidV7(),
        },
      });
    } catch (error) {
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
        message: json.error?.message ?? `HTTP error ${response.status}`,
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
      retryOnExpiredSession?: boolean | undefined;
    } = {},
  ): Promise<T> {
    const sessionToken = await this.ensureSession();
    const url = `${this.apiUrl}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${sessionToken}`,
      "x-cause-id": createUuidV7(),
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
      signal: AbortSignal.timeout(30_000),
      headers,
      ...(fetchBody !== undefined ? { body: fetchBody } : {}),
    };

    let response: Response;
    try {
      response = await fetch(url, init);
    } catch (error) {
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

    const arrayBuf = await response.arrayBuffer();
    return Buffer.from(arrayBuf) as T;
  }

  async getStatus(): Promise<{ status: string; services?: Record<string, string> | undefined; databaseMigration?: string | null | undefined }> {
    return this.request<{ status: string; services?: Record<string, string> | undefined; databaseMigration?: string | null | undefined }>(
      "/platform/status",
    );
  }

  async getArtifact(artifactId: string): Promise<ArtifactReadModel> {
    return this.request<ArtifactReadModel>(`/artifacts/${artifactId}`);
  }

  async getCapabilities(): Promise<string[]> {
    const res = await this.request<{ capabilities: string[] }>("/client/capabilities");
    return res.capabilities ?? [];
  }

  async createIngestionSession(input: {
    idempotencyKey: string;
    mediaType: string;
    byteSize: number;
    sha256: string;
    filename?: string | undefined;
  }): Promise<IngestionSessionView> {
    const res = await this.request<IngestionSessionView>(
      "/ingestion-sessions",
      {
        method: "POST",
        idempotencyKey: input.idempotencyKey,
        body: {
          originalName: input.filename || "document.pdf",
          declaredMediaType: input.mediaType,
          expectedSizeBytes: input.byteSize,
          expectedSha256: input.sha256.toLowerCase(),
        },
      },
    );
    return res;
  }

  async uploadPayload(
    sessionId: string,
    payload: Buffer,
    idempotencyKey: string,
    mediaType = "application/pdf",
  ): Promise<void> {
    await this.request<void>(`/ingestion-requests/${sessionId}/content`, {
      method: "PUT",
      idempotencyKey,
      headers: {
        "content-type": mediaType,
        "content-length": String(payload.length),
      },
      body: payload,
    });
  }

  async finalizeIngestion(sessionId: string, idempotencyKey: string): Promise<void> {
    await this.request<unknown>(`/ingestion-requests/${sessionId}/finalize`, {
      method: "POST",
      idempotencyKey,
    });
  }

  async getIngestionRequest(sessionId: string): Promise<IngestionSessionView> {
    return this.request<IngestionSessionView>(
      `/ingestion-requests/${sessionId}`,
    );
  }

  async waitForIngestion(sessionId: string, timeoutMilliseconds = 60_000): Promise<string> {
    const start = Date.now();
    while (Date.now() - start < timeoutMilliseconds) {
      const session = await this.getIngestionRequest(sessionId);
      const artifactId = session.artifact?.id ?? session.artifactId;
      if (artifactId && (session.status === "Accepted" || session.status === "Uploaded" || !session.status)) {
        return artifactId;
      }
      if (session.status === "Rejected") {
        throw new PlatformError(
          session.statusReason?.code ?? session.rejectionCode ?? "ingestion_rejected",
          session.statusReason?.message ?? "Uploaded payload was rejected by platform gateway",
        );
      }
      if (session.status === "Quarantined") {
        throw new PlatformError(
          session.statusReason?.code ?? "ingestion_quarantined",
          session.statusReason?.message ?? "Uploaded payload was placed in quarantine",
        );
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new PlatformError("ingestion_timeout", "Ingestion processing timed out");
  }

  async ensureDefaultPdfWorkflow(mode: PdfExtractionMode = "digital"): Promise<string> {
    const workflow = PDF_WORKFLOWS[mode];
    try {
      await this.request(`/workflow-definitions/${workflow.id}`);
      return workflow.id;
    } catch (error) {
      if (error instanceof PlatformError && error.code === "workflow_definition_not_found") {
        await this.request("/workflow-definitions", {
          method: "POST",
          idempotencyKey: `publish-default-pdf-wf-${workflow.id}${mode === "ocr" ? "-surya521-v2" : ""}`,
          body: {
            definitionId: workflow.id,
            displayName: workflow.displayName,
            description: `PDF to Markdown using ${workflow.capability}`,
            definition: pdfWorkflowDefinition(mode),
          },
        });
        return workflow.id;
      }
      throw error;
    }
  }

  async startWorkflowRun(input: {
    idempotencyKey: string;
    workflowDefinitionId: string;
    inputs: Record<string, string>;
    policies?: Record<string, unknown> | undefined;
  }): Promise<WorkflowRunView> {
    return this.request<WorkflowRunView>("/workflow-runs", {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      body: {
        workflowDefinitionId: input.workflowDefinitionId,
        inputs: input.inputs,
        policies: input.policies ?? { priority: "Interactive" },
      },
    });
  }

  async getWorkflowRun(workflowRunId: string): Promise<WorkflowRunView> {
    return this.request<WorkflowRunView>(`/workflow-runs/${workflowRunId}`);
  }

  async cancelWorkflowRun(
    workflowRunId: string,
    idempotencyKey: string,
    reason?: string | undefined,
  ): Promise<WorkflowRunView> {
    return this.request<WorkflowRunView>(`/workflow-runs/${workflowRunId}/cancel`, {
      method: "POST",
      idempotencyKey,
      body: reason ? { reason } : {},
    });
  }

  async holdWorkflowRun(
    workflowRunId: string,
    idempotencyKey: string,
    reason?: string | undefined,
  ): Promise<WorkflowRunView> {
    return this.request<WorkflowRunView>(`/workflow-runs/${workflowRunId}/hold`, {
      method: "POST",
      idempotencyKey,
      body: reason ? { reason } : {},
    });
  }

  async resumeWorkflowRun(
    workflowRunId: string,
    idempotencyKey: string,
  ): Promise<WorkflowRunView> {
    return this.request<WorkflowRunView>(`/workflow-runs/${workflowRunId}/resume`, {
      method: "POST",
      idempotencyKey,
      body: {},
    });
  }

  async rerunWorkflowStep(
    workflowRunId: string,
    stepId: string,
    idempotencyKey: string,
  ): Promise<WorkflowRunView> {
    return this.request<WorkflowRunView>(
      `/workflow-runs/${workflowRunId}/steps/${stepId}/rerun`,
      {
        method: "POST",
        idempotencyKey,
        body: {},
      },
    );
  }

  async getOperationRun(operationRunId: string): Promise<OperationRunView> {
    return this.request<OperationRunView>(`/operation-runs/${operationRunId}`);
  }

  async approveDisclosurePlan(input: {
    operationRunId: string;
    nonce: string;
    expectedVersion: number;
    idempotencyKey: string;
  }): Promise<OperationRunView> {
    return this.request<OperationRunView>(`/operation-runs/${input.operationRunId}/disclosure-approval`, {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      body: {
        confirmed: true,
        nonce: input.nonce,
        expectedVersion: input.expectedVersion,
      },
    });
  }

  async cancelOperationRun(
    operationRunId: string,
    idempotencyKey: string,
    reason?: string | undefined,
    disclosureDecision?: { nonce: string; expectedVersion: number } | undefined,
  ): Promise<OperationRunView> {
    return this.request<OperationRunView>(`/operation-runs/${operationRunId}/cancellation-requests`, {
      method: "POST",
      idempotencyKey,
      body: { reason: reason ?? "Owner rejected external disclosure plan via Telegram", disclosureDecision },
    });
  }

  async createDownloadGrant(
    artifactId: string,
    idempotencyKey: string,
    maximumBytes = 50 * 1024 * 1024,
  ): Promise<DownloadGrantReceipt> {
    return this.request<DownloadGrantReceipt>(`/artifacts/${artifactId}/download-grants`, {
      method: "POST",
      idempotencyKey,
      body: {
        representation: "original",
        maximumBytes,
      },
    });
  }

  async downloadArtifact(
    downloadGrantId: string,
    downloadToken: string,
  ): Promise<{ buffer: Buffer; mediaType: string }> {
    const sessionToken = await this.ensureSession();
    const url = `${this.apiUrl}/downloads/${downloadGrantId}`;
    let response: Response;
    try {
      response = await fetch(url, {
        signal: AbortSignal.timeout(30_000),
        headers: {
          authorization: `Bearer ${sessionToken}`,
          "x-download-token": downloadToken,
          "x-cause-id": createUuidV7(),
        },
      });
    } catch (error) {
      throw new PlatformError("api_unavailable", "Download request failed");
    }

    if (!response.ok) {
      const err = await this.readError(response);
      if ((response.status === 401 || response.status === 403) && err.code !== "invalid_download_grant") throw new PlatformAuthorizationError(err.code, err.message, response.status);
      throw new PlatformError(err.code, err.message, response.status);
    }

    const mediaType = response.headers.get("content-type") ?? "application/octet-stream";
    const arrayBuffer = await response.arrayBuffer();
    return { buffer: Buffer.from(arrayBuffer), mediaType };
  }
}
