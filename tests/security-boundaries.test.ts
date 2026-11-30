import assert from "node:assert/strict";
import { access, chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { fetchMedia, normalizeMedia } from "../src/execution/adapters/media-sandbox.js";

test("Security boundary keeps hostile text as one typed argv value", async () => {
  const directory = await mkdtemp(join(tmpdir(), "security-argv-"));
  const launcher = join(directory, "launcher.sh");
  const evidencePath = join(directory, "evidence.json");
  const marker = join(directory, "injected-marker");
  const hostile = join(directory, "input.wav") + `; touch ${marker}`;

  try {
    await writeFile(launcher, [
      "#!/bin/sh",
      "printf '%s' \"$2\" > \"$4.argv\"",
      "printf '%s' '{\"result\":{},\"evidence\":{}}' > \"$4\"",
      "",
    ].join("\n"));
    await chmod(launcher, 0o700);

    await normalizeMedia({
      inputPath: hostile,
      outputPath: join(directory, "output.wav"),
      evidencePath,
      usagePath: join(directory, "usage.json"),
    }, launcher);

    assert.equal(await readFile(evidencePath + ".argv", "utf8"), hostile);
    await assert.rejects(access(marker), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("Media sandbox fails closed when the real launcher is missing or unavailable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "security-sandbox-"));
  const launcher = join(directory, "unavailable.sh");
  const outputPath = join(directory, "output.wav");
  const evidencePath = join(directory, "evidence.json");
  const input = { inputPath: join(directory, "input.wav"), outputPath, evidencePath,
    usagePath: join(directory, "usage.json") };
  try {
    await assert.rejects(normalizeMedia(input, join(directory, "missing-launcher")),
      { message: "sandbox_unavailable" });
    await writeFile(launcher, "#!/bin/sh\nprintf 'sandbox_unavailable hostile diagnostic' >&2\nexit 1\n");
    await chmod(launcher, 0o700);
    await assert.rejects(normalizeMedia(input, launcher), { message: "sandbox_unavailable" });
    await assert.rejects(access(outputPath), { code: "ENOENT" });
    await assert.rejects(access(evidencePath), { code: "ENOENT" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Media fetch keeps synthetic secrets out of argv, evidence and safe errors without external requests", async () => {
  const directory = await mkdtemp(join(tmpdir(), "security-redaction-"));
  const launcher = join(directory, "launcher.sh");
  const secrets = ["SECRET_QUERY_canary_789", "SECRET_BEARER_canary_123", "SECRET_COOKIE_canary_456"];
  let resolutions = 0;
  try {
    for (const failure of [false, true]) {
      const outputDirectory = join(directory, failure ? "failure" : "success");
      // This controlled child exercises the real adapter process and redaction seam.
      // It consumes stdin/config locally and never connects to the proxy or the network.
      await writeFile(launcher, [
        "#!/bin/sh",
        "printf '%s\\n' \"$@\" > \"$3.argv\"",
        'read -r source',
        ...(failure ? [
          "printf '401 %s\\n' \"$source\" >&2",
          'cat "$3" >&2',
          'cat "$(dirname "$3")/cookies.txt" >&2',
          "exit 1",
        ] : [
          'media="$(dirname "$3")/media.wav"',
          "printf 'RIFF1234WAVEcanary' > \"$media\"",
          "printf 'PP_FILEPATH=%s\\n' \"$media\"",
        ]),
        "",
      ].join("\n"));
      await chmod(launcher, 0o700);
      const operation = fetchMedia({
        sourceUrl: `https://documents.example/media?token=${secrets[0]}`,
        headers: { Authorization: `Bearer ${secrets[1]}` }, cookies: `session=${secrets[2]}`,
        outputDirectory,
        resolveAddresses: async () => { resolutions += 1; throw new Error("unexpected external request"); },
      }, launcher);
      if (failure) await assert.rejects(operation, { message: "media_auth_required" });
      else {
        const result = await operation;
        assert.equal(result.evidence.sourceUrl, "https://documents.example/media");
        for (const secret of secrets) assert.equal(JSON.stringify(result).includes(secret), false);
      }
      const argv = await readFile(join(outputDirectory, "ytdlp.conf.argv"), "utf8");
      for (const secret of secrets) assert.equal(argv.includes(secret), false);
      await assert.rejects(access(join(outputDirectory, "ytdlp.conf")), { code: "ENOENT" });
      await assert.rejects(access(join(outputDirectory, "cookies.txt")), { code: "ENOENT" });
    }
    assert.equal(resolutions, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Media fetch uses the worker session only for supported HTTPS YouTube videos", async () => {
  const directory = await mkdtemp(join(tmpdir(), "youtube-session-"));
  const launcher = join(directory, "launcher.sh");
  const sessionPath = join(directory, "youtube.cookies");
  const session = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tLOGIN_INFO\tcanary\n";
  try {
    await writeFile(sessionPath, session, { mode: 0o600 });
    await writeFile(launcher, [
      "#!/bin/sh",
      'directory="$(dirname "$3")"',
      'received=none; if test -f "$directory/cookies.txt"; then received=yes; fi',
      'printf \'%s %s\' "$1" "$received" > "$directory/observed"',
      'read -r source',
      'printf \'RIFF1234WAVEcanary\' > "$directory/media.wav"',
      'printf \'PP_FILEPATH=%s\n\' "$directory/cookies.txt"',
    ].join("\n"), { mode: 0o700 });

    for (const [index, [sourceUrl, expected]] of [
      ["https://www.youtube.com/watch?v=jNQXAC9IVRw", "fetch-youtube yes"],
      ["https://youtu.be/jNQXAC9IVRw", "fetch-youtube yes"],
      ["https://www.youtube.com.evil.example/watch?v=jNQXAC9IVRw", "fetch none"],
      ["http://www.youtube.com/watch?v=jNQXAC9IVRw", "fetch none"],
      ["https://www.youtube.com:8443/watch?v=jNQXAC9IVRw", "fetch none"],
      ["https://www.youtube.com/playlist?list=jNQXAC9IVRw", "fetch none"],
    ].entries()) {
      const outputDirectory = join(directory, String(index));
      const result = await fetchMedia({ sourceUrl: sourceUrl!, outputDirectory }, launcher, sessionPath);
      assert.equal(await readFile(join(outputDirectory, "observed"), "utf8"), expected);
      assert.equal(result.mediaPath, join(outputDirectory, "media.wav"));
      assert.equal(JSON.stringify(result).includes("LOGIN_INFO"), false);
      await assert.rejects(access(join(outputDirectory, "cookies.txt")), { code: "ENOENT" });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// This is the disclosure boundary, not a redactor for arbitrary logs.
test("Operation diagnostics emit a closed bounded projection even for hostile stored values", async () => {
  const { operationDiagnostics } = await import("../src/execution/diagnostics.js");
  const hostile = 'SECRET_DIAGNOSTIC_CANARY /private/worker/input.pdf C:\\private\\key --token lease-secret {"providerBody":"secret"}';
  for (const value of [hostile.repeat(10000), { code: "cpu_capacity", message: hostile }, [hostile], "constructor", "__proto__", null]) {
    const view = operationDiagnostics({ status: value, phase: value, reason_code: value, safe_error_code: value,
      attempt_number: value, attempt_status: value, attempt_error_code: value, replay_safety: value, retry_scheduled: true });
    assert.deepEqual(view, { schemaVersion: "operation-diagnostics-v1", status: "Unknown", phase: "Unknown", reason: "Unknown",
      lastFailure: "Unknown", lastAttempt: null,
      retry: { safety: "Unknown", automaticRetryScheduled: false },
      missingEvidence: ["StateUnavailable", "PhaseUnavailable", "ReasonUnavailable", "AttemptUnavailable",
        "FailureUnavailable", "ReplaySafetyUnavailable"] });
    assert(Buffer.byteLength(JSON.stringify(view)) < 1024);
    assert(!JSON.stringify(view).includes("SECRET_DIAGNOSTIC_CANARY"));
  }
  const view = operationDiagnostics({ status: "Queued", phase: "Queued", reason_code: "cpu_capacity", safe_error_code: null,
    attempt_number: 1, attempt_status: "Failed", attempt_error_code: "sandbox_unavailable", replay_safety: "ReplaySafe", retry_scheduled: false,
    ...{ message: hostile, argv: [hostile], rawEvidence: { providerBody: hostile }, path: hostile, token: hostile } });
  assert.equal(view.reason, "WaitingForCompatibleCapacity");
  assert.equal(view.lastFailure, "ExecutionUnavailable");
  assert.deepEqual(view.lastAttempt, { number: 1, status: "Failed" });
  assert.deepEqual(view.missingEvidence, []);
  assert(!JSON.stringify(view).includes("SECRET_DIAGNOSTIC_CANARY"));
});

test("Operation diagnostics retain failure and missing evidence without changing execution state", async () => {
  const { operationDiagnostics } = await import("../src/execution/diagnostics.js");
  const facts = { status: "Failed", phase: "Validation", reason_code: "cpu_capacity", safe_error_code: "candidate_validation_failed",
    attempt_number: 3, attempt_status: "Failed", attempt_error_code: "pdf_inspection_failed", replay_safety: "Unsafe", retry_scheduled: true };
  const before = structuredClone(facts);
  const view = operationDiagnostics(facts);
  assert.equal(view.status, "Failed"); assert.equal(view.phase, "Validation");
  assert.equal(view.reason, "Finished"); assert.equal(view.lastFailure, "ValidationFailed");
  assert.deepEqual(view.retry, { safety: "Unsafe", automaticRetryScheduled: false });
  assert.deepEqual(facts, before);
  const missing = operationDiagnostics({ ...facts, safe_error_code: null, attempt_error_code: null, attempt_number: null,
    attempt_status: null, replay_safety: null });
  assert.equal(missing.status, "Failed"); assert.equal(missing.lastFailure, "Unknown");
  assert.deepEqual(missing.missingEvidence, ["AttemptUnavailable", "FailureUnavailable", "ReplaySafetyUnavailable"]);
  const retry = operationDiagnostics({ ...facts, status: "Queued", phase: "Queued", reason_code: "processor_timed_out", retry_scheduled: true });
  assert.equal(retry.reason, "RetryScheduled");
});
