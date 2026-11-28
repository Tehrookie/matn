import { residentModelMemory } from "./local-model-runtime.js";
import { directoryBytes } from "../shared/process-measurement.js";
import { retrievalRuntimeSettings } from "./runtime-settings.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ProcessObservation {
  role: string;
  cpuMilliseconds: number;
  peakRssBytes: number;
  temporaryStorageBytes: number;
  wallMilliseconds: number;
  method: string;
  cold?: boolean;
}
const observations = new AsyncLocalStorage<ProcessObservation[]>();

/** Scope includes process startup/model loading. Each subprocess has independent peak RSS. */
export async function measureModel<T>(role: string, action: (scratch: string) => Promise<{
  result: T; usage: { cpuMilliseconds: number; peakRssBytes: number; method?: string; cold?: boolean };
}>): Promise<T> {
  const scratch = await mkdtemp(join(tmpdir(), "retrieval-model-"));
  const started = performance.now();
  let peakStorage = 0;
  let sampling = Promise.resolve();
  const sample = () => { sampling = sampling.then(async () => {
    peakStorage = Math.max(peakStorage, await directoryBytes(scratch));
  }); };
  const timer = setInterval(sample, 50);
  timer.unref();
  try {
    const { result, usage } = await action(scratch);
    if (![usage?.cpuMilliseconds, usage?.peakRssBytes].every(value => Number.isFinite(value) && value >= 0)) {
      throw new Error("Model resource observation is unavailable");
    }
    sample();
    await sampling;
    observations.getStore()?.push({ role, ...usage, temporaryStorageBytes: peakStorage,
      wallMilliseconds: performance.now() - started,
      method: usage.method ? usage.method + "; request scratch logical bytes sampled 50ms" : "child-rusage-self-v1; scratch logical bytes sampled 50ms; model load included" });
    return result;
  } finally {
    clearInterval(timer);
    await sampling;
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function measureApiSearch<T>(action: () => Promise<T>) {
  const processes: ProcessObservation[] = [];
  const started = performance.now();
  const cpu = process.cpuUsage();
  let peakRssBytes = process.memoryUsage().rss;
  let residentPeak: number | null = 0;
  let residentSamples = Promise.resolve();
  const sampleResident = () => { residentSamples = residentSamples.then(async () => {
    const bytes = await residentModelMemory();
    residentPeak = bytes === null || residentPeak === null ? null : Math.max(residentPeak, bytes);
  }); };
  const timer = setInterval(() => { peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss); sampleResident(); }, 50);
  timer.unref();
  try {
    const result = await observations.run(processes, action);
    sampleResident();
    await residentSamples;
    const used = process.cpuUsage(cpu);
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
    const wallMilliseconds = performance.now() - started;
    processes.unshift({ role: "api", cpuMilliseconds: (used.user + used.system) / 1000,
      peakRssBytes, temporaryStorageBytes: 0, wallMilliseconds,
      method: "process CPU delta; current RSS sampled 50ms; API search creates no scratch files" });
    return { result, resourceMeasurement: {
      revision: "api-model-processes-v3", runtimeConfiguration: retrievalRuntimeSettings(), processes, wallMilliseconds,
      cpuMilliseconds: processes.reduce((sum, item) => sum + item.cpuMilliseconds, 0),
      peakMemoryBytes: Math.max(...processes.map(item => item.peakRssBytes)),
      temporaryStorageBytes: Math.max(...processes.map(item => item.temporaryStorageBytes)),
      residentModelPeakMemoryBytes: residentPeak,
      residentMemoryScope: "Maximum observed sum of simultaneously resident child RSS, including idle models, sampled 50ms; shared pages may be counted per process; null if unreadable; not sum of lifetime peaks",
      scope: "API and model processes; largest individual lifetime RSS/request scratch peak, never summed peaks; excludes PostgreSQL/Qdrant/Web; not aggregate resident footprint",
      attribution: "API CPU is process-wide during request; valid for isolated concurrency=1 only",
      coldWarm: "model process cold/warm is recorded per observation; idle eviction/recovery may reload weights",
    } };
  } finally { clearInterval(timer); await residentSamples; }
}
