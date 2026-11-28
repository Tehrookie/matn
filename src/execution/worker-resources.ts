import { documentNormalizerAsset } from "./ocr-normalizer.js";
import { suryaNormalizerAsset } from "./ocr-normalizer.js";
import { whisperAudioDecoderAsset } from "../media/whisper-audio-decoder.js";
import { availableCgroupMemory } from "./cgroup-memory.js";
import { directoryBytes } from "../shared/process-measurement.js";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, stat, statfs } from "node:fs/promises";
import { cpus, freemem, tmpdir, totalmem } from "node:os";
import { promisify } from "node:util";

import type { ResourceClass, WorkerCapabilitySnapshot } from "./admission-control.js";
import type { ResourceUsage } from "./service.js";
import { WHISPER_MODEL_REVISIONS } from "./adapters/whisper-sandbox.js";

const executeFile = promisify(execFile);
const cgroupRoot = "/sys/fs/cgroup";
const runtimeProbeEnvironment = {
  OPENBLAS_NUM_THREADS: "1",
  OMP_NUM_THREADS: "1",
  MKL_NUM_THREADS: "1",
  NUMEXPR_NUM_THREADS: "1",
  PADDLE_PDX_CACHE_HOME: "/tmp/paddlex",
  DOCLING_ARTIFACTS_PATH: "/opt/docling-models",
  HF_HUB_OFFLINE: "1",
  TRANSFORMERS_OFFLINE: "1",
  HF_HUB_DISABLE_TELEMETRY: "1",
};

async function probeRuntimeCommand(command: string, args: string[], timeout: number) {
  const options = { env: runtimeProbeEnvironment, timeout };
  try {
    return await executeFile(command, args, options);
  } catch {
    // A cold import or asset read can fail while other probes are still running.
    // Worker registration uses this observation for its lifetime.
    return executeFile(command, args, options);
  }
}

let installedRuntimePromise: ReturnType<typeof installedRuntime> | undefined;
let installedRuntimeExpiresAt = 0;

function observeInstalledRuntime() {
  if (!installedRuntimePromise || Date.now() >= installedRuntimeExpiresAt) {
    // Share an in-flight probe, but never permanently cache a transient failure.
    installedRuntimeExpiresAt = Number.POSITIVE_INFINITY;
    installedRuntimePromise = installedRuntime().then((runtime) => {
      installedRuntimeExpiresAt = runtime.runtimeRevision.endsWith("-unavailable")
        ? 0 : Date.now() + 60_000;
      return runtime;
    }, (error: unknown) => {
      installedRuntimePromise = undefined;
      installedRuntimeExpiresAt = 0;
      throw error;
    });
  }
  return installedRuntimePromise;
}

async function optionalText(path: string): Promise<string | undefined> {
  try {
    return (await readFile(path, "utf8")).trim();
  } catch {
    return undefined;
  }
}

async function cgroupCpuUsageMicroseconds(): Promise<number | undefined> {
  const statText = await optionalText(`${cgroupRoot}/cpu.stat`);
  const match = /^usage_usec\s+(\d+)$/m.exec(statText ?? "");
  return match ? Number(match[1]) : undefined;
}

async function cgroupMemoryCurrentBytes(): Promise<number | undefined> {
  const current = await optionalText(`${cgroupRoot}/memory.current`);
  return current ? Number(current) : undefined;
}

async function cgroupCpuCapacity(): Promise<number> {
  const cpuMaximum = await optionalText(`${cgroupRoot}/cpu.max`);
  const [quota, period] = cpuMaximum?.split(/\s+/, 2) ?? [];
  if (quota && quota !== "max" && period) return Number(quota) / Number(period);
  return cpus().length;
}

async function cgroupMemory(): Promise<{ capacity: number; available: number }> {
  const [maximumText, currentText, statText] = await Promise.all([
    optionalText(`${cgroupRoot}/memory.max`),
    optionalText(`${cgroupRoot}/memory.current`),
    optionalText(`${cgroupRoot}/memory.stat`),
  ]);
  const capacity = maximumText && maximumText !== "max" ? Number(maximumText) : totalmem();
  const current = currentText ? Number(currentText) : Math.max(0, totalmem() - freemem());
  return { capacity, available: availableCgroupMemory(capacity, current, statText) };
}

async function installedRuntime(): Promise<{
  runtimeRevision: string;
  adapters: Array<{ id: string; revision: string }>;
  runtimeAssets: Array<{ id: string; revision: string }>;
}> {
  const pythonExecutable = "/opt/pypdf/bin/python";
  const sandboxLauncher = process.env.PDF_SANDBOX_LAUNCHER ?? "/usr/local/bin/pdf-inspection-sandbox";
  // Check the core and media tools before the heavier model imports.
  // A missing launcher must not launch optional model probes.
  const [python, adapter, ytdlp, ffmpeg, ytdlpPackage, ffmpegPackage] = await Promise.allSettled([
    probeRuntimeCommand(pythonExecutable, [
      "-c",
      "import platform,pypdf,pdfplumber,pypdfium2.version as v;print(platform.python_version()+'|'+pypdf.__version__+'|'+pdfplumber.__version__+'|'+v.PYPDFIUM_INFO.version)",
    ], 5_000),
    probeRuntimeCommand(sandboxLauncher, ["--revision"], 5_000),
    probeRuntimeCommand("/usr/bin/yt-dlp", ["--version"], 5_000),
    probeRuntimeCommand("/usr/bin/ffmpeg", ["-version"], 5_000),
    probeRuntimeCommand("/usr/bin/dpkg-query", ["-W", "-f=${Version}", "yt-dlp"], 5_000),
    probeRuntimeCommand("/usr/bin/dpkg-query", ["-W", "-f=${Version}", "ffmpeg"], 5_000),
  ]);
  if (python.status !== "fulfilled" || adapter.status !== "fulfilled") {
    return {
      runtimeRevision: `node-${process.versions.node}-python-unavailable`,
      adapters: [],
      runtimeAssets: [],
    };
  }
  const [pythonVersion, pypdfVersion, pdfplumberVersion, pypdfium2Version] = python.value.stdout.trim().split("|", 4);
  if (
    !pythonVersion
    || !pypdfVersion
    || !pdfplumberVersion
    || !pypdfium2Version
    || adapter.value.stdout.trim() !== "pypdf-adapter-v1"
  ) {
    return {
      runtimeRevision: `node-${process.versions.node}-python-unavailable`,
      adapters: [],
      runtimeAssets: [],
    };
  }
  const adaptersPath = "/app/dist/src/execution/adapters";
  const [paddle, surya, suryaNormalizer, docling, ppStructure, whisper] = await Promise.allSettled([
    probeRuntimeCommand(pythonExecutable, [`${adaptersPath}/paddleocr_fast_pdf.py`, "--runtime-probe"], 10_000),
    probeRuntimeCommand(pythonExecutable, [`${adaptersPath}/surya_pdf.py`, "--runtime-probe"], 30_000),
    probeRuntimeCommand(pythonExecutable, [`${adaptersPath}/surya_pdf.py`, "--normalizer-revision-probe"], 5_000),
    probeRuntimeCommand(pythonExecutable, [`${adaptersPath}/docling_layout.py`, "--runtime-probe"], 30_000),
    probeRuntimeCommand(pythonExecutable, [`${adaptersPath}/pp_structure_pdf.py`, "--runtime-probe"], 10_000),
    probeRuntimeCommand(pythonExecutable, [`${adaptersPath}/whisper_transcribe.py`, "--runtime-probe"], 10_000),
  ]);
  const pythonSeries = pythonVersion.split(".", 2).join(".");
  const adapters = [
    { id: "pypdf", revision: "pypdf-adapter-v1" },
    { id: "digital-pdf", revision: "digital-pdf-adapter-v1" },
    { id: "document-correction", revision: "document-correction-adapter-v1" },
    { id: "document-ir-markdown", revision: "document-ir-markdown-adapter-v1" },
  ];
  const runtimeAssets = [
    documentNormalizerAsset,
    { id: "pypdf", revision: pypdfVersion },
    {
      id: "digital-pdf-runtime",
      revision: `pypdf-${pypdfVersion}_pdfplumber-${pdfplumberVersion}_pypdfium2-${pypdfium2Version}`,
    },
  ];
  if (
    paddle.status === "fulfilled"
    && paddle.value.stdout.trim()
      === "3.3.0|3.7.0|50446e5d01ac2a73d5319c89513281f6578414c888c602f9af13f93feefffc58|a25c1f96cd0cda485b942851b5afb4a95bc4041a56c295bb4439190d53ee0a14"
  ) {
    adapters.push({ id: "paddleocr-local-fast", revision: "paddleocr-local-fast-adapter-v1" });
    runtimeAssets.push({
      id: "paddleocr-pp-ocrv5-runtime",
      revision: "paddlepaddle-3.3.0_paddleocr-3.7.0_pp-ocrv5-mobile-arabic-v1",
    });
  }
  if (surya.status === "fulfilled" && surya.value.stdout.trim() === "surya-2-gguf-adapter-v1") {
    adapters.push({ id: "surya-2-gguf", revision: "surya-2-gguf-adapter-v1" });
    if (suryaNormalizer.status === "fulfilled" && suryaNormalizer.value.stdout.trim() === suryaNormalizerAsset.revision) runtimeAssets.push(suryaNormalizerAsset);
    runtimeAssets.push({ id: "surya-runtime", revision: "surya-2-6a3a4c30_llama-b11429-v1" });
  }
  const torchvision = process.arch === "arm64" ? "0.24.1" : "0.24.1+cpu";
  if (
    docling.status === "fulfilled"
    && docling.value.stdout.trim()
      === `2.126.0|2.9.1+cpu|${torchvision}|594924aeedaee087edbe3a0971fc0d968049240391cddcad81f755bc156ce4d2`
  ) {
    adapters.push({ id: "docling-layout", revision: "docling-layout-adapter-v1" });
    runtimeAssets.push({
      id: "docling-layout-runtime",
      revision: "docling-2.126.0_torch-2.9.1+cpu_torchvision-0.24.1+cpu_layout-heron-v1_tableformer-accurate-v1_sha256-594924aeedaee087edbe3a0971fc0d968049240391cddcad81f755bc156ce4d2",
    });
  }
  if (
    ppStructure.status === "fulfilled"
    && ppStructure.value.stdout.trim()
      === "3.3.0|3.7.0|3.7.2|6c18f8ed53770f2913d9558f1237f95a7103ab8d819e70f3d6f447937c9d2e50|68526c5c6573a8a17cdc14805e026f11c2545e42d89a1317bb58d3e1e4b58318|50446e5d01ac2a73d5319c89513281f6578414c888c602f9af13f93feefffc58|a25c1f96cd0cda485b942851b5afb4a95bc4041a56c295bb4439190d53ee0a14"
  ) {
    adapters.push({ id: "pp-structurev3", revision: "pp-structurev3-adapter-v1" });
    runtimeAssets.push({
      id: "pp-structurev3-runtime",
      revision: "paddlepaddle-3.3.0_paddleocr-3.7.0_paddlex-3.7.2_picodet-s_slanet-plus-v1",
    });
  }
  if (
    ytdlp.status === "fulfilled"
    && ytdlp.value.stdout.trim().startsWith("2025.04.30")
    && ytdlpPackage.status === "fulfilled"
    && ytdlpPackage.value.stdout.trim() === "2025.04.30-1"
  ) {
    adapters.push({ id: "media-fetch", revision: "media-fetch-adapter-v1" });
    runtimeAssets.push({
      id: "media-fetch-runtime",
      revision: "yt-dlp-2025.04.30",
    });
  }
  if (
    ffmpeg.status === "fulfilled"
    && ffmpeg.value.stdout.includes("ffmpeg version")
    && ffmpegPackage.status === "fulfilled"
    && ffmpegPackage.value.stdout.trim() === "7:7.1.5-0+deb13u1"
  ) {
    adapters.push({ id: "media-normalize", revision: "media-normalize-adapter-v1" });
    runtimeAssets.push({
      id: "media-normalize-runtime",
      revision: "ffmpeg-7.1.5",
    });
  }
  if (
    whisper.status === "fulfilled"
    && whisper.value.stdout.trim().startsWith(`1.2.1|4.8.2|1.30.0|${WHISPER_MODEL_REVISIONS["large-v3"]}|`)
    && whisper.value.stdout.trim().split("|").at(-1) === whisperAudioDecoderAsset.revision
  ) {
    adapters.push({ id: "faster-whisper-large-v3", revision: "faster-whisper-large-v3-adapter-v1" });
    runtimeAssets.push(whisperAudioDecoderAsset,
      { id: "faster-whisper-runtime", revision: "faster-whisper-1.2.1_ctranslate2-4.8.2_onnxruntime-1.30.0" },
      { id: "whisper-model-large-v3", revision: WHISPER_MODEL_REVISIONS["large-v3"] },
      { id: "faster-whisper-compute-type", revision: "int8_float32" },
      { id: "silero-vad", revision: "silero-vad-v6" });
  }
  return {
    runtimeRevision: `node-${process.versions.node}-python-${pythonSeries}`,
    adapters,
    runtimeAssets,
  };
}

export async function observeLocalWorkerCapabilitySnapshot(input: {
  workerInstanceId: string;
  observedAt: Date;
  clock?: () => Date;
  additionalAdapters?: ReadonlyArray<{ id: string; revision: string }>;
}): Promise<WorkerCapabilitySnapshot> {
  // Inventory probes may be slow on a cold image. Sample capacity afterward so
  // both the resource values and their timestamp describe the admission instant.
  const runtime = await observeInstalledRuntime();
  const observation = await observeLocalWorkerAvailability(input.clock ?? (() => input.observedAt));
  return { schemaVersion: "worker-capability-snapshot-v1", workerInstanceId: input.workerInstanceId,
    executionEnvironment: "Local", ...runtime,
    adapters: [...runtime.adapters, ...(input.additionalAdapters ?? []).filter(candidate =>
      !runtime.adapters.some(existing => existing.id === candidate.id))],
    resourceClasses: ["io", "light.cpu", "standard.cpu", "heavy.cpu"] satisfies ResourceClass[],
    ...observation };
}

export async function observeLocalWorkerAvailability(clock: () => Date = () => new Date()) {
  const [temporaryStorage, memory, cpuCapacity] = await Promise.all([
    statfs(tmpdir()),
    cgroupMemory(),
    cgroupCpuCapacity(),
  ]);
  const initialCpu = await cgroupCpuUsageMicroseconds();
  const cpuObservedAt = process.hrtime.bigint();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const finalCpu = await cgroupCpuUsageMicroseconds();
  const elapsedMicroseconds = Number(process.hrtime.bigint() - cpuObservedAt) / 1_000;
  const usedCpuCores = initialCpu === undefined || finalCpu === undefined
    ? 0
    : Math.max(0, (finalCpu - initialCpu) / elapsedMicroseconds);
  return {
    capacity: { cpuCores: cpuCapacity, memoryBytes: memory.capacity,
      temporaryStorageBytes: temporaryStorage.blocks * temporaryStorage.bsize },
    available: { cpuCores: Math.max(0, cpuCapacity - usedCpuCores), memoryBytes: memory.available,
      temporaryStorageBytes: temporaryStorage.bavail * temporaryStorage.bsize },
    observedAt: clock().toISOString(),
  };
}

export async function temporaryStorageUsage(paths: string[]): Promise<number> {
  const sizes = await Promise.all(paths.map(directoryBytes));
  return sizes.reduce((total, size) => total + size, 0);
}

/** Observe individual descendant RSS while models are alive; never sum unrelated peaks. */
function descendantPeakRss(rootPid: number): { bytes: number; readable: boolean } {
  const visited = new Set<number>();
  let peak = 0;
  let readable = true;
  const visit = (pid: number) => {
    if (visited.has(pid)) return;
    visited.add(pid);
    try {
      if (pid !== rootPid) {
        const status = readFileSync(`/proc/${pid}/status`, "utf8");
        const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
        if (rss) peak = Math.max(peak, Number(rss[1]) * 1024);
      }
      const children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim();
      for (const child of children.split(/\s+/).filter(Boolean)) visit(Number(child));
    } catch (error) {
      // A child may exit between its parent's observation and its status read.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ESRCH") readable = false;
    }
  };
  visit(rootPid);
  return { bytes: peak, readable };
}

export async function startResourceMeasurement(startedAt: Date) {
  const initialProcess = process.resourceUsage();
  const initialCgroupCpu = await cgroupCpuUsageMicroseconds();
  let peakCgroupMemoryBytes = await cgroupMemoryCurrentBytes();
  let peakWorkerRssBytes = process.memoryUsage().rss;
  let sampledChildPeakRssBytes = 0;
  let childRssReadable = true;
  const sample = () => {
    peakWorkerRssBytes = Math.max(peakWorkerRssBytes, process.memoryUsage().rss);
    const children = descendantPeakRss(process.pid);
    sampledChildPeakRssBytes = Math.max(sampledChildPeakRssBytes, children.bytes);
    childRssReadable &&= children.readable;
  };
  sample();
  const sampler = setInterval(sample, 50);
  sampler.unref();
  return {
    stop() { clearInterval(sampler); },
    async finish(input: {
      completedAt: Date;
      sandboxUsagePath: string;
      temporaryStorageBytes: number;
    }): Promise<ResourceUsage> {
      const [finalCgroupCpu, currentCgroupMemory] = await Promise.all([
        cgroupCpuUsageMicroseconds(),
        cgroupMemoryCurrentBytes(),
      ]);
      if (currentCgroupMemory !== undefined) {
        peakCgroupMemoryBytes = Math.max(peakCgroupMemoryBytes ?? 0, currentCgroupMemory);
      }
      sample();
      const finalProcess = process.resourceUsage();
      peakWorkerRssBytes = Math.max(peakWorkerRssBytes, process.memoryUsage().rss);
      const processCpuMicroseconds = finalProcess.userCPUTime - initialProcess.userCPUTime
        + finalProcess.systemCPUTime - initialProcess.systemCPUTime;
      let sandboxUsage = { cpuMilliseconds: 0, peakMemoryBytes: 0 };
      try {
        const parsed = JSON.parse(await readFile(input.sandboxUsagePath, "utf8")) as {
          cpuMilliseconds?: unknown;
          peakMemoryBytes?: unknown;
        };
        if (
          typeof parsed.cpuMilliseconds === "number"
          && Number.isFinite(parsed.cpuMilliseconds)
          && typeof parsed.peakMemoryBytes === "number"
          && Number.isFinite(parsed.peakMemoryBytes)
        ) sandboxUsage = parsed as typeof sandboxUsage;
      } catch {
        // The sandbox sidecar does not exist until its child process has exited.
      }
      const measuredCpuMilliseconds = initialCgroupCpu !== undefined && finalCgroupCpu !== undefined
        ? Math.max(0, finalCgroupCpu - initialCgroupCpu) / 1_000
        : Math.max(0, processCpuMicroseconds / 1_000) + sandboxUsage.cpuMilliseconds;
      return {
        cpuMilliseconds: measuredCpuMilliseconds,
        peakMemoryBytes: Math.max(peakWorkerRssBytes, sampledChildPeakRssBytes, sandboxUsage.peakMemoryBytes),
        measurement: { revision: "worker-process-resources-v2",
          cpuScope: initialCgroupCpu !== undefined && finalCgroupCpu !== undefined ? "Worker cgroup CPU delta, including children" : "Worker CPU delta plus last sandbox wait4 CPU",
          peakScope: "largest individual Worker/descendant sampled RSS or last sandbox wait4 ru_maxrss; not total concurrent RSS; cgroup memory includes cache and is separate",
          temporaryScope: "attempt directory logical bytes at observation; not peak storage",
          workerPeakRssBytes: peakWorkerRssBytes, sandboxPeakRssBytes: sandboxUsage.peakMemoryBytes,
          sampledChildPeakRssBytes, childRssReadable,
          cgroupMemoryBytes: peakCgroupMemoryBytes ?? null },
        temporaryStorageBytes: input.temporaryStorageBytes,
        wallMilliseconds: Math.max(0, input.completedAt.getTime() - startedAt.getTime()),
      };
    },
  };
}
