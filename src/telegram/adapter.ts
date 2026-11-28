import { createHash } from "node:crypto";
import { TelegramApiError, type TelegramApiClient } from "./api-client.js";
import type { TelegramConfig } from "./config.js";
import type { PlatformClient, PdfExtractionMode } from "./platform-client.js";
import { PlatformAuthorizationError, PlatformError } from "./platform-client.js";
import type { TelegramStateStore, WorkflowTracking } from "./state-store.js";
import type {
  TelegramCallbackQuery,
  TelegramInlineKeyboardMarkup,
  TelegramMessage,
  TelegramUpdate,
} from "./types.js";
import { setTimeout as delay } from "node:timers/promises";
import { createUuidV7 } from "../shared/identity.js";
import type { WorkflowRunView } from "../workflows/service.js";
import {
  type DisclosureAuditOutcome,
  type DisclosureDecisionTicket,
  computeDecisionSignature,
  decodeDisclosureCallback,
  encodeDisclosureCallback,
  formatDisclosureCard,
  verifyDecisionSignature,
} from "./disclosure.js";

const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024; // 20 MB Telegram bot getFile limit
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB Telegram sendDocument limit
const PROGRESS_THROTTLE_MS = 1500;

export interface TelegramAdapterDependencies {
  config: TelegramConfig;
  telegramApi: TelegramApiClient;
  platform: PlatformClient;
  stateStore: TelegramStateStore;
  clock?: (() => number) | undefined;
  monitorIntervalMs?: number | undefined;
}

export class TelegramAdapter {
  private readonly config: TelegramConfig;
  private readonly telegramApi: TelegramApiClient;
  private readonly platform: PlatformClient;
  private readonly stateStore: TelegramStateStore;
  private readonly clock: () => number;
  private readonly monitorIntervalMs: number;

  private isRunning = false;
  private abortController: AbortController | null = null;
  private activePollingPromise: Promise<void> | null = null;
  private readonly activeMonitors = new Map<string, { controller: AbortController; promise: Promise<void> }>();

  constructor(dependencies: TelegramAdapterDependencies) {
    this.config = dependencies.config;
    this.telegramApi = dependencies.telegramApi;
    this.platform = dependencies.platform;
    this.stateStore = dependencies.stateStore;
    this.clock = dependencies.clock ?? (() => Date.now());
    this.monitorIntervalMs = dependencies.monitorIntervalMs ?? 1000;
  }

  isAuthorizedOwner(senderId: number | undefined, chatType: string | undefined): boolean {
    if (!this.config.ownerUserId) return false;
    if (chatType !== "private") return false;
    return senderId === this.config.ownerUserId;
  }

  async processUpdate(update: TelegramUpdate): Promise<void> {
    const lastUpdateId = await this.stateStore.getLastUpdateId();
    if (lastUpdateId !== null && update.update_id <= lastUpdateId) return;

    if (update.message) {
      await this.handleMessage(update.update_id, update.message);
    } else if (update.callback_query) {
      await this.handleCallbackQuery(update.update_id, update.callback_query);
    }
    await this.stateStore.setLastUpdateId(update.update_id);
  }

  private async handleMessage(updateId: number, message: TelegramMessage): Promise<void> {
    const senderId = message.from?.id;
    const chatType = message.chat.type;
    const chatId = message.chat.id;

    if (!this.isAuthorizedOwner(senderId, chatType)) {
      if (chatType === "private") {
        await this.telegramApi.sendMessage({
          chatId,
          text: "⛔ Access denied: You are not authorized to use this bot.",
        }).catch(() => {});
      }
      return;
    }

    const text = message.text?.trim() ?? "";
    const normalizedText = text.toLowerCase();
    const freeTextPatterns = [
      "/approve", "approve", "موافقة", "موافق", "yes", "نعم", "قبول",
      "/reject", "reject", "رفض", "ارفض", "no", "لا", "الغاء", "إلغاء",
    ];
    if (freeTextPatterns.includes(normalizedText) || text.startsWith("/approve") || text.startsWith("/reject")) {
      await this.recordAudit(normalizedText.includes("reject") || ["رفض", "ارفض", "no", "لا", "الغاء", "إلغاء"].includes(normalizedText) ? "reject" : "approve", "tampered", { senderId, chatId, reason: "free_text_decision" });
      await this.telegramApi.sendMessage({
        chatId,
        text: "⚠️ لا يمكن قبول قرارات الإفصاح عبر الرسائل النصية. يرجى استخدام الأزرار التفاعلية الموقعة المرفقة ببطاقة الإفصاح للموافقة أو الرفض الصريح.",
      });
      return;
    }

    if (text === "/start") {
      await this.handleStartCommand(chatId);
      return;
    }

    if (text === "/status") {
      await this.handleStatusCommand(chatId);
      return;
    }

    if (text === "/help" || text === "/ocr") {
      await this.handleHelpCommand(chatId);
      return;
    }

    if (message.document) {
      await this.handleDocumentUpload(updateId, chatId, message);
      return;
    }

    await this.telegramApi.sendMessage({
      chatId,
      text: "👋 Send me a PDF document to run the workflow pipeline, or type /status to check system health.",
    });
  }

  private async handleStartCommand(chatId: number): Promise<void> {
    try {
      await this.platform.ensureSession();
      await this.telegramApi.sendMessage({
        chatId,
        text: [
          "👋 *Welcome to Personal Platform Bot!*",
          "",
          "You can upload documents to execute automated processing workflows and download verified results.",
          "",
          "Commands:",
          "• `/status` - Check platform service readiness",
          "• `/help` - View usage instructions",
          "",
          "Send a PDF file to begin. For a scanned PDF, attach it with /ocr in the file caption.",
        ].join("\n"),
      });
    } catch (error) {
      await this.handlePlatformError(chatId, error);
    }
  }

  private async handleStatusCommand(chatId: number): Promise<void> {
    try {
      const status = await this.platform.getStatus();
      const dbStatus = status.services?.database ?? "unknown";
      const cacheStatus = status.services?.cache ?? "unknown";
      const migration = status.databaseMigration ?? "none";

      await this.telegramApi.sendMessage({
        chatId,
        text: [
          `📊 *Platform Status*: \`${status.status}\``,
          `• Database: \`${dbStatus}\``,
          `• Cache: \`${cacheStatus}\``,
          `• Migration: \`${migration}\``,
        ].join("\n"),
      });
    } catch (error) {
      await this.handlePlatformError(chatId, error);
    }
  }

  private async handleHelpCommand(chatId: number): Promise<void> {
    await this.telegramApi.sendMessage({
      chatId,
      text: [
        "📖 *Personal Platform Help*",
        "",
        "1. Send a text-based PDF document as an attachment.",
        "For a scanned PDF (صور), write /ocr in the caption of that same attachment to run Arabic/English OCR.",
        "2. The bot ingests the file and automatically starts the PDF-to-Markdown workflow.",
        "3. You can monitor progress and use inline buttons to Hold, Resume, or Cancel the workflow.",
        "4. Once finished, the Markdown result will be sent back directly.",
      ].join("\n"),
    });
  }

  private async handleDocumentUpload(
    updateId: number,
    chatId: number,
    message: TelegramMessage,
  ): Promise<void> {
    const doc = message.document;
    if (!doc) return;

    if (doc.file_size !== undefined && doc.file_size > MAX_DOWNLOAD_BYTES) {
      await this.telegramApi.sendMessage({
        chatId,
        text: `⚠️ File size (${Math.round(doc.file_size / (1024 * 1024))} MB) exceeds the Telegram Bot download limit of 20 MB.`,
      });
      return;
    }

    const progressMsg = await this.telegramApi.sendMessage({
      chatId,
      text: "📥 Downloading file from Telegram...",
    });

    try {
      // Re-check the platform grant before fetching owner content from Telegram.
      await this.platform.getCapabilities();
      const fileInfo = await this.telegramApi.getFile(doc.file_id);
      if (!fileInfo.file_path) {
        throw new PlatformError("telegram_file_unavailable", "Telegram did not provide a downloadable file");
      }

      const fileBuffer = await this.telegramApi.downloadFile(fileInfo.file_path);

      if (fileBuffer.length > MAX_DOWNLOAD_BYTES) {
        await this.telegramApi.editMessageText({
          chatId,
          messageId: progressMsg.message_id,
          text: "⚠️ Downloaded file exceeds maximum allowed size (20 MB).",
        });
        return;
      }

      await this.telegramApi.editMessageText({
        chatId,
        messageId: progressMsg.message_id,
        text: "📦 Ingesting file into Platform...",
      });

      const { createHash } = await import("node:crypto");
      const sha256 = createHash("sha256").update(fileBuffer).digest("hex");
      const mediaType = doc.mime_type || "application/pdf";
      const filename = doc.file_name || "document.pdf";

      const uploadIdempotencyKey = `tg-upload-${this.config.clientInstanceId}-${updateId}`;
      const finIdempotencyKey = `tg-fin-${this.config.clientInstanceId}-${updateId}`;

      const session = await this.platform.createIngestionSession({
        idempotencyKey: uploadIdempotencyKey,
        mediaType,
        byteSize: fileBuffer.length,
        sha256,
        filename,
      });

      const ingestion = await this.platform.getIngestionRequest(session.id);
      if (ingestion.status === "AwaitingUpload") {
        await this.platform.uploadPayload(session.id, fileBuffer, `${uploadIdempotencyKey}-content`, mediaType);
        await this.platform.finalizeIngestion(session.id, finIdempotencyKey);
      } else if (ingestion.status === "Uploaded") {
        await this.platform.finalizeIngestion(session.id, finIdempotencyKey);
      }

      const artifactId = await this.platform.waitForIngestion(session.id, 60_000);

      const firstToken = message.caption?.trim().split(/\s+/)[0]?.toLowerCase();
      const mode: PdfExtractionMode = firstToken === "/ocr" ? "ocr" : "digital";
      await this.telegramApi.editMessageText({
        chatId,
        messageId: progressMsg.message_id,
        text: mode === "ocr"
          ? "⚙️ Starting scanned PDF OCR to Markdown Workflow..."
          : "⚙️ Starting digital PDF to Markdown Workflow...",
      });

      const workflowDefinitionId = await this.platform.ensureDefaultPdfWorkflow(mode);
      const wfIdempotencyKey = `tg-wf-${this.config.clientInstanceId}-${updateId}`;

      const run = await this.platform.startWorkflowRun({
        idempotencyKey: wfIdempotencyKey,
        workflowDefinitionId,
        inputs: { inputPdf: artifactId },
        policies: { priority: "Interactive" },
      });

      const tracking: WorkflowTracking = {
        workflowRunId: run.id,
        chatId,
        messageId: progressMsg.message_id,
        lastStatus: run.status,
        lastStepId: run.currentStepId,
        lastMessageUpdatedAt: this.clock(),
      };
      await this.stateStore.saveActiveTracking(tracking);

      this.startMonitoringRun(tracking);
      await this.renderRun(tracking, run);
    } catch (error) {
      await this.handlePlatformError(chatId, error, progressMsg.message_id);
      if (this.isRetryableError(error)) throw error;
    }
  }

  private async answerCallbackQuery(options: { callbackQueryId: string; text?: string }): Promise<void> {
    // A callback acknowledgement is presentation only; expired queries must not poison polling.
    await this.telegramApi.answerCallbackQuery(options).catch(() => {});
  }

  private isRetryableError(error: unknown): boolean {
    if (error instanceof TelegramApiError) return error.statusCode === 429 || error.statusCode >= 500;
    if (error instanceof PlatformError) return error.code === "api_unavailable" || error.code === "ingestion_timeout" || (error.statusCode ?? 0) >= 500;
    return true;
  }

  private async handleCallbackQuery(
    updateId: number,
    callbackQuery: TelegramCallbackQuery,
  ): Promise<void> {
    const data = callbackQuery.data ?? "";
    if (data.startsWith("disc:")) {
      await this.handleDisclosureCallback(updateId, callbackQuery);
      return;
    }

    const senderId = callbackQuery.from.id;
    const chatType = callbackQuery.message?.chat.type;
    const chatId = callbackQuery.message?.chat.id;
    const messageId = callbackQuery.message?.message_id;

    if (!this.isAuthorizedOwner(senderId, chatType)) {
      await this.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "Unauthorized",
      });
      return;
    }

    const parts = data.split(":");
    const prefix = parts[0];
    const action = parts[1];
    const runId = parts[2];
    const stepId = parts[3];

    if (prefix !== "wf" || !action || !runId) {
      await this.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "Unknown action",
      });
      return;
    }

    const idempotencyKey = `tg-cb-${this.config.clientInstanceId}-${callbackQuery.id}`;

    try {
      let updatedRun: WorkflowRunView;
      if (action === "hold") {
        updatedRun = await this.platform.holdWorkflowRun(runId, idempotencyKey);
      } else if (action === "resume") {
        updatedRun = await this.platform.resumeWorkflowRun(runId, idempotencyKey);
      } else if (action === "cancel") {
        updatedRun = await this.platform.cancelWorkflowRun(runId, idempotencyKey);
      } else if (action === "rerun" && stepId) {
        updatedRun = await this.platform.rerunWorkflowStep(runId, stepId, idempotencyKey);
      } else {
        await this.answerCallbackQuery({
          callbackQueryId: callbackQuery.id,
          text: "Unsupported action",
        });
        return;
      }

      await this.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: `Command ${action} accepted`,
      });

      if (chatId && messageId) {
        const tracking: WorkflowTracking = {
          workflowRunId: updatedRun.id,
          chatId,
          messageId,
          lastStatus: updatedRun.status,
          lastStepId: updatedRun.currentStepId,
          lastMessageUpdatedAt: this.clock(),
        };
        await this.stateStore.saveActiveTracking(tracking);

        this.startMonitoringRun(tracking);
        await this.renderRun(tracking, updatedRun);
      }
    } catch (error) {
      await this.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "Unable to apply control. Check the current workflow state and platform authorization.",
      });
      if (this.isRetryableError(error)) throw error;
    }
  }

  private getDecisionSigningSecret(): string {
    return this.config.botToken ?? this.config.clientCredential;
  }

  private async recordAudit(
    action: "approve" | "reject",
    outcome: DisclosureAuditOutcome,
    options: {
      operationRunId?: string | undefined;
      planId?: string | undefined;
      senderId?: number | undefined;
      chatId?: number | undefined;
      reason?: string | undefined;
    } = {},
  ): Promise<void> {
    await this.stateStore.recordDisclosureAudit({
      id: createUuidV7(),
      occurredAt: this.clock(),
      operationRunId: options.operationRunId ?? "unknown",
      planId: options.planId,
      action,
      outcome,
      ownerUserId: options.senderId,
      chatId: options.chatId,
      clientInstanceId: this.config.clientInstanceId,
      reason: options.reason,
    });
  }

  private async handleDisclosureCallback(updateId: number, callbackQuery: TelegramCallbackQuery): Promise<void> {
    const senderId = callbackQuery.from.id;
    const chatType = callbackQuery.message?.chat.type;
    const chatId = callbackQuery.message?.chat.id;
    const messageId = callbackQuery.message?.message_id;
    const data = callbackQuery.data ?? "";
    const decoded = decodeDisclosureCallback(data);

    // 1. Owner & Chat Check (Must be Owner and in private chat)
    if (!this.isAuthorizedOwner(senderId, chatType)) {
      await this.recordAudit(decoded?.action ?? "approve", "unauthorized", {
        senderId, chatId,
        reason: chatType !== "private" ? "non_private_chat" : "non_owner_sender",
      });
      await this.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "⛔ غير مصرح لك بتنفيذ هذا الإجراء.",
      });
      return;
    }

    // 2. Decode Callback Data
    if (!decoded) {
      await this.recordAudit("approve", "tampered", {
        senderId,
        chatId,
        reason: "invalid_callback_format",
      });
      await this.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "⚠️ طلب غير صالح.",
      });
      return;
    }

    // 3. Lookup Ticket
    const ticket = await this.stateStore.getDisclosureTicket(decoded.ticketId);
    if (!ticket) {
      await this.recordAudit(decoded.action, "tampered", {
        senderId,
        chatId,
        reason: "ticket_not_found",
      });
      await this.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "⚠️ تذكرة القرار غير موجودة أو منتهية.",
      });
      return;
    }

    // 4. Action Match Check
    if (ticket.action !== decoded.action || ticket.ownerUserId !== senderId) {
      await this.recordAudit(decoded.action, "tampered", {
        operationRunId: ticket.operationRunId,
        planId: ticket.planId,
        senderId,
        chatId,
        reason: "action_mismatch",
      });
      await this.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "⚠️ طلب غير متطابق.",
      });
      return;
    }

    // 5. Signature Verification (HMAC constant-time check)
    const validSig = verifyDecisionSignature(this.getDecisionSigningSecret(), ticket, decoded.sig);
    if (!validSig) {
      await this.recordAudit(ticket.action, "tampered", {
        operationRunId: ticket.operationRunId,
        planId: ticket.planId,
        senderId,
        chatId,
        reason: "invalid_signature",
      });
      await this.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "⚠️ التوقيع غير صالح أو تم التعديل عليه.",
      });
      return;
    }

    // 6. Expiration Check
    const now = this.clock();
    const resumingDecision = ticket.consumed && ticket.decisionUpdateId === updateId;
    if (!resumingDecision && now >= ticket.expiresAt) {
      await this.recordAudit(ticket.action, "expired", {
        operationRunId: ticket.operationRunId,
        planId: ticket.planId,
        senderId,
        chatId,
        reason: "ticket_expired",
      });
      await this.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "⚠️ انتهت صلاحية هذا القرار (Expired).",
      });
      return;
    }

    // 7. Owner Session Check via Trusted Platform
    let sessionToken: string;
    try {
      sessionToken = await this.platform.ensureSession();
    } catch (sessionError) {
      await this.recordAudit(ticket.action, sessionError instanceof PlatformAuthorizationError ? "unauthorized" : "failed", {
        operationRunId: ticket.operationRunId, planId: ticket.planId,
        senderId, chatId, reason: "session_unavailable_or_revoked",
      });
      if (!(sessionError instanceof PlatformAuthorizationError)) throw sessionError;
      await this.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "⛔ تعذر التحقق من جلسة المالك أو تم سحب الصلاحيات.",
      });
      return;
    }

    const currentHash = createHash("sha256").update(sessionToken).digest("hex").slice(0, 16);
    if (!resumingDecision && currentHash !== ticket.ownerSessionTokenHash) {
      await this.recordAudit(ticket.action, "unauthorized", {
        operationRunId: ticket.operationRunId,
        planId: ticket.planId,
        senderId,
        chatId,
        reason: "session_mismatch",
      });
      await this.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "⚠️ انتهت صلاحية جلسة المالك أو تغيرت. يرجى إعادة المحاولة.",
      });
      return;
    }

    // 8. Atomic Consumption of Ticket & Nonce
    const consumption = await this.stateStore.consumeDisclosureTicket(ticket.ticketId, updateId);
    if (!consumption.success) {
      await this.recordAudit(ticket.action, "replay_conflict", {
        operationRunId: ticket.operationRunId,
        planId: ticket.planId,
        senderId,
        chatId,
        reason: consumption.reason ?? "already_consumed",
      });
      await this.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "⚠️ تم استخدام هذا القرار مسبقًا أو يوجد طلب متزامن قيد التنفيذ.",
      });
      return;
    }

    // 9. Execute Decision via Platform Interface
    const idempotencyKey = `tg-disc-${ticket.action}-${this.config.clientInstanceId}-${ticket.ticketId}`;
    await this.recordAudit(ticket.action, "pending", {
      operationRunId: ticket.operationRunId, planId: ticket.planId, senderId, chatId,
      reason: "decision_dispatch",
    });
    try {
      if (ticket.action === "approve") {
        await this.platform.approveDisclosurePlan({
          operationRunId: ticket.operationRunId,
          nonce: ticket.nonce,
          expectedVersion: ticket.expectedVersion,
          idempotencyKey,
        });
        await this.recordAudit("approve", "allowed", {
          operationRunId: ticket.operationRunId,
          planId: ticket.planId,
          senderId,
          chatId,
        });
        await this.answerCallbackQuery({
          callbackQueryId: callbackQuery.id,
          text: "✅ تمت الموافقة على خطة الإفصاح بنجاح.",
        });
      } else {
        await this.platform.cancelOperationRun(
          ticket.operationRunId,
          idempotencyKey,
          "Owner rejected external disclosure plan via Telegram",
          { nonce: ticket.nonce, expectedVersion: ticket.expectedVersion },
        );
        await this.recordAudit("reject", "rejected", {
          operationRunId: ticket.operationRunId,
          planId: ticket.planId,
          senderId,
          chatId,
        });
        await this.answerCallbackQuery({
          callbackQueryId: callbackQuery.id,
          text: "❌ تم رفض خطة الإفصاح وإلغاء العملية.",
        });
      }
    } catch (error) {
      await this.handleDisclosurePlatformError(callbackQuery, ticket, error);
      const isDomainTerminal =
        (error instanceof PlatformError && (error.statusCode === 409 || error.statusCode === 403 || error.statusCode === 400 || error.code === "disclosure_approval_conflict"))
        || error instanceof PlatformAuthorizationError;
      if (!isDomainTerminal) {
        throw error;
      }
    }

    await this.stateStore.completeDisclosureTicket(ticket.ticketId);

    // 10. Update Workflow Tracking & Message from Read Model
    if (ticket.workflowRunId && chatId && messageId) {
      try {
        const updatedRun = await this.platform.getWorkflowRun(ticket.workflowRunId);
        const tracking: WorkflowTracking = {
          workflowRunId: updatedRun.id,
          chatId,
          messageId,
          lastStatus: updatedRun.status,
          lastStepId: updatedRun.currentStepId,
          lastMessageUpdatedAt: this.clock(),
        };
        await this.stateStore.saveActiveTracking(tracking);
        this.startMonitoringRun(tracking);
        await this.renderRun(tracking, updatedRun);
      } catch {
        // Monitoring loop will recover tracking
      }
    }
  }

  private async handleDisclosurePlatformError(
    callbackQuery: TelegramCallbackQuery,
    ticket: DisclosureDecisionTicket,
    error: unknown,
  ): Promise<void> {
    const isConflict =
      error instanceof PlatformError && (error.code === "disclosure_approval_conflict" || error.statusCode === 409);
    const isUnauthorized =
      error instanceof PlatformAuthorizationError
      || (error instanceof PlatformError && error.statusCode === 403);

    const outcome: DisclosureAuditOutcome = isConflict
      ? "version_conflict"
      : isUnauthorized
      ? "unauthorized"
      : "failed";

    await this.recordAudit(ticket.action, outcome, {
      operationRunId: ticket.operationRunId,
      planId: ticket.planId,
      senderId: callbackQuery.from.id,
      chatId: callbackQuery.message?.chat.id,
      reason: isConflict ? "disclosure_approval_conflict" : isUnauthorized ? "authorization_failed" : "platform_error",
    });

    let messageText = "⚠️ تعذر إرسال القرار إلى المنصة. يرجى إعادة المحاولة لاحقًا.";
    if (isConflict) {
      messageText = "⚠️ تعارض في الإصدار أو تغيرت خطة الإفصاح (VersionConflict).";
    } else if (isUnauthorized) {
      messageText = "⛔ تم رفض الإجراء: تم سحب أو انتهاء صلاحيات الاعتماد.";
    }

    await this.answerCallbackQuery({
      callbackQueryId: callbackQuery.id,
      text: messageText,
    });
  }

  private async renderRun(tracking: WorkflowTracking, run: WorkflowRunView): Promise<void> {
    let text = this.formatRunStatus(run);
    let replyMarkup = this.buildKeyboardForRun(run) ?? { inline_keyboard: [] };

    tracking.disclosureExpiresAt = undefined;
    const candidateSteps = run.stepInstances.filter(
      (s) =>
        (s.status === "AwaitingApproval" ||
          s.statusReason?.code === "operation_awaitingapproval" ||
          s.status === "Running") &&
        s.operationRunId,
    );

    for (const awaitingStep of candidateSteps) {
      if (!awaitingStep.operationRunId || !this.config.ownerUserId) continue;
      try {
        const opRun = await this.platform.getOperationRun(awaitingStep.operationRunId);
        if (opRun.status === "AwaitingApproval" && opRun.disclosurePlan) {
          text = formatDisclosureCard(opRun.disclosurePlan, opRun, run.id);
          if (this.config.localWebUrl) text += `\n\nعرض الحالة في Web: ${this.config.localWebUrl}/?operationRunId=${encodeURIComponent(opRun.id)}`;
          const sessionToken = await this.platform.ensureSession();
          const sessionTokenHash = createHash("sha256").update(sessionToken).digest("hex").slice(0, 16);
          const now = this.clock();
          const expiresAt = now + 5 * 60 * 1000;
          const signingSecret = this.getDecisionSigningSecret();

          const createButton = async (action: "approve" | "reject", buttonText: string) => {
            const ticketId = createUuidV7().replaceAll("-", "");
            const sig = computeDecisionSignature(signingSecret, {
              ticketId,
              action,
              operationRunId: opRun.id,
              planId: opRun.disclosurePlan!.operationRunId,
              nonce: opRun.disclosurePlan!.nonce,
              expectedVersion: opRun.resourceVersion,
              ownerUserId: this.config.ownerUserId!,
              ownerSessionTokenHash: sessionTokenHash,
              expiresAt,
            });
            await this.stateStore.saveDisclosureTicket({
              ticketId,
              action,
              operationRunId: opRun.id,
              planId: opRun.disclosurePlan!.operationRunId,
              workflowRunId: run.id,
              nonce: opRun.disclosurePlan!.nonce,
              expectedVersion: opRun.resourceVersion,
              ownerUserId: this.config.ownerUserId!,
              ownerSessionTokenHash: sessionTokenHash,
              createdAt: now,
              expiresAt,
              signature: sig,
              consumed: false,
            });
            return {
              text: buttonText,
              callback_data: encodeDisclosureCallback(action, ticketId, sig),
            };
          };

          const approveBtn = await createButton("approve", "✅ موافقة");
          const rejectBtn = await createButton("reject", "❌ رفض");
          replyMarkup = { inline_keyboard: [[approveBtn, rejectBtn]] };
          tracking.disclosureExpiresAt = expiresAt;
          break;
        }
      } catch {
        // Retry disclosure inspection even if the workflow projection stays unchanged.
        tracking.disclosureExpiresAt = this.clock() + 60_000;
      }
    }

    try {
      await this.telegramApi.editMessageText({ chatId: tracking.chatId, messageId: tracking.messageId, text, replyMarkup });
    } catch (error) {
      if (!(error instanceof TelegramApiError) || !error.messageMissing) throw error;
      const replacement = await this.telegramApi.sendMessage({ chatId: tracking.chatId, text, replyMarkup });
      tracking.messageId = replacement.message_id;
      await this.stateStore.saveActiveTracking(tracking);
    }
  }

  startMonitoringRun(initialTracking: WorkflowTracking): void {
    // One monitor per run; callbacks update the stored projection it reads.
    if (initialTracking.chatId !== this.config.ownerUserId || this.activeMonitors.has(initialTracking.workflowRunId)) return;
    const controller = new AbortController();
    const promise = (async () => {
      let tracking = { ...initialTracking };
      while (!controller.signal.aborted) {
        await delay(this.monitorIntervalMs, undefined, { signal: controller.signal }).catch(() => {});
        if (controller.signal.aborted) break;
        try {
          const stored = (await this.stateStore.getActiveTrackings()).find(t => t.workflowRunId === tracking.workflowRunId);
          if (stored) tracking = stored;
          const run = await this.platform.getWorkflowRun(tracking.workflowRunId);
          if (controller.signal.aborted) break;
          const criticalDisplay = JSON.stringify({ status: run.status, step: run.currentStepId,
            phase: run.progress?.phase, unit: run.progress?.unit, total: run.progress?.total,
            hold: run.holdRequested, reason: run.statusReason, error: run.error,
            steps: run.stepInstances.map(s => [s.stepId, s.status, s.generation, s.statusReason]) });
          const text = this.formatRunStatus(run);
          const criticalChanged = criticalDisplay !== tracking.lastCriticalDisplay;
          const now = this.clock();
          if ((text !== tracking.lastRenderedText || (tracking.disclosureExpiresAt !== undefined && now >= tracking.disclosureExpiresAt - 30_000)) && (criticalChanged || !tracking.channelPressureUntil || now >= tracking.channelPressureUntil)) {
            await this.renderRun(tracking, run);
            tracking.lastStatus = run.status;
            tracking.lastStepId = run.currentStepId;
            tracking.lastCriticalDisplay = criticalDisplay;
            tracking.lastRenderedText = text;
            tracking.lastMessageUpdatedAt = now;
            await this.stateStore.saveActiveTracking(tracking);
          }
          if (run.status === "Succeeded" || run.status === "Failed" || run.status === "Cancelled") {
            if (run.status === "Succeeded") await this.deliverWorkflowResult(tracking.chatId, run);
            await this.stateStore.removeActiveTracking(tracking.workflowRunId);
            break;
          }
        } catch (error) {
          if (error instanceof PlatformError && error.code === "workflow_run_not_found") {
            await this.stateStore.removeActiveTracking(tracking.workflowRunId).catch(() => {});
            break;
          }
          if (error instanceof PlatformAuthorizationError) {
            await this.handlePlatformError(tracking.chatId, error).catch(() => {});
            break; // Keep durable tracking for a later authorized restart.
          }
          if (error instanceof TelegramApiError && error.statusCode === 429) {
            tracking.channelPressureUntil = this.clock() + Math.max(PROGRESS_THROTTLE_MS, error.retryAfterSeconds * 1000);
            await this.stateStore.saveActiveTracking(tracking).catch(() => {});
            await delay(Math.max(PROGRESS_THROTTLE_MS, error.retryAfterSeconds * 1000), undefined, { signal: controller.signal }).catch(() => {});
          }
          // Transport/delivery errors retain tracking and retry without requiring restart.
        }
      }
    })().finally(() => { this.activeMonitors.delete(initialTracking.workflowRunId); });
    this.activeMonitors.set(initialTracking.workflowRunId, { controller, promise });
  }

  private async deliverWorkflowResult(chatId: number, run: WorkflowRunView): Promise<void> {
    const markdownArtifactId = run.outputManifest?.outputs.markdown;

    if (!markdownArtifactId) {
      await this.telegramApi.sendMessage({
        chatId,
        text: "✅ Workflow completed successfully. No downloadable output port found.",
      });
      return;
    }

    const artifact = await this.platform.getArtifact(markdownArtifactId);
    if (artifact.disposition !== "Available" || !artifact.contentDescriptor) {
      throw new PlatformError("artifact_not_available", "The output Artifact content is unavailable", 404);
    }
    const sizeBytes = artifact.contentDescriptor.sizeBytes;
    // A new bounded, one-use grant is required after expiry, consumption, or a failed delivery.
    const grant = await this.platform.createDownloadGrant(markdownArtifactId,
      `tg-dl-${this.config.clientInstanceId}-${run.id}-${createUuidV7()}`, Math.max(1, sizeBytes));
    if (sizeBytes > MAX_UPLOAD_BYTES) {
      const localUrl = this.config.localApiUrl ?? "http://127.0.0.1:3000";
      await this.telegramApi.sendMessage({ chatId, text: [
        "Workflow completed. The result exceeds Telegram's 50 MB limit.",
        `Grant ID: ${grant.id}`, `Expires: ${grant.expiresAt}`,
        "Run locally with TELEGRAM_CLIENT_CREDENTIAL from your .env. The session must belong to the Telegram Client Identity.",
        `SESSION=$(curl --fail -s -X POST -H "Authorization: ClientCredential $TELEGRAM_CLIENT_CREDENTIAL" -H "Idempotency-Key: tg-local-$(date +%s)-$RANDOM" ${localUrl}/owner/sessions | python3 -c 'import sys,json; print(json.load(sys.stdin)["sessionToken"])')`,
        `curl --fail -H "Authorization: Bearer $SESSION" -H "X-Download-Token: ${grant.token}" ${localUrl}/downloads/${grant.id} -o output.md`,
      ].join("\n") });
      return;
    }
    const downloaded = await this.platform.downloadArtifact(grant.id, grant.token);
    // The renderer preserves image-only pages as comments, which contain no extracted text.
    if (!downloaded.buffer.toString("utf8").replace(/<!-- (?:page:index=|rendered-page:|image:|continued:|empty-table:|lossy-projection:)[^\r\n]* -->/g, "").trim()) {
      await this.telegramApi.sendMessage({ chatId, text: "⚠️ اكتملت خطوات المعالجة، لكن لم يُستخرج نص من الملف. قد يكون PDF مصوّرًا أو فارغًا. أعد إرسال الملف واكتب /ocr في تعليق نفس المرفق لتشغيل OCR العربي والإنجليزي. إن لم يتعرف OCR على نص، فسيظهر فشل واضح بدل نتيجة نصية فارغة." });
      return;
    }
    await this.telegramApi.sendDocument({ chatId, document: downloaded.buffer,
      fileName: "workflow-result.md", caption: "Here is your workflow output." });
  }

  formatRunStatus(run: WorkflowRunView): string {
    const statusEmoji: Record<string, string> = {
      Pending: "⏳",
      Running: "🔄",
      Held: "⏸️",
      Succeeded: "✅",
      Failed: "❌",
      Cancelled: "⏹️",
    };

    const emoji = statusEmoji[run.status] ?? "ℹ️";
    const lines = [
      `📄 *Workflow Run:* \`${run.id}\``,
      `*Status:* ${emoji} ${run.status}`,
    ];

    if (run.currentStepId) {
      const stepInstance = run.stepInstances?.find((s) => s.stepId === run.currentStepId);
      const stepState = stepInstance ? ` (${stepInstance.status})` : "";
      lines.push(`*Current Step:* \`${run.currentStepId}\`${stepState}`);
    }

    if (run.progress) {
      const completed = run.progress.completed;
      const total = run.progress.total;
      const progress = completed !== undefined && total !== undefined && total > 0
        ? `${Math.round((completed / total) * 100)}%`
        : completed !== undefined ? `${completed} ${run.progress.unit ?? "units"}` : "In progress";
      const phase = run.progress.phase ? ` - ${run.progress.phase}` : "";
      lines.push(`*Progress:* ${progress}${phase}`);
    }

    if (run.holdRequested && run.status === "Running") {
      lines.push("⚠️ *Hold Requested* (will pause at checkpoint)");
    }

    if (run.statusReason) {
      lines.push(`*Status Reason:* ${run.statusReason.message}`);
    }

    if (run.error) {
      lines.push(`*Error:* \`${run.error.code}\` - ${run.error.message}`);
    }

    return lines.join("\n");
  }

  buildKeyboardForRun(run: WorkflowRunView): TelegramInlineKeyboardMarkup | undefined {
    const buttons: { text: string; callback_data: string }[] = [];

    if (run.status === "Running" || run.status === "Pending") {
      if (!run.holdRequested) {
        buttons.push({ text: "⏸️ Hold", callback_data: `wf:hold:${run.id}` });
      }
      buttons.push({ text: "⏹️ Cancel", callback_data: `wf:cancel:${run.id}` });
    } else if (run.status === "Held") {
      buttons.push({ text: "▶️ Resume", callback_data: `wf:resume:${run.id}` });
      buttons.push({ text: "⏹️ Cancel", callback_data: `wf:cancel:${run.id}` });
    } else if (run.status === "Failed") {
      const failedStep = run.stepInstances?.find((s) => s.status === "Failed");
      if (failedStep) {
        buttons.push({
          text: `🔄 Rerun ${failedStep.stepId}`,
          callback_data: `wf:rerun:${run.id}:${failedStep.stepId}`,
        });
      }
    }

    if (buttons.length === 0) return undefined;

    return {
      inline_keyboard: [buttons],
    };
  }

  private async handlePlatformError(
    chatId: number,
    error: unknown,
    messageId?: number | undefined,
  ): Promise<void> {
    let text = "⚠️ An unexpected error occurred while communicating with the platform.";

    if (error instanceof PlatformAuthorizationError) {
      text = "⛔ Platform authorization failed: The Telegram Client Identity grant has been revoked or expired.";
    } else if (error instanceof PlatformError) {
      text = `⚠️ Platform error [${error.code}]: ${error.message}`;
    }

    if (messageId) {
      try {
        await this.telegramApi.editMessageText({ chatId, messageId, text });
        return;
      } catch {
        // Fallback to sendMessage if edit fails
      }
    }

    await this.telegramApi.sendMessage({ chatId, text });
  }

  async resumeStateOnStartup(): Promise<void> {
    const trackings = await this.stateStore.getActiveTrackings();
    for (const tracking of trackings) {
      if (tracking.chatId !== this.config.ownerUserId) continue;
      try {
        const run = await this.platform.getWorkflowRun(tracking.workflowRunId);
        await this.renderRun(tracking, run).catch(() => {});
        if (run.status === "Succeeded") {
          try {
            await this.deliverWorkflowResult(tracking.chatId, run);
            await this.stateStore.removeActiveTracking(tracking.workflowRunId);
            continue;
          } catch { /* Retry through the monitor below. */ }
        }
        this.startMonitoringRun({ ...tracking, lastStatus: run.status, lastStepId: run.currentStepId });
      } catch (error) {
        if (error instanceof PlatformError && error.code === "workflow_run_not_found") {
          await this.stateStore.removeActiveTracking(tracking.workflowRunId);
        } else {
          this.startMonitoringRun(tracking);
        }
      }
    }
  }

  async pollOnce(options?: { timeoutSeconds?: number | undefined; signal?: AbortSignal | undefined }): Promise<number> {
    const lastUpdateId = await this.stateStore.getLastUpdateId();
    const offset = lastUpdateId !== null ? lastUpdateId + 1 : undefined;
    const timeout = options?.timeoutSeconds ?? this.config.pollTimeoutSeconds;

    const updates = await this.telegramApi.getUpdates({
      timeout,
      ...(offset !== undefined ? { offset } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });

    for (const update of updates) {
      await this.processUpdate(update);
    }

    return updates.length;
  }

  async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.abortController = new AbortController();

    await this.resumeStateOnStartup();

    this.activePollingPromise = (async () => {
      while (this.isRunning && !this.abortController?.signal.aborted) {
        try {
          await this.pollOnce(this.abortController?.signal ? { signal: this.abortController.signal } : {});
        } catch (error) {
          if (this.abortController?.signal.aborted) break;
          // Wait briefly before retrying polling on network error
          await delay(2000, undefined, { signal: this.abortController!.signal }).catch(() => {});
        }
      }
    })();
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    this.abortController?.abort();
    const monitors = Array.from(this.activeMonitors.values());
    for (const monitor of monitors) {
      monitor.controller.abort();
    }
    await Promise.all(monitors.map((m) => m.promise));
    this.activeMonitors.clear();
    if (this.activePollingPromise) {
      await this.activePollingPromise;
    }
  }
}
