import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { normalizeScoringText, TRANSCRIBE_SCORING_VIEW_RULES } from "../../media/transcribe-normalization.js";
import type { TranscribeOutput } from "../../media/transcribe.js";
export type { TranscribeSegment, TranscribeResult, TranscribeEvidence, TranscribeOutput } from "../../media/transcribe.js";
export { isValidTranscribeOutput } from "../../media/transcribe.js";

export const WHISPER_MODEL_REVISIONS = { "large-v3": "06f233fe06e710322aca913c1bc4249a0d71fce1" } as const;

export interface TranscribeInput {
  profile: "Quality";
  inputPath: string;
  outputJsonPath: string;
  outputTranscriptPath?: string;
  usagePath: string;
  signal?: AbortSignal | undefined;
}

export { normalizeScoringText, TRANSCRIBE_SCORING_VIEW_RULES };

export function transcribeAudio(
  input: TranscribeInput,
  launcherPath: string,
): Promise<TranscribeOutput> {
  return new Promise((resolve, reject) => {
    const transcriptPath = input.outputTranscriptPath ?? `${input.outputJsonPath}.txt`;
    const child = spawn(
      launcherPath,
      [
        "transcribe",
        input.profile,
        input.inputPath,
        input.outputJsonPath,
        transcriptPath,
        input.usagePath,
      ],
      { shell: false, env: {}, stdio: ["ignore", "ignore", "pipe"] },
    );

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 8_192) stderr += chunk.slice(0, 8_192 - stderr.length);
    });

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, 300_000);

    const cancel = () => child.kill("SIGTERM");
    input.signal?.addEventListener("abort", cancel, { once: true });
    if (input.signal?.aborted) cancel();

    child.once("error", () => {
      clearTimeout(timeout);
      input.signal?.removeEventListener("abort", cancel);
      reject(new Error("sandbox_unavailable"));
    });

    child.once("exit", async (code) => {
      clearTimeout(timeout);
      input.signal?.removeEventListener("abort", cancel);

      if (timedOut) { reject(new Error("processor_timed_out")); return; }
      if (input.signal?.aborted) {
        reject(new Error("execution_cancelled"));
        return;
      }

      if (code !== 0) {
        if (stderr.includes("sandbox_unavailable")) {
          reject(new Error("sandbox_unavailable"));
        } else if (stderr.includes("media_validation_failed")) {
          reject(new Error("media_validation_failed"));
        } else {
          reject(new Error("transcription_failed"));
        }
        return;
      }

      try {
        const rawJson = await readFile(input.outputJsonPath, "utf8");
        const parsed = JSON.parse(rawJson) as TranscribeOutput;
        if (!parsed.result || !parsed.evidence) {
          throw new Error("invalid_transcribe_output");
        }
        resolve(parsed);
      } catch {
        reject(new Error("transcription_failed"));
      }
    });
  });
}
