import { createLocalWorkerControl } from "../infrastructure/worker-control.js";
import { provisionLocalWorker } from "../infrastructure/worker-security.js";
import { cloudTranscribeAdapterId, cloudTranscribeAdapterRevision } from "./cloud-transcribe-models.js";
import { runCloudTranscription, cleanupCloudTranscription, reconcileCloudTranscription } from "./adapters/cloud-transcribe.js";
import { createPostgresCloudTranscribeStore } from "../infrastructure/cloud-transcribe.js";
import {
  extractDigitalPdf,
  extractDigitalPdfWithDocling,
  extractDigitalPdfWithPpStructure,
  inspectPdfWithPypdf,
  ocrScannedPdfWithSurya,
  ocrScannedPdfWithPaddleFast,
  assembleRecoveredPageBundle,
} from "./adapters/pdf-sandbox.js";
import { fetchMedia, normalizeMedia } from "./adapters/media-sandbox.js";
import { transcribeAudio } from "./adapters/whisper-sandbox.js";
import { createExecutionWorker, type ExtractProcessor, type OcrProcessor } from "./worker.js";
import { runAzureDocument, reconcileAzureDeletion } from "./adapters/azure-di.js";
import { azureAdapterId, azureAdapterRevision, azureDestination } from "./azure-config.js";
import { createPostgresSecretResolver } from "../infrastructure/secret-broker.js";
import { createPostgresAzureSubmissionStore } from "../infrastructure/azure-di.js";
import { createRedisExecutionDispatcher } from "../infrastructure/execution-dispatcher.js";
import { createPostgresExecutionRepository } from "../infrastructure/execution.js";
import { requiredEnvironment } from "../infrastructure/config.js";
import { createFilePayloadStore } from "../infrastructure/payload-storage.js";
import { createPostgresPool } from "../infrastructure/postgres.js";
import { createRedisClient } from "../infrastructure/redis.js";
import { createUuidV7 } from "../shared/identity.js";

const pool = createPostgresPool(requiredEnvironment("DATABASE_URL"));
const redis = createRedisClient(requiredEnvironment("REDIS_URL"));
const payloadStore = createFilePayloadStore(requiredEnvironment("PAYLOAD_STORAGE_ROOT"));
const azureConfig = process.env.AZURE_DI_ENDPOINT ? azureDestination(process.env) : undefined;
const cloudStore = createPostgresCloudTranscribeStore(pool);
const cloudDependencies = { store: cloudStore, resolveSecret: (channel: "openrouter" | "soniox") =>
  process.env[channel === "soniox" ? "SONIOX_API_KEY" : "OPENROUTER_API_KEY"] ?? "" };
const azureStore = createPostgresAzureSubmissionStore(pool);
const resolveAzureKey = await createPostgresSecretResolver(pool, {
  secretReference: "azure-di-primary",
  ownerKeyHex: process.env.AZURE_DI_OWNER_KEY || process.env.PLATFORM_RECOVERY_KEY,
  envelopeBase64: process.env.AZURE_DI_KEY_ENVELOPE,
});
const sandboxLauncherPath = process.env.PDF_SANDBOX_LAUNCHER
  ?? "/usr/local/bin/pdf-inspection-sandbox";
const heartbeatIntervalMilliseconds = Number.parseInt(
  process.env.WORKER_HEARTBEAT_INTERVAL_MILLISECONDS ?? "15000",
  10,
);
if (!Number.isSafeInteger(heartbeatIntervalMilliseconds) || heartbeatIntervalMilliseconds < 1) {
  throw new Error("Invalid WORKER_HEARTBEAT_INTERVAL_MILLISECONDS");
}
redis.on("error", () => undefined);
await redis.connect();

const ocrAdapterRegistry = new Map<string, {
  processor: OcrProcessor;
  command: "surya-ocr" | "paddle-ocr-fast";
  script: "surya_pdf.py" | "paddleocr_fast_pdf.py";
}>([
  ["paddleocr-local-fast", { processor: ocrScannedPdfWithPaddleFast, command: "paddle-ocr-fast", script: "paddleocr_fast_pdf.py" }],
  ["surya-2-gguf", { processor: ocrScannedPdfWithSurya, command: "surya-ocr", script: "surya_pdf.py" }],
]);

const extractAdapterRegistry = new Map<string, {
  processor: ExtractProcessor;
  command: "extract" | "docling" | "pp-structure";
  script: "pdf_extract.py" | "docling_layout.py" | "pp_structure_pdf.py";
}>([
  ["digital-pdf", {
    processor: extractDigitalPdf,
    command: "extract",
    script: "pdf_extract.py",
  }],
  ["docling-layout", {
    processor: extractDigitalPdfWithDocling,
    command: "docling",
    script: "docling_layout.py",
  }],
  ["pp-structurev3", {
    processor: extractDigitalPdfWithPpStructure,
    command: "pp-structure",
    script: "pp_structure_pdf.py",
  }],
]);

const extractProcessors = new Map(
  [...extractAdapterRegistry].map(([adapterId, adapter]) => [adapterId, adapter.processor]),
);

const ocrProcessors = new Map(
  [...ocrAdapterRegistry].map(([adapterId, adapter]) => [adapterId, adapter.processor]),
);

function attemptArgv(input: {
  capability:
    | "InspectPdf"
    | "ExtractDigitalPdf"
    | "OcrScannedPdf"
    | "CorrectDocumentIr"
    | "DeriveMarkdown"
    | "MediaFetch"
    | "MediaNormalize"
    | "Transcribe";
  adapterId?: string;
  effectiveSettings: Record<string, unknown>;
}): string[] {
  if (input.capability === "Transcribe") {
    if (input.adapterId === cloudTranscribeAdapterId) return ["cloud-transcribe", String(input.effectiveSettings.model)];
    return [
      "sandbox-exec", "transcribe", String(input.effectiveSettings.profile),
      "whisper_transcribe.py", "input.wav", "transcribe-output.json",
    ];
  }
  if (input.capability === "MediaFetch") {
    return ["sandbox-exec", "fetch", "yt-dlp", "--batch-file", "-"];
  }
  if (input.capability === "MediaNormalize") {
    return ["sandbox-exec", "normalize", "media_normalize.py", "input.media", "output.wav"];
  }
  if (input.capability === "CorrectDocumentIr") {
    return ["internal-exec", "correct-document-ir"];
  }
  if (input.capability === "DeriveMarkdown") {
    return ["builtin", "document-ir-markdown"];
  }
  if (input.capability === "ExtractDigitalPdf") {
    if (input.adapterId === "azure-document-intelligence") {
      return ["azure-document-intelligence", "2024-11-30"];
    }
    const adapter = extractAdapterRegistry.get(input.adapterId ?? "");
    return adapter
      ? ["sandbox-exec", adapter.command, adapter.script, "input.pdf", "raw-evidence.json"]
      : ["sandbox-exec", "unconfigured-extract-adapter"];
  }
  if (input.capability === "OcrScannedPdf") {
    const adapter = ocrAdapterRegistry.get(input.adapterId ?? "");
    return adapter
      ? [
          "sandbox-exec", adapter.command, String(input.effectiveSettings.profile), adapter.script,
          "input.pdf", "raw-evidence.json", "searchable.pdf",
        ]
      : ["sandbox-exec", "unconfigured-ocr-adapter"];
  }
  return ["sandbox-exec", "pypdf_inspect.py", "input.pdf", "raw-evidence.json"];
}

const workerCredential = await provisionLocalWorker(pool, requiredEnvironment("WORKER_INSTANCE_ID"));
const control = await createLocalWorkerControl({ pool, credential: workerCredential,
  repository: createPostgresExecutionRepository(pool, {
    checkpointStore: payloadStore, payloadExists: payloadStore.exists,
    ...(azureConfig ? { azureDestination: azureConfig } : {}),
    attemptArgv,
  }), dispatcher: createRedisExecutionDispatcher(redis), payloadStore });
const worker = createExecutionWorker({
  control,
  inspectPdf: inspectPdfWithPypdf,
  extractPdf: extractDigitalPdf,
  extractProcessors,
  runAzureDocument: (input) => {
    if (!azureConfig) throw new Error("azure_configuration_unavailable");
    return runAzureDocument({ ...input, store: azureStore,
      destination: azureConfig, resolveSecret: resolveAzureKey });
  },
  runCloudTranscription: input => runCloudTranscription({ ...input, ...cloudDependencies }),
  ocrProcessors,
  // The Azure Adapter runs in this process, so a Worker that has an Azure
  // destination configured can run it. Without the advertisement the Job stays
  // `adapter_revision_unavailable` and the external Variant never reaches a
  // terminal state.
  additionalAdapters: [ { id: cloudTranscribeAdapterId, revision: cloudTranscribeAdapterRevision },
    ...(azureConfig ? [{ id: azureAdapterId, revision: azureAdapterRevision() }] : []) ],
  assembleRecoveredPageBundle,
  fetchMedia: (input) => fetchMedia(input, sandboxLauncherPath, process.env.YOUTUBE_SESSION_FILE),
  normalizeMedia: (input) => normalizeMedia(input, sandboxLauncherPath),
  transcribeAudio: (input) => transcribeAudio(input, sandboxLauncherPath),
  clock: () => new Date(),
  createId: createUuidV7,
  workerInstanceId: workerCredential.workerInstanceId,
  heartbeatIntervalMilliseconds,
  ...(process.env.WORKER_CPU_PROFILE === "ampere-a1" ? { cpuProfile: "ampere-a1" } : {}),
});

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => { stopping = true; });
}

while (!stopping) {
  try {
    if (azureConfig) await reconcileAzureDeletion({ store: azureStore, destination: azureConfig,
      resolveSecret: resolveAzureKey });
    for (const operationRunId of await cloudStore.pendingReconciliation()) {
      await reconcileCloudTranscription({ ...cloudDependencies, operationRunId }).catch(async () => { await cloudStore.checkedReconciliation(operationRunId); console.error("Cloud transcription reconciliation pending."); });
    }
    for (const operationRunId of await cloudStore.pendingCleanup()) {
      await cleanupCloudTranscription({ ...cloudDependencies, operationRunId }).catch(() => { console.error("Cloud transcription cleanup pending."); }).finally(() => cloudStore.checkedReconciliation(operationRunId));
    }
    await worker.runOnce(1);
  } catch {
    console.error("Execution Worker cycle failed safely.");
  }
}

await Promise.allSettled([pool.end(), redis.quit()]);
