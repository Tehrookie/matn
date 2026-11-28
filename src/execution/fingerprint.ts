import { documentNormalizer, ocrNormalizerAsset } from "./ocr-normalizer.js";
import { whisperAudioDecoder } from "../media/whisper-audio-decoder.js";
import { createHash } from "node:crypto";

export interface ExecutionFingerprintInput {
  capability: { id: string; contractRevision: string };
  providerRevision: string;
  adapter: { id: string; revision: string };
  runtimeDependencies: Record<string, unknown>;
  effectiveSettings: Record<string, unknown>;
  inputs: Array<{ role: string; position: number; payloadSha256: string }>;
  declaredEffects: Record<string, unknown>;
  corrections?: import("../documents/document-ir.js").DocumentIrCorrection[];
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Execution Fingerprint values must be finite.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  throw new TypeError("Execution Fingerprint values must be JSON-compatible.");
}

export function executionFingerprint(input: ExecutionFingerprintInput): string {
  return createHash("sha256").update(canonicalJson({
    schemaVersion: "execution-fingerprint-v1",
    ...input,
  })).digest("hex");
}

export function inspectPdfExecutionFingerprint(input: {
  contractRevision: string;
  providerRevision: string;
  adapter: { id: string; revision: string };
  runtimeRevision: string;
  runtime: { package?: string; version?: string };
  effectiveSettings: Record<string, unknown>;
  inputPayloadSha256: string;
}): string {
  return pdfExecutionFingerprint({ capability: "InspectPdf", ...input });
}

export function pdfExecutionFingerprint(input: {
  capability:
    | "InspectPdf"
    | "ExtractDigitalPdf"
    | "OcrScannedPdf"
    | "CorrectDocumentIr"
    | "DeriveMarkdown"
    | "MediaFetch"
    | "MediaNormalize"
    | "Transcribe";
  contractRevision: string;
  providerRevision: string;
  adapter: { id: string; revision: string };
  runtimeRevision: string;
  runtime: { package?: string; version?: string };
  effectiveSettings: Record<string, unknown>;
  inputPayloadSha256: string;
  corrections?: import("../documents/document-ir.js").DocumentIrCorrection[];
}): string {
  return executionFingerprint({
    capability: { id: input.capability, contractRevision: input.contractRevision },
    providerRevision: input.providerRevision,
    adapter: input.adapter,
    runtimeDependencies: {
      runtimeRevision: input.runtimeRevision,
      ...(documentNormalizer(input.adapter.id) ? { documentNormalizer: documentNormalizer(input.adapter.id) } : {}),
      ...(ocrNormalizerAsset(input.adapter.id) ? { normalizer: ocrNormalizerAsset(input.adapter.id) } : {}),
      ...(whisperAudioDecoder(input.adapter.id) ? { audioDecoder: whisperAudioDecoder(input.adapter.id) } : {}),
      ...(input.runtime.package ? { package: input.runtime.package } : {}),
      ...(input.runtime.version ? { version: input.runtime.version } : {}),
    },
    effectiveSettings: input.effectiveSettings,
    inputs: [{ role: "document", position: 0, payloadSha256: input.inputPayloadSha256 }],
    declaredEffects: {},
    ...(input.corrections ? { corrections: input.corrections } : {}),
  });
}
