import { createHash } from "node:crypto";
import { normalizeScoringText } from "./transcribe-normalization.js";
import { whisperAudioDecoder } from "./whisper-audio-decoder.js";

export interface TranscribeSegment {
  id: number;
  start: number;
  end: number;
  text: string;
}

export interface TranscribeResult {
  schemaVersion: "transcribe-v1";
  transcript: string;
  normalizedScoringView: string;
  segments: TranscribeSegment[];
  language: string;
  languageProbability?: number | null;
  durationSeconds: number;
  profile: "Quality" | "Cloud";
  model: string;
  computeType: "int8_float32" | null;
  vad: boolean | null;
  beamSize: number | null;
  cloud?: { timing: "Unavailable"; channel: "openrouter" | "soniox"; actualCostUsd: number | null; actualUsdPerAudioHour: number | null };
}

export interface TranscribeEvidence {
  schemaVersion: "transcribe-evidence-v1";
  adapter: {
    id: string;
    revision: string;
  };
  runtime: {
    package: string;
    version: string;
    license?: string;
    audioDecoder?: { id: string; revision: string };
  };
  model: {
    name: string;
    revision: string;
    computeType: "int8_float32" | null;
    quantization?: string;
    sha256?: string;
    license?: string;
  };
  vad: {
    enabled: boolean | null;
    config?: string | null;
  };
  beamSize: number | null;
  language: string;
  languageProbability?: number | null;
  durationSeconds: number;
  segmentCount: number;
  strictTranscriptSha256: string;
  strictTranscriptSizeBytes: number;
  scoringViewSha256: string;
  scoringViewSizeBytes: number;
  sandboxNetwork: string;
  transcribedAt: string;
  cloud?: { channel: "openrouter" | "soniox"; modelId: string; actualCostUsd: number | null;
    timing: "Unavailable" | "NativeSegments"; rawResponse: unknown; inputSha256: string };

}

export interface TranscribeOutput {
  result: TranscribeResult;
  evidence: TranscribeEvidence;
  strictTranscript: string;
  normalizedScoringView: string;
  warnings?: string[];
}

export function isValidTranscribeOutput(
  output: TranscribeOutput,
  expected: {
    profile: "Quality" | "Cloud";
    model: string;
    modelRevision: string;
    computeType: "int8_float32" | null;
    beamSize: number | null;
    vad: boolean | null;
    vadConfig: string | null;
    adapter: { id: string; revision: string };
  },
): boolean {
  const { result, evidence } = output;
  if (
    !result || !evidence
    || result.schemaVersion !== "transcribe-v1"
    || evidence.schemaVersion !== "transcribe-evidence-v1"
    || result.profile !== expected.profile
    || result.model !== expected.model
    || result.computeType !== expected.computeType
    || result.beamSize !== expected.beamSize
    || result.vad !== expected.vad
    || evidence.adapter.id !== expected.adapter.id
    || evidence.adapter.revision !== expected.adapter.revision
    || evidence.model.name !== expected.model
    || evidence.model.revision !== expected.modelRevision
    || evidence.model.computeType !== expected.computeType
    || evidence.beamSize !== expected.beamSize
    || evidence.vad.enabled !== expected.vad
    || (evidence.vad.config ?? null) !== expected.vadConfig
    || typeof result.transcript !== "string"
    || typeof result.normalizedScoringView !== "string"
    || output.strictTranscript !== result.transcript
    || output.normalizedScoringView !== result.normalizedScoringView
    || normalizeScoringText(result.transcript) !== result.normalizedScoringView
    || typeof result.language !== "string" || result.language.length === 0
    || !Number.isFinite(result.durationSeconds) || result.durationSeconds < 0
    || evidence.language !== result.language
    || evidence.durationSeconds !== result.durationSeconds
    || !Array.isArray(result.segments)
    || evidence.segmentCount !== result.segments.length
    || !Array.isArray(output.warnings ?? [])
    || !(output.warnings ?? []).every((warning) => typeof warning === "string")
  ) return false;
  if (expected.profile === "Cloud") {
    const cloud = evidence.cloud;
    if (!cloud || cloud.modelId !== expected.model || !/^[a-f0-9]{64}$/.test(cloud.inputSha256)
      || !["openrouter", "soniox"].includes(cloud.channel) || cloud.timing !== "Unavailable"
      || evidence.sandboxNetwork !== "Brokered" || result.segments.length !== 0
      || !result.cloud || result.cloud.timing !== "Unavailable" || result.cloud.channel !== cloud.channel || result.cloud.actualCostUsd !== cloud.actualCostUsd
      || (cloud.actualCostUsd !== null && (!Number.isFinite(cloud.actualCostUsd) || cloud.actualCostUsd < 0))
      || result.cloud.actualUsdPerAudioHour !== (cloud.actualCostUsd === null || result.durationSeconds === 0
        ? null : cloud.actualCostUsd * 3600 / result.durationSeconds)) return false;
  }
  const decoder = whisperAudioDecoder(expected.adapter.id);
  if (decoder && (evidence.runtime.audioDecoder?.id !== decoder.id
    || evidence.runtime.audioDecoder.revision !== decoder.revision)) return false;
  const validProbability = (value: number | null | undefined) =>
    value === undefined || value === null || (Number.isFinite(value) && value >= 0 && value <= 1);
  if (!validProbability(result.languageProbability) || !validProbability(evidence.languageProbability)) return false;
  if (result.languageProbability !== evidence.languageProbability) return false;
  if (!result.segments.every((segment, index, segments) =>
    Number.isSafeInteger(segment.id) && segment.id === index
    && Number.isFinite(segment.start) && segment.start >= 0
    && Number.isFinite(segment.end) && segment.end > segment.start
    && (index === 0 || segment.start >= segments[index - 1]!.end)
    && segment.end <= result.durationSeconds + 0.001
    && typeof segment.text === "string" && segment.text.length > 0)) return false;
  const transcriptBytes = Buffer.from(result.transcript, "utf8");
  const scoringBytes = Buffer.from(result.normalizedScoringView, "utf8");
  return evidence.strictTranscriptSizeBytes === transcriptBytes.byteLength
    && evidence.strictTranscriptSha256 === createHash("sha256").update(transcriptBytes).digest("hex")
    && evidence.scoringViewSizeBytes === scoringBytes.byteLength
    && evidence.scoringViewSha256 === createHash("sha256").update(scoringBytes).digest("hex");
}

