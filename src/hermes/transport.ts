import { StringDecoder } from "node:string_decoder";
/**
 * Hermes Channel Transport Layer
 *
 * NOTE ON ARCHITECTURE:
 * There is a strict distinction between:
 * 1. The production Hermes transport contract (HermesTransport), which an external transport adapter
 *    (e.g., messaging queue, agent runtime harness, or daemon bus) implements.
 * 2. The TestHermesTransport stub, which is an in-memory test double used exclusively for testing,
 *    deterministic scenario driving, simulating network interruptions, and verifying Hermes behavior
 *    without external infrastructure.
 */

import type { HermesTask, HermesTaskOutcome } from "./types.js";

/**
 * Interface that any transport for Hermes must satisfy.
 */
export interface HermesTransport {
  /**
   * Polls or waits for the next incoming Owner task for Hermes.
   * Returns null if no task is available within the transport poll timeout.
   */
  pollNextTask(): Promise<HermesTask | null>;

  /**
   * Publishes the final task outcome (success, failure, rejection, or awaiting approval).
   */
  publishOutcome(outcome: HermesTaskOutcome): Promise<void>;

  /**
   * Publishes an intermediate progress or lifecycle event.
   */
  publishProgress?(taskId: string, event: { type: string; payload?: unknown }): Promise<void>;
}

/**
 * In-memory test transport stub.
 * Used for testing and deterministic driving of Hermes scenarios.
 * DO NOT confuse this test stub with the actual production Hermes transport or the HermesAdapter itself.
 */
export class TestHermesTransport implements HermesTransport {
  private queue: HermesTask[] = [];
  private outcomes: Map<string, HermesTaskOutcome> = new Map();
  private progressEvents: Array<{ taskId: string; event: { type: string; payload?: unknown } }> = [];
  private disconnected: boolean = false;

  enqueueTask(task: HermesTask): void {
    this.queue.push(task);
  }

  setDisconnected(disconnected: boolean): void {
    this.disconnected = disconnected;
  }

  async pollNextTask(): Promise<HermesTask | null> {
    if (this.disconnected) {
      throw new Error("Transport disconnected: network unreachable");
    }
    return this.queue.shift() ?? null;
  }

  async publishOutcome(outcome: HermesTaskOutcome): Promise<void> {
    if (this.disconnected) {
      throw new Error("Transport disconnected: failed to publish outcome");
    }
    this.outcomes.set(outcome.taskId, outcome);
  }

  async publishProgress(taskId: string, event: { type: string; payload?: unknown }): Promise<void> {
    if (this.disconnected) {
      throw new Error("Transport disconnected: failed to publish progress");
    }
    this.progressEvents.push({ taskId, event });
  }

  getOutcome(taskId: string): HermesTaskOutcome | undefined {
    return this.outcomes.get(taskId);
  }

  getAllOutcomes(): HermesTaskOutcome[] {
    return Array.from(this.outcomes.values());
  }

  getProgressEvents(taskId?: string): Array<{ taskId: string; event: { type: string; payload?: unknown } }> {
    if (taskId) {
      return this.progressEvents.filter((e) => e.taskId === taskId);
    }
    return [...this.progressEvents];
  }

  clear(): void {
    this.queue = [];
    this.outcomes.clear();
    this.progressEvents = [];
    this.disconnected = false;
  }
}

/** Local JSON-lines bridge for an Owner-controlled Hermes runtime process. */
export class StdioHermesTransport implements HermesTransport {
  private readonly lines: AsyncGenerator<string>;
  closed = false;

  constructor(private readonly input: AsyncIterable<Buffer | string>, private readonly output: { write(text: string): unknown }) {
    this.lines = this.readLines();
  }

  private async *readLines(): AsyncGenerator<string> {
    let pending = "";
    const decoder = new StringDecoder("utf8");
    for await (const chunk of this.input) {
      pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let boundary: number;
      while ((boundary = pending.indexOf("\n")) >= 0) {
        if (boundary > 64 * 1024) throw new Error("hermes_task_too_large");
        const line = pending.slice(0, boundary).trim();
        pending = pending.slice(boundary + 1);
        if (line) yield line;
      }
      if (pending.length > 64 * 1024) throw new Error("hermes_task_too_large");
    }
    pending += decoder.end();
    if (pending.trim()) yield pending.trim();
  }

  async pollNextTask(): Promise<HermesTask | null> {
    const next = await this.lines.next();
    if (next.done) { this.closed = true; return null; }
    const task: unknown = JSON.parse(next.value);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!task || typeof task !== "object" || Array.isArray(task)) throw new Error("invalid_hermes_task");
    const record = task as Record<string, unknown>;
    if (typeof record.taskId !== "string" || record.taskId.length < 1 || record.taskId.length > 200
      || typeof record.ownerRequestId !== "string" || !uuid.test(record.ownerRequestId)
      || typeof record.kind !== "string"
      || (record.correlationId !== undefined && (typeof record.correlationId !== "string" || !uuid.test(record.correlationId)))
      || (record.causationId !== undefined && (typeof record.causationId !== "string" || !uuid.test(record.causationId)))
      || (record.causeChain !== undefined && (!Array.isArray(record.causeChain) || record.causeChain.length > 29
        || !record.causeChain.every((id) => typeof id === "string" && uuid.test(id))))) {
      throw new Error("invalid_hermes_task");
    }
    return task as HermesTask;
  }

  async publishOutcome(outcome: HermesTaskOutcome): Promise<void> {
    this.output.write(`${JSON.stringify(outcome)}\n`);
  }
}
