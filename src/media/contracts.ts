/** Semantic workflow ports and publication formats are owned by Media. */
export const MEDIA_CAPABILITY_CONTRACTS = {
  MediaFetch: {
    inputs: { inputArtifact: "application/vnd.personal-platform.media-source-url+json" },
    outputs: {
      media: "application/vnd.personal-platform.media",
    },
  },
  MediaNormalize: {
    inputs: { inputArtifact: "application/vnd.personal-platform.media" },
    outputs: {
      audio: "audio/wav",
    },
  },
  Transcribe: {
    inputs: { inputArtifact: "audio/wav" },
    outputs: {
      transcript: "text/plain; charset=utf-8",
      scoringView: "text/plain; charset=utf-8",
    },
  },
} as const;

export const MEDIA_OUTPUT_POLICIES = {
  MediaFetch: {
    rawEvidenceMediaType: "application/vnd.personal-platform.media-fetch-evidence+json",
    primaryMediaType: "application/vnd.personal-platform.media",
    primaryPort: "media",
    outputs(primaryArtifactId: string) {
      return {
        media: [primaryArtifactId],
      };
    },
  },
  MediaNormalize: {
    rawEvidenceMediaType: "application/vnd.personal-platform.media-normalize-evidence+json",
    primaryMediaType: "audio/wav",
    primaryPort: "audio",
    outputs(primaryArtifactId: string) {
      return {
        audio: [primaryArtifactId],
      };
    },
  },
  Transcribe: {
    rawEvidenceMediaType: "application/vnd.personal-platform.transcribe-evidence+json",
    primaryMediaType: "text/plain; charset=utf-8",
    primaryPort: "transcript",
    outputs(primaryArtifactId: string, additional: Array<{ artifactId: string; outputPort: string }>) {
      return {
        transcript: [primaryArtifactId],
        scoringView: additional.filter((output) => output.outputPort === "scoringView").map((output) => output.artifactId),
      };
    },
  },
} as const;

export interface AudioRange {
  startSeconds: number;
  endSeconds: number;
}

export function isAudioRange(value: unknown): value is AudioRange {
  if (!value || typeof value !== "object") return false;
  const { startSeconds, endSeconds } = value as Partial<AudioRange>;
  return typeof startSeconds === "number" && typeof endSeconds === "number"
    && Number.isSafeInteger(startSeconds) && Number.isSafeInteger(endSeconds)
    && startSeconds >= 0 && endSeconds > startSeconds;
}

export interface MediaFetchEvidence {
  schemaVersion: "media-fetch-evidence-v1";
  sourceUrl?: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  extractor?: string;
  title?: string;
  durationSeconds?: number;
  audioRange?: AudioRange;
  transcriptStatus?: TranscriptLookupStatus;
  fetchedAt: string;
}

export type TranscriptLookupStatus = "found" | "not_found" | "unavailable";

export interface SourceTranscript {
  kind: "manual" | "automatic" | "provided";
  language?: string;
  preview: string;
  truncated: boolean;
}

export interface MediaFetchResult {
  schemaVersion: "media-fetch-v1";
  sourceUrl?: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  title?: string;
  durationSeconds?: number;
  audioRange?: AudioRange;
  transcriptStatus?: TranscriptLookupStatus;
  sourceTranscript?: SourceTranscript;
}

export interface MediaNormalizeEvidence {
  schemaVersion: "media-normalize-evidence-v1";
  inputFormat?: string;
  durationSeconds?: number;
  sampleRate: 16000;
  channels: 1;
  codec: "pcm_s16le";
  sizeBytes: number;
  sha256: string;
  sandboxNetwork: string;
  normalizedAt: string;
}

export interface MediaNormalizeResult {
  schemaVersion: "media-normalize-v1";
  sampleRate: 16000;
  channels: 1;
  codec: "pcm_s16le";
  format: "wav";
  durationSeconds?: number;
  sizeBytes: number;
  sha256: string;
}

export interface MediaNormalizeOutput {
  result: MediaNormalizeResult;
  evidence: MediaNormalizeEvidence;
}

// Candidate validation belongs to Media; adapters normalize and Execution controls adoption.
export function isValidMediaFetchResult(result: MediaFetchResult): boolean {
  return Boolean(result.sizeBytes && result.sha256);
}

export function isValidMediaNormalizeResult(result: MediaNormalizeResult): boolean {
  return result.sampleRate === 16000 && result.channels === 1
    && result.codec === "pcm_s16le" && result.format === "wav"
    && Boolean(result.sizeBytes && result.sha256);
}
