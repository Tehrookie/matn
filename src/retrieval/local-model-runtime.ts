import { retrievalRuntimeSettings } from "./runtime-settings.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface LocalModelRuntimeOptions {
  timeoutMs: number;
  idleMs?: number;
  queueLimit?: number;
  threads?: number;
  batchSize?: number;
}
const runtimes = new Set<LocalModelRuntime>();
let starting: Promise<void> = Promise.resolve();

export async function residentModelMemory(): Promise<number | null> {
  let bytes = 0;
  for (const runtime of [...runtimes]) {
    const pid = runtime.processId;
    if (!pid) continue;
    try {
      const status = await readFile(`/proc/${pid}/status`, "utf8");
      const match = status.match(/^VmRSS:\s+(\d+) kB/m);
      if (!match) return null;
      bytes += Number(match[1]) * 1024;
    } catch { if (runtime.processId === pid) return null; }
  }
  return bytes;
}

interface Pending {
  id: number;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
}

/** One verified, loaded model; serialized requests, bounded queue and lazy recovery.
 * No automatic retry: callers never receive an unobserved duplicate execution.
 */
export class LocalModelRuntime {
  private child: ChildProcessWithoutNullStreams | undefined;
  private active: Pending | undefined;
  private tail: Promise<void> = Promise.resolve();
  private outstanding = 0;
  private nextId = 0;
  private lastUsed = 0;
  private closed = false;
  private idle: NodeJS.Timeout | undefined;
  private scratch: string | undefined;
  private closing: Promise<void> = Promise.resolve();
  get processId(): number | undefined { return this.child?.pid; }
  private readonly idleMs: number;
  private readonly queueLimit: number;
  private readonly threads: number;
  private readonly batchSize: number;

  constructor(private readonly python: string, private readonly script: string,
    private readonly model: string, private readonly options: LocalModelRuntimeOptions) {
    this.idleMs = options.idleMs ?? 120_000;
    this.queueLimit = options.queueLimit ?? 16;
    this.threads = options.threads ?? 4;
    this.batchSize = options.batchSize ?? 20;
    for (const [name, value] of Object.entries({ timeoutMs: options.timeoutMs,
      idleMs: this.idleMs, queueLimit: this.queueLimit, threads: this.threads, batchSize: this.batchSize })) {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid local model ${name}`);
    }
    if (this.threads > 64) throw new Error("Local model threads must be at most 64");
    if (this.batchSize > 20) throw new Error("Local model batch size must be at most 20");
  }

  invoke(payload: object, signal?: AbortSignal): Promise<any> {
    if (this.closed) return Promise.reject(new Error("Local model runtime is closed"));
    if (signal?.aborted) return Promise.reject(new Error("Local model request cancelled"));
    if (this.outstanding >= this.queueLimit) return Promise.reject(new Error("Local model request queue is full"));
    this.outstanding++;
    clearTimeout(this.idle);
    const id = ++this.nextId;
    let finished = false;
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, result?: any) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        this.outstanding--;
        this.lastUsed = Date.now();
        if (error) reject(error); else resolve(result);
        if (this.outstanding === 0 && this.child) {
          this.idle = setTimeout(() => { void this.stop(new Error("Local model idle shutdown")); }, this.idleMs);
          this.idle.unref();
        }
      };
      const fail = (reason: string) => {
        if (this.active?.id === id) void this.stop(new Error(reason));
        finish(new Error(reason));
      };
      const cancel = () => fail("Local model request cancelled");
      const timer = setTimeout(() => fail(`Local model request timed out after ${this.options.timeoutMs}ms`), this.options.timeoutMs);
      signal?.addEventListener("abort", cancel, { once:true });
      this.tail = this.tail.then(async () => {
        if (finished) return;
        if (this.closed) { finish(new Error("Local model runtime is closed")); return; }
        await this.closing;
        if (finished) return;
        if (!this.child) {
          const load = starting.then(async () => {
            if (finished || this.closed) return;
            const limit = retrievalRuntimeSettings().maximumResidentProcesses;
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16) throw new Error("Invalid resident process limit");
            if (runtimes.size >= limit) {
              const idle = [...runtimes].filter(runtime => !runtime.active && runtime.outstanding === 0)
                .sort((a,b) => a.lastUsed-b.lastUsed)[0];
              if (!idle) throw new Error("Resident model capacity is busy");
              await idle.stop(new Error("Resident model capacity eviction"));
            }
            const initialScratch = (payload as { scratchPath?: string }).scratchPath;
            await this.start(initialScratch);
          });
          starting = load.catch(() => {});
          await load;
        }
        if (this.closed && !finished) finish(new Error("Local model runtime is closed"));
        if (finished) { await this.stop(new Error("Local model request ended during startup")); return; }
        await new Promise<void>(done => {
          this.active = { id, resolve: result => { finish(undefined, result); done(); },
            reject: error => { finish(error); done(); } };
          this.child!.stdin.write(JSON.stringify({ ...payload, id })+"\n", error => {
            if (error) void this.stop(new Error("Local model input channel failed"));
          });
        });
      }).catch(error => { finish(error instanceof Error ? error : new Error("Local model startup failed")); });
    });
  }

  private async start(initialScratch?: string): Promise<void> {
    this.scratch = await mkdtemp(join(tmpdir(), "retrieval-resident-"));
    const child = spawn(this.python, [this.script, "--serve", this.model], {
      env: { ...process.env, TMPDIR:initialScratch ?? this.scratch, RETRIEVAL_MODEL_THREADS:String(this.threads),
        RETRIEVAL_MODEL_BATCH_SIZE:String(this.batchSize),
        TOKENIZERS_PARALLELISM:"false", OMP_NUM_THREADS:String(this.threads), MKL_NUM_THREADS:String(this.threads) },
      stdio:["pipe","pipe","pipe"],
    });
    this.child = child;
    runtimes.add(this);
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) return;
      output += chunk;
      if (Buffer.byteLength(output) > 32 * 1024 * 1024) {
        void this.stop(new Error("Local model output exceeds protocol limit")); return;
      }
      let end: number;
      while ((end = output.indexOf("\n")) >= 0) {
        const line = output.slice(0,end); output = output.slice(end+1);
        try {
          const result = JSON.parse(line);
          if (!this.active || result.id !== this.active.id) throw new Error("Unexpected response");
          const pending = this.active; this.active = undefined;
          if (result.error) pending.reject(new Error("Local model input failed"));
          else pending.resolve(result);
        } catch { void this.stop(new Error("Local model response protocol failed")); return; }
      }
    });
    // Engine diagnostics may contain input or local paths; never echo them into API errors.
    child.stderr.on("data", () => {});
    child.stdin.on("error", () => { if (this.child === child) void this.stop(new Error("Local model input channel failed")); });
    child.once("error", () => { if (this.child === child) void this.stop(new Error("Local model executable failed")); });
    child.once("close", () => { if (this.child === child) void this.stop(new Error("Local model process exited")); });
  }

  private stop(reason: Error): Promise<void> {
    clearTimeout(this.idle);
    const child = this.child; this.child = undefined;
    runtimes.delete(this);
    const scratch = this.scratch; this.scratch = undefined;
    const pending = this.active; this.active = undefined;
    pending?.reject(reason);
    if (!child) return this.closing;
    this.closing = (async () => {
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>(resolve => { child.once("close", () => resolve()); child.kill("SIGKILL"); });
      }
      if (scratch) await rm(scratch, { recursive:true, force:true });
    })();
    return this.closing;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stop(new Error("Local model runtime is closed"));
    await this.tail;
  }
}
