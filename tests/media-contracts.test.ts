import assert from "node:assert/strict";
import { writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import test from "node:test";
import { createPinnedFetchProxy, isBlockedAddress, parseSourceUrl } from "../src/ingestion/fetch-broker.js";
import { areMediaTypesCompatible, CAPABILITY_CONTRACTS, validateWorkflowDefinition } from "../src/workflows/workflow.js";
import { pdfExecutionFingerprint } from "../src/execution/fingerprint.js";
import { detectMediaFileType, detectMediaType, mapYtDlpError } from "../src/execution/adapters/media-sandbox.js";

test("CAPABILITY_CONTRACTS exposes MediaFetch and MediaNormalize", () => {
  assert(CAPABILITY_CONTRACTS.MediaFetch, "MediaFetch contract must exist");
  assert(CAPABILITY_CONTRACTS.MediaNormalize, "MediaNormalize contract must exist");

  assert.equal(
    CAPABILITY_CONTRACTS.MediaFetch.inputs.inputArtifact,
    "application/vnd.personal-platform.media-source-url+json",
  );
  assert.equal(
    CAPABILITY_CONTRACTS.MediaFetch.outputs.media,
    "application/vnd.personal-platform.media",
  );

  assert.equal(
    CAPABILITY_CONTRACTS.MediaNormalize.inputs.inputArtifact,
    "application/vnd.personal-platform.media",
  );
  assert.equal(
    CAPABILITY_CONTRACTS.MediaNormalize.outputs.audio,
    "audio/wav",
  );
});

test("Workflow definition accepts a pipeline chaining MediaFetch to MediaNormalize", () => {
  const definition = {
    name: "fetch-and-normalize-media",
    description: "Chain MediaFetch into MediaNormalize",
    inputs: {
      sourceMedia: { mediaType: "application/vnd.personal-platform.media-source-url+json" },
    },
    steps: [
      {
        id: "step-fetch",
        capability: "MediaFetch" as const,
        inputs: {
          inputArtifact: { from: "workflow_input" as const, name: "sourceMedia" },
        },
      },
      {
        id: "step-normalize",
        capability: "MediaNormalize" as const,
        inputs: {
          inputArtifact: { from: "step_output" as const, stepId: "step-fetch", outputName: "media" },
        },
        dependsOn: ["step-fetch"],
      },
    ],
    outputs: {
      audio: {
        fromStepId: "step-normalize",
        fromOutputName: "audio",
        mediaType: "audio/wav",
      },
    },
  };

  const validated = validateWorkflowDefinition(definition);
  assert.equal(validated.name, "fetch-and-normalize-media");
  assert.equal(validated.steps.length, 2);
  assert.equal(validated.steps[0]?.capability, "MediaFetch");
  assert.equal(validated.steps[1]?.capability, "MediaNormalize");
});

test("Workflow definition rejects incompatible input to MediaNormalize", () => {
  const definition = {
    name: "invalid-pdf-to-normalize",
    description: "PDF cannot be fed to MediaNormalize",
    inputs: {
      inputDoc: { mediaType: "application/pdf" },
    },
    steps: [
      {
        id: "step-normalize",
        capability: "MediaNormalize" as const,
        inputs: {
          inputArtifact: { from: "workflow_input" as const, name: "inputDoc" },
        },
      },
    ],
    outputs: {
      audio: {
        fromStepId: "step-normalize",
        fromOutputName: "audio",
        mediaType: "audio/wav",
      },
    },
  };

  assert.throws(
    () => validateWorkflowDefinition(definition),
    /requires media type/i,
  );
});

test("pdfExecutionFingerprint computes deterministic fingerprints for media capabilities", () => {
  const fp1 = pdfExecutionFingerprint({
    capability: "MediaFetch",
    contractRevision: "media-fetch-v1",
    providerRevision: "yt-dlp-2025.04.30-1",
    adapter: { id: "media-fetch", revision: "media-fetch-adapter-v1" },
    runtimeRevision: "personal-platform-runtime-v1",
    runtime: { package: "yt-dlp", version: "2025.04.30-1" },
    effectiveSettings: {},
    inputPayloadSha256: "abc123sha",
  });
  const fp2 = pdfExecutionFingerprint({
    capability: "MediaFetch",
    contractRevision: "media-fetch-v1",
    providerRevision: "yt-dlp-2025.04.30-1",
    adapter: { id: "media-fetch", revision: "media-fetch-adapter-v1" },
    runtimeRevision: "personal-platform-runtime-v1",
    runtime: { package: "yt-dlp", version: "2025.04.30-1" },
    effectiveSettings: {},
    inputPayloadSha256: "abc123sha",
  });
  const fpDiff = pdfExecutionFingerprint({
    capability: "MediaFetch",
    contractRevision: "media-fetch-v1",
    providerRevision: "yt-dlp-2025.04.30-1",
    adapter: { id: "media-fetch", revision: "media-fetch-adapter-v1" },
    runtimeRevision: "personal-platform-runtime-v1",
    runtime: { package: "yt-dlp", version: "2025.04.30-1" },
    effectiveSettings: {},
    inputPayloadSha256: "def456sha",
  });

  assert.equal(fp1, fp2);
  assert.notEqual(fp1, fpDiff);

  const normFp1 = pdfExecutionFingerprint({
    capability: "MediaNormalize",
    contractRevision: "media-normalize-v1",
    providerRevision: "ffmpeg-7:7.1.5-0+deb13u1",
    adapter: { id: "media-normalize", revision: "media-normalize-adapter-v1" },
    runtimeRevision: "personal-platform-runtime-v1",
    runtime: { package: "ffmpeg", version: "7:7.1.5-0+deb13u1" },
    effectiveSettings: {},
    inputPayloadSha256: "abc123sha",
  });
  const normFp2 = pdfExecutionFingerprint({
    capability: "MediaNormalize",
    contractRevision: "media-normalize-v1",
    providerRevision: "ffmpeg-7:7.1.5-0+deb13u1",
    adapter: { id: "media-normalize", revision: "media-normalize-adapter-v1" },
    runtimeRevision: "personal-platform-runtime-v1",
    runtime: { package: "ffmpeg", version: "7:7.1.5-0+deb13u1" },
    effectiveSettings: {},
    inputPayloadSha256: "abc123sha",
  });
  assert.equal(normFp1, normFp2);
  assert.notEqual(fp1, normFp1);
});

test("FetchBroker SSRF blocking correctly detects private, loopback, and metadata IPs", () => {
  // Loopback
  assert.equal(isBlockedAddress({ address: "127.0.0.1", family: 4 }), true);
  assert.equal(isBlockedAddress({ address: "127.0.1.1", family: 4 }), true);
  assert.equal(isBlockedAddress({ address: "::1", family: 6 }), true);

  // Private RFC 1918
  assert.equal(isBlockedAddress({ address: "10.0.0.1", family: 4 }), true);
  assert.equal(isBlockedAddress({ address: "172.16.0.1", family: 4 }), true);
  assert.equal(isBlockedAddress({ address: "172.31.255.255", family: 4 }), true);
  assert.equal(isBlockedAddress({ address: "192.168.1.1", family: 4 }), true);

  // Link-local / Cloud metadata
  assert.equal(isBlockedAddress({ address: "169.254.169.254", family: 4 }), true);

  // Public addresses
  assert.equal(isBlockedAddress({ address: "8.8.8.8", family: 4 }), false);
  assert.equal(isBlockedAddress({ address: "1.1.1.1", family: 4 }), false);
  assert.equal(isBlockedAddress({ address: "93.184.216.34", family: 4 }), false);
});

test("MediaFetch proxy rejects a CONNECT hop to loopback before opening the tunnel", async () => {
  const proxy = await createPinnedFetchProxy({
    maximumBytes: 1_024,
    timeoutMilliseconds: 2_000,
  });
  const proxyUrl = new URL(proxy.url);
  const response = await new Promise<string>((resolve, reject) => {
    const socket = connect(Number(proxyUrl.port), proxyUrl.hostname);
    let received = "";
    socket.setEncoding("utf8");
    socket.once("error", reject);
    socket.on("data", (chunk: string) => {
      received += chunk;
      if (received.includes("\r\n\r\n")) {
        socket.destroy();
        resolve(received);
      }
    });
    socket.once("connect", () => {
      socket.write("CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n");
    });
  });
  try {
    assert.match(response, /^HTTP\/1\.1 502/);
    assert.equal(proxy.failureCode(), "fetch_address_blocked");
  } finally {
    await proxy.close();
  }
});

test("parseSourceUrl handles valid URLs and rejects non-http protocols and credentials", () => {
  const parsed = parseSourceUrl("https://example.com/media.mp4");
  assert.equal(parsed.href, "https://example.com/media.mp4");

  assert.throws(() => parseSourceUrl("file:///etc/passwd"), /fetch_scheme_not_allowed/i);
  assert.throws(() => parseSourceUrl("ftp://example.com/file"), /fetch_scheme_not_allowed/i);
  assert.throws(() => parseSourceUrl("https://user:pass@example.com/"), /fetch_credentials_not_allowed/i);
});

test("mapYtDlpError correctly categorizes error output into safe codes", () => {
  assert.equal(mapYtDlpError("ERROR: Private video. Sign in if you've been granted access"), "media_auth_required");
  assert.equal(mapYtDlpError("HTTP Error 401: Unauthorized"), "media_auth_required");
  assert.equal(mapYtDlpError("HTTP Error 403: Forbidden"), "media_auth_required");
  assert.equal(mapYtDlpError("Video unavailable"), "media_unavailable");
  assert.equal(mapYtDlpError("HTTP Error 404: Not Found"), "media_unavailable");
  assert.equal(mapYtDlpError("Connection timed out after 30 seconds"), "fetch_timed_out");
  assert.equal(mapYtDlpError("File is larger than max-filesize"), "fetch_payload_too_large");
  assert.equal(mapYtDlpError("Some unknown ffmpeg/ytdlp internal error occurred"), "media_fetch_failed");
});

test("areMediaTypesCompatible correctly handles media capabilities", () => {
  // MediaFetch inputs
  assert.equal(
    areMediaTypesCompatible("application/vnd.personal-platform.media-source-url+json", "application/json"),
    true,
  );
  assert.equal(
    areMediaTypesCompatible("application/vnd.personal-platform.media-source-url+json", "audio/wav"),
    true,
  );
  assert.equal(
    areMediaTypesCompatible("application/vnd.personal-platform.media-source-url+json", "video/mp4"),
    true,
  );
  assert.equal(
    areMediaTypesCompatible("application/vnd.personal-platform.media-source-url+json", "application/vnd.personal-platform.media"),
    true,
  );

  // MediaNormalize inputs
  assert.equal(
    areMediaTypesCompatible("application/vnd.personal-platform.media", "audio/wav"),
    true,
  );
  assert.equal(
    areMediaTypesCompatible("application/vnd.personal-platform.media", "video/mp4"),
    true,
  );
  assert.equal(
    areMediaTypesCompatible("application/vnd.personal-platform.media", "audio/ogg"),
    true,
  );

  // Incompatible
  assert.equal(
    areMediaTypesCompatible("application/vnd.personal-platform.media", "application/pdf"),
    false,
  );
});

test("detectMediaFileType inspects magic bytes correctly", async () => {
  const testDir = tmpdir();

  // Test WAV
  const wavPath = join(testDir, `test-${Date.now()}.bin`);
  const wavHeader = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WAVE")]);
  await writeFile(wavPath, wavHeader);
  assert.equal(await detectMediaFileType(wavPath), "audio/wav");
  await rm(wavPath).catch(() => undefined);

  // Test MP3 ID3
  const mp3Path = join(testDir, `test-mp3-${Date.now()}.bin`);
  const mp3Header = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(20)]);
  await writeFile(mp3Path, mp3Header);
  assert.equal(await detectMediaFileType(mp3Path), "audio/mpeg");
  await rm(mp3Path).catch(() => undefined);

  // Test MP4 ftyp
  const mp4Path = join(testDir, `test-mp4-${Date.now()}.bin`);
  const mp4Header = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from("ftyp"), Buffer.from("isom")]);
  await writeFile(mp4Path, mp4Header);
  assert.equal(await detectMediaFileType(mp4Path), "video/mp4");
  await rm(mp4Path).catch(() => undefined);

  // Test WebM EBML
  const webmPath = join(testDir, `test-webm-${Date.now()}.bin`);
  const webmHeader = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(20)]);
  await writeFile(webmPath, webmHeader);
  assert.equal(await detectMediaFileType(webmPath), "video/webm");
  await rm(webmPath).catch(() => undefined);
});
