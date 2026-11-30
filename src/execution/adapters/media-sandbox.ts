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

import type { AudioRange, MediaFetchEvidence, MediaNormalizeOutput } from "../../media/contracts.js";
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
  evidence: MediaFetchEvidence;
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
  const cookiePath = join(input.outputDirectory, "cookies.txt");
  const configLines: string[] = input.audioRange ? ["--format bestaudio/best"] : [];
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
    const argv = [
      useYouTubeSession ? "fetch-youtube" : "fetch",
      outputTemplate,
      configPath,
      proxy.url,
      String(maxBytes),
      String(Math.max(1, Math.ceil(timeoutMs / 1_000))),
      usagePath,
    ];

    const fetched = await new Promise<FetchMediaOutput>((resolve, reject) => {
      const child = spawn(launcherPath, argv, {
        shell: false,
        env: {},
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdin.end(`${url.toString()}\n`);

      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (stdout.length < 8_192) stdout += chunk.slice(0, 8_192 - stdout.length);
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < 8_192) stderr += chunk.slice(0, 8_192 - stderr.length);
      });

      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, timeoutMs);

      const cancel = () => child.kill("SIGTERM");
      input.signal?.addEventListener("abort", cancel, { once: true });
      if (input.signal?.aborted) cancel();

      child.once("error", () => {
        clearTimeout(timeout);
        input.signal?.removeEventListener("abort", cancel);
        reject(new Error("media_fetch_failed"));
      });

      child.once("exit", async (code) => {
        clearTimeout(timeout);
        input.signal?.removeEventListener("abort", cancel);

        if (timedOut) { reject(new Error("fetch_timed_out")); return; }
        if (input.signal?.aborted) {
          reject(new Error("execution_cancelled"));
          return;
        }

        if (code !== 0) {
          reject(new Error(proxy?.failureCode() ?? mapYtDlpError(stderr)));
          return;
        }

        try {
          const values = new Map(
            stdout.split("\n")
              .map((line) => line.trim())
              .filter((line) => line.startsWith("PP_") && line.includes("="))
              .map((line) => {
                const separator = line.indexOf("=");
                return [line.slice(0, separator), line.slice(separator + 1)] as const;
              }),
          );
          let downloadedPath = values.get("PP_FILEPATH");
          const isMediaFile = (name: string) => /^media\.[a-z0-9]+$/i.test(name)
            && !/\.(?:conf|txt|part|ytdl)$/i.test(name);
          const titleValue = values.get("PP_TITLE");
          const title = titleValue && titleValue !== "NA" ? titleValue : undefined;
          const durationValue = values.get("PP_DURATION");
          const durationRaw = durationValue && durationValue !== "NA" ? parseFloat(durationValue) : undefined;
          const durationSeconds = durationRaw && !isNaN(durationRaw) ? durationRaw : undefined;
          const extractorValue = values.get("PP_EXTRACTOR");
          const extractor = extractorValue && extractorValue !== "NA" ? extractorValue : undefined;

          if (!downloadedPath || !isMediaFile(basename(downloadedPath))
            || downloadedPath !== join(input.outputDirectory, basename(downloadedPath))
            || !await fileExists(downloadedPath)) {
            const files = await readdir(input.outputDirectory);
            const candidate = files.find(isMediaFile);
            downloadedPath = candidate ? join(input.outputDirectory, candidate) : undefined;
          }

          if (!downloadedPath || !await fileExists(downloadedPath)) {
            reject(new Error("media_fetch_failed"));
            return;
          }

          const { sha256, sizeBytes } = await fileDigest(downloadedPath);
          if (sizeBytes > maxBytes) {
            reject(new Error("fetch_payload_too_large"));
            return;
          }
          const mediaType = await detectMediaFileType(downloadedPath);
          const sanitizedUrl = `${url.protocol}//${url.host}${url.pathname}`;

          resolve({
            mediaPath: downloadedPath,
            mediaType,
            sizeBytes,
            sha256,
            ...(title ? { title } : {}),
            ...(durationSeconds ? { durationSeconds } : {}),
            ...(extractor ? { extractor } : {}),
            evidence: {
              schemaVersion: "media-fetch-evidence-v1",
              sourceUrl: sanitizedUrl,
              contentType: mediaType,
              sizeBytes,
              sha256,
              ...(extractor ? { extractor } : {}),
              ...(title ? { title } : {}),
              ...(durationSeconds ? { durationSeconds } : {}),
              fetchedAt: new Date().toISOString(),
            },
          });
        } catch {
          reject(new Error("media_fetch_failed"));
        }
      });
    });
    if (!input.audioRange) return fetched;
    await proxy.close();
    proxy = undefined;

    const mediaPath = join(input.outputDirectory, "excerpt.wav");
    const clipUsagePath = join(input.outputDirectory, "excerpt-resource-usage.json");
    const { result } = await normalizeMedia({
      inputPath: fetched.mediaPath,
      outputPath: mediaPath,
      evidencePath: join(input.outputDirectory, "excerpt-evidence.json"),
      usagePath: clipUsagePath,
      audioRange: input.audioRange,
      signal: input.signal,
    }, launcherPath);
    const [fetchUsage, clipUsage] = await Promise.all(
      ([usagePath, clipUsagePath] as const).map(async path =>
        JSON.parse(await readFile(path, "utf8")) as { cpuMilliseconds: number; peakMemoryBytes: number }),
    );
    await writeFile(usagePath, JSON.stringify({
      cpuMilliseconds: fetchUsage!.cpuMilliseconds + clipUsage!.cpuMilliseconds,
      peakMemoryBytes: Math.max(fetchUsage!.peakMemoryBytes, clipUsage!.peakMemoryBytes),
    }));
    const { sizeBytes, sha256, durationSeconds } = result;
    if (durationSeconds === undefined) throw new Error("media_validation_failed");
    if (sizeBytes > maxBytes) throw new Error("fetch_payload_too_large");
    return {
      ...fetched, mediaPath, mediaType: "audio/wav", sizeBytes, sha256, durationSeconds,
      evidence: {
        ...fetched.evidence, contentType: "audio/wav", sizeBytes, sha256, durationSeconds,
        audioRange: input.audioRange,
      },
    };
  } finally {
    await proxy?.close().catch(() => undefined);
    await unlink(configPath).catch(() => undefined);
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
