import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { classifyDockerFailure } from "./docker-preflight-lib.mjs";

function fail(message, details, retryWithHostPermissions = false) {
  console.error(`Docker preflight failed: ${message}`);
  if (details) console.error(details.trim());
  if (retryWithHostPermissions) {
    console.error(
      "This sandbox result is not a Docker infrastructure blocker. Retry with " +
        "approved host permissions; only a failure there is a blocker.",
    );
  } else {
    console.error(
      "Do not substitute mocks or simulated results for Docker acceptance. " +
        "Report this infrastructure failure with the output above.",
    );
  }
  process.exit(1);
}

function runDocker(args) {
  return spawnSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function isCodexSandbox() {
  if (!process.env.CODEX_HOME) return false;
  try {
    return /^NoNewPrivs:\s+1$/m.test(readFileSync("/proc/self/status", "utf8"));
  } catch {
    return false;
  }
}

const ampereA1 = process.env.PLATFORM_PROFILE === "ampere-a1";

const version = runDocker([
  "version",
  "--format",
  "client={{.Client.Version}} server={{.Server.Version}} platform={{.Server.Os}}/{{.Server.Arch}}",
]);

if (version.error?.code === "ENOENT") {
  fail("the Docker CLI is not installed or is not on PATH.");
}

if (version.status !== 0) {
  const details = `${version.stdout ?? ""}${version.stderr ?? ""}`;
  const codexSandbox = isCodexSandbox();
  const socketDenied = /permission denied.*docker(?: API|\.sock)/is.test(details);
  fail(
    classifyDockerFailure(details, { codexSandbox }),
    details,
    codexSandbox && socketDenied,
  );
}

const versionLine = version.stdout.trim();
if (!/server=\S+/.test(versionLine)) {
  fail("the Docker client is present but no server version was returned.", versionLine);
}

const compose = runDocker(["compose", "version", "--short"]);
if (compose.status !== 0) {
  fail(
    "the Docker Compose plugin is unavailable.",
    `${compose.stdout ?? ""}${compose.stderr ?? ""}`,
  );
}

console.log(`Docker ready: ${versionLine}; compose=${compose.stdout.trim()}`);

// Ordinary app builds require the frozen runtime, independently of mutable
// BuildKit cache. Do not silently redownload/upgrade models when it is missing.
const composeFile = ampereA1 ? "compose.ampere-a1.yaml" : "Dockerfile";
const runtimeBase = readFileSync(composeFile, "utf8").match(ampereA1
  ? /^ +RUNTIME_BASE_IMAGE: (\S+)$/m
  : /^ARG RUNTIME_BASE_IMAGE=(\S+)$/m)?.[1];
const platform = ampereA1 ? "linux/arm64" : "linux/amd64";
if (!versionLine.endsWith(`platform=${platform}`)) {
  fail(`the selected runtime requires a native ${platform} Docker daemon.`,
    "Select PLATFORM_PROFILE=ampere-a1 on Arm hosts.");
}
if (!runtimeBase) fail(`the runtime image pin is missing from ${composeFile}.`);
const runtime = runDocker(["image", "inspect", "--format", "{{.Os}}/{{.Architecture}} {{.Id}}", runtimeBase]);
const expected = runtimeBase.match(/@(sha256:[a-f0-9]{64})$/)?.[1];
if (runtime.status !== 0 || !expected || runtime.stdout.trim() !== `${platform} ${expected}`) {
  fail("the pinned model runtime image is missing or has the wrong digest or platform. " +
    (ampereA1 ? "See docs/agents/ampere-a1.md." : "Restore its verified image archive; see docs/agents/docker-retention.md."),
    `${runtime.stdout ?? ""}${runtime.stderr ?? ""}`);
}
console.log(`Pinned model runtime ready: ${expected}`);
