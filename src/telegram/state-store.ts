import type { DisclosureAuditRecord, DisclosureDecisionTicket } from "./disclosure.js";

export interface WorkflowTracking {
  workflowRunId: string;
  chatId: number;
  messageId: number;
  lastStatus: string;
  lastStepId?: string | undefined;
  lastProgressPercent?: number | undefined;
  lastMessageUpdatedAt: number;
  lastCriticalDisplay?: string | undefined;
  lastRenderedText?: string | undefined;
  channelPressureUntil?: number | undefined;
  disclosureExpiresAt?: number | undefined;
}

export interface TelegramStateStore {
  getLastUpdateId(): Promise<number | null>;
  setLastUpdateId(updateId: number): Promise<void>;
  getActiveTrackings(): Promise<WorkflowTracking[]>;
  saveActiveTracking(tracking: WorkflowTracking): Promise<void>;
  removeActiveTracking(workflowRunId: string): Promise<void>;
  saveDisclosureTicket(ticket: DisclosureDecisionTicket): Promise<void>;
  getDisclosureTicket(ticketId: string): Promise<DisclosureDecisionTicket | null>;
  consumeDisclosureTicket(ticketId: string, updateId: number): Promise<{ success: boolean; ticket?: DisclosureDecisionTicket | undefined; reason?: string | undefined }>;
  completeDisclosureTicket(ticketId: string): Promise<void>;
  recordDisclosureAudit(record: DisclosureAuditRecord): Promise<void>;
  getDisclosureAudits(operationRunId?: string | undefined): Promise<DisclosureAuditRecord[]>;
}

export class InMemoryTelegramStateStore implements TelegramStateStore {
  private lastUpdateId: number | null = null;
  private readonly trackings = new Map<string, WorkflowTracking>();
  private readonly tickets = new Map<string, DisclosureDecisionTicket>();
  private readonly audits: DisclosureAuditRecord[] = [];

  async getLastUpdateId(): Promise<number | null> {
    return this.lastUpdateId;
  }

  async setLastUpdateId(updateId: number): Promise<void> {
    this.lastUpdateId = updateId;
  }

  async getActiveTrackings(): Promise<WorkflowTracking[]> {
    return Array.from(this.trackings.values());
  }

  async saveActiveTracking(tracking: WorkflowTracking): Promise<void> {
    this.trackings.set(tracking.workflowRunId, { ...tracking });
  }

  async removeActiveTracking(workflowRunId: string): Promise<void> {
    this.trackings.delete(workflowRunId);
  }

  async saveDisclosureTicket(ticket: DisclosureDecisionTicket): Promise<void> {
    this.tickets.set(ticket.ticketId, { ...ticket });
  }

  async getDisclosureTicket(ticketId: string): Promise<DisclosureDecisionTicket | null> {
    const t = this.tickets.get(ticketId);
    return t ? { ...t } : null;
  }

  async consumeDisclosureTicket(
    ticketId: string,
    updateId: number,
  ): Promise<{ success: boolean; ticket?: DisclosureDecisionTicket | undefined; reason?: string | undefined }> {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) return { success: false, reason: "ticket_not_found" };
    if (ticket.consumed && ticket.decisionUpdateId !== updateId) return { success: false, reason: "already_consumed" };
    ticket.consumed = true;
    ticket.decisionUpdateId = updateId;
    return { success: true, ticket: { ...ticket } };
  }

  async completeDisclosureTicket(_ticketId: string): Promise<void> {}

  async recordDisclosureAudit(record: DisclosureAuditRecord): Promise<void> {
    this.audits.push({ ...record });
  }

  async getDisclosureAudits(operationRunId?: string | undefined): Promise<DisclosureAuditRecord[]> {
    if (operationRunId) {
      return this.audits.filter((a) => a.operationRunId === operationRunId);
    }
    return [...this.audits];
  }
}

export class RedisTelegramStateStore implements TelegramStateStore {
  private readonly redis: {
    get(key: string): Promise<string | null>;
    eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
    set(key: string, value: string, options?: { EX?: number; NX?: boolean }): Promise<unknown>;
    hGetAll(key: string): Promise<Record<string, string>>;
    hSet(key: string, field: string, value: string): Promise<number>;
    hDel(key: string, field: string): Promise<number>;
    del(key: string): Promise<number>;
    rPush(key: string, element: string): Promise<number>;
    lRange(key: string, start: number, stop: number): Promise<string[]>;
  };
  private readonly updateIdKey: string;
  private readonly trackingHashKey: string;
  private readonly ticketPrefix: string;
  private readonly auditListKey: string;

  constructor(
    redisClient: RedisTelegramStateStore["redis"],
    prefix = "telegram:",
  ) {
    this.redis = redisClient;
    this.updateIdKey = `${prefix}last_update_id`;
    this.trackingHashKey = `${prefix}active_runs`;
    this.ticketPrefix = `${prefix}tickets:`;
    this.auditListKey = `${prefix}audit_events`;
  }

  async getLastUpdateId(): Promise<number | null> {
    const raw = await this.redis.get(this.updateIdKey);
    if (!raw) return null;
    const num = Number(raw);
    return Number.isSafeInteger(num) ? num : null;
  }

  async setLastUpdateId(updateId: number): Promise<void> {
    await this.redis.set(this.updateIdKey, String(updateId));
  }

  async getActiveTrackings(): Promise<WorkflowTracking[]> {
    const all = await this.redis.hGetAll(this.trackingHashKey);
    const list: WorkflowTracking[] = [];
    for (const val of Object.values(all)) {
      try {
        list.push(JSON.parse(val) as WorkflowTracking);
      } catch {
        // Skip corrupted entries
      }
    }
    return list;
  }

  async saveActiveTracking(tracking: WorkflowTracking): Promise<void> {
    await this.redis.hSet(
      this.trackingHashKey,
      tracking.workflowRunId,
      JSON.stringify(tracking),
    );
  }

  async removeActiveTracking(workflowRunId: string): Promise<void> {
    await this.redis.hDel(this.trackingHashKey, workflowRunId);
  }

  async saveDisclosureTicket(ticket: DisclosureDecisionTicket): Promise<void> {
    const key = `${this.ticketPrefix}${ticket.ticketId}`;
    // Store with 15-minute TTL to prevent unbounded growth
    await this.redis.set(key, JSON.stringify(ticket), { EX: 900 });
  }

  async getDisclosureTicket(ticketId: string): Promise<DisclosureDecisionTicket | null> {
    const key = `${this.ticketPrefix}${ticketId}`;
    const raw = await this.redis.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as DisclosureDecisionTicket;
    } catch {
      return null;
    }
  }

  async consumeDisclosureTicket(
    ticketId: string,
    updateId: number,
  ): Promise<{ success: boolean; ticket?: DisclosureDecisionTicket | undefined; reason?: string | undefined }> {
    // The original Telegram update owns dispatch permanently. Re-delivery after
    // a crash retries its Platform idempotency key; other clicks cannot claim it.
    const result = await this.redis.eval(`
      local raw = redis.call('GET', KEYS[1])
      if not raw then return 'ticket_not_found' end
      local ok, ticket = pcall(cjson.decode, raw)
      if not ok then return 'corrupted_ticket' end
      local updateId = tonumber(ARGV[1])
      if ticket.consumed and ticket.decisionUpdateId ~= updateId then
        return 'already_consumed'
      end
      ticket.consumed = true
      ticket.decisionUpdateId = updateId
      local claimed = cjson.encode(ticket)
      redis.call('SET', KEYS[1], claimed)
      return claimed
    `, { keys: [`${this.ticketPrefix}${ticketId}`], arguments: [String(updateId)] });
    if (typeof result !== "string") throw new Error("Invalid disclosure claim response");
    if (!result.startsWith("{")) return { success: false, reason: result };
    return { success: true, ticket: JSON.parse(result) as DisclosureDecisionTicket };
  }

  async completeDisclosureTicket(ticketId: string): Promise<void> {
    await this.redis.eval("return redis.call('EXPIRE', KEYS[1], 900)", {
      keys: [`${this.ticketPrefix}${ticketId}`], arguments: [],
    });
  }

  async recordDisclosureAudit(record: DisclosureAuditRecord): Promise<void> {
    await this.redis.rPush(this.auditListKey, JSON.stringify(record));
  }

  async getDisclosureAudits(operationRunId?: string | undefined): Promise<DisclosureAuditRecord[]> {
    const rawList = await this.redis.lRange(this.auditListKey, 0, -1);
    const audits: DisclosureAuditRecord[] = [];
    for (const raw of rawList) {
      try {
        const item = JSON.parse(raw) as DisclosureAuditRecord;
        if (!operationRunId || item.operationRunId === operationRunId) {
          audits.push(item);
        }
      } catch {
        // Skip malformed entries
      }
    }
    return audits;
  }
}
