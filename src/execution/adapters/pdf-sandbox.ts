import { spawn } from "node:child_process";
import { open, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join, dirname } from "node:path";

export class PdfProcessorFailure extends Error {
  constructor(code: string, readonly rawEvidence: unknown) { super(code); }
}

async function suryaFailureEvidence(outputPath: string): Promise<unknown | undefined> {
  // Attempt-owned diagnostic only; bounded and never follow a processor symlink.
  const file = await open(join(dirname(outputPath), "surya-failure.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return undefined;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) return undefined;
    const bytes = Buffer.alloc(1024 * 1024 + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 1024 * 1024) return undefined;
    const evidence = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")) as Record<string, unknown>;
    return evidence.schemaVersion === "surya-failure-evidence-v1" ? evidence : undefined;
  } catch { return undefined; } finally { await file.close(); }
}

interface PdfSandboxInput {
  inputPath: string;
  outputPath: string;
  usagePath: string;
  signal?: AbortSignal;
}

interface OcrSandboxInput extends PdfSandboxInput {
  searchablePdfPath: string;
  profile: "Fast" | "Balanced" | "Quality";
}

export function inspectPdfWithPypdf(input: PdfSandboxInput): Promise<unknown> {
  return runPdfSandbox(input, {
    argv: [input.inputPath, input.outputPath, input.usagePath],
    failureCode: "pdf_inspection_failed",
    timeoutMilliseconds: 35_000,
  });
}

export function extractDigitalPdf(input: PdfSandboxInput): Promise<unknown> {
  return runPdfSandbox(input, {
    argv: ["extract", input.inputPath, input.outputPath, input.usagePath],
    failureCode: "pdf_extraction_failed",
    timeoutMilliseconds: 35_000,
  });
}

export function extractDigitalPdfWithDocling(input: PdfSandboxInput): Promise<unknown> {
  return runPdfSandbox(input, {
    argv: ["docling", input.inputPath, input.outputPath, input.usagePath],
    failureCode: "pdf_extraction_failed",
    timeoutMilliseconds: 300_000,
  });
}

export function extractDigitalPdfWithPpStructure(input: PdfSandboxInput): Promise<unknown> {
  return runPdfSandbox(input, {
    argv: ["pp-structure", input.inputPath, input.outputPath, input.usagePath],
    failureCode: "pdf_extraction_failed",
    timeoutMilliseconds: 180_000,
  });
}

export function ocrScannedPdfWithSurya(input: OcrSandboxInput): Promise<unknown> {
  return runPdfSandbox(input, {
    argv: ["surya-ocr", input.profile, input.inputPath, input.outputPath, input.searchablePdfPath, input.usagePath],
    failureCode: "ocr_failed",
    timeoutMilliseconds: 3_600_000,
  });
}

export function ocrScannedPdfWithPaddleFast(input: OcrSandboxInput): Promise<unknown> {
  return runOcrSandbox(input, "paddle-ocr-fast");
}

function runOcrSandbox(input: OcrSandboxInput, command: "paddle-ocr-fast"): Promise<unknown> {
  return runPdfSandbox(input, {
    argv: [
      command, input.profile, input.inputPath, input.outputPath,
      input.searchablePdfPath, input.usagePath,
    ],
    failureCode: "ocr_failed",
    timeoutMilliseconds: 180_000,
  });
}

export interface RecoverSandboxInput {
  tool: "pikepdf" | "qpdf";
  inputPath: string;
  outputDir: string;
  outputPath: string;
  usagePath: string;
  timeoutMilliseconds?: number;
  maxMemoryBytes?: number;
  maxPages?: number;
  signal?: AbortSignal;
}

export interface RecoveredPageDescriptor {
  pageIndex: number;
  pageLabel: string;
  path: string;
}

export interface MissingPageDescriptor {
  pageIndex: number;
  pageLabel: string;
  reason: string;
}

export interface PdfRecoveryResult {
  tool: "pikepdf" | "qpdf";
  toolVersion: string;
  outcome: "FullRecovery" | "PartialRecovery" | "ValidationIncomplete" | "RecoveryFailed";
  fullPdfPath?: string;
  totalPages?: number;
  recoveredPages?: RecoveredPageDescriptor[];
  missingPages?: MissingPageDescriptor[];
  redactedEvidence: Record<string, unknown>;
}

export function recoverPdf(input: RecoverSandboxInput): Promise<PdfRecoveryResult> {
  const timeoutMilliseconds = input.timeoutMilliseconds ?? 60_000;
  const maxMemoryBytes = input.maxMemoryBytes ?? 2 * 1024 ** 3;
  const maxPages = input.maxPages ?? 1_000;
  return runPdfSandbox({
    inputPath: input.inputPath,
    outputPath: input.outputPath,
    usagePath: input.usagePath,
    ...(input.signal ? { signal: input.signal } : {}),
  }, {
    argv: [
      "recover", input.tool, input.inputPath, input.outputDir, input.outputPath, input.usagePath,
      String(timeoutMilliseconds), String(maxMemoryBytes), String(maxPages),
    ],
    failureCode: "pdf_recovery_failed",
    timeoutMilliseconds,
  }) as Promise<PdfRecoveryResult>;
}

export function assembleRecoveredPageBundle(input: {
  manifestPath: string;
  outputPdfPath: string;
  usagePath: string;
  signal?: AbortSignal;
}): Promise<void> {
  return runPdfSandbox({
    inputPath: input.manifestPath,
    outputPath: input.outputPdfPath,
    usagePath: input.usagePath,
    ...(input.signal ? { signal: input.signal } : {}),
  }, {
    argv: ["assemble-recovered-pages", input.manifestPath, input.outputPdfPath, input.usagePath],
    failureCode: "pdf_recovery_failed",
    timeoutMilliseconds: 60_000,
  }).then(() => undefined);
}

function runPdfSandbox(
  input: PdfSandboxInput,
  invocation: {
    argv: string[];
    failureCode: "pdf_inspection_failed" | "pdf_extraction_failed" | "ocr_failed" | "pdf_recovery_failed";
    timeoutMilliseconds: number;
  },
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.env.PDF_SANDBOX_LAUNCHER ?? "/usr/local/bin/pdf-inspection-sandbox",
      invocation.argv,
      { shell: false, env: {}, stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4_096) stderr += chunk.slice(0, 4_096 - stderr.length);
    });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, invocation.timeoutMilliseconds);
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
        const validationFailed = invocation.failureCode === "ocr_failed"
          && /unsafe_active_content|page_count_mismatch|render_validation_failed|parser_page_count_mismatch|unicode_text_layer_missing|text_layer_(?:out_of_bounds|alignment_failed)|ocr_text_missing/.test(stderr);
        const diagnostics = (invocation.argv[0] === "surya-ocr")
          ? await suryaFailureEvidence(input.outputPath) : undefined;
        const failureCode = stderr.includes("sandbox_unavailable")
            ? "sandbox_unavailable"
            : validationFailed
            ? "ocr_output_validation_failed"
            : invocation.failureCode;
        const surya = (invocation.argv[0] === "surya-ocr");
        reject(surya ? new PdfProcessorFailure(failureCode, diagnostics ?? {
          schemaVersion: "surya-failure-evidence-v1", phase: "SandboxExit", type: "ProcessExit",
          exitCode: code, diagnosticStatus: "Unavailable", stderr,
        }) : new Error(failureCode));
        return;
      }
      try {
        if (invocation.argv[0] === "assemble-recovered-pages") {
          resolve(undefined);
          return;
        }
        resolve(JSON.parse(await readFile(input.outputPath, "utf8")) as unknown);
      } catch {
        reject(new Error(invocation.failureCode));
      }
    });
  });
}
