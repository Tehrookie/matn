import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, open, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import {
  createPinnedFetchProxy,
  parseSourceUrl,
  type PinnedFetchProxy,
  type ResolvedAddress,
} from "../../ingestion/fetch-broker.js";

import type { AudioRange, MediaFetchEvidence, MediaNormalizeOutput, SourceTranscript, TranscriptLookupStatus } from "../../media/contracts.js";
export type { MediaFetchEvidence, MediaFetchResult, MediaNormalizeEvidence,
  MediaNormalizeResult, MediaNormalizeOutput } from "../../media/contracts.js";

export interface NormalizeMediaInput {
  inputPath: string;
  outputPath: string;
  evidencePath: string;
  usagePath: string;
  audioRange?: AudioRange;
  signal?: AbortSignal | undefined;
}

export interface FetchMediaInput {
  sourceUrl: string;
  audioRange?: AudioRange;
  preferTranscript?: boolean;
  headers?: Record<string, string> | undefined;
  cookies?: string | undefined;
  outputDirectory: string;
  usagePath?: string | undefined;
  signal?: AbortSignal | undefined;
  maxSizeBytes?: number | undefined;
  timeoutMilliseconds?: number | undefined;
  resolveAddresses?: ((hostname: string) => Promise<ResolvedAddress[]>) | undefined;
}

export interface FetchMediaOutput {
  mediaPath: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  title?: string;
  durationSeconds?: number;
  extractor?: string;
  sourceTranscript?: SourceTranscript;
  evidence: MediaFetchEvidence;
}

function runNetworkMediaSandbox(
  launcherPath: string, argv: string[], url: URL, timeoutMs: number, signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(launcherPath, argv, { shell: false, env: {}, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => undefined);
    child.stdin.end(`${url.toString()}\n`);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout = (stdout + chunk).slice(0, 8192); });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(0, 8192); });
    let timedOut = false;
    const cancel = () => child.kill("SIGTERM");
    const timer = setTimeout(() => { timedOut = true; cancel(); }, timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    child.once("error", () => reject(new Error("media_fetch_failed")));
    child.once("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      if (signal?.aborted) reject(new Error("execution_cancelled"));
      else if (timedOut) reject(new Error("fetch_timed_out"));
      else resolve({ code, stdout, stderr });
    });
  });
}

async function addSandboxUsage(usagePath: string, extraPaths: string[]) {
  if (!extraPaths.length) return;
  const usage = await Promise.all([usagePath, ...extraPaths].map(async path =>
    JSON.parse(await readFile(path, "utf8")) as { cpuMilliseconds: number; peakMemoryBytes: number }));
  await writeFile(usagePath, JSON.stringify({
    cpuMilliseconds: usage.reduce((total, item) => total + item.cpuMilliseconds, 0),
    peakMemoryBytes: Math.max(...usage.map(item => item.peakMemoryBytes)),
  }));
}

function isYouTubeVideo(url: URL): boolean {
  if (url.protocol !== "https:" || url.port) return false;
  if (url.hostname === "youtu.be") return /^\/[A-Za-z0-9_-]{11}\/?$/.test(url.pathname);
  if (!["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"].includes(url.hostname)) return false;
  return url.pathname === "/watch"
    ? /^[A-Za-z0-9_-]{11}$/.test(url.searchParams.get("v") ?? "")
    : /^\/(?:shorts|live|embed)\/[A-Za-z0-9_-]{11}\/?$/.test(url.pathname);
}

export async function fileDigest(filePath: string): Promise<{ sha256: string; sizeBytes: number }> {
  const fileStat = await stat(filePath);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return { sha256: hash.digest("hex"), sizeBytes: fileStat.size };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function detectMediaType(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "mp4":
    case "m4v":
      return "video/mp4";
    case "webm":
      return "video/webm";
    case "mp3":
      return "audio/mpeg";
    case "wav":
      return "audio/wav";
    case "ogg":
    case "oga":
      return "audio/ogg";
    case "ogv":
      return "video/ogg";
    case "m4a":
    case "aac":
      return "audio/mp4";
    case "flac":
      return "audio/flac";
    case "mkv":
      return "video/x-matroska";
    default:
      return "application/vnd.personal-platform.media";
  }
}

export async function detectMediaFileType(filePath: string): Promise<string> {
  try {
    const handle = await open(filePath, "r");
    const buffer = Buffer.alloc(64);
    const { bytesRead } = await handle.read(buffer, 0, 64, 0);
    await handle.close();
    if (bytesRead >= 12) {
      if (buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WAVE") {
        return "audio/wav";
      }
      if (buffer.subarray(0, 3).toString("ascii") === "ID3") {
        return "audio/mpeg";
      }
      if (
        buffer[0] === 0xff &&
        (buffer[1]! & 0xe0) === 0xe0 &&
        (buffer[1]! & 0x06) !== 0
      ) {
        return "audio/mpeg";
      }
      if (buffer.subarray(4, 8).toString("ascii") === "ftyp") {
        return "video/mp4";
      }
      if (buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
        return "video/webm";
      }
      if (buffer.subarray(0, 4).toString("ascii") === "OggS") {
        return "audio/ogg";
      }
      if (buffer.subarray(0, 4).toString("ascii") === "fLaC") {
        return "audio/flac";
      }
    }
  } catch {
    // Ignore and fallback to extension
  }
  return detectMediaType(filePath);
}

export function normalizeMedia(
  input: NormalizeMediaInput,
  launcherPath: string,
): Promise<MediaNormalizeOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      launcherPath,
      ["normalize", input.inputPath, input.outputPath, input.evidencePath, input.usagePath,
        ...(input.audioRange ? [String(input.audioRange.startSeconds), String(input.audioRange.endSeconds)] : [])],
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
        } else if (
          stderr.includes("media_validation_failed")
          || stderr.includes("normalized_wav_validation_failed")
        ) {
          reject(new Error("media_validation_failed"));
        } else {
          reject(new Error("media_normalization_failed"));
        }
        return;
      }

      try {
        const rawJson = await readFile(input.evidencePath, "utf8");
        const parsed = JSON.parse(rawJson) as MediaNormalizeOutput;
        if (!parsed.result || !parsed.evidence) throw new Error("invalid_normalize_output");
        resolve(parsed);
      } catch {
        reject(new Error("media_normalization_failed"));
      }
    });
  });
}

export async function fetchMedia(
  input: FetchMediaInput,
  launcherPath: string,
  youtubeSessionFile?: string,
): Promise<FetchMediaOutput> {
  const url = parseSourceUrl(input.sourceUrl);
  const useYouTubeSession = youtubeSessionFile && !input.headers && input.cookies === undefined && isYouTubeVideo(url);
  let cookies = input.cookies;
  if (useYouTubeSession) {
    try {
      cookies = await readFile(youtubeSessionFile, "utf8");
      if (!cookies.startsWith("# Netscape HTTP Cookie File")) throw new Error("invalid session file");
    } catch {
      throw new Error("media_auth_required");
    }
  }
  await mkdir(input.outputDirectory, { recursive: true });
  const configPath = join(input.outputDirectory, "ytdlp.conf");
  const transcriptConfigPath = join(input.outputDirectory, "transcript-config.json");
  const cookiePath = join(input.outputDirectory, "cookies.txt");
  const configLines: string[] = input.audioRange || input.preferTranscript ? ["--format bestaudio/best"] : [];
  const safeHeaders: Record<string, string> = Object.create(null);
  let cookieWritten = false;
  let proxy: PinnedFetchProxy | undefined;

  try {
    if (input.headers) {
      for (const [key, value] of Object.entries(input.headers)) {
        if (value !== undefined && value !== null) {
          const cleanKey = String(key).trim();
          const cleanValue = String(value).trim();
          if (/[\r\n]/.test(cleanKey) || /[\r\n]/.test(cleanValue)) {
            throw new Error("media_fetch_failed");
          }
          safeHeaders[cleanKey] = cleanValue;
          configLines.push(`--add-header ${JSON.stringify(`${cleanKey}:${cleanValue}`)}`);
        }
      }
    }

    if (cookies) {
      const rawCookies = cookies.trim();
      let netscapeCookies: string;
      if (rawCookies.startsWith("# Netscape") || rawCookies.startsWith("# HTTP Cookie") || rawCookies.includes("\t")) {
        netscapeCookies = rawCookies.endsWith("\n") ? rawCookies : rawCookies + "\n";
      } else {
        const lines = ["# Netscape HTTP Cookie File", "# https://curl.se/docs/http-cookies.html"];
        const parts = rawCookies.split(";").map((p) => p.trim()).filter(Boolean);
        for (const part of parts) {
          const eq = part.indexOf("=");
          if (eq > 0) {
            const cName = part.slice(0, eq).trim();
            const cVal = part.slice(eq + 1).trim();
            lines.push(`${url.hostname}\tFALSE\t/\tFALSE\t0\t${cName}\t${cVal}`);
          }
        }
        netscapeCookies = lines.join("\n") + "\n";
      }
      await writeFile(cookiePath, netscapeCookies, { mode: 0o600, flag: "wx" });
      cookieWritten = true;
      configLines.push(`--cookies ${cookiePath}`);
    }

    await writeFile(configPath, configLines.join("\n") + "\n", { mode: 0o600, flag: "wx" });

    const outputTemplate = join(input.outputDirectory, "media.%(ext)s");
    const maxBytes = input.maxSizeBytes ?? 500 * 1024 * 1024;
    const timeoutMs = input.timeoutMilliseconds ?? 120_000;
    proxy = await createPinnedFetchProxy({
      maximumBytes: maxBytes,
      timeoutMilliseconds: timeoutMs,
      ...(input.resolveAddresses ? { resolve: input.resolveAddresses } : {}),
    });

    const usagePath = input.usagePath ?? join(input.outputDirectory, "sandbox-resource-usage.json");
    const transcriptUsagePath = join(input.outputDirectory, "transcript-resource-usage.json");
    const sanitizedUrl = `${url.protocol}//${url.host}${url.pathname}`;
    const extraUsage: string[] = [];
    let transcriptStatus: TranscriptLookupStatus | undefined;
    const started = performance.now();
    if (input.preferTranscript) {
      const transcriptPath = join(input.outputDirectory, "source-transcript.txt");
      const probeMs = Math.min(30_000, Math.max(1, Math.floor(timeoutMs / 2)));
      let outOfBounds = false;
      transcriptStatus = "unavailable";
      await writeFile(transcriptConfigPath, JSON.stringify({
        audioRange: input.audioRange, headers: safeHeaders,
        cookiePath: cookieWritten ? cookiePath : undefined,
      }), { mode: 0o600, flag: "wx" });
      try {
        const probe = await runNetworkMediaSandbox(launcherPath, [
          "fetch-transcript", transcriptPath, transcriptConfigPath, proxy.url,
          String(Math.min(maxBytes, 4 * 1024 * 1024)), String(Math.ceil(probeMs / 1000)), transcriptUsagePath,
        ], url, probeMs, input.signal);
        if (probe.code === 0) {
          const metadata = JSON.parse(probe.stdout.trim()) as {
            state?: TranscriptLookupStatus | "out_of_bounds"; kind?: SourceTranscript["kind"]; language?: string;
          };
          outOfBounds = metadata.state === "out_of_bounds";
          if (metadata.state === "not_found") transcriptStatus = "not_found";
          if (metadata.state === "found" && metadata.kind
            && ["manual", "automatic", "provided"].includes(metadata.kind)) {
            const { sha256, sizeBytes } = await fileDigest(transcriptPath);
            if (sizeBytes > 0 && sizeBytes <= Math.min(maxBytes, 4 * 1024 * 1024)) {
              const text = await readFile(transcriptPath, "utf8");
              const mediaType = "text/plain; charset=utf-8";
              await writeFile(usagePath, await readFile(transcriptUsagePath));
              return {
                mediaPath: transcriptPath, mediaType, sizeBytes, sha256,
                sourceTranscript: {
                  kind: metadata.kind, preview: text.slice(0, 8000), truncated: text.length > 8000,
                  ...(metadata.language ? { language: metadata.language } : {}),
                },
                evidence: {
                  schemaVersion: "media-fetch-evidence-v1", sourceUrl: sanitizedUrl,
                  contentType: mediaType, sizeBytes, sha256, fetchedAt: new Date().toISOString(),
                  transcriptStatus: "found", ...(input.audioRange ? { audioRange: input.audioRange } : {}),
                },
              };
            }
          }
        }
      } catch (error) {
        if (input.signal?.aborted) throw error;
      }
      if (outOfBounds) throw new Error("media_validation_failed");
      if (await fileExists(transcriptUsagePath)) extraUsage.push(transcriptUsagePath);
    }
    const remainingMs = Math.floor(timeoutMs - (performance.now() - started));
    if (remainingMs <= 0) throw new Error("fetch_timed_out");
    const argv = [
      useYouTubeSession ? "fetch-youtube" : "fetch",
      outputTemplate,
      configPath,
      proxy.url,
      String(maxBytes),
      String(Math.ceil(remainingMs / 1_000)),
      usagePath,
    ];

    const download = await runNetworkMediaSandbox(launcherPath, argv, url, remainingMs, input.signal);
    if (download.code !== 0) throw new Error(proxy.failureCode() ?? mapYtDlpError(download.stderr));

    const values = new Map(download.stdout.split("\n").map(line => line.trim())
      .filter(line => line.startsWith("PP_") && line.includes("="))
      .map(line => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)] as const;
      }));
    const isMediaFile = (name: string) => /^media\.[a-z0-9]+$/i.test(name)
      && !/\.(?:conf|txt|part|ytdl)$/i.test(name);
    let downloadedPath = values.get("PP_FILEPATH");
    if (!downloadedPath || !isMediaFile(basename(downloadedPath))
      || downloadedPath !== join(input.outputDirectory, basename(downloadedPath))
      || !await fileExists(downloadedPath)) {
      const candidate = (await readdir(input.outputDirectory)).find(isMediaFile);
      downloadedPath = candidate ? join(input.outputDirectory, candidate) : undefined;
    }
    if (!downloadedPath || !await fileExists(downloadedPath)) throw new Error("media_fetch_failed");

    const digest = await fileDigest(downloadedPath);
    if (digest.sizeBytes > maxBytes) throw new Error("fetch_payload_too_large");
    const mediaType = await detectMediaFileType(downloadedPath);
    const title = values.get("PP_TITLE");
    const extractor = values.get("PP_EXTRACTOR");
    const duration = Number.parseFloat(values.get("PP_DURATION") ?? "");
    const metadata = {
      ...(title && title !== "NA" ? { title } : {}),
      ...(extractor && extractor !== "NA" ? { extractor } : {}),
      ...(Number.isFinite(duration) && duration > 0 ? { durationSeconds: duration } : {}),
    };
    const fetched: FetchMediaOutput = {
      mediaPath: downloadedPath, mediaType, ...digest, ...metadata,
      evidence: {
        schemaVersion: "media-fetch-evidence-v1", sourceUrl: sanitizedUrl,
        contentType: mediaType, ...digest, ...metadata, fetchedAt: new Date().toISOString(),
      },
    };
    if (!input.audioRange && !input.preferTranscript) return fetched;
    await proxy.close();
    proxy = undefined;

    const mediaPath = join(input.outputDirectory, input.audioRange ? "excerpt.wav" : "prepared-audio.wav");
    const clipUsagePath = join(input.outputDirectory, "excerpt-resource-usage.json");
    const { result } = await normalizeMedia({
      inputPath: fetched.mediaPath,
      outputPath: mediaPath,
      evidencePath: join(input.outputDirectory, "excerpt-evidence.json"),
      usagePath: clipUsagePath,
      ...(input.audioRange ? { audioRange: input.audioRange } : {}),
      signal: input.signal,
    }, launcherPath);
    await addSandboxUsage(usagePath, [...extraUsage, clipUsagePath]);
    const { sizeBytes, sha256, durationSeconds } = result;
    if (durationSeconds === undefined) throw new Error("media_validation_failed");
    if (sizeBytes > maxBytes) throw new Error("fetch_payload_too_large");
    return {
      ...fetched, mediaPath, mediaType: "audio/wav", sizeBytes, sha256, durationSeconds,
      evidence: {
        ...fetched.evidence, contentType: "audio/wav", sizeBytes, sha256, durationSeconds,
        ...(input.audioRange ? { audioRange: input.audioRange } : {}),
        ...(transcriptStatus ? { transcriptStatus } : {}),
      },
    };
  } finally {
    await proxy?.close().catch(() => undefined);
    await unlink(configPath).catch(() => undefined);
    await unlink(transcriptConfigPath).catch(() => undefined);
    if (cookieWritten) {
      await unlink(cookiePath).catch(() => undefined);
    }
  }
}

export function mapYtDlpError(stderr: string): string {
  const lowerStderr = stderr.toLowerCase();
  if (
    lowerStderr.includes("401")
    || lowerStderr.includes("403")
    || lowerStderr.includes("sign in")
    || lowerStderr.includes("login")
    || lowerStderr.includes("authentication")
    || lowerStderr.includes("private video")
    || lowerStderr.includes("confirm your age")
    || lowerStderr.includes("account")
  ) {
    return "media_auth_required";
  }
  if (
    lowerStderr.includes("404")
    || lowerStderr.includes("not found")
    || lowerStderr.includes("unavailable")
    || lowerStderr.includes("does not exist")
    || lowerStderr.includes("video unavailable")
  ) {
    return "media_unavailable";
  }
  if (
    lowerStderr.includes("larger than max-filesize")
    || lowerStderr.includes("max-filesize exceeded")
    || lowerStderr.includes("file is larger than")
  ) {
    return "fetch_payload_too_large";
  }
  if (
    lowerStderr.includes("timed out")
    || lowerStderr.includes("timeout")
    || lowerStderr.includes("connection timed out")
  ) {
    return "fetch_timed_out";
  }
  if (
    lowerStderr.includes("getaddrinfo")
    || lowerStderr.includes("name or service not known")
    || lowerStderr.includes("could not resolve host")
  ) {
    return "fetch_dns_failed";
  }
  return "media_fetch_failed";
}
