import { setTimeout as delay } from "node:timers/promises";
import type {
  TelegramApiResponse,
  TelegramFileResult,
  TelegramInlineKeyboardMarkup,
  TelegramMessage,
  TelegramUpdate,
} from "./types.js";

export interface TelegramApiClient {
  getUpdates(options?: {
    offset?: number | undefined;
    timeout?: number | undefined;
    limit?: number | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<TelegramUpdate[]>;

  getFile(fileId: string): Promise<TelegramFileResult>;

  downloadFile(filePath: string): Promise<Buffer>;

  sendMessage(options: {
    chatId: number;
    text: string;
    replyMarkup?: TelegramInlineKeyboardMarkup | undefined;
  }): Promise<TelegramMessage>;

  editMessageText(options: {
    chatId: number;
    messageId: number;
    text: string;
    replyMarkup?: TelegramInlineKeyboardMarkup | undefined;
  }): Promise<TelegramMessage | boolean>;

  sendDocument(options: {
    chatId: number;
    document: Buffer;
    fileName: string;
    caption?: string | undefined;
  }): Promise<TelegramMessage>;

  answerCallbackQuery(options: {
    callbackQueryId: string;
    text?: string | undefined;
  }): Promise<boolean>;
}

export class TelegramApiError extends Error {
  constructor(public readonly statusCode: number, public readonly retryAfterSeconds = 1, public readonly messageMissing = false) {
    super(`Telegram request failed (HTTP ${statusCode})`);
  }
}

export class HttpTelegramApiClient implements TelegramApiClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private blockedUntil = 0;

  constructor(options: { baseUrl: string; token: string }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
  }

  private async waitForCapacity(signal?: AbortSignal): Promise<void> {
    while (this.blockedUntil > Date.now()) await delay(this.blockedUntil - Date.now(), undefined, signal ? { signal } : {});
  }

  private async callApi<T>(method: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    await this.waitForCapacity(signal);
    const url = `${this.baseUrl}/bot${this.token}/${method}`;
    let response: Response;
    try {
      const init: RequestInit = {
        method: "POST",
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(140_000)]) : AbortSignal.timeout(30_000),
      };
      response = await fetch(url, init);
    } catch (error) {
      throw new TelegramApiError(503);
    }

    let data: TelegramApiResponse<T>;
    try {
      data = (await response.json()) as TelegramApiResponse<T>;
    } catch {
      throw new Error(`Telegram API ${method} returned invalid JSON (HTTP ${response.status})`);
    }

    if (!data.ok || data.result === undefined) {
      if (method === "editMessageText" && data.description?.includes("message is not modified")) return true as T;
      if ((data.error_code ?? response.status) === 429) this.blockedUntil = Date.now() + (data.parameters?.retry_after ?? 1) * 1000;
      throw new TelegramApiError(data.error_code ?? response.status, data.parameters?.retry_after ?? 1, method === "editMessageText" && !!data.description?.includes("message to edit not found"));
    }

    return data.result;
  }

  async getUpdates(options?: {
    offset?: number | undefined;
    timeout?: number | undefined;
    limit?: number | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<TelegramUpdate[]> {
    const payload: Record<string, unknown> = {};
    if (options?.offset !== undefined) payload.offset = options.offset;
    if (options?.timeout !== undefined) payload.timeout = options.timeout;
    if (options?.limit !== undefined) payload.limit = options.limit;

    return this.callApi<TelegramUpdate[]>("getUpdates", payload, options?.signal);
  }

  async getFile(fileId: string): Promise<TelegramFileResult> {
    return this.callApi<TelegramFileResult>("getFile", { file_id: fileId });
  }

  async downloadFile(filePath: string): Promise<Buffer> {
    const cleanPath = filePath.replace(/^\/+/, "");
    const url = `${this.baseUrl}/file/bot${this.token}/${cleanPath}`;
    let response: Response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new TelegramApiError(503);
    }

    if (!response.ok) {
      throw new TelegramApiError(response.status);
    }

    const chunks: Uint8Array[] = [];
    let size = 0;
    if (!response.body) throw new TelegramApiError(502);
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 20 * 1024 * 1024) throw new TelegramApiError(413);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async sendMessage(options: {
    chatId: number;
    text: string;
    replyMarkup?: TelegramInlineKeyboardMarkup | undefined;
  }): Promise<TelegramMessage> {
    const payload: Record<string, unknown> = {
      chat_id: options.chatId,
      text: options.text,
    };
    if (options.replyMarkup) {
      payload.reply_markup = options.replyMarkup;
    }
    return this.callApi<TelegramMessage>("sendMessage", payload);
  }

  async editMessageText(options: {
    chatId: number;
    messageId: number;
    text: string;
    replyMarkup?: TelegramInlineKeyboardMarkup | undefined;
  }): Promise<TelegramMessage | boolean> {
    const payload: Record<string, unknown> = {
      chat_id: options.chatId,
      message_id: options.messageId,
      text: options.text,
    };
    if (options.replyMarkup) {
      payload.reply_markup = options.replyMarkup;
    }
    return this.callApi<TelegramMessage | boolean>("editMessageText", payload);
  }

  async sendDocument(options: {
    chatId: number;
    document: Buffer;
    fileName: string;
    caption?: string | undefined;
  }): Promise<TelegramMessage> {
    await this.waitForCapacity();
    const url = `${this.baseUrl}/bot${this.token}/sendDocument`;
    const formData = new FormData();
    formData.append("chat_id", String(options.chatId));
    formData.append("document", new Blob([new Uint8Array(options.document)]), options.fileName);
    if (options.caption) {
      formData.append("caption", options.caption);
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        body: formData,
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      throw new TelegramApiError(503);
    }

    let data: TelegramApiResponse<TelegramMessage>;
    try {
      data = (await response.json()) as TelegramApiResponse<TelegramMessage>;
    } catch {
      throw new Error(`Telegram sendDocument returned invalid JSON (HTTP ${response.status})`);
    }

    if (!data.ok || !data.result) {
      if ((data.error_code ?? response.status) === 429) this.blockedUntil = Date.now() + (data.parameters?.retry_after ?? 1) * 1000;
      throw new TelegramApiError(data.error_code ?? response.status, data.parameters?.retry_after ?? 1);
    }

    return data.result;
  }

  async answerCallbackQuery(options: {
    callbackQueryId: string;
    text?: string | undefined;
  }): Promise<boolean> {
    const payload: Record<string, unknown> = {
      callback_query_id: options.callbackQueryId,
    };
    if (options.text) {
      payload.text = options.text;
    }
    return this.callApi<boolean>("answerCallbackQuery", payload);
  }
}
