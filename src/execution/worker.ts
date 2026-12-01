import { stageDocumentImages } from "./document-images.js";
import { validateInspection } from "../documents/contracts.js";
import { CloudTranscribeFailure } from "./adapters/cloud-transcribe.js";
import { cloudTranscribeAdapterId } from "./cloud-transcribe-models.js";
import { validateExtraction, validateOcrEvidence } from "./candidate-validation.js";
import { PdfProcessorFailure } from "./adapters/pdf-sandbox.js";
import { azureMaximumPages } from "./azure-config.js";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { detectMediaFileType, detectMediaType, fileDigest } from "./adapters/media-sandbox.js";
import { isValidTranscribeOutput } from "../media/transcribe.js";
import { isAudioRange, isValidMediaFetchResult, isValidMediaNormalizeResult } from "../media/contracts.js";
import type { WorkerControl, WorkerClaim } from "./worker-control.js";
import {
  applyDocumentIrCorrections,
  documentIrToMarkdown,
  documentIrToRagProjection,
  validateDocumentIr,
  type DocumentIr,
} from "../documents/document-ir.js";
import type {
  ExecutionFailureCode,
  ExecutionResult,
} from "./service.js";
import {
  observeLocalWorkerCapabilitySnapshot,
  observeLocalWorkerAvailability,
  startResourceMeasurement,
  temporaryStorageUsage,
} from "./worker-resources.js";

export type OcrProcessor = (input: {
  inputPath: string;
  outputPath: string;
  searchablePdfPath: string;
  usagePath: string;
  profile: "Fast" | "Balanced" | "Quality";
  signal: AbortSignal;
}) => Promise<unknown>;

export type ExtractProcessor = (input: {
  inputPath: string;
  outputPath: string;
  usagePath: string;
  signal: AbortSignal;
}) => Promise<unknown>;

function isEncryptedInspectionEvidence(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const result = value as Record<string, unknown>;
  return result.schemaVersion === "pdf-inspection-v1"
    && result.encrypted === true
    && typeof result.pdfVersion === "string"
    && /^\d+\.\d+$/.test(result.pdfVersion);
}

function safeFailureCode(error: unknown, capability?: WorkerClaim["capability"]): ExecutionFailureCode {
  if (capability === "DeriveMarkdown") return "markdown_derivation_failed";
  if (error instanceof Error) {
    if (error.message === "sandbox_unavailable") return "sandbox_unavailable";
    if (error.message === "processor_timed_out") return "processor_timed_out";
    if (error.message === "pdf_extraction_failed") return "pdf_extraction_failed";
    if (error.message === "ocr_failed") return "ocr_failed";
    if (error.message === "ocr_output_validation_failed") return "ocr_output_validation_failed";
    if (error.message === "document_correction_failed") return "document_correction_failed";
    if (error.message === "media_fetch_failed") return "media_fetch_failed";
    if (error.message === "media_normalization_failed") return "media_normalization_failed";
    if (error.message === "media_unavailable") return "media_unavailable";
    if (error.message === "media_auth_required") return "media_auth_required";
    if (error.message === "media_validation_failed") return "media_validation_failed";
    if (error.message === "fetch_address_blocked") return "fetch_address_blocked";
    if (error.message === "fetch_dns_failed") return "fetch_dns_failed";
    if (error.message === "fetch_timed_out") return "fetch_timed_out";
    if (error.message === "fetch_payload_too_large") return "fetch_payload_too_large";
    if (error.message === "transcription_failed") return "transcription_failed";
  }
  if (capability === "MediaFetch") return "media_fetch_failed";
  if (capability === "MediaNormalize") return "media_normalization_failed";
  if (capability === "Transcribe") return "transcription_failed";
  if (capability === "CorrectDocumentIr") return "document_correction_failed";
  if (capability === "ExtractDigitalPdf") return "pdf_extraction_failed";
  if (capability === "OcrScannedPdf") return "ocr_failed";
  return "pdf_inspection_failed";
}

export function createExecutionWorker(dependencies: {
  control: WorkerControl;
  inspectPdf(input: {
    inputPath: string;
    outputPath: string;
    usagePath: string;
    signal: AbortSignal;
  }): Promise<unknown>;
  extractPdf?: (input: {
    inputPath: string;
    outputPath: string;
    usagePath: string;
    signal: AbortSignal;
  }) => Promise<unknown>;
  extractProcessors?: ReadonlyMap<string, ExtractProcessor>;
  ocrProcessors?: ReadonlyMap<string, OcrProcessor>;
  runAzureDocument?: (input: { operationRunId: string; pdf: Uint8Array; expectedPageCount: number; signal: AbortSignal }) => Promise<{
    rawEvidence: unknown; documentIr: DocumentIr;
  }>;
  assembleRecoveredPageBundle?: (input: {
    manifestPath: string;
    outputPdfPath: string;
    usagePath: string;
    signal: AbortSignal;
  }) => Promise<void>;
  fetchMedia?: (input: import("./adapters/media-sandbox.js").FetchMediaInput) => Promise<import("./adapters/media-sandbox.js").FetchMediaOutput>;
  normalizeMedia?: (input: import("./adapters/media-sandbox.js").NormalizeMediaInput) => Promise<import("../media/contracts.js").MediaNormalizeOutput>;
  runCloudTranscription?: (input: { claim: WorkerClaim; audio: Uint8Array; modelId: string; signal: AbortSignal }) => Promise<import("../media/transcribe.js").TranscribeOutput>;
  transcribeAudio?: (input: import("./adapters/whisper-sandbox.js").TranscribeInput) => Promise<import("../media/transcribe.js").TranscribeOutput>;
  clock: () => Date;
  createId: () => string;
  workerInstanceId: string;
  leaseDurationMilliseconds?: number;
  heartbeatIntervalMilliseconds?: number;
  additionalAdapters?: ReadonlyArray<{ id: string; revision: string }>;
  cpuProfile?: "ampere-a1";
}) {
  const leaseDurationMilliseconds = dependencies.leaseDurationMilliseconds ?? 2 * 60_000;
  const heartbeatIntervalMilliseconds = dependencies.heartbeatIntervalMilliseconds ?? 15_000;
  let registration: Promise<void> | undefined;
  return {
    async runOnce(timeoutSeconds = 5): Promise<boolean> {
      registration ??= (async () => {
        const observed = await observeLocalWorkerCapabilitySnapshot({ workerInstanceId: dependencies.workerInstanceId,
          observedAt: dependencies.clock(), clock: dependencies.clock,
          ...(dependencies.additionalAdapters ? { additionalAdapters: dependencies.additionalAdapters } : {}) });
        const { available, observedAt, ...snapshot } = observed;
        await dependencies.control.register({
          ...snapshot,
          ...(dependencies.cpuProfile ? { cpuProfile: dependencies.cpuProfile } : {}),
        });
      })().catch(error => { registration = undefined; throw error; });
      await registration;
      const received = await dependencies.control.claim({ timeoutSeconds,
        availability: await observeLocalWorkerAvailability(dependencies.clock) });
      if (!received.received) return false;
      if (!received.execution) return true;
      const { claim, context } = received.execution;
      const workDirectory = context.workDirectory;
      let inputPath = join(workDirectory, "input.pdf");
      const outputPath = join(workDirectory, "raw-evidence.json");
      const searchablePdfPath = join(workDirectory, "searchable.pdf");
      const usagePath = join(workDirectory, "sandbox-resource-usage.json");
      if (claim.capability === "MediaFetch" || claim.capability === "MediaNormalize") {
        inputPath = join(workDirectory, "input.media");
      } else if (claim.capability === "Transcribe") {
        inputPath = join(workDirectory, "input.wav");
      }
      const attemptStartedAt = dependencies.clock();
      const resourceMeasurement = await startResourceMeasurement(attemptStartedAt);
      const measuredUsage = async (completedAt: Date) => resourceMeasurement.finish({
        completedAt,
        sandboxUsagePath: usagePath,
        temporaryStorageBytes: await temporaryStorageUsage([workDirectory]),
      });
      const abortController = new AbortController();
      // Attempt execution is bounded independently of the renewable lease and provider operation.
      const executionTimer = claim.attemptExecutionDeadline ? setTimeout(() => abortController.abort(),
        Math.max(0,new Date(claim.attemptExecutionDeadline).getTime()-dependencies.clock().getTime())) : undefined;
      executionTimer?.unref();
      let heartbeatChain = Promise.resolve();
      let consecutiveTransientHeartbeatFailures = 0;
      let terminalHeartbeatError: unknown;
      const settleHeartbeat = async () => {
        await heartbeatChain;
        if (terminalHeartbeatError !== undefined) throw terminalHeartbeatError;
      };
      const heartbeatTimer = setInterval(() => {
        heartbeatChain = heartbeatChain.then(async () => {
          if (terminalHeartbeatError !== undefined) return;
          try {
            const observedAt = dependencies.clock();
            const action = await context.heartbeat({
              observedAt,
              leasedUntil: new Date(dependencies.clock().getTime() + leaseDurationMilliseconds),
              resourceUsage: await measuredUsage(observedAt),
            });
            consecutiveTransientHeartbeatFailures = 0;
            if (action === "Cancel") abortController.abort();
          } catch (error) {
            const transientReadTimeout = error instanceof Error && error.message === "Query read timeout";
            if (transientReadTimeout && consecutiveTransientHeartbeatFailures < 2) {
              consecutiveTransientHeartbeatFailures += 1;
              return;
            }
            terminalHeartbeatError = error;
            abortController.abort();
          }
        });
      }, heartbeatIntervalMilliseconds);
      heartbeatTimer.unref();
      try {
        if (claim.capability === "DeriveMarkdown") {
          const stagedInputPath = await context.stageInput(claim.input.reference, "source-input");
          const content = [await readFile(stagedInputPath)];
          clearInterval(heartbeatTimer);
          await settleHeartbeat();
          const chunks: Buffer[] = [];
          for await (const chunk of content) {
            chunks.push(Buffer.from(chunk));
          }
          const inspectionCompletedAt = dependencies.clock();
          const inspectionControl = await context.heartbeat({
            observedAt: inspectionCompletedAt,
            leasedUntil: new Date(dependencies.clock().getTime() + leaseDurationMilliseconds),
            progress: { phase: "Inspection", completed: 1, total: 1, unit: "document" },
            resourceUsage: await measuredUsage(inspectionCompletedAt),
          });
          if (inspectionControl === "Cancel") return true;
          await context.beginValidation({ startedAt: dependencies.clock() });
          let docIr: DocumentIr;
          try {
            const text = Buffer.concat(chunks).toString("utf8");
            docIr = validateDocumentIr(JSON.parse(text));
          } catch (err) {
            const completedAt = dependencies.clock();
            await context.rejectCandidate({
              candidateId: dependencies.createId(),
              rawEvidenceId: dependencies.createId(),
              normalizedResult: { error: "invalid_document_ir" },
              rawEvidence: { error: String(err) },
              warnings: [],
              errorCode: "candidate_validation_failed",
              completedAt,
              resourceUsage: await measuredUsage(completedAt),
            });
            return true;
          }
          const markdownText = documentIrToMarkdown(docIr);
          const bytes = Buffer.from(markdownText, "utf8");
          const outputSha256 = createHash("sha256").update(bytes).digest("hex");
          const outputReference = await context.stageOutput(bytes);
          const completedAt = dependencies.clock();
          await context.publishCandidate({
            candidateId: dependencies.createId(),
            rawEvidenceId: dependencies.createId(),
            outputManifestId: dependencies.createId(),
            outputArtifactId: dependencies.createId(),
            contentDescriptorId: dependencies.createId(),
            outputReference,
            outputSha256,
            outputSizeBytes: bytes.byteLength,
            rawEvidence: { schemaVersion: "derive-markdown-evidence-v1", derivedAt: completedAt.toISOString() },
            normalizedResult: docIr,
            warnings: [],
            completedAt,
            resourceUsage: await measuredUsage(completedAt),
            additionalOutputs: [],
          });
          return true;
        }

        if (claim.capability === "MediaFetch") {
          const stagedInputPath = await context.stageInput(claim.input.reference, "source-input");
          inputPath = stagedInputPath;

          let isUrlSource = false;
          let sourceUrl: string | undefined;
          let headers: Record<string, string> | undefined;
          let cookies: string | undefined;
          let audioRange: unknown;
          let preferTranscript = false;
          try {
            const raw = await readFile(inputPath, "utf8");
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object") {
              const u = typeof parsed.url === "string" ? parsed.url : typeof parsed.sourceUrl === "string" ? parsed.sourceUrl : undefined;
              if (u) {
                isUrlSource = true;
                sourceUrl = u;
                audioRange = parsed.audioRange;
                preferTranscript = parsed.preferTranscript === true;
                if (parsed.headers && typeof parsed.headers === "object") {
                  headers = parsed.headers as Record<string, string>;
                }
                if (typeof parsed.cookies === "string") {
                  cookies = parsed.cookies;
                }
              }
            }
          } catch {
            // Not a JSON url source, treat as direct media file
          }

          let mediaPath: string;
          let mediaType: string;
          let sizeBytes: number;
          let sha256: string;
          let rawEvidence: unknown;
          let normalizedResult: import("../media/contracts.js").MediaFetchResult;

          if (isUrlSource) {
            if (!dependencies.fetchMedia) throw new Error("media_fetch_failed");
            if (audioRange !== undefined && !isAudioRange(audioRange)) throw new Error("media_validation_failed");
            const fetched = await dependencies.fetchMedia({
              sourceUrl: sourceUrl!,
              headers,
              cookies,
              ...(audioRange ? { audioRange } : {}),
              ...(preferTranscript ? { preferTranscript } : {}),
              outputDirectory: workDirectory,
              usagePath,
              signal: abortController.signal,
            });
            mediaPath = fetched.mediaPath;
            mediaType = fetched.mediaType;
            sizeBytes = fetched.sizeBytes;
            sha256 = fetched.sha256;
            rawEvidence = fetched.evidence;
            normalizedResult = {
              schemaVersion: "media-fetch-v1",
              ...(fetched.evidence.sourceUrl ? { sourceUrl: fetched.evidence.sourceUrl } : {}),
              mediaType,
              sizeBytes,
              sha256,
              ...(fetched.title ? { title: fetched.title } : {}),
              ...(fetched.durationSeconds ? { durationSeconds: fetched.durationSeconds } : {}),
              ...(fetched.evidence.audioRange ? { audioRange: fetched.evidence.audioRange } : {}),
              ...(fetched.evidence.transcriptStatus ? { transcriptStatus: fetched.evidence.transcriptStatus } : {}),
              ...(fetched.sourceTranscript ? { sourceTranscript: fetched.sourceTranscript } : {}),
            };
          } else {
            const digest = await fileDigest(inputPath);
            mediaPath = inputPath;
            mediaType = await detectMediaFileType(inputPath);
            sizeBytes = digest.sizeBytes;
            sha256 = digest.sha256;
            rawEvidence = {
              schemaVersion: "media-fetch-evidence-v1",
              contentType: mediaType,
              sizeBytes,
              sha256,
              fetchedAt: dependencies.clock().toISOString(),
            };
            normalizedResult = {
              schemaVersion: "media-fetch-v1",
              mediaType,
              sizeBytes,
              sha256,
            };
          }

          clearInterval(heartbeatTimer);
          await settleHeartbeat();
          const inspectionCompletedAt = dependencies.clock();
          const inspectionControl = await context.heartbeat({
            observedAt: inspectionCompletedAt,
            leasedUntil: new Date(dependencies.clock().getTime() + leaseDurationMilliseconds),
            progress: { phase: "Inspection", completed: 1, total: 1, unit: "media" },
            resourceUsage: await measuredUsage(inspectionCompletedAt),
          });
          if (inspectionControl === "Cancel") return true;

          await context.beginValidation({ startedAt: dependencies.clock() });
          if (!isValidMediaFetchResult(normalizedResult)) {
            const completedAt = dependencies.clock();
            await context.rejectCandidate({
              candidateId: dependencies.createId(),
              rawEvidenceId: dependencies.createId(),
              normalizedResult,
              rawEvidence,
              warnings: [],
              errorCode: "candidate_validation_failed",
              completedAt,
              resourceUsage: await measuredUsage(completedAt),
            });
            return true;
          }

          const validationCompletedAt = dependencies.clock();
          const validationControl = await context.heartbeat({
            observedAt: validationCompletedAt,
            leasedUntil: new Date(dependencies.clock().getTime() + leaseDurationMilliseconds),
            progress: { phase: "Validation", completed: 1, total: 1, unit: "candidate" },
            resourceUsage: await measuredUsage(validationCompletedAt),
          });
          if (validationControl === "Cancel") return true;

          const outputReference = await context.stageOutput({ path: mediaPath });

          const completedAt = dependencies.clock();
          await context.publishCandidate({
            candidateId: dependencies.createId(),
            rawEvidenceId: dependencies.createId(),
            outputManifestId: dependencies.createId(),
            outputArtifactId: dependencies.createId(),
            contentDescriptorId: dependencies.createId(),
            primaryMediaType: mediaType,
            outputReference,
            outputSha256: sha256,
            outputSizeBytes: sizeBytes,
            rawEvidence,
            normalizedResult,
            warnings: [],
            completedAt,
            resourceUsage: await measuredUsage(completedAt),
            additionalOutputs: [],
          });
          return true;
        }

        if (claim.capability === "MediaNormalize") {
          const stagedInputPath = await context.stageInput(claim.input.reference, "source-input");
          inputPath = stagedInputPath;

          if (!dependencies.normalizeMedia) throw new Error("media_normalization_failed");
          const normalizationStartedAt = dependencies.clock();
          const normalizationControl = await context.heartbeat({
            observedAt: normalizationStartedAt,
            leasedUntil: new Date(dependencies.clock().getTime() + leaseDurationMilliseconds),
            progress: { phase: "Inspection", completed: 0, total: 1, unit: "media" },
            resourceUsage: await measuredUsage(normalizationStartedAt),
          });
          if (normalizationControl === "Cancel") return true;
          const outputWavPath = join(workDirectory, "normalized.wav");
          const evidencePath = join(workDirectory, "normalize-result.json");
          const normalizedOutput = await dependencies.normalizeMedia({
            inputPath,
            outputPath: outputWavPath,
            evidencePath,
            usagePath,
            signal: abortController.signal,
          });
          const normalized = normalizedOutput.result;

          clearInterval(heartbeatTimer);
          await settleHeartbeat();
          const inspectionCompletedAt = dependencies.clock();
          const inspectionControl = await context.heartbeat({
            observedAt: inspectionCompletedAt,
            leasedUntil: new Date(dependencies.clock().getTime() + leaseDurationMilliseconds),
            progress: { phase: "Inspection", completed: 1, total: 1, unit: "media" },
            resourceUsage: await measuredUsage(inspectionCompletedAt),
          });
          if (inspectionControl === "Cancel") return true;

          await context.beginValidation({ startedAt: dependencies.clock() });
          if (!isValidMediaNormalizeResult(normalized)) {
            const completedAt = dependencies.clock();
            await context.rejectCandidate({
              candidateId: dependencies.createId(),
              rawEvidenceId: dependencies.createId(),
              normalizedResult: normalized,
              rawEvidence: normalizedOutput.evidence,
              warnings: [],
              errorCode: "candidate_validation_failed",
              completedAt,
              resourceUsage: await measuredUsage(completedAt),
            });
            return true;
          }

          const validationCompletedAt = dependencies.clock();
          const validationControl = await context.heartbeat({
            observedAt: validationCompletedAt,
            leasedUntil: new Date(dependencies.clock().getTime() + leaseDurationMilliseconds),
            progress: { phase: "Validation", completed: 1, total: 1, unit: "candidate" },
            resourceUsage: await measuredUsage(validationCompletedAt),
          });
          if (validationControl === "Cancel") return true;

          const outputReference = await context.stageOutput({ path: outputWavPath });

          const completedAt = dependencies.clock();
          await context.publishCandidate({
            candidateId: dependencies.createId(),
            rawEvidenceId: dependencies.createId(),
            outputManifestId: dependencies.createId(),
            outputArtifactId: dependencies.createId(),
            contentDescriptorId: dependencies.createId(),
            primaryMediaType: "audio/wav",
            outputReference,
            outputSha256: normalized.sha256,
            outputSizeBytes: normalized.sizeBytes,
            rawEvidence: normalizedOutput.evidence,
            normalizedResult: normalized,
            warnings: [],
            completedAt,
            resourceUsage: await measuredUsage(completedAt),
            additionalOutputs: [],
          });
          return true;
        }

        if (claim.capability === "Transcribe") {
          const stagedInputPath = await context.stageInput(claim.input.reference, "source-input");
          inputPath = stagedInputPath;

          const isCloud = claim.adapterId === cloudTranscribeAdapterId;
          if (isCloud ? !dependencies.runCloudTranscription : !dependencies.transcribeAudio) throw new Error("transcription_failed");
          const profile = claim.effectiveSettings?.profile;
          if (!(isCloud ? ["Cloud"] : ["Quality"]).includes(String(profile))) {
            throw new Error("transcription_failed");
          }

          const transcribeStartedAt = dependencies.clock();
          const transcribeControl = await context.heartbeat({
            observedAt: transcribeStartedAt,
            leasedUntil: new Date(dependencies.clock().getTime() + leaseDurationMilliseconds),
            progress: { phase: "Inspection", completed: 0, total: 1, unit: "media" },
            resourceUsage: await measuredUsage(transcribeStartedAt),
          });
          if (transcribeControl === "Cancel") return true;

          const outputJsonPath = join(workDirectory, "transcribe-output.json");
          const outputTranscriptPath = join(workDirectory, "transcript.txt");
          const transcribedOutput = isCloud
            ? await dependencies.runCloudTranscription!({ claim, audio: await readFile(inputPath),
                modelId: String(claim.effectiveSettings?.model), signal: abortController.signal })
            : await dependencies.transcribeAudio!({
            profile: profile as "Quality",
            inputPath,
            outputJsonPath,
            outputTranscriptPath,
            usagePath,
            signal: abortController.signal,
          });

          const transcribeResult = transcribedOutput.result;
          const transcribeEvidence = transcribedOutput.evidence;

          clearInterval(heartbeatTimer);
          await settleHeartbeat();
          const inspectionCompletedAt = dependencies.clock();
          const inspectionControl = await context.heartbeat({
            observedAt: inspectionCompletedAt,
            leasedUntil: new Date(dependencies.clock().getTime() + leaseDurationMilliseconds),
            progress: { phase: "Inspection", completed: 1, total: 1, unit: "media" },
            resourceUsage: await measuredUsage(inspectionCompletedAt),
          });
          if (inspectionControl === "Cancel") return true;

          await context.beginValidation({ startedAt: dependencies.clock() });

          const settings = claim.effectiveSettings ?? {};
          const expectedModel = String(settings.model);
          const expectedComputeType = settings.computeType as "int8_float32";
          const expectedModelRevision = String(settings.modelRevision);
          const isValidCandidate = isValidTranscribeOutput(transcribedOutput, {
            profile: profile as "Quality" | "Cloud",
            model: expectedModel,
            modelRevision: expectedModelRevision,
            computeType: isCloud ? null : expectedComputeType,
            beamSize: isCloud ? null : Number(settings.beamSize),
            vad: isCloud ? null : settings.vad === true,
            vadConfig: typeof settings.vadConfig === "string" ? settings.vadConfig : null,
            adapter: { id: String(claim.adapterId), revision: String(claim.adapterRevision) },
          });

          if (!isValidCandidate) {
            const completedAt = dependencies.clock();
            await context.rejectCandidate({
              candidateId: dependencies.createId(),
              rawEvidenceId: dependencies.createId(),
              normalizedResult: transcribeResult,
              rawEvidence: transcribeEvidence,
              warnings: transcribedOutput.warnings ?? [],
              errorCode: "candidate_validation_failed",
              completedAt,
              resourceUsage: await measuredUsage(completedAt),
            });
            return true;
          }

          const validationCompletedAt = dependencies.clock();
          const validationControl = await context.heartbeat({
            observedAt: validationCompletedAt,
            leasedUntil: new Date(dependencies.clock().getTime() + leaseDurationMilliseconds),
            progress: { phase: "Validation", completed: 1, total: 1, unit: "candidate" },
            resourceUsage: await measuredUsage(validationCompletedAt),
          });
          if (validationControl === "Cancel") return true;

          const transcriptBytes = Buffer.from(transcribedOutput.strictTranscript, "utf8");
          const transcriptSha256 = createHash("sha256").update(transcriptBytes).digest("hex");
          const transcriptReference = await context.stageOutput(transcriptBytes);

          const scoringViewBytes = Buffer.from(transcribedOutput.normalizedScoringView, "utf8");
          const scoringViewSha256 = createHash("sha256").update(scoringViewBytes).digest("hex");
          const scoringViewReference = await context.stageOutput(scoringViewBytes);

          const additionalOutputs = [
            {
              artifactId: dependencies.createId(),
              contentDescriptorId: dependencies.createId(),
              outputPort: "scoringView" as const,
              mediaType: "text/plain; charset=utf-8" as const,
              reference: scoringViewReference,
              sha256: scoringViewSha256,
              sizeBytes: scoringViewBytes.byteLength,
            },
          ];

          const completedAt = dependencies.clock();
          await context.publishCandidate({
            candidateId: dependencies.createId(),
            rawEvidenceId: dependencies.createId(),
            outputManifestId: dependencies.createId(),
            outputArtifactId: dependencies.createId(),
            contentDescriptorId: dependencies.createId(),
            primaryMediaType: "text/plain; charset=utf-8",
            outputReference: transcriptReference,
            outputSha256: transcriptSha256,
            outputSizeBytes: transcriptBytes.byteLength,
            rawEvidence: transcribeEvidence,
            normalizedResult: transcribeResult,
            warnings: transcribedOutput.warnings ?? [],
            completedAt,
            resourceUsage: await measuredUsage(completedAt),
            additionalOutputs,
          });
          return true;
        }

        const isCorrection = claim.capability === "CorrectDocumentIr";
        const extraction = claim.capability === "ExtractDigitalPdf";
        const ocr = claim.capability === "OcrScannedPdf";

        let rawEvidence: unknown;
        let normalizedResult: ExecutionResult | null = null;
        let encryptedInputDetected = false;
        let warnings: string[] = [];
        let searchablePdf: Buffer | undefined = undefined;
        let imageOutputs: import("./worker-control.js").CandidatePublication["additionalOutputs"] = [];

        if (isCorrection) {
          try {
            const stagedInputPath = await context.stageInput(claim.input.reference, "source-input");
            const content = [await readFile(stagedInputPath)];
            const chunks: Uint8Array[] = [];
            for await (const chunk of content) {
              chunks.push(chunk);
            }
            const buffer = Buffer.concat(chunks);
            const inputIr = JSON.parse(buffer.toString("utf8"));
            validateDocumentIr(inputIr);
            const corrections = claim.corrections ?? [];
            const derivedIr = applyDocumentIrCorrections(inputIr, corrections);
            normalizedResult = derivedIr;
            rawEvidence = {
              schemaVersion: "document-correction-evidence-v1",
              corrections,
              appliedAt: dependencies.clock().toISOString(),
            };
          } catch (err) {
            throw new Error("document_correction_failed");
          }
        } else {
          if (claim.inputBundleMembers?.length) {
            if (!dependencies.assembleRecoveredPageBundle) throw new Error("pdf_recovery_failed");
            const pagePaths: string[] = [];
            for (const [index, member] of claim.inputBundleMembers.entries()) {
              const pagePath = await context.stageInput(member.reference, `page-${index + 1}.pdf`);
              pagePaths.push(pagePath);
            }
            const manifestPath = join(workDirectory, "recovered-page-bundle.json");
            await writeFile(manifestPath, JSON.stringify({ pages: pagePaths }), { encoding: "utf8", flag: "wx" });
            await dependencies.assembleRecoveredPageBundle({
              manifestPath,
              outputPdfPath: inputPath,
              usagePath,
              signal: abortController.signal,
            });
          } else {
            const stagedInputPath = await context.stageInput(claim.input.reference, "source-input");
            inputPath = stagedInputPath;
          }
          if (claim.adapterId === "azure-document-intelligence") {
            if (!dependencies.runAzureDocument) throw new Error("azure_adapter_unavailable");
            // Reject larger PDFs before any credential resolution or external request.
            // Enforce the paid service bound; never silently accept partial-page output.
            const inspection = await dependencies.inspectPdf({ inputPath,
              outputPath: join(workDirectory, "azure-input-inspection.json"), usagePath,
              signal: abortController.signal }) as { pageCount?: unknown; encrypted?: unknown };
            if (inspection.encrypted !== false || !Number.isSafeInteger(inspection.pageCount)
              || (inspection.pageCount as number) < 1 || (inspection.pageCount as number) > azureMaximumPages) {
              throw new Error("pdf_extraction_failed");
            }
            const azure = await dependencies.runAzureDocument({
              operationRunId: claim.operationRunId,
              expectedPageCount: inspection.pageCount as number,
              pdf: await readFile(inputPath),
              signal: abortController.signal,
            });
            rawEvidence = azure.rawEvidence;
            normalizedResult = validateDocumentIr(azure.documentIr);
          } else {
            const ocrProcessor = ocr ? dependencies.ocrProcessors?.get(claim.adapterId ?? "") : undefined;
            const extractProcessor = extraction
              ? dependencies.extractProcessors?.get(claim.adapterId ?? "") ?? dependencies.extractPdf
              : undefined;
            const processor = ocr ? ocrProcessor : extraction ? extractProcessor : dependencies.inspectPdf;
            if (!processor) throw new Error(ocr ? "ocr_failed" : "pdf_extraction_failed");
            const profile = claim.effectiveSettings?.profile;
            if (ocr && !["Fast", "Balanced", "Quality"].includes(String(profile))) {
              throw new Error("ocr_failed");
            }
            rawEvidence = ocr
              ? await ocrProcessor!({
                  inputPath,
                  outputPath,
                  searchablePdfPath,
                  usagePath,
                  profile: profile as "Fast" | "Balanced" | "Quality",
                  signal: abortController.signal,
                })
              : await (processor as NonNullable<typeof dependencies.extractPdf>)({
                  inputPath,
                  outputPath,
                  usagePath,
                  signal: abortController.signal,
                });
            warnings = typeof (rawEvidence as { warnings?: unknown }).warnings === "object"
              && Array.isArray((rawEvidence as { warnings?: unknown }).warnings)
              ? (rawEvidence as { warnings: unknown[] }).warnings.filter((value): value is string => typeof value === "string")
              : [];
            searchablePdf = ocr ? await readFile(searchablePdfPath) : undefined;
            encryptedInputDetected = !ocr && !extraction && isEncryptedInspectionEvidence(rawEvidence);
            const stagedImages = (ocr || extraction) ? await stageDocumentImages(rawEvidence, context, dependencies.createId) : undefined;
            imageOutputs = stagedImages?.outputs ?? [];
            const validationEvidence = stagedImages?.document ? { ...(rawEvidence as object), documentIr: stagedImages.document } : rawEvidence;
            normalizedResult = ocr
              ? validateOcrEvidence(
                  validationEvidence,
                  searchablePdf!,
                  profile as "Fast" | "Balanced" | "Quality",
                  { id: claim.adapterId!, revision: claim.adapterRevision! },
                )
              : extraction
              ? validateExtraction(validationEvidence)
              : encryptedInputDetected
              ? null
              : validateInspection(rawEvidence);
          }
        }
        clearInterval(heartbeatTimer);
        await settleHeartbeat();
        const inspectionCompletedAt = dependencies.clock();
        const inspectionControl = await context.heartbeat({
          observedAt: inspectionCompletedAt,
          leasedUntil: new Date(dependencies.clock().getTime() + leaseDurationMilliseconds),
          progress: { phase: "Inspection", completed: 1, total: 1, unit: "document" },
          resourceUsage: await measuredUsage(inspectionCompletedAt),
        });
        if (inspectionControl === "Cancel") return true;
        await context.beginValidation({ startedAt: dependencies.clock() });
        if (encryptedInputDetected || !normalizedResult) {
          const completedAt = dependencies.clock();
          await context.rejectCandidate({
            candidateId: dependencies.createId(),
            rawEvidenceId: dependencies.createId(),
            normalizedResult: rawEvidence,
            rawEvidence,
            warnings,
            errorCode: encryptedInputDetected ? "encrypted_input_detected" : "candidate_validation_failed",
            completedAt,
            resourceUsage: await measuredUsage(completedAt),
          });
          return true;
        }

        const validationCompletedAt = dependencies.clock();
        const validationControl = await context.heartbeat({
          observedAt: validationCompletedAt,
          leasedUntil: new Date(dependencies.clock().getTime() + leaseDurationMilliseconds),
          progress: { phase: "Validation", completed: 1, total: 1, unit: "candidate" },
          resourceUsage: await measuredUsage(validationCompletedAt),
        });
        if (validationControl === "Cancel") return true;

        const bytes = Buffer.from(`${JSON.stringify(normalizedResult)}\n`, "utf8");
        const outputSha256 = createHash("sha256").update(bytes).digest("hex");
        const outputReference = await context.stageOutput(bytes);
        const additionalOutputs = [...(imageOutputs ?? [])];
        if (extraction || isCorrection) {
          const markdownBytes = Buffer.from(documentIrToMarkdown(normalizedResult as DocumentIr), "utf8");
          const markdownSha256 = createHash("sha256").update(markdownBytes).digest("hex");
          const markdownReference = await context.stageOutput(markdownBytes);
          additionalOutputs.push({
            artifactId: dependencies.createId(),
            contentDescriptorId: dependencies.createId(),
            outputPort: "markdown" as const,
            mediaType: "text/markdown; charset=utf-8" as const,
            reference: markdownReference,
            sha256: markdownSha256,
            sizeBytes: markdownBytes.byteLength,
          });
        }
        if (isCorrection) {
          const ragProjection = documentIrToRagProjection(normalizedResult as DocumentIr);
          const ragBytes = Buffer.from(`${JSON.stringify(ragProjection, null, 2)}\n`, "utf8");
          const ragSha256 = createHash("sha256").update(ragBytes).digest("hex");
          const ragReference = await context.stageOutput(ragBytes);
          additionalOutputs.push({
            artifactId: dependencies.createId(),
            contentDescriptorId: dependencies.createId(),
            outputPort: "ragProjection" as const,
            mediaType: "application/vnd.personal-platform.rag-projection+json" as const,
            reference: ragReference,
            sha256: ragSha256,
            sizeBytes: ragBytes.byteLength,
          });
        }
        if (ocr) {
          const searchablePdfSha256 = createHash("sha256").update(searchablePdf!).digest("hex");
          const searchablePdfReference = await context.stageOutput(searchablePdf!);
          additionalOutputs.push({
            artifactId: dependencies.createId(),
            contentDescriptorId: dependencies.createId(),
            outputPort: "searchablePdf" as const,
            mediaType: "application/pdf" as const,
            reference: searchablePdfReference,
            sha256: searchablePdfSha256,
            sizeBytes: searchablePdf!.byteLength,
          });
        }
        const completedAt = dependencies.clock();
        await context.publishCandidate({
          candidateId: dependencies.createId(),
          rawEvidenceId: dependencies.createId(),
          outputManifestId: dependencies.createId(),
          outputArtifactId: dependencies.createId(),
          contentDescriptorId: dependencies.createId(),
          normalizedResult,
          rawEvidence,
          outputReference,
          outputSha256,
          outputSizeBytes: bytes.byteLength,
          additionalOutputs,
          warnings,
          completedAt,
          resourceUsage: await measuredUsage(completedAt),
        });
        return true;
      } catch (error) {
        try {
          const completedAt = dependencies.clock();
          await context.failAttempt({
            errorCode: safeFailureCode(error, claim.capability),
            ...((error instanceof PdfProcessorFailure || error instanceof CloudTranscribeFailure)
              ? { failureEvidence: { id: dependencies.createId(), evidence: error.rawEvidence } } : {}),
            completedAt,
            resourceUsage: await measuredUsage(completedAt),
          });
        } catch (failureError) {
          if (!(failureError instanceof Error) || failureError.message !== "stale_execution_result") {
            throw failureError;
          }
        }
        return true;
      } finally {
        clearTimeout(executionTimer);
        resourceMeasurement.stop();
        clearInterval(heartbeatTimer);
        await heartbeatChain;
        await context.close();
      }
    },
  };
}
