import assert from "node:assert/strict";
import test from "node:test";
import { parseTelegramOwnerUserId } from "../src/telegram/config.js";
import { TelegramAdapter } from "../src/telegram/adapter.js";
import { InMemoryTelegramStateStore, type WorkflowTracking } from "../src/telegram/state-store.js";
import { decodeDisclosureCallback } from "../src/telegram/disclosure.js";
import {
  HttpPlatformClient,
  DEFAULT_PDF_WORKFLOW_DEFINITION_ID,
  OCR_PDF_WORKFLOW_DEFINITION_ID,
  OCR_LAYOUT_PROVIDER_REVISION_ID,
  PlatformAuthorizationError,
  PlatformError,
  type DownloadGrantReceipt,
  type IngestionSessionView,
  type PlatformClient,
} from "../src/telegram/platform-client.js";
import { HttpTelegramApiClient, TelegramApiError, type TelegramApiClient } from "../src/telegram/api-client.js";
import { createServer } from "node:http";
import { once } from "node:events";
import type {
  TelegramCallbackQuery,
  TelegramFileResult,
  TelegramInlineKeyboardMarkup,
  TelegramMessage,
  TelegramUpdate,
} from "../src/telegram/types.js";
import { validateWorkflowDefinition, type WorkflowDefinitionPayload } from "../src/workflows/workflow.js";
import type { WorkflowRunView } from "../src/workflows/service.js";
import type { OperationRunView } from "../src/execution/service.js";

class MockTelegramApiClient implements TelegramApiClient {
  public updates: TelegramUpdate[] = [];
  public sentMessages: { chatId: number; text: string; replyMarkup?: TelegramInlineKeyboardMarkup | undefined }[] = [];
  public editedMessages: { chatId: number; messageId: number; text: string; replyMarkup?: TelegramInlineKeyboardMarkup | undefined }[] = [];
  public sentDocuments: { chatId: number; document: Buffer; fileName: string; caption?: string | undefined }[] = [];
  public answeredCallbacks: { callbackQueryId: string; text?: string | undefined }[] = [];
  public files = new Map<string, { info: TelegramFileResult; buffer: Buffer }>();

  private nextMessageId = 100;

  async getUpdates(): Promise<TelegramUpdate[]> {
    const list = [...this.updates];
    this.updates = [];
    return list;
  }

  async getFile(fileId: string): Promise<TelegramFileResult> {
    const file = this.files.get(fileId);
    if (!file) throw new Error("file_not_found");
    return file.info;
  }

  async downloadFile(filePath: string): Promise<Buffer> {
    for (const file of this.files.values()) {
      if (file.info.file_path === filePath) {
        return file.buffer;
      }
    }
    throw new Error("file_not_found");
  }

  async sendMessage(options: {
    chatId: number;
    text: string;
    replyMarkup?: TelegramInlineKeyboardMarkup;
  }): Promise<TelegramMessage> {
    this.sentMessages.push(options);
    return {
      message_id: ++this.nextMessageId,
      chat: { id: options.chatId, type: "private" },
      date: Math.floor(Date.now() / 1000),
      text: options.text,
      ...(options.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
    };
  }

  async editMessageText(options: {
    chatId: number;
    messageId: number;
    text: string;
    replyMarkup?: TelegramInlineKeyboardMarkup | undefined;
  }): Promise<TelegramMessage | boolean> {
    this.editedMessages.push(options);
    return true;
  }

  async sendDocument(options: {
    chatId: number;
    document: Buffer;
    fileName: string;
    caption?: string | undefined;
  }): Promise<TelegramMessage> {
    this.sentDocuments.push(options);
    return {
      message_id: ++this.nextMessageId,
      chat: { id: options.chatId, type: "private" },
      date: Math.floor(Date.now() / 1000),
      ...(options.caption ? { caption: options.caption } : {}),
    };
  }

  async answerCallbackQuery(options: {
    callbackQueryId: string;
    text?: string;
  }): Promise<boolean> {
    this.answeredCallbacks.push(options);
    return true;
  }
}

class MockPlatformClient implements PlatformClient {
  public grantRevoked = false;
  public runs = new Map<string, WorkflowRunView>();
  public opRuns = new Map<string, OperationRunView>();
  public sessions = new Map<string, IngestionSessionView>();
  public payloads = new Map<string, Buffer>();
  public artifacts = new Map<string, { buffer: Buffer; mediaType: string }>();
  public downloadGrants = new Map<string, DownloadGrantReceipt>();
  public calls: { action: string; key?: string; id?: string; reason?: string | undefined }[] = [];

  async getArtifact(artifactId: string) {
    const artifact = this.artifacts.get(artifactId);
    return { schemaVersion: "artifact-v1" as const, id: artifactId, resourceVersion: 1, allowedActions: [], disposition: "Available" as const, contentDescriptor: { id: "cd", mediaType: artifact?.mediaType ?? "text/markdown", sizeBytes: artifact?.buffer.length ?? 18, sha256: "hash" }, provenance: { ingestionRequestId: "ingestion" } };
  }

  async ensureSession(): Promise<string> {
    if (this.grantRevoked) {
      throw new PlatformAuthorizationError("action_not_authorized", "Authorization grant revoked", 403);
    }
    return "mock-session-token";
  }

  async getStatus(): Promise<{ status: string; services?: Record<string, string>; databaseMigration?: string | null }> {
    await this.ensureSession();
    return {
      status: "ready",
      services: { api: "available", database: "available", cache: "available" },
      databaseMigration: "0038_encrypted_pdf_failure_code",
    };
  }

  async getCapabilities(): Promise<string[]> {
    await this.ensureSession();
    return ["StartWorkflowRun", "GetWorkflowRun", "CancelWorkflowRun", "HoldWorkflowRun", "ResumeWorkflowRun"];
  }

  async createIngestionSession(input: {
    idempotencyKey: string;
    mediaType: string;
    byteSize: number;
    sha256: string;
    filename?: string;
  }): Promise<IngestionSessionView> {
    await this.ensureSession();
    this.calls.push({ action: "createIngestionSession", key: input.idempotencyKey });
    const id = `session-${input.idempotencyKey}`;
    const session: IngestionSessionView = {
      id,
      sourceType: "Upload",
      status: "AwaitingUpload",
    };
    if (this.sessions.has(id)) return this.sessions.get(id)!;
    this.sessions.set(id, session);
    return session;
  }

  async uploadPayload(sessionId: string, payload: Buffer, idempotencyKey?: string, _mediaType?: string): Promise<void> {
    await this.ensureSession();
    if (idempotencyKey) {
      this.calls.push({ action: "uploadPayload", key: idempotencyKey, id: sessionId });
    }
    this.payloads.set(sessionId, payload);
    this.sessions.get(sessionId)!.status = "Uploaded";
  }

  async finalizeIngestion(sessionId: string, idempotencyKey: string): Promise<void> {
    await this.ensureSession();
    this.calls.push({ action: "finalizeIngestion", key: idempotencyKey, id: sessionId });
    const session = this.sessions.get(sessionId);
    if (session) {
      session.status = "Accepted";
      session.artifactId = `artifact-${sessionId}`;
      this.artifacts.set(session.artifactId, {
        buffer: this.payloads.get(sessionId) ?? Buffer.from("default"),
        mediaType: "application/pdf",
      });
    }
  }

  async getIngestionRequest(sessionId: string): Promise<IngestionSessionView> {
    await this.ensureSession();
    const session = this.sessions.get(sessionId);
    if (!session) throw new PlatformError("session_not_found", "Not found", 404);
    return session;
  }

  async waitForIngestion(sessionId: string): Promise<string> {
    const session = await this.getIngestionRequest(sessionId);
    return session.artifactId!;
  }

  async ensureDefaultPdfWorkflow(mode: "digital" | "ocr" = "digital"): Promise<string> {
    await this.ensureSession();
    this.calls.push({ action: "ensureDefaultPdfWorkflow", key: mode });
    return "018f0000-0000-7000-8000-000000000001";
  }

  async startWorkflowRun(input: {
    idempotencyKey: string;
    workflowDefinitionId: string;
    inputs: Record<string, string>;
  }): Promise<WorkflowRunView> {
    await this.ensureSession();
    this.calls.push({ action: "startWorkflowRun", key: input.idempotencyKey });
    const id = `run-${input.idempotencyKey}`;
    const run: WorkflowRunView = {
      schemaVersion: "workflow-run-v1",
      id,
      workflowDefinitionId: input.workflowDefinitionId,
      workflowDefinitionRevision: 1,
      workflowDefinitionRevisionId: "018f0000-0000-7000-8000-000000000002",
      status: "Running",
      currentStepId: "step-extract",
      inputs: input.inputs,
      originContext: { correlationId: "c1", causationId: "c2", clientIdentityId: "tg-1" },
      policies: {},
      stepInstances: [
        {
          stepId: "step-extract",
          stepIndex: 0,
          status: "Running",
          generation: 1,
          boundInputs: { inputArtifact: input.inputs.inputPdf ?? "a1" },
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.runs.set(id, run);
    return run;
  }

  async getWorkflowRun(workflowRunId: string): Promise<WorkflowRunView> {
    await this.ensureSession();
    const run = this.runs.get(workflowRunId);
    if (!run) throw new PlatformError("workflow_run_not_found", "Not found", 404);
    return run;
  }

  async cancelWorkflowRun(workflowRunId: string, idempotencyKey: string): Promise<WorkflowRunView> {
    await this.ensureSession();
    this.calls.push({ action: "cancelWorkflowRun", key: idempotencyKey, id: workflowRunId });
    const run = await this.getWorkflowRun(workflowRunId);
    run.status = "Cancelled";
    return run;
  }

  async holdWorkflowRun(workflowRunId: string, idempotencyKey: string): Promise<WorkflowRunView> {
    await this.ensureSession();
    this.calls.push({ action: "holdWorkflowRun", key: idempotencyKey, id: workflowRunId });
    const run = await this.getWorkflowRun(workflowRunId);
    run.status = "Held";
    return run;
  }

  async resumeWorkflowRun(workflowRunId: string, idempotencyKey: string): Promise<WorkflowRunView> {
    await this.ensureSession();
    this.calls.push({ action: "resumeWorkflowRun", key: idempotencyKey, id: workflowRunId });
    const run = await this.getWorkflowRun(workflowRunId);
    run.status = "Running";
    return run;
  }

  async rerunWorkflowStep(workflowRunId: string, stepId: string, idempotencyKey: string): Promise<WorkflowRunView> {
    await this.ensureSession();
    this.calls.push({ action: "rerunWorkflowStep", key: idempotencyKey, id: `${workflowRunId}:${stepId}` });
    const run = await this.getWorkflowRun(workflowRunId);
    run.status = "Running";
    return run;
  }

  async createDownloadGrant(artifactId: string, idempotencyKey: string, maximumBytes = 50 * 1024 * 1024): Promise<DownloadGrantReceipt> {
    await this.ensureSession();
    this.calls.push({ action: "createDownloadGrant", key: idempotencyKey, id: artifactId });
    const grant: DownloadGrantReceipt = {
      id: `grant-${artifactId}`,
      token: `token-${artifactId}`,
      artifactId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      maximumBytes,
    };
    this.downloadGrants.set(grant.id, grant);
    return grant;
  }

  async downloadArtifact(downloadGrantId: string, downloadToken: string): Promise<{ buffer: Buffer; mediaType: string }> {
    await this.ensureSession();
    const grant = this.downloadGrants.get(downloadGrantId);
    if (!grant || grant.token !== downloadToken) {
      throw new PlatformError("invalid_download_grant", "Invalid download token", 401);
    }
    this.downloadGrants.delete(downloadGrantId);
    const artifact = this.artifacts.get(grant.artifactId);
    if (artifact && artifact.buffer.length > grant.maximumBytes) throw new PlatformError("invalid_download_grant", "Byte limit exceeded");
    return artifact ?? { buffer: Buffer.from("# Markdown Result\n"), mediaType: "text/markdown; charset=utf-8" };
  }

  async getOperationRun(operationRunId: string): Promise<OperationRunView> {
    await this.ensureSession();
    const run = this.opRuns.get(operationRunId);
    if (!run) throw new PlatformError("operation_run_not_found", "Operation run not found", 404);
    return run;
  }

  async approveDisclosurePlan(input: {
    operationRunId: string;
    nonce: string;
    expectedVersion: number;
    idempotencyKey: string;
  }): Promise<OperationRunView> {
    await this.ensureSession();
    this.calls.push({ action: "approveDisclosurePlan", key: input.idempotencyKey, id: input.operationRunId });
    const run = await this.getOperationRun(input.operationRunId);
    if (
      run.status !== "AwaitingApproval" ||
      run.disclosurePlan?.nonce !== input.nonce ||
      run.resourceVersion !== input.expectedVersion
    ) {
      throw new PlatformError("disclosure_approval_conflict", "Version or plan conflict", 409);
    }
    run.status = "Queued";
    run.resourceVersion += 1;
    return run;
  }

  async cancelOperationRun(
    operationRunId: string,
    idempotencyKey: string,
    reason?: string | undefined,
    disclosureDecision?: { nonce: string; expectedVersion: number } | undefined,
  ): Promise<OperationRunView> {
    await this.ensureSession();
    this.calls.push({ action: "cancelOperationRun", key: idempotencyKey, id: operationRunId, reason });
    const run = await this.getOperationRun(operationRunId);
    if (disclosureDecision && (run.status !== "AwaitingApproval" || run.disclosurePlan?.nonce !== disclosureDecision.nonce || run.resourceVersion !== disclosureDecision.expectedVersion)) throw new PlatformError("disclosure_approval_conflict", "Version or plan conflict", 409);
    run.status = "Cancelled";
    return run;
  }
}

test("parseTelegramOwnerUserId validates static numeric user ID and rejects non-numeric or username forms", () => {
  assert.equal(parseTelegramOwnerUserId("123456789"), 123456789);
  assert.equal(parseTelegramOwnerUserId("  9876543210  "), 9876543210);

  // Must reject usernames, phone numbers, negative numbers, floats, empty strings
  assert.equal(parseTelegramOwnerUserId("@my_username"), null);
  assert.equal(parseTelegramOwnerUserId("+1234567890"), null);
  assert.equal(parseTelegramOwnerUserId("-12345"), null);
  assert.equal(parseTelegramOwnerUserId("0"), null);
  assert.equal(parseTelegramOwnerUserId("123.456"), null);
  assert.equal(parseTelegramOwnerUserId(""), null);
  assert.equal(parseTelegramOwnerUserId(undefined), null);
  assert.equal(parseTelegramOwnerUserId("bot123456"), null);
});

test("TelegramAdapter allows only authorized owner in private chat and rejects other senders and groups", async () => {
  const telegramApi = new MockTelegramApiClient();
  const platform = new MockPlatformClient();
  const stateStore = new InMemoryTelegramStateStore();

  const adapter = new TelegramAdapter({
    config: {
      ownerUserId: 123456789,
      clientCredential: "cred",
      clientInstanceId: "tg-1",
      telegramApiBaseUrl: "https://api.telegram.org",
      apiInternalUrl: "http://127.0.0.1:3000",
      pollTimeoutSeconds: 1,
    },
    telegramApi,
    platform,
    stateStore,
  });

  // 1. Unauthorized sender in private chat -> rejected with denial message
  await adapter.processUpdate({
    update_id: 1,
    message: {
      message_id: 10,
      from: { id: 999999999, is_bot: false, first_name: "Intruder" },
      chat: { id: 999999999, type: "private" },
      date: 1000,
      text: "/status",
    },
  });

  assert.equal(telegramApi.sentMessages.length, 1);
  assert.match(telegramApi.sentMessages[0]!.text, /Access denied/);
  assert.equal(platform.calls.length, 0);

  // 2. Group or supergroup or channel message -> rejected silently, no platform access
  await adapter.processUpdate({
    update_id: 2,
    message: {
      message_id: 11,
      from: { id: 123456789, is_bot: false, first_name: "Owner" },
      chat: { id: -100123456, type: "group" },
      date: 1001,
      text: "/status",
    },
  });

  assert.equal(telegramApi.sentMessages.length, 1); // No new message
  assert.equal(platform.calls.length, 0);

  // 3. Authorized owner in private chat -> processes successfully
  await adapter.processUpdate({
    update_id: 3,
    message: {
      message_id: 12,
      from: { id: 123456789, is_bot: false, first_name: "Owner" },
      chat: { id: 123456789, type: "private" },
      date: 1002,
      text: "/status",
    },
  });

  assert.equal(telegramApi.sentMessages.length, 2);
  assert.match(telegramApi.sentMessages[1]!.text, /Platform Status/);

  // 4. Missing or invalid owner ID fails closed for all senders
  const unconfiguredAdapter = new TelegramAdapter({
    config: {
      ownerUserId: null,
      clientCredential: "cred",
      clientInstanceId: "tg-1",
      telegramApiBaseUrl: "https://api.telegram.org",
      apiInternalUrl: "http://127.0.0.1:3000",
      pollTimeoutSeconds: 1,
    },
    telegramApi,
    platform,
    stateStore,
  });

  await unconfiguredAdapter.processUpdate({
    update_id: 4,
    message: {
      message_id: 13,
      from: { id: 123456789, is_bot: false, first_name: "Owner" },
      chat: { id: 123456789, type: "private" },
      date: 1003,
      text: "/status",
    },
  });

  assert.equal(telegramApi.sentMessages.length, 3);
  assert.match(telegramApi.sentMessages[2]!.text, /Access denied/);
});

test("TelegramAdapter rejects unauthorized callback queries without executing platform actions", async () => {
  const telegramApi = new MockTelegramApiClient();
  const platform = new MockPlatformClient();
  const stateStore = new InMemoryTelegramStateStore();

  const adapter = new TelegramAdapter({
    config: {
      ownerUserId: 123456789,
      clientCredential: "cred",
      clientInstanceId: "tg-1",
      telegramApiBaseUrl: "https://api.telegram.org",
      apiInternalUrl: "http://127.0.0.1:3000",
      pollTimeoutSeconds: 1,
    },
    telegramApi,
    platform,
    stateStore,
  });

  // Callback from someone else
  await adapter.processUpdate({
    update_id: 5,
    callback_query: {
      id: "cb-1",
      from: { id: 888888, is_bot: false, first_name: "Unknown" },
      message: {
        message_id: 20,
        chat: { id: 123456789, type: "private" },
        date: 1000,
      },
      data: "wf:cancel:run-123",
    },
  });

  assert.equal(telegramApi.answeredCallbacks.length, 1);
  assert.equal(telegramApi.answeredCallbacks[0]!.text, "Unauthorized");
  assert.equal(platform.calls.length, 0);
});

test("Platform Grant revocation is handled safely without leaking secrets or crashing", async () => {
  const telegramApi = new MockTelegramApiClient();
  const platform = new MockPlatformClient();
  platform.grantRevoked = true;
  const stateStore = new InMemoryTelegramStateStore();

  const adapter = new TelegramAdapter({
    config: {
      ownerUserId: 123456789,
      clientCredential: "super-secret-credential",
      clientInstanceId: "tg-1",
      telegramApiBaseUrl: "https://api.telegram.org",
      apiInternalUrl: "http://127.0.0.1:3000",
      pollTimeoutSeconds: 1,
    },
    telegramApi,
    platform,
    stateStore,
  });

  await adapter.processUpdate({
    update_id: 6,
    message: {
      message_id: 14,
      from: { id: 123456789, is_bot: false, first_name: "Owner" },
      chat: { id: 123456789, type: "private" },
      date: 1004,
      text: "/start",
    },
  });

  assert.equal(telegramApi.sentMessages.length, 1);
  const reply = telegramApi.sentMessages[0]!.text;
  assert.match(reply, /grant has been revoked or expired/i);
  assert.doesNotMatch(reply, /super-secret-credential/);
});

test("Idempotency: duplicate updates and replays produce identical idempotency keys without duplicate workflows", async () => {
  const telegramApi = new MockTelegramApiClient();
  const platform = new MockPlatformClient();
  const stateStore = new InMemoryTelegramStateStore();

  const fileBytes = Buffer.from("%PDF-1.4 test file content");
  telegramApi.files.set("file-101", {
    info: { file_id: "file-101", file_unique_id: "u-101", file_size: fileBytes.length, file_path: "documents/test.pdf" },
    buffer: fileBytes,
  });

  const adapter = new TelegramAdapter({
    config: {
      ownerUserId: 123456789,
      clientCredential: "cred",
      clientInstanceId: "tg-1",
      telegramApiBaseUrl: "https://api.telegram.org",
      apiInternalUrl: "http://127.0.0.1:3000",
      pollTimeoutSeconds: 1,
    },
    telegramApi,
    platform,
    stateStore,
  });

  const update: TelegramUpdate = {
    update_id: 77,
    message: {
      message_id: 30,
      from: { id: 123456789, is_bot: false, first_name: "Owner" },
      chat: { id: 123456789, type: "private" },
      date: 1005,
      document: {
        file_id: "file-101",
        file_unique_id: "u-101",
        file_name: "sample.pdf",
        mime_type: "application/pdf",
        file_size: fileBytes.length,
      },
    },
  };

  // First execution
  await adapter.processUpdate(update);

  const firstUploadCall = platform.calls.find((c) => c.action === "createIngestionSession");
  const firstWfCall = platform.calls.find((c) => c.action === "startWorkflowRun");
  assert.equal(firstUploadCall?.key, "tg-upload-tg-1-77");
  assert.equal(firstWfCall?.key, "tg-wf-tg-1-77");

  // Replay of same update (e.g. restart or network retry)
  await adapter.processUpdate(update);

  const uploadKeys = platform.calls.filter((c) => c.action === "createIngestionSession").map((c) => c.key);
  const wfKeys = platform.calls.filter((c) => c.action === "startWorkflowRun").map((c) => c.key);

  assert.equal(uploadKeys.length, 1);
  assert.equal(wfKeys.length, 1); // Completed Telegram updates are not processed twice.
  await adapter.stop();
});

test("File limits: rejects files larger than 20MB before downloading", async () => {
  const telegramApi = new MockTelegramApiClient();
  const platform = new MockPlatformClient();
  const stateStore = new InMemoryTelegramStateStore();

  const adapter = new TelegramAdapter({
    config: {
      ownerUserId: 123456789,
      clientCredential: "cred",
      clientInstanceId: "tg-1",
      telegramApiBaseUrl: "https://api.telegram.org",
      apiInternalUrl: "http://127.0.0.1:3000",
      pollTimeoutSeconds: 1,
    },
    telegramApi,
    platform,
    stateStore,
  });

  await adapter.processUpdate({
    update_id: 8,
    message: {
      message_id: 40,
      from: { id: 123456789, is_bot: false, first_name: "Owner" },
      chat: { id: 123456789, type: "private" },
      date: 1006,
      document: {
        file_id: "file-huge",
        file_unique_id: "u-huge",
        file_name: "huge.pdf",
        file_size: 25 * 1024 * 1024, // 25 MB exceeds 20MB limit
      },
    },
  });

  assert.equal(telegramApi.sentMessages.length, 1);
  assert.match(telegramApi.sentMessages[0]!.text, /exceeds the Telegram Bot download limit/);
  assert.equal(platform.calls.length, 0); // Did not attempt upload or platform session
});

test("Workflow controls: Hold, Resume, and Cancel callback queries execute correctly", async () => {
  const telegramApi = new MockTelegramApiClient();
  const platform = new MockPlatformClient();
  const stateStore = new InMemoryTelegramStateStore();

  // Create a run in the platform
  const run = await platform.startWorkflowRun({
    idempotencyKey: "test-run-control",
    workflowDefinitionId: "018f0000-0000-7000-8000-000000000001",
    inputs: { inputPdf: "art-1" },
  });

  const adapter = new TelegramAdapter({
    config: {
      ownerUserId: 123456789,
      clientCredential: "cred",
      clientInstanceId: "tg-1",
      telegramApiBaseUrl: "https://api.telegram.org",
      apiInternalUrl: "http://127.0.0.1:3000",
      pollTimeoutSeconds: 1,
    },
    telegramApi,
    platform,
    stateStore,
  });

  // 1. Hold
  await adapter.processUpdate({
    update_id: 10,
    callback_query: {
      id: "cb-hold",
      from: { id: 123456789, is_bot: false, first_name: "Owner" },
      message: { message_id: 50, chat: { id: 123456789, type: "private" }, date: 1000 },
      data: `wf:hold:${run.id}`,
    },
  });

  assert.equal((await platform.getWorkflowRun(run.id)).status, "Held");
  assert.equal(telegramApi.answeredCallbacks.at(-1)?.text, "Command hold accepted");

  // 2. Resume
  await adapter.processUpdate({
    update_id: 11,
    callback_query: {
      id: "cb-resume",
      from: { id: 123456789, is_bot: false, first_name: "Owner" },
      message: { message_id: 50, chat: { id: 123456789, type: "private" }, date: 1001 },
      data: `wf:resume:${run.id}`,
    },
  });

  assert.equal((await platform.getWorkflowRun(run.id)).status, "Running");
  assert.equal(telegramApi.answeredCallbacks.at(-1)?.text, "Command resume accepted");

  // 3. Cancel
  await adapter.processUpdate({
    update_id: 12,
    callback_query: {
      id: "cb-cancel",
      from: { id: 123456789, is_bot: false, first_name: "Owner" },
      message: { message_id: 50, chat: { id: 123456789, type: "private" }, date: 1002 },
      data: `wf:cancel:${run.id}`,
    },
  });

  assert.equal((await platform.getWorkflowRun(run.id)).status, "Cancelled");
  assert.equal(telegramApi.answeredCallbacks.at(-1)?.text, "Command cancel accepted");
  await adapter.stop();
});

test("Workflow status renders known progress and control buttons", async () => {
  const telegramApi = new MockTelegramApiClient();
  const platform = new MockPlatformClient();
  const stateStore = new InMemoryTelegramStateStore();

  let virtualTime = 10000;
  const clock = () => virtualTime;

  const run = await platform.startWorkflowRun({
    idempotencyKey: "test-progress-throttle",
    workflowDefinitionId: "018f0000-0000-7000-8000-000000000001",
    inputs: { inputPdf: "art-1" },
  });

  const adapter = new TelegramAdapter({
    config: {
      ownerUserId: 123456789,
      clientCredential: "cred",
      clientInstanceId: "tg-1",
      telegramApiBaseUrl: "https://api.telegram.org",
      apiInternalUrl: "http://127.0.0.1:3000",
      pollTimeoutSeconds: 1,
    },
    telegramApi,
    platform,
    stateStore,
    clock,
  });

  const initialTracking: WorkflowTracking = {
    workflowRunId: run.id,
    chatId: 123456789,
    messageId: 55,
    lastStatus: "Pending",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: virtualTime,
  };

  await stateStore.saveActiveTracking(initialTracking);

  // 1. Critical state transition: Pending -> Running. Must NOT be throttled even at delta 0
  run.status = "Running";
  run.progress = { stepId: "step-extract", phase: "Extracting", completed: 10, total: 100, updatedAt: new Date().toISOString() };

  // Manually invoke monitoring cycle by checking format and keyboard
  const formatted = adapter.formatRunStatus(run);
  assert.match(formatted, /Running/);
  assert.match(formatted, /10%/);

  const keyboard = adapter.buildKeyboardForRun(run);
  assert(keyboard);
  assert.equal(keyboard.inline_keyboard[0]!.length, 2); // Hold and Cancel
});

test("Restart and recovery: resumes tracking from stored cursor and Platform Read Models rather than bot memory", async () => {
  const telegramApi = new MockTelegramApiClient();
  const platform = new MockPlatformClient();
  const stateStore = new InMemoryTelegramStateStore();

  // Seed cursor and an active run that succeeded while the bot was offline
  await stateStore.setLastUpdateId(999);

  const run = await platform.startWorkflowRun({
    idempotencyKey: "test-recovery-run",
    workflowDefinitionId: "018f0000-0000-7000-8000-000000000001",
    inputs: { inputPdf: "art-pdf-1" },
  });

  // Mark run as succeeded in platform Read Model
  run.status = "Succeeded";
  run.outputManifest = {
    schemaVersion: "workflow-output-manifest-v1",
    id: "m-1",
    workflowRunId: run.id,
    outputs: { markdown: "art-md-1" },
    createdAt: new Date().toISOString(),
  };

  platform.artifacts.set("art-md-1", {
    buffer: Buffer.from("# Recovered Markdown Output\n"),
    mediaType: "text/markdown; charset=utf-8",
  });

  await stateStore.saveActiveTracking({
    workflowRunId: run.id,
    chatId: 123456789,
    messageId: 60,
    lastStatus: "Running",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: 1000,
  });

  // New adapter instance simulating restart
  const adapter = new TelegramAdapter({
    config: {
      ownerUserId: 123456789,
      clientCredential: "cred",
      clientInstanceId: "tg-1",
      telegramApiBaseUrl: "https://api.telegram.org",
      apiInternalUrl: "http://127.0.0.1:3000",
      pollTimeoutSeconds: 1,
    },
    telegramApi,
    platform,
    stateStore,
  });

  // Resume on startup
  await adapter.resumeStateOnStartup();

  // 1. Verifies message edited with final Succeeded status
  assert.equal(telegramApi.editedMessages.length, 1);
  assert.match(telegramApi.editedMessages[0]!.text, /Succeeded/);

  // 2. Result delivered to user
  assert.equal(telegramApi.sentDocuments.length, 1);
  assert.equal(telegramApi.sentDocuments[0]!.document.toString(), "# Recovered Markdown Output\n");

  // 3. Tracking removed from state store
  assert.equal((await stateStore.getActiveTrackings()).length, 0);

  // 4. Cursor preserved: polling starts from 1000 (999 + 1)
  assert.equal(await stateStore.getLastUpdateId(), 999);
  await adapter.stop();
});

test("Download Grant delivery: outputs > 50MB deliver grant instructions requiring Owner session without exposing storage paths", async () => {
  const telegramApi = new MockTelegramApiClient();
  const platform = new MockPlatformClient();
  const stateStore = new InMemoryTelegramStateStore();

  const run = await platform.startWorkflowRun({
    idempotencyKey: "test-large-output",
    workflowDefinitionId: "018f0000-0000-7000-8000-000000000001",
    inputs: { inputPdf: "art-1" },
  });

  run.status = "Succeeded";
  run.outputManifest = {
    schemaVersion: "workflow-output-manifest-v1",
    id: "m-2",
    workflowRunId: run.id,
    outputs: { markdown: "art-huge-1" },
    createdAt: new Date().toISOString(),
  };

  // Mock large artifact payload (55MB)
  platform.artifacts.set("art-huge-1", {
    buffer: Buffer.alloc(55 * 1024 * 1024),
    mediaType: "application/octet-stream",
  });

  await stateStore.saveActiveTracking({
    workflowRunId: run.id,
    chatId: 123456789,
    messageId: 70,
    lastStatus: "Running",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: 1000,
  });

  const adapter = new TelegramAdapter({
    config: {
      ownerUserId: 123456789,
      clientCredential: "cred",
      clientInstanceId: "tg-1",
      telegramApiBaseUrl: "https://api.telegram.org",
      apiInternalUrl: "http://127.0.0.1:3000",
      pollTimeoutSeconds: 1,
    },
    telegramApi,
    platform,
    stateStore,
  });

  await adapter.resumeStateOnStartup();

  // Document should NOT be sent via Telegram sendDocument because it's > 50MB
  assert.equal(telegramApi.sentDocuments.length, 0);

  // Instead, a message with Download Grant details is sent
  assert.equal(telegramApi.sentMessages.length, 1);
  const msg = telegramApi.sentMessages[0]!.text;
  assert.match(msg, /Grant ID:/);
  assert.match(msg, /X-Download-Token/);
  assert.match(msg, /Authorization: Bearer \$SESSION/);
  assert.match(msg, /127\.0\.0\.1:3000/);
  const grant = [...platform.downloadGrants.values()][0];
  assert(grant, "Fallback grant must remain unconsumed");
  assert.equal(grant.maximumBytes, 55 * 1024 * 1024);

  // Storage paths (e.g. /var/lib/...) MUST NOT be exposed
  assert.doesNotMatch(msg, /\/var\/lib/);
  assert.doesNotMatch(msg, /objects\//);
  await adapter.stop();
});


test("Interrupted message processing leaves cursor available for replay", async () => {
  const telegramApi = new MockTelegramApiClient();
  telegramApi.sendMessage = async () => { throw new Error("Temporary Telegram failure"); };
  const stateStore = new InMemoryTelegramStateStore();
  const adapter = new TelegramAdapter({ config: { ownerUserId: 123456789, clientCredential: "cred", clientInstanceId: "tg-1", telegramApiBaseUrl: "https://api.telegram.org", apiInternalUrl: "http://127.0.0.1:3000", pollTimeoutSeconds: 1 }, telegramApi, platform: new MockPlatformClient(), stateStore });
  await assert.rejects(adapter.processUpdate({ update_id: 42, message: { message_id: 1, from: { id: 123456789, is_bot: false, first_name: "Owner" }, chat: { id: 123456789, type: "private" }, date: 1, text: "/help" } }));
  assert.equal(await stateStore.getLastUpdateId(), null);
});


async function waitUntil(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!await condition()) {
    assert(Date.now() < deadline, "Expected observable adapter behavior before deadline");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function monitoringFixture() {
  const telegramApi = new MockTelegramApiClient();
  const platform = new MockPlatformClient();
  const stateStore = new InMemoryTelegramStateStore();
  const adapter = new TelegramAdapter({ config: { ownerUserId: 123456789, clientCredential: "cred", clientInstanceId: "tg-1", telegramApiBaseUrl: "https://api.telegram.org", apiInternalUrl: "http://api:3000", pollTimeoutSeconds: 1 }, telegramApi, platform, stateStore, monitorIntervalMs: 5 });
  return { telegramApi, platform, stateStore, adapter };
}

async function seedMonitoredRun(fixture: ReturnType<typeof monitoringFixture>) {
  const run = await fixture.platform.startWorkflowRun({ idempotencyKey: "monitored", workflowDefinitionId: "def", inputs: { inputPdf: "pdf" } });
  await fixture.stateStore.saveActiveTracking({ workflowRunId: run.id, chatId: 123456789, messageId: 1, lastStatus: "Running", lastMessageUpdatedAt: 0 });
  return run;
}

test("Monitoring survives temporary edits and delivery failures without bot restart", async t => {
  const f = monitoringFixture();
  t.after(() => f.adapter.stop());
  const run = await seedMonitoredRun(f);
  let editAttempts = 0;
  const originalEdit = f.telegramApi.editMessageText.bind(f.telegramApi);
  f.telegramApi.editMessageText = async options => { if (++editAttempts === 1) throw new Error("temporary failure"); return originalEdit(options); };
  let deliveries = 0;
  const originalSend = f.telegramApi.sendDocument.bind(f.telegramApi);
  f.telegramApi.sendDocument = async options => { if (++deliveries === 1) throw new Error("temporary send failure"); return originalSend(options); };
  run.status = "Succeeded";
  run.outputManifest = { schemaVersion: "workflow-output-manifest-v1", id: "manifest", workflowRunId: run.id, outputs: { markdown: "md" }, createdAt: new Date().toISOString() };
  await f.adapter.resumeStateOnStartup();
  await waitUntil(() => f.telegramApi.sentDocuments.length === 1);
  await waitUntil(async () => (await f.stateStore.getActiveTrackings()).length === 0);
  assert(editAttempts >= 2);
  assert(deliveries >= 2);
  const keys = f.platform.calls.filter(c => c.action === "createDownloadGrant").map(c => c.key);
  assert.equal(new Set(keys).size, keys.length, "Retries need fresh single-use grants");
});

test("Monitoring renders phase, wait, hold and numerical progress changes", async t => {
  const f = monitoringFixture();
  t.after(() => f.adapter.stop());
  const run = await seedMonitoredRun(f);
  run.progress = { stepId: "step-extract", phase: "Extracting", completed: 10, total: 100, updatedAt: "now" };
  await f.adapter.resumeStateOnStartup();
  await waitUntil(() => f.telegramApi.editedMessages.length >= 2);
  run.progress.phase = "Verifying";
  run.statusReason = { kind: "Waiting", code: "capacity", message: "Waiting for capacity" };
  run.holdRequested = true;
  await waitUntil(() => f.telegramApi.editedMessages.some(m => /Verifying/.test(m.text) && /Waiting for capacity/.test(m.text) && /Hold Requested/.test(m.text)));
  run.progress.completed = 11;
  await waitUntil(() => f.telegramApi.editedMessages.some(m => /11%/.test(m.text)));
  assert(!f.telegramApi.editedMessages.at(-1)?.replyMarkup?.inline_keyboard.flat().some(b => b.text.includes("Hold")));
});

test("Unknown progress totals display real units instead of fabricated percentages", async () => {
  const f = monitoringFixture();
  const run = await seedMonitoredRun(f);
  run.progress = { stepId: "step-extract", phase: "Extracting", completed: 7, unit: "pages", updatedAt: "now" };
  assert.match(f.adapter.formatRunStatus(run), /7 pages/);
  assert.doesNotMatch(f.adapter.formatRunStatus(run), /7%/);
});

test("Telegram HTTP client tolerates unchanged edits, clears keyboards, respects 429 and hides upstream secrets", async t => {
  const bodies: any[] = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.setHeader("content-type", "application/json");
    if (request.url?.endsWith("editMessageText")) response.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: message is not modified" }));
    else { response.writeHead(429); response.end(JSON.stringify({ ok: false, error_code: 429, description: "token-secret /var/lib/private", parameters: { retry_after: 2 } })); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const client = new HttpTelegramApiClient({ baseUrl: `http://127.0.0.1:${address.port}`, token: "token-secret" });
  assert.equal(await client.editMessageText({ chatId: 1, messageId: 1, text: "same", replyMarkup: { inline_keyboard: [] } }), true);
  assert.deepEqual(bodies[0].reply_markup, { inline_keyboard: [] });
  await assert.rejects(client.sendMessage({ chatId: 1, text: "test" }), error => {
    assert(error instanceof TelegramApiError);
    assert.equal(error.statusCode, 429);
    assert.equal(error.retryAfterSeconds, 2);
    assert.doesNotMatch(error.message, /token-secret|var\/lib/);
    return true;
  });
});


test("Channel pressure merges numerical updates and preserves the latest lifecycle state", async t => {
  const f = monitoringFixture();
  t.after(() => f.adapter.stop());
  const run = await seedMonitoredRun(f);
  run.progress = { stepId: "step-extract", phase: "Extracting", completed: 10, total: 100, updatedAt: "now" };
  let attempts = 0;
  const originalEdit = f.telegramApi.editMessageText.bind(f.telegramApi);
  f.telegramApi.editMessageText = async options => { if (++attempts === 1) throw new TelegramApiError(429, 1); return originalEdit(options); };
  f.adapter.startMonitoringRun((await f.stateStore.getActiveTrackings())[0]!);
  await waitUntil(() => attempts === 1);
  run.progress.completed = 20;
  await new Promise(resolve => setTimeout(resolve, 20));
  run.progress.completed = 40;
  run.status = "Held";
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.telegramApi.editedMessages.length, 0, "Respect Telegram retry_after before retrying");
  await waitUntil(() => f.telegramApi.editedMessages.some(m => /Held/.test(m.text) && /40%/.test(m.text)));
  assert(!f.telegramApi.editedMessages.some(m => /20%/.test(m.text)), "Superseded numerical progress is coalesced");
});


test("Unauthorized denial and expired callbacks cannot block subsequent Owner updates", async t => {
  const f = monitoringFixture();
  t.after(() => f.adapter.stop());
  const originalSend = f.telegramApi.sendMessage.bind(f.telegramApi);
  f.telegramApi.sendMessage = async options => { if (options.chatId !== 123456789) throw new TelegramApiError(403); return originalSend(options); };
  f.telegramApi.answerCallbackQuery = async () => { throw new TelegramApiError(400); };
  const run = await seedMonitoredRun(f);
  f.telegramApi.updates = [
    { update_id: 1, message: { message_id: 1, from: { id: 999, is_bot: false, first_name: "Other" }, chat: { id: 999, type: "private" }, date: 1, text: "/status" } },
    { update_id: 2, callback_query: { id: "expired", from: { id: 123456789, is_bot: false, first_name: "Owner" }, message: { message_id: 1, chat: { id: 123456789, type: "private" }, date: 1 }, data: `wf:hold:${run.id}` } },
    { update_id: 3, message: { message_id: 2, from: { id: 123456789, is_bot: false, first_name: "Owner" }, chat: { id: 123456789, type: "private" }, date: 2, text: "/status" } },
  ];
  assert.equal(await f.adapter.pollOnce(), 3);
  assert.equal(await f.stateStore.getLastUpdateId(), 3);
  assert.equal(run.status, "Held");
  assert(f.telegramApi.sentMessages.some(m => /Platform Status/.test(m.text)));
});

test("Permanent Telegram download rejection is safely acknowledged without poisoning the cursor", async () => {
  const f = monitoringFixture();
  f.telegramApi.getFile = async () => { throw new TelegramApiError(413); };
  await f.adapter.processUpdate({ update_id: 1, message: { message_id: 1, from: { id: 123456789, is_bot: false, first_name: "Owner" }, chat: { id: 123456789, type: "private" }, date: 1, document: { file_id: "oversized", file_unique_id: "oversized" } } });
  assert.equal(await f.stateStore.getLastUpdateId(), 1);
  assert.equal(f.platform.calls.length, 0);
});


test("Replay finalizes a committed upload after the upload response was lost", async t => {
  const f = monitoringFixture();
  t.after(() => f.adapter.stop());
  const payload = Buffer.from("%PDF-1.4 replay");
  f.telegramApi.files.set("replay", { info: { file_id: "replay", file_unique_id: "replay", file_path: "replay.pdf" }, buffer: payload });
  const originalUpload = f.platform.uploadPayload.bind(f.platform);
  let uploadCalls = 0;
  f.platform.uploadPayload = async (...args) => { ++uploadCalls; if (uploadCalls > 1) throw new PlatformError("invalid_state", "Already uploaded", 409); await originalUpload(...args); throw new PlatformError("api_unavailable", "Lost upload response", 503); };
  const update: TelegramUpdate = { update_id: 1, message: { message_id: 1, from: { id: 123456789, is_bot: false, first_name: "Owner" }, chat: { id: 123456789, type: "private" }, date: 1, document: { file_id: "replay", file_unique_id: "replay", mime_type: "application/pdf" } } };
  await assert.rejects(f.adapter.processUpdate(update), /Lost upload response/);
  assert.equal(await f.stateStore.getLastUpdateId(), null);
  await f.adapter.processUpdate(update);
  assert.equal(uploadCalls, 1, "Uploaded requests must not be uploaded again");
  assert.equal(f.platform.runs.size, 1);
  assert.equal(await f.stateStore.getLastUpdateId(), 1);
});


test("Telegram file HTTP 404 is a terminal safe channel error", async t => {
  const server = createServer((_request, response) => { response.writeHead(404); response.end("token-secret /var/lib/private"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const client = new HttpTelegramApiClient({ baseUrl: `http://127.0.0.1:${address.port}`, token: "token-secret" });
  await assert.rejects(client.downloadFile("missing.pdf"), error => {
    assert(error instanceof TelegramApiError);
    assert.equal(error.statusCode, 404);
    assert.doesNotMatch(error.message, /token-secret|var\/lib/);
    return true;
  });
});


test("Scanned PDF attachment selects OCR only through its explicit caption and replay stays idempotent", async t => {
  const f = monitoringFixture();
  t.after(() => f.adapter.stop());
  f.telegramApi.files.set("scan", { info: { file_id: "scan", file_unique_id: "scan", file_path: "scan.pdf" }, buffer: Buffer.from("%PDF-1.4 scanned fixture") });
  const update: TelegramUpdate = { update_id: 3, message: { message_id: 1, from: { id: 123456789, is_bot: false, first_name: "Owner" }, chat: { id: 123456789, type: "private" }, date: 1, caption: "/ocr", document: { file_id: "scan", file_unique_id: "scan", mime_type: "application/pdf" } } };
  await f.adapter.processUpdate(update);
  assert.equal(f.platform.calls.find(call => call.action === "ensureDefaultPdfWorkflow")?.key, "ocr");
  await f.adapter.processUpdate(update);
  assert.equal(f.platform.runs.size, 1);
  assert.equal(await f.stateStore.getLastUpdateId(), 3);
});

test("Image-only Markdown warns for historical/v3 renderer metadata and still delivers real text", async t => {
  const legacy = "<!-- page:index=1 label=1 -->\n<!-- rendered-page:element-rendered-page-1 2043x2942 sha256=hash -->\n";
  const v3 = "<!-- lossy-projection:document-ir-v3; spans, polygons, relations and image bytes remain in Document IR -->\n"
    + "<!-- page:index=1 label=1 -->\n<!-- image:figure artifact=019f0000-0000-7000-8000-000000000127 8x6 -->\n"
    + "<!-- continued:table -->\n<!-- empty-table:table -->\n";
  for (const [name, markdown, hasText] of [
    ["historical image-only", legacy, false],
    ["v3 image-only", v3, false],
    ["v3 with actual text", v3 + "نص مستخرج فعلي", true],
  ] as const) {
    await t.test(name, async t => {
      const f = monitoringFixture();
      t.after(() => f.adapter.stop());
      const run = await seedMonitoredRun(f);
      run.status = "Succeeded";
      run.outputManifest = { schemaVersion: "workflow-output-manifest-v1", id: "manifest", workflowRunId: run.id, outputs: { markdown: "image-only" }, createdAt: new Date().toISOString() };
      f.platform.artifacts.set("image-only", { buffer: Buffer.from(markdown), mediaType: "text/markdown; charset=utf-8" });
      await f.adapter.resumeStateOnStartup();
      await waitUntil(async () => (await f.stateStore.getActiveTrackings()).length === 0);
      assert.equal(f.telegramApi.sentDocuments.length, hasText ? 1 : 0);
      assert.equal(f.telegramApi.sentMessages.some(message => message.text.includes("/ocr") && message.text.includes("لم يُستخرج نص")), !hasText);
      if (hasText) assert.equal(f.telegramApi.sentDocuments[0]!.document.toString("utf8"), markdown);
    });
  }
});


test("HTTP Platform client publishes distinct valid digital and OCR definitions with real checkpoints", async t => {
  const definitions: Array<{ definitionId: string; definition: WorkflowDefinitionPayload }> = [];
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/owner/sessions") {
      response.end(JSON.stringify({ sessionToken: "session", expiresAt: new Date(Date.now() + 3600000).toISOString() }));
    } else if (request.method === "GET") {
      response.writeHead(404);
      response.end(JSON.stringify({ error: { code: "workflow_definition_not_found" } }));
    } else {
      let body = "";
      for await (const chunk of request) body += chunk;
      const definition = JSON.parse(body);
      validateWorkflowDefinition(definition.definition);
      definitions.push(definition);
      response.end(JSON.stringify({ id: definition.definitionId }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const client = new HttpPlatformClient({ apiUrl: `http://127.0.0.1:${address.port}`, clientCredential: "credential" });
  assert.equal(await client.ensureDefaultPdfWorkflow(), DEFAULT_PDF_WORKFLOW_DEFINITION_ID);
  assert.equal(await client.ensureDefaultPdfWorkflow("ocr"), OCR_PDF_WORKFLOW_DEFINITION_ID);
  assert.notEqual(definitions[0]!.definitionId, definitions[1]!.definitionId);
  assert.equal(definitions[0]!.definition.steps[0]!.capability, "ExtractDigitalPdf");
  assert.equal(definitions[1]!.definition.steps[0]!.capability, "OcrScannedPdf");
  assert.equal(definitions[1]!.definition.steps[1]!.checkpoint, true);
  assert.equal(definitions[1]!.definition.steps[0]!.runOverride!.providerRevisionId, OCR_LAYOUT_PROVIDER_REVISION_ID);
  assert.equal(definitions[1]!.definition.steps[0]!.runOverride!.providerRevisionId, "019c0000-0000-7000-8000-000000000521", "Telegram OCR must execute approved Surya, not legacy Tesseract");
});

test("Telegram directly reuses the upgraded Surya revision of its existing workflow", async t => {
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    requests.push(`${request.method} ${request.url}`);
    if (request.url === "/owner/sessions") {
      response.end(JSON.stringify({ sessionToken: "session", expiresAt: new Date(Date.now()+3600000).toISOString() }));
    } else if (request.method === "GET" && request.url === `/workflow-definitions/${OCR_PDF_WORKFLOW_DEFINITION_ID}`) {
      response.end(JSON.stringify({ id: OCR_PDF_WORKFLOW_DEFINITION_ID, revision: 2,
        definition: { steps: [{ capability: "OcrScannedPdf", runOverride: { providerRevisionId: OCR_LAYOUT_PROVIDER_REVISION_ID, settings: {} } }] } }));
    } else { response.writeHead(500); response.end("{}"); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const client = new HttpPlatformClient({ apiUrl: `http://127.0.0.1:${address.port}`, clientCredential: "credential" });
  assert.equal(await client.ensureDefaultPdfWorkflow("ocr"), "019a0000-0000-7000-8000-000000000163");
  assert.deepEqual(requests, ["POST /owner/sessions", `GET /workflow-definitions/${OCR_PDF_WORKFLOW_DEFINITION_ID}`]);
});

function createDisclosureFixture(
  t?: { after: (fn: () => void | Promise<void>) => void },
  overrides?: {
    ownerUserId?: number;
    clock?: () => number;
  },
) {
  const telegramApi = new MockTelegramApiClient();
  const platform = new MockPlatformClient();
  const stateStore = new InMemoryTelegramStateStore();
  let currentTime = 1000;
  const clock = overrides?.clock ?? (() => currentTime);

  const adapter = new TelegramAdapter({
    config: {
      botToken: "test-bot-token-12345",
      ownerUserId: overrides?.ownerUserId ?? 12345,
      clientCredential: "test-credential-secret",
      clientInstanceId: "inst-test-1",
      telegramApiBaseUrl: "https://api.telegram.org",
      apiInternalUrl: "http://api",
      pollTimeoutSeconds: 0,
    },
    telegramApi,
    platform,
    stateStore,
    clock,
    monitorIntervalMs: 50,
  });

  if (t) {
    t.after(() => adapter.stop());
  }

  const mockPlan = {
    schemaVersion: "disclosure-plan-v1" as const,
    operationRunId: "op-run-1",
    nonce: "018f0000-0000-7000-8000-0000000000aa",
    purpose: "Document extraction" as const,
    providerRevision: "azure-di-read-2024-11-30-v1",
    destination: "https://eastus.cognitiveservices.azure.com/",
    region: "eastus",
    payload: {
      mediaType: "application/pdf" as const,
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      sizeBytes: 1048576,
    },
    metadata: {
      modelId: "prebuilt-read" as const,
      apiVersion: "2024-11-30" as const,
      contentType: "application/pdf" as const,
      additionalFields: [] as [],
    },
    estimatedMaximumCost: {
      currency: "USD" as const,
      amount: 1.5,
      costModelRevision: "azure-cost-model-2024-11-30",
      maximumPages: 2000 as const,
    },
  };

  const mockOpRun: OperationRunView = {
    schemaVersion: "operation-run-v1",
    id: "op-run-1",
    inputArtifactId: "artifact-pdf-1",
    resourceVersion: 1,
    allowedActions: ["ApproveDisclosurePlan", "RequestOperationCancellation"],
    capability: "ExtractDigitalPdf",
    status: "AwaitingApproval",
    phase: "AwaitingApproval",
    warnings: [],
    selectionDecision: {
      reason: "Run Override" as const,
      provider: "Azure Document Intelligence",
      providerRevision: "azure-di-read-2024-11-30-v1",
      adapter: "azure-document-intelligence",
      adapterRevision: "azure-document-intelligence-2024-11-30-v1",
      exclusions: [],
      effectiveSettings: {},
    },
    disclosurePlan: mockPlan,
    catalogSnapshot: { revision: "snapshot-1" },
    resultSource: { kind: "Execution" },
  };

  const mockWfRun: WorkflowRunView = {
    schemaVersion: "workflow-run-v1",
    id: "wf-run-1",
    workflowDefinitionId: "wf-def-1",
    workflowDefinitionRevision: 1,
    workflowDefinitionRevisionId: "rev-1",
    status: "Running",
    currentStepId: "step-extract",
    inputs: { inputPdf: "artifact-pdf-1" },
    originContext: { correlationId: "c1", causationId: "c2", clientIdentityId: "tg-1" },
    policies: {},
    stepInstances: [
      {
        stepId: "step-extract",
        stepIndex: 0,
        status: "Running",
        statusReason: {
          kind: "RunningStep",
          code: "operation_awaitingapproval",
          message: "Step step-extract is linked to operation op-run-1.",
        },
        operationRunId: "op-run-1",
        generation: 1,
        boundInputs: { inputArtifact: "artifact-pdf-1" },
      },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  platform.opRuns.set(mockOpRun.id, mockOpRun);
  platform.runs.set(mockWfRun.id, mockWfRun);

  return {
    telegramApi,
    platform,
    stateStore,
    adapter,
    mockPlan,
    mockOpRun,
    mockWfRun,
    setTime: (t: number) => { currentTime = t; },
    getTime: () => currentTime,
  };
}

test("Disclosure card renders purpose, provider, destination, payload, metadata, cost and signed inline buttons", async (t) => {
  const f = createDisclosureFixture(t);
  const tracking: WorkflowTracking = {
    workflowRunId: f.mockWfRun.id,
    chatId: 12345,
    messageId: 500,
    lastStatus: "Running",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: 1000,
  };
  await f.stateStore.saveActiveTracking(tracking);

  // Restore a tracked workflow through the public adapter entrypoint
  await f.adapter.resumeStateOnStartup();
  await f.adapter.stop();

  assert.equal(f.telegramApi.editedMessages.length, 1);
  const msg = f.telegramApi.editedMessages[0]!;
  assert(msg.text.includes("طلب موافقة إفصاح خارجي"));
  assert(msg.text.includes("Document extraction"));
  assert(msg.text.includes("azure-di-read-2024-11-30-v1"));
  assert(msg.text.includes("https://eastus.cognitiveservices.azure.com/"));
  assert(msg.text.includes("eastus"));
  assert(msg.text.includes("1,048,576 بايت"));
  assert(msg.text.includes("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"));
  assert(msg.text.includes("artifact-pdf-1"));
  assert(msg.text.includes("op-run-1"));
  assert(msg.text.includes("wf-run-1"));
  assert(msg.text.includes("1.5 USD"));
  // Must NOT leak secrets, tokens, or raw paths
  assert(!msg.text.includes("mock-session-token"));
  assert(!msg.text.includes("test-bot-token"));
  assert(!msg.text.includes("test-credential"));

  // Check buttons
  assert(msg.replyMarkup);
  assert.equal(msg.replyMarkup.inline_keyboard.length, 1);
  const buttons = msg.replyMarkup.inline_keyboard[0]!;
  assert.equal(buttons.length, 2);
  for (const button of buttons) assert(Buffer.byteLength(button.callback_data!, "utf8") <= 64, "Telegram callbacks must fit the 64-byte wire limit");
  assert.equal(buttons[0]!.text, "✅ موافقة");
  assert.equal(buttons[1]!.text, "❌ رفض");

  const approveDecoded = decodeDisclosureCallback(buttons[0]!.callback_data!);
  const rejectDecoded = decodeDisclosureCallback(buttons[1]!.callback_data!);
  assert(approveDecoded && approveDecoded.action === "approve");
  assert(rejectDecoded && rejectDecoded.action === "reject");

  // Verify tickets stored in stateStore
  const approveTicket = await f.stateStore.getDisclosureTicket(approveDecoded.ticketId);
  const rejectTicket = await f.stateStore.getDisclosureTicket(rejectDecoded.ticketId);
  assert(approveTicket && approveTicket.action === "approve");
  assert(rejectTicket && rejectTicket.action === "reject");
  assert.equal(approveTicket.operationRunId, "op-run-1");
  assert.equal(approveTicket.nonce, f.mockPlan.nonce);
  assert.equal(approveTicket.expectedVersion, 1);
});

test("Free-text messages attempting approval or rejection are refused without executing platform actions", async (t) => {
  const f = createDisclosureFixture(t);

  // Try text /approve
  await f.adapter.processUpdate({
    update_id: 1,
    message: {
      message_id: 10,
      chat: { id: 12345, type: "private" },
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      date: 1000,
      text: "/approve",
    },
  });

  assert.equal(f.telegramApi.sentMessages.length, 1);
  assert(f.telegramApi.sentMessages[0]!.text.includes("لا يمكن قبول قرارات الإفصاح عبر الرسائل النصية"));
  assert.equal(f.platform.calls.length, 0);
  assert.equal(f.mockOpRun.status, "AwaitingApproval");

  // Try Arabic text موافقة
  await f.adapter.processUpdate({
    update_id: 2,
    message: {
      message_id: 11,
      chat: { id: 12345, type: "private" },
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      date: 1000,
      text: "موافقة",
    },
  });
  assert(f.telegramApi.sentMessages[1]!.text.includes("لا يمكن قبول قرارات الإفصاح عبر الرسائل النصية"));
  assert.equal(f.platform.calls.length, 0);

  // Try /reject
  await f.adapter.processUpdate({
    update_id: 3,
    message: {
      message_id: 12,
      chat: { id: 12345, type: "private" },
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      date: 1000,
      text: "/reject",
    },
  });
  assert(f.telegramApi.sentMessages[2]!.text.includes("لا يمكن قبول قرارات الإفصاح عبر الرسائل النصية"));
  assert.equal(f.platform.calls.length, 0);
});

test("Owner explicit approval via signed callback query approves disclosure, transitions run, audits allowed", async (t) => {
  const f = createDisclosureFixture(t);
  const tracking: WorkflowTracking = {
    workflowRunId: f.mockWfRun.id,
    chatId: 12345,
    messageId: 500,
    lastStatus: "Running",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: 1000,
  };
  await f.stateStore.saveActiveTracking(tracking);
  await f.adapter.resumeStateOnStartup();
  await f.adapter.stop();

  const buttons = f.telegramApi.editedMessages[0]!.replyMarkup!.inline_keyboard[0]!;
  const approveCallback = buttons[0]!.callback_data!;

  // Process approval callback
  await f.adapter.processUpdate({
    update_id: 10,
    callback_query: {
      id: "cb-app-1",
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      message: {
        message_id: 500,
        chat: { id: 12345, type: "private" },
        date: 1000,
      },
      data: approveCallback,
    },
  });

  // Verify answered callback
  assert.equal(f.telegramApi.answeredCallbacks.length, 1);
  assert(f.telegramApi.answeredCallbacks[0]!.text?.includes("تمت الموافقة"));

  // Verify platform call
  const approveCall = f.platform.calls.find((c) => c.action === "approveDisclosurePlan");
  assert(approveCall);
  assert.equal(approveCall.id, "op-run-1");
  assert.equal(f.mockOpRun.status, "Queued");
  assert.equal(f.mockOpRun.resourceVersion, 2);

  // Verify audit log
  const audits = (await f.stateStore.getDisclosureAudits("op-run-1")).filter(a => a.outcome !== "pending");
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.outcome, "allowed");
  assert.equal(audits[0]!.action, "approve");
  assert.equal(audits[0]!.ownerUserId, 12345);
  // Verify audit does not leak sensitive tokens
  assert(!JSON.stringify(audits[0]).includes("mock-session-token"));
});

test("Owner explicit rejection cancels operation run without job creation and audits rejected", async (t) => {
  const f = createDisclosureFixture(t);
  const tracking: WorkflowTracking = {
    workflowRunId: f.mockWfRun.id,
    chatId: 12345,
    messageId: 500,
    lastStatus: "Running",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: 1000,
  };
  await f.stateStore.saveActiveTracking(tracking);
  await f.adapter.resumeStateOnStartup();
  await f.adapter.stop();

  const buttons = f.telegramApi.editedMessages[0]!.replyMarkup!.inline_keyboard[0]!;
  const rejectCallback = buttons[1]!.callback_data!;

  // Process rejection callback
  await f.adapter.processUpdate({
    update_id: 20,
    callback_query: {
      id: "cb-rej-1",
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      message: {
        message_id: 500,
        chat: { id: 12345, type: "private" },
        date: 1000,
      },
      data: rejectCallback,
    },
  });

  assert.equal(f.telegramApi.answeredCallbacks.length, 1);
  assert(f.telegramApi.answeredCallbacks[0]!.text?.includes("تم رفض خطة الإفصاح"));

  const cancelCall = f.platform.calls.find((c) => c.action === "cancelOperationRun");
  assert(cancelCall);
  assert.equal(cancelCall.id, "op-run-1");
  assert.equal(cancelCall.reason, "Owner rejected external disclosure plan via Telegram");
  assert.equal(f.mockOpRun.status, "Cancelled");

  // Verify audit
  const audits = (await f.stateStore.getDisclosureAudits("op-run-1")).filter(a => a.outcome !== "pending");
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.outcome, "rejected");
  assert.equal(audits[0]!.action, "reject");
});

test("Unauthorized sender or non-private chat callback fails closed and records unauthorized audit", async (t) => {
  const f = createDisclosureFixture(t);
  const tracking: WorkflowTracking = {
    workflowRunId: f.mockWfRun.id,
    chatId: 12345,
    messageId: 500,
    lastStatus: "Running",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: 1000,
  };
  await f.stateStore.saveActiveTracking(tracking);
  await f.adapter.resumeStateOnStartup();
  await f.adapter.stop();

  const buttons = f.telegramApi.editedMessages[0]!.replyMarkup!.inline_keyboard[0]!;
  const approveCallback = buttons[0]!.callback_data!;

  // 1. Non-owner sender
  await f.adapter.processUpdate({
    update_id: 30,
    callback_query: {
      id: "cb-unauth-1",
      from: { id: 99999, is_bot: false, first_name: "Imposter" },
      message: {
        message_id: 500,
        chat: { id: 12345, type: "private" },
        date: 1000,
      },
      data: approveCallback,
    },
  });

  assert(f.telegramApi.answeredCallbacks[0]!.text?.includes("غير مصرح"));
  assert.equal(f.mockOpRun.status, "AwaitingApproval");
  assert.equal(f.platform.calls.filter((c) => c.action === "approveDisclosurePlan").length, 0);

  // 2. Non-private chat (e.g. group chat)
  await f.adapter.processUpdate({
    update_id: 31,
    callback_query: {
      id: "cb-unauth-2",
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      message: {
        message_id: 500,
        chat: { id: -1001234567, type: "group" },
        date: 1000,
      },
      data: approveCallback,
    },
  });

  assert(f.telegramApi.answeredCallbacks[1]!.text?.includes("غير مصرح"));
  assert.equal(f.mockOpRun.status, "AwaitingApproval");

  // Check audits
  const audits = await f.stateStore.getDisclosureAudits();
  const unauthAudits = audits.filter((a) => a.outcome === "unauthorized");
  assert.equal(unauthAudits.length, 2);
});

test("Expired decision callback fails closed with outcome expired without calling platform", async (t) => {
  const f = createDisclosureFixture(t);
  const tracking: WorkflowTracking = {
    workflowRunId: f.mockWfRun.id,
    chatId: 12345,
    messageId: 500,
    lastStatus: "Running",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: 1000,
  };
  await f.stateStore.saveActiveTracking(tracking);
  await f.adapter.resumeStateOnStartup();
  await f.adapter.stop();

  const buttons = f.telegramApi.editedMessages[0]!.replyMarkup!.inline_keyboard[0]!;
  const approveCallback = buttons[0]!.callback_data!;

  // Advance time past ticket expiry (TTL is 5 minutes = 300,000 ms)
  f.setTime(1000 + 300_001);

  await f.adapter.processUpdate({
    update_id: 40,
    callback_query: {
      id: "cb-exp-1",
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      message: {
        message_id: 500,
        chat: { id: 12345, type: "private" },
        date: f.getTime(),
      },
      data: approveCallback,
    },
  });

  assert(f.telegramApi.answeredCallbacks[0]!.text?.includes("انتهت صلاحية"));
  assert.equal(f.mockOpRun.status, "AwaitingApproval");
  assert.equal(f.platform.calls.filter((c) => c.action === "approveDisclosurePlan").length, 0);

  const audits = (await f.stateStore.getDisclosureAudits("op-run-1")).filter(a => a.outcome !== "pending");
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.outcome, "expired");
});

test("Tampered signature or modified ticket is rejected and audited tampered", async (t) => {
  const f = createDisclosureFixture(t);
  const tracking: WorkflowTracking = {
    workflowRunId: f.mockWfRun.id,
    chatId: 12345,
    messageId: 500,
    lastStatus: "Running",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: 1000,
  };
  await f.stateStore.saveActiveTracking(tracking);
  await f.adapter.resumeStateOnStartup();
  await f.adapter.stop();

  const buttons = f.telegramApi.editedMessages[0]!.replyMarkup!.inline_keyboard[0]!;
  const approveCallback = buttons[0]!.callback_data!;

  // Tamper with signature
  const tamperedCallback = approveCallback.slice(0, -5) + "ABCDE";

  await f.adapter.processUpdate({
    update_id: 50,
    callback_query: {
      id: "cb-tamp-1",
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      message: {
        message_id: 500,
        chat: { id: 12345, type: "private" },
        date: 1000,
      },
      data: tamperedCallback,
    },
  });

  assert(f.telegramApi.answeredCallbacks[0]!.text?.includes("التوقيع غير صالح"));
  assert.equal(f.mockOpRun.status, "AwaitingApproval");
  assert.equal(f.platform.calls.filter((c) => c.action === "approveDisclosurePlan").length, 0);

  const audits = (await f.stateStore.getDisclosureAudits("op-run-1")).filter(a => a.outcome !== "pending");
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.outcome, "tampered");
});

test("Replay of already consumed ticket is rejected and audited replay_conflict", async (t) => {
  const f = createDisclosureFixture(t);
  const tracking: WorkflowTracking = {
    workflowRunId: f.mockWfRun.id,
    chatId: 12345,
    messageId: 500,
    lastStatus: "Running",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: 1000,
  };
  await f.stateStore.saveActiveTracking(tracking);
  await f.adapter.resumeStateOnStartup();
  await f.adapter.stop();

  const buttons = f.telegramApi.editedMessages[0]!.replyMarkup!.inline_keyboard[0]!;
  const approveCallback = buttons[0]!.callback_data!;

  // First click succeeds
  await f.adapter.processUpdate({
    update_id: 60,
    callback_query: {
      id: "cb-replay-1",
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      message: {
        message_id: 500,
        chat: { id: 12345, type: "private" },
        date: 1000,
      },
      data: approveCallback,
    },
  });
  assert.equal(f.mockOpRun.status, "Queued");

  // Second click (replay)
  await f.adapter.processUpdate({
    update_id: 61,
    callback_query: {
      id: "cb-replay-2",
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      message: {
        message_id: 500,
        chat: { id: 12345, type: "private" },
        date: 1000,
      },
      data: approveCallback,
    },
  });

  assert(f.telegramApi.answeredCallbacks[1]!.text?.includes("تم استخدام هذا القرار مسبقًا"));
  assert.equal(f.platform.calls.filter((c) => c.action === "approveDisclosurePlan").length, 1);

  const audits = (await f.stateStore.getDisclosureAudits("op-run-1")).filter(a => a.outcome !== "pending");
  assert.equal(audits.length, 2);
  assert.equal(audits[0]!.outcome, "allowed");
  assert.equal(audits[1]!.outcome, "replay_conflict");
});

test("Concurrent callbacks for the same ticket atomically consume nonce and prevent double execution", async (t) => {
  const f = createDisclosureFixture(t);
  const tracking: WorkflowTracking = {
    workflowRunId: f.mockWfRun.id,
    chatId: 12345,
    messageId: 500,
    lastStatus: "Running",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: 1000,
  };
  await f.stateStore.saveActiveTracking(tracking);
  await f.adapter.resumeStateOnStartup();
  await f.adapter.stop();

  const buttons = f.telegramApi.editedMessages[0]!.replyMarkup!.inline_keyboard[0]!;
  const approveCallback = buttons[0]!.callback_data!;

  // Run two updates concurrently
  const p1 = f.adapter.processUpdate({
    update_id: 70,
    callback_query: {
      id: "cb-concurrent-1",
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      message: {
        message_id: 500,
        chat: { id: 12345, type: "private" },
        date: 1000,
      },
      data: approveCallback,
    },
  });

  const p2 = f.adapter.processUpdate({
    update_id: 71,
    callback_query: {
      id: "cb-concurrent-2",
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      message: {
        message_id: 500,
        chat: { id: 12345, type: "private" },
        date: 1000,
      },
      data: approveCallback,
    },
  });

  await Promise.all([p1, p2]);

  // Exactly one call to platform
  const approveCalls = f.platform.calls.filter((c) => c.action === "approveDisclosurePlan");
  assert.equal(approveCalls.length, 1);

  // One allowed, one replay_conflict
  const audits = (await f.stateStore.getDisclosureAudits("op-run-1")).filter(a => a.outcome !== "pending");
  assert.equal(audits.length, 2);
  const outcomes = audits.map((a) => a.outcome).sort();
  assert.deepEqual(outcomes, ["allowed", "replay_conflict"]);
});

test("Version conflict from platform reports VersionConflict and audits version_conflict", async (t) => {
  const f = createDisclosureFixture(t);
  const tracking: WorkflowTracking = {
    workflowRunId: f.mockWfRun.id,
    chatId: 12345,
    messageId: 500,
    lastStatus: "Running",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: 1000,
  };
  await f.stateStore.saveActiveTracking(tracking);
  await f.adapter.resumeStateOnStartup();
  await f.adapter.stop();

  const buttons = f.telegramApi.editedMessages[0]!.replyMarkup!.inline_keyboard[0]!;
  const approveCallback = buttons[0]!.callback_data!;

  // Stale version: bump resourceVersion on platform opRun before approval
  f.mockOpRun.resourceVersion = 2;

  await f.adapter.processUpdate({
    update_id: 80,
    callback_query: {
      id: "cb-conflict-1",
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      message: {
        message_id: 500,
        chat: { id: 12345, type: "private" },
        date: 1000,
      },
      data: approveCallback,
    },
  });

  assert(f.telegramApi.answeredCallbacks[0]!.text?.includes("تعارض في الإصدار"));
  const audits = (await f.stateStore.getDisclosureAudits("op-run-1")).filter(a => a.outcome !== "pending");
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.outcome, "version_conflict");
});

test("Session token mismatch fails closed and audits unauthorized", async (t) => {
  const f = createDisclosureFixture(t);
  const tracking: WorkflowTracking = {
    workflowRunId: f.mockWfRun.id,
    chatId: 12345,
    messageId: 500,
    lastStatus: "Running",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: 1000,
  };
  await f.stateStore.saveActiveTracking(tracking);
  await f.adapter.resumeStateOnStartup();
  await f.adapter.stop();

  const buttons = f.telegramApi.editedMessages[0]!.replyMarkup!.inline_keyboard[0]!;
  const approveCallback = buttons[0]!.callback_data!;

  // Revoke grant on platform
  f.platform.grantRevoked = true;

  await f.adapter.processUpdate({
    update_id: 90,
    callback_query: {
      id: "cb-sess-1",
      from: { id: 12345, is_bot: false, first_name: "Owner" },
      message: {
        message_id: 500,
        chat: { id: 12345, type: "private" },
        date: 1000,
      },
      data: approveCallback,
    },
  });

  assert(f.telegramApi.answeredCallbacks[0]!.text?.includes("تم سحب الصلاحيات") || f.telegramApi.answeredCallbacks[0]!.text?.includes("جلسة المالك"));
  assert.equal(f.platform.calls.filter((c) => c.action === "approveDisclosurePlan").length, 0);

  const audits = (await f.stateStore.getDisclosureAudits("op-run-1")).filter(a => a.outcome !== "pending");
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.outcome, "unauthorized");
});

test("Restart recovery resumes active tracking and renders fresh disclosure card with signed buttons", async (t) => {
  const f = createDisclosureFixture(t);
  const tracking: WorkflowTracking = {
    workflowRunId: f.mockWfRun.id,
    chatId: 12345,
    messageId: 500,
    lastStatus: "Running",
    lastStepId: "step-extract",
    lastMessageUpdatedAt: 1000,
  };
  await f.stateStore.saveActiveTracking(tracking);

  // Bot restarts and calls resumeStateOnStartup
  await f.adapter.resumeStateOnStartup();

  assert.equal(f.telegramApi.editedMessages.length, 1);
  const msg = f.telegramApi.editedMessages[0]!;
  assert(msg.text.includes("طلب موافقة إفصاح خارجي"));
  assert(msg.replyMarkup);
  const buttons = msg.replyMarkup.inline_keyboard[0]!;
  assert.equal(buttons.length, 2);

  // New tickets are functional
  const approveDecoded = decodeDisclosureCallback(buttons[0]!.callback_data!);
  assert(approveDecoded);
  const ticket = await f.stateStore.getDisclosureTicket(approveDecoded.ticketId);
  assert(ticket && !ticket.consumed);
});


async function disclosureCallbacks(t: { after: (fn: () => void | Promise<void>) => void }) {
  const f = createDisclosureFixture(t);
  await f.stateStore.saveActiveTracking({ workflowRunId: f.mockWfRun.id, chatId: 12345,
    messageId: 500, lastStatus: "Running", lastMessageUpdatedAt: 1000 });
  await f.adapter.resumeStateOnStartup();
  await f.adapter.stop();
  const buttons = f.telegramApi.editedMessages.find(m => m.text.includes("طلب موافقة إفصاح"))!.replyMarkup!.inline_keyboard[0]!;
  const update = (id: number, data: string): TelegramUpdate => ({ update_id: id,
    callback_query: { id: `decision-${id}`, from: { id: 12345, is_bot: false, first_name: "Owner" },
      message: { message_id: 500, chat: { id: 12345, type: "private" }, date: 1000 }, data } });
  return { ...f, approve: buttons[0]!.callback_data!, reject: buttons[1]!.callback_data!, update };
}

test("A stale signed rejection cannot cancel an operation after approval", async t => {
  const f = await disclosureCallbacks(t);
  await f.adapter.processUpdate(f.update(200, f.approve));
  await f.adapter.processUpdate(f.update(201, f.reject));
  assert.equal(f.mockOpRun.status, "Queued");
  assert.match(f.telegramApi.answeredCallbacks.at(-1)!.text!, /VersionConflict/);
});

test("A malformed multibyte signature is rejected safely and audited", async t => {
  const f = await disclosureCallbacks(t);
  const parts = f.approve.split(":");
  parts[3] = "é".repeat(22);
  await f.adapter.processUpdate(f.update(202, parts.join(":")));
  assert.equal(f.mockOpRun.status, "AwaitingApproval");
  assert.equal((await f.stateStore.getDisclosureAudits()).at(-1)!.outcome, "tampered");
});

test("A claimed update interrupted before dispatch can be redelivered without losing the decision", async t => {
  const f = await disclosureCallbacks(t);
  const decoded = decodeDisclosureCallback(f.approve)!;
  await f.stateStore.consumeDisclosureTicket(decoded.ticketId, 203);
  // A verified pending command survives session renewal and ticket expiry.
  f.platform.ensureSession = async () => "renewed-owner-session";
  f.setTime(400_000);
  const restarted = new TelegramAdapter({ config: { botToken: "test-bot-token-12345", ownerUserId: 12345,
    clientCredential: "test-credential-secret", clientInstanceId: "inst-test-1", telegramApiBaseUrl: "https://api.telegram.org",
    apiInternalUrl: "http://api", pollTimeoutSeconds: 0 }, telegramApi: f.telegramApi,
    platform: f.platform, stateStore: f.stateStore, clock: f.getTime });
  t.after(() => restarted.stop());
  await restarted.processUpdate(f.update(203, f.approve));
  assert.equal(f.mockOpRun.status, "Queued");
  assert.equal(await f.stateStore.getLastUpdateId(), 203);
});

test("Audit storage failure prevents dispatch and cursor advancement, and redelivery recovers", async t => {
  const f = await disclosureCallbacks(t);
  const record = f.stateStore.recordDisclosureAudit.bind(f.stateStore);
  f.stateStore.recordDisclosureAudit = async () => { throw new Error("audit unavailable"); };
  await assert.rejects(f.adapter.processUpdate(f.update(204, f.approve)), /audit unavailable/);
  assert.equal(f.mockOpRun.status, "AwaitingApproval");
  assert.equal(await f.stateStore.getLastUpdateId(), null);
  f.stateStore.recordDisclosureAudit = record;
  await f.adapter.processUpdate(f.update(204, f.approve));
  assert.equal(f.mockOpRun.status, "Queued");
});

test("Platform failure audits contain safe codes without response secrets", async t => {
  const f = await disclosureCallbacks(t);
  f.platform.approveDisclosurePlan = async () => { throw new PlatformError("upstream_error", "SECRET_SESSION_TOKEN document contents", 503); };
  await assert.rejects(f.adapter.processUpdate(f.update(205, f.approve)));
  const audits = await f.stateStore.getDisclosureAudits();
  assert.equal(audits.at(-1)!.reason, "platform_error");
  assert(!JSON.stringify(audits).includes("SECRET_SESSION_TOKEN"));
  assert.equal(await f.stateStore.getLastUpdateId(), null);
});

test("Expired disclosure buttons are renewed by monitoring an otherwise unchanged workflow", async t => {
  const f = await disclosureCallbacks(t);
  const oldTicket = decodeDisclosureCallback(f.approve)!.ticketId;
  const old = await f.stateStore.getDisclosureTicket(oldTicket);
  f.setTime(old!.expiresAt);
  f.adapter.startMonitoringRun((await f.stateStore.getActiveTrackings())[0]!);
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline && f.telegramApi.editedMessages.length < 2) await new Promise(resolve => setTimeout(resolve, 20));
  const refreshed = f.telegramApi.editedMessages.at(-1)!.replyMarkup!.inline_keyboard[0]![0]!.callback_data!;
  assert.notEqual(refreshed, f.approve);
  const ticket = await f.stateStore.getDisclosureTicket(decodeDisclosureCallback(refreshed)!.ticketId);
  assert(ticket!.expiresAt > f.getTime());
});

test("Disclosure inspection finds a waiting step after an independent running step", async t => {
  const f = createDisclosureFixture(t);
  f.mockWfRun.stepInstances.unshift({ ...f.mockWfRun.stepInstances[0]!, stepId: "independent", operationRunId: "local-running", statusReason: { kind: "RunningStep", code: "running", message: "Running" } });
  f.platform.opRuns.set("local-running", { ...f.mockOpRun, id: "local-running", status: "Running" });
  await f.stateStore.saveActiveTracking({ workflowRunId: f.mockWfRun.id, chatId: 12345, messageId: 500,
    lastStatus: "Running", lastMessageUpdatedAt: 1000 });
  await f.adapter.resumeStateOnStartup();
  assert(f.telegramApi.editedMessages.some(m => m.text.includes("طلب موافقة إفصاح خارجي")));
});
