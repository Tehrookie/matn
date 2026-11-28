import type {
  ExecutionOutcome,
  EvaluationOutcome,
  EligibilityOutcome,
  EligibilityGate,
  EvaluationContractRevision,
  InputCase,
  FailedGateDetail,
} from "./types.js";
import type { OperationRunView } from "../execution/service.js";

import { characterErrorRate, levenshteinDistance } from "../shared/text-distance.js";
import { normalizeScoringText } from "../media/transcribe-normalization.js";

export function computeWer(reference: string, hypothesis: string): number {
  const refWords = reference.trim() ? reference.trim().split(/\s+/) : [];
  const hypWords = hypothesis.trim() ? hypothesis.trim().split(/\s+/) : [];
  if (refWords.length === 0) {
    return hypWords.length === 0 ? 0 : 1;
  }
  const dist = levenshteinDistance(refWords, hypWords);
  return Number((dist / refWords.length).toFixed(4));
}

export interface TranscriptionEvaluationObservation {
  timingAvailable?: boolean;
  strictTranscript: string;
  normalizedScoringView: string;
  segments: Array<{ start: number; end: number; text: string }>;
  durationSeconds: number;
}

interface WordEditCounts {
  insertions: number;
  deletions: number;
}

function wordEditCounts(reference: string, hypothesis: string): WordEditCounts {
  const ref = reference.trim() ? reference.trim().split(/\s+/) : [];
  const hyp = hypothesis.trim() ? hypothesis.trim().split(/\s+/) : [];
  const lcs = Array.from({ length: ref.length + 1 }, () => new Array<number>(hyp.length + 1).fill(0));
  for (let i = 1; i <= ref.length; i++) {
    for (let j = 1; j <= hyp.length; j++) {
      lcs[i]![j] = ref[i - 1] === hyp[j - 1]
        ? lcs[i - 1]![j - 1]! + 1
        : Math.max(lcs[i - 1]![j]!, lcs[i]![j - 1]!);
    }
  }
  const matchedWords = lcs[ref.length]![hyp.length]!;
  return {
    deletions: ref.length - matchedWords,
    insertions: hyp.length - matchedWords,
  };
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function referenceSegments(inputCase: InputCase): Array<{ start: number; end: number; text: string }> | undefined {
  const raw = inputCase.groundTruth?.metadata?.segments;
  if (!Array.isArray(raw)) return undefined;
  const segments: Array<{ start: number; end: number; text: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return undefined;
    const record = item as Record<string, unknown>;
    const start = asFiniteNumber(record.start);
    const end = asFiniteNumber(record.end);
    if (start === undefined || end === undefined || end < start || typeof record.text !== "string") return undefined;
    segments.push({ start, end, text: record.text });
  }
  return segments;
}

function boundaryErrorPercentileMilliseconds(
  reference: readonly { start: number; end: number }[],
  observed: readonly { start: number; end: number }[],
  boundary: "start" | "end",
  percentile: 0.5 | 0.95,
): number | null {
  // A missing or extra segment has no corresponding boundary. Reporting zero (or
  // averaging only the common prefix) would disguise incomplete transcription.
  if (reference.length !== observed.length) return null;
  if (reference.length === 0) return 0;
  const errors = reference.map((segment, index) =>
    Math.abs(segment[boundary] - observed[index]![boundary]) * 1000).sort((a, b) => a - b);
  const position = (errors.length - 1) * percentile;
  const lower = Math.floor(position);
  const fraction = position - lower;
  return Number((errors[lower]! + fraction * ((errors[lower + 1] ?? errors[lower]!) - errors[lower]!)).toFixed(4));
}

function unionDuration(intervals: readonly { start: number; end: number }[]): number {
  const sorted = [...intervals].filter((item) => item.end > item.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  let covered = 0;
  let currentStart: number | undefined;
  let currentEnd: number | undefined;
  for (const interval of sorted) {
    if (currentStart === undefined || currentEnd === undefined) {
      currentStart = interval.start;
      currentEnd = interval.end;
      continue;
    }
    if (interval.start <= currentEnd) {
      currentEnd = Math.max(currentEnd, interval.end);
      continue;
    }
    covered += currentEnd - currentStart;
    currentStart = interval.start;
    currentEnd = interval.end;
  }
  if (currentStart !== undefined && currentEnd !== undefined) {
    covered += currentEnd - currentStart;
  }

  return covered;
}

function intervalCoverage(
  reference: readonly { start: number; end: number }[],
  observed: readonly { start: number; end: number }[],
): number | null {
  const referenceDuration = unionDuration(reference);
  if (referenceDuration === 0) {
    return unionDuration(observed) === 0 ? 1 : 0;
  }

  const intersections: Array<{ start: number; end: number }> = [];
  for (const ref of reference) {
    for (const obs of observed) {
      const start = Math.max(ref.start, obs.start);
      const end = Math.min(ref.end, obs.end);
      if (end > start) intersections.push({ start, end });
    }
  }
  return Number((Math.min(unionDuration(intersections), referenceDuration) / referenceDuration).toFixed(4));
}

export interface EvaluationInput {
  operationRun?: OperationRunView | null | undefined;
  extractedText?: string | undefined;
  error?: { code?: string | undefined; message?: string | undefined } | undefined;
  durationMilliseconds?: number | undefined;
}

export function evaluateExecutionOutcome(input: EvaluationInput): ExecutionOutcome {
  const op = input.operationRun;
  if (!op) {
    return {
      status: "Failed",
      durationMilliseconds: input.durationMilliseconds ?? 0,
      errorCode: input.error?.code ?? "operation_not_started",
      errorMessage: input.error?.message ?? "Execution did not start.",
    };
  }

  if (op.status === "Succeeded") {
    const outputs: Array<{ port: string; artifactId: string }> = [];
    if (op.result && typeof op.result === "object") {
      const res = op.result as unknown as Record<string, unknown>;
      if (typeof res.documentIrArtifactId === "string") {
        outputs.push({ port: "documentIr", artifactId: res.documentIrArtifactId });
      }
      if (typeof res.searchablePdfArtifactId === "string") {
        outputs.push({ port: "searchablePdf", artifactId: res.searchablePdfArtifactId });
      }
      if (typeof res.markdownArtifactId === "string") {
        outputs.push({ port: "markdown", artifactId: res.markdownArtifactId });
      }
    }
    for (const [port, artifactIds] of Object.entries(op.outputManifest?.outputs ?? {})) {
      for (const artifactId of artifactIds ?? []) {
        if (!outputs.some((output) => output.artifactId === artifactId)) outputs.push({ port, artifactId });
      }
    }

    return {
      status: "Succeeded",
      operationRunId: String(op.id),
      attemptCount: op.attemptCount,
      durationMilliseconds: op.actualResourceUsage?.wallMilliseconds ?? input.durationMilliseconds ?? 0,
      cpuMilliseconds: op.actualResourceUsage?.cpuMilliseconds,
      peakMemoryBytes: op.actualResourceUsage?.peakMemoryBytes,
      outputArtifacts: outputs,
    };
  }

  if (op.status === "Cancelled") {
    return {
      status: "Cancelled",
      operationRunId: String(op.id),
      attemptCount: op.attemptCount,
      durationMilliseconds: op.actualResourceUsage?.wallMilliseconds ?? input.durationMilliseconds ?? 0,
      errorCode: "operation_cancelled",
      errorMessage: "Operation was cancelled.",
    };
  }

  return {
    status: "Failed",
    operationRunId: String(op.id),
    attemptCount: op.attemptCount,
    durationMilliseconds: op.actualResourceUsage?.wallMilliseconds ?? input.durationMilliseconds ?? 0,
    cpuMilliseconds: op.actualResourceUsage?.cpuMilliseconds,
    peakMemoryBytes: op.actualResourceUsage?.peakMemoryBytes,
    errorCode: op.error?.code ?? "execution_failed",
    errorMessage: op.error?.message ?? "Operation failed.",
  };
}

export function evaluateMetricsOutcome(
  execution: ExecutionOutcome,
  inputCase: InputCase,
  contract: EvaluationContractRevision,
  extractedText?: string,
  transcription?: TranscriptionEvaluationObservation,
): EvaluationOutcome {
  const metrics: Record<string, number | null> = {};
  const missingMetrics: string[] = [];

  const text = extractedText ?? transcription?.strictTranscript ?? "";
  const groundTruthText = inputCase.groundTruth?.text;
  const referenceScoringText = groundTruthText === undefined ? undefined : normalizeScoringText(groundTruthText);
  const observedScoringText = transcription?.normalizedScoringView ?? text;
  const timedReferenceSegments = referenceSegments(inputCase);
  const audioDurationSeconds = asFiniteNumber(inputCase.groundTruth?.metadata?.audioDurationSeconds)
    ?? transcription?.durationSeconds;

  for (const def of contract.metrics) {
    const mId = def.metricId;
    if (execution.status !== "Succeeded") {
      // In case of execution failure, latency may be recorded if available,
      // but output-dependent metrics are strictly missing (null).
      if (mId === "durationMilliseconds" && execution.durationMilliseconds !== undefined) {
        metrics[mId] = execution.durationMilliseconds;
      } else {
        metrics[mId] = null;
        missingMetrics.push(mId);
      }
      continue;
    }
    if (extractedText === undefined && transcription === undefined
      && ["cer", "wer", "characterCount", "wordCount", "missingSpeechRate", "hallucinatedSpeechRate",
        "segmentStartErrorP50Milliseconds", "segmentStartErrorP95Milliseconds",
        "segmentEndErrorP50Milliseconds", "segmentEndErrorP95Milliseconds", "timeCoverage"].includes(mId)) {
      metrics[mId] = null;
      missingMetrics.push(mId);
      continue;
    }

    switch (mId) {
      case "durationMilliseconds":
      case "wallMilliseconds":
      case "latency":
        metrics[mId] = execution.durationMilliseconds ?? null;
        if (metrics[mId] === null) missingMetrics.push(mId);
        break;

      case "cpuMilliseconds":
        metrics[mId] = execution.cpuMilliseconds ?? null;
        if (metrics[mId] === null) missingMetrics.push(mId);
        break;

      case "peakMemoryBytes":
        metrics[mId] = execution.peakMemoryBytes ?? null;
        if (metrics[mId] === null) missingMetrics.push(mId);
        break;

      case "characterCount":
        metrics[mId] = Array.from(text).length;
        break;

      case "wordCount":
        metrics[mId] = text.trim() ? text.trim().split(/\s+/).length : 0;
        break;

      case "cer":
        if (groundTruthText !== undefined && groundTruthText !== null) {
          metrics[mId] = characterErrorRate(
            transcription ? referenceScoringText! : groundTruthText,
            transcription ? observedScoringText : text,
          );
        } else {
          metrics[mId] = null;
          missingMetrics.push(mId);
        }
        break;

      case "wer":
        if (groundTruthText !== undefined && groundTruthText !== null) {
          metrics[mId] = computeWer(
            transcription ? referenceScoringText! : groundTruthText,
            transcription ? observedScoringText : text,
          );
        } else {
          metrics[mId] = null;
          missingMetrics.push(mId);
        }
        break;

      case "missingSpeechRate":
      case "hallucinatedSpeechRate":
        if (referenceScoringText !== undefined && transcription) {
          const referenceWords = referenceScoringText.trim() ? referenceScoringText.trim().split(/\s+/).length : 0;
          const edits = wordEditCounts(referenceScoringText, observedScoringText);
          if (referenceWords === 0) {
            metrics[mId] = mId === "missingSpeechRate"
              ? 0
              : (observedScoringText.trim() ? 1 : 0);
          } else {
            metrics[mId] = Number((
              (mId === "missingSpeechRate" ? edits.deletions : edits.insertions) / referenceWords
            ).toFixed(4));
          }
        } else {
          metrics[mId] = null;
          missingMetrics.push(mId);
        }
        break;

      case "segmentStartErrorP50Milliseconds":
      case "segmentStartErrorP95Milliseconds":
      case "segmentEndErrorP50Milliseconds":
      case "segmentEndErrorP95Milliseconds":
        if (timedReferenceSegments && transcription && transcription.timingAvailable !== false) {
          metrics[mId] = boundaryErrorPercentileMilliseconds(
            timedReferenceSegments,
            transcription.segments,
            mId.startsWith("segmentStart") ? "start" : "end",
            mId.includes("P50") ? 0.5 : 0.95,
          );
          if (metrics[mId] === null) missingMetrics.push(mId);
        } else {
          metrics[mId] = null;
          missingMetrics.push(mId);
        }
        break;

      case "timeCoverage":
        if (timedReferenceSegments && transcription && transcription.timingAvailable !== false) {
          metrics[mId] = intervalCoverage(timedReferenceSegments, transcription.segments);
          if (metrics[mId] === null) missingMetrics.push(mId);
        } else {
          metrics[mId] = null;
          missingMetrics.push(mId);
        }
        break;

      case "realTimeFactor":
        if (audioDurationSeconds !== undefined && audioDurationSeconds > 0
          && execution.durationMilliseconds !== undefined) {
          metrics[mId] = Number((execution.durationMilliseconds / (audioDurationSeconds * 1000)).toFixed(4));
        } else {
          metrics[mId] = null;
          missingMetrics.push(mId);
        }
        break;

      default:
        // Unknown or custom metric without direct evaluator
        metrics[mId] = null;
        missingMetrics.push(mId);
        break;
    }
  }

  const status = execution.status === "Succeeded"
    ? (missingMetrics.length > 0 ? "Missing" : "Completed")
    : "Failed";

  return {
    status,
    metrics,
    missingMetrics,
  };
}

export function evaluateEligibilityOutcome(
  execution: ExecutionOutcome,
  evaluation: EvaluationOutcome,
  gates: readonly EligibilityGate[],
): EligibilityOutcome {
  const passedGates: string[] = [];
  const failedGates: FailedGateDetail[] = [];
  if (execution.status !== "Succeeded" && !gates.some((gate) => gate.predicate === "execution_succeeded")) {
    failedGates.push({ gateId: "execution_succeeded", reason: `Execution status is ${execution.status}.` });
  }

  for (const gate of gates) {
    switch (gate.predicate) {
      case "execution_succeeded":
        if (execution.status === "Succeeded") {
          passedGates.push(gate.gateId);
        } else {
          failedGates.push({
            gateId: gate.gateId,
            reason: `Execution did not succeed (status: ${execution.status}, error: ${execution.errorCode ?? "none"}).`,
          });
        }
        break;

      case "has_output":
        if (execution.outputArtifacts && execution.outputArtifacts.length > 0) {
          passedGates.push(gate.gateId);
        } else {
          failedGates.push({
            gateId: gate.gateId,
            reason: "Execution produced no output artifacts.",
          });
        }
        break;

      case "metric_max": {
        const mId = gate.metricId;
        const threshold = gate.threshold ?? 0;
        const val = mId ? evaluation.metrics[mId] : null;
        if (val === null || val === undefined) {
          failedGates.push({
            gateId: gate.gateId,
            reason: `Metric '${mId}' is missing/null, cannot satisfy metric_max threshold ${threshold}.`,
            actualValue: null,
            threshold,
          });
        } else if (val <= threshold) {
          passedGates.push(gate.gateId);
        } else {
          failedGates.push({
            gateId: gate.gateId,
            reason: `Metric '${mId}' value ${val} exceeded maximum threshold ${threshold}.`,
            actualValue: val,
            threshold,
          });
        }
        break;
      }

      case "metric_min": {
        const mId = gate.metricId;
        const threshold = gate.threshold ?? 0;
        const val = mId ? evaluation.metrics[mId] : null;
        if (val === null || val === undefined) {
          failedGates.push({
            gateId: gate.gateId,
            reason: `Metric '${mId}' is missing/null, cannot satisfy metric_min threshold ${threshold}.`,
            actualValue: null,
            threshold,
          });
        } else if (val >= threshold) {
          passedGates.push(gate.gateId);
        } else {
          failedGates.push({
            gateId: gate.gateId,
            reason: `Metric '${mId}' value ${val} fell below minimum threshold ${threshold}.`,
            actualValue: val,
            threshold,
          });
        }
        break;
      }
    }
  }

  const isEligible = execution.status === "Succeeded" && failedGates.length === 0;
  const status = isEligible
    ? "Eligible"
    : (execution.status === "Failed" || execution.status === "Cancelled" ? "Disqualified" : "Ineligible");

  return {
    status,
    passedGates,
    failedGates,
  };
}
