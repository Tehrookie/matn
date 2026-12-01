import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, openSync, closeSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { saveReadinessReport, captureReadinessRevisions } from "./readiness-report.mjs";
import { acceptanceLockPath, acceptanceReportRoots, acceptanceResources,
  finalizeAcceptanceTopology } from "./acceptance-topology-lifecycle.mjs";
import { configureAcceptanceNetwork, assertOwnedAcceptanceNetwork } from "./acceptance-network.mjs";

const option = process.argv.slice(2);
if (option.length > 1 || option.length === 1 && option[0] !== "--quality")
  throw new Error("Usage: docker-acceptance.mjs [--quality]");
const suite = option[0] === "--quality" ? "quality" : "integration";
const qualityOnly = suite !== "integration";
const reports = resolve("acceptance-reports");
mkdirSync(reports, { recursive: true, mode: 0o700 });
const lockPath = acceptanceLockPath();
if (process.env.PERSONAL_PLATFORM_ACCEPTANCE_LOCK !== lockPath) {
  const result = spawnSync("flock", ["--nonblock", "--conflict-exit-code", "75", "--no-fork",
    lockPath, process.execPath, ...process.argv.slice(1)], {
    env: { ...process.env, PERSONAL_PLATFORM_ACCEPTANCE_LOCK: lockPath }, stdio: "inherit",
  });
  if (result.status === 75) process.stderr.write("Another acceptance run or retirement owns this repository's lock.\n");
  if (result.error) process.stderr.write(`${result.error.message}\n`);
  process.exit(result.status ?? 1);
}
// Compose's live tag is advanced only on deployment, including for new Hermes sessions.
process.env.PLATFORM_APP_IMAGE = "personal-platform:acceptance";
const startedAt = new Date().toISOString();
const runId = `${qualityOnly ? suite : "acceptance"}-${Date.now()}-${process.pid}`;
const reportDirectory = resolve(reports, runId);
mkdirSync(reportDirectory, { recursive: true, mode: 0o700 });
writeFileSync(`${reportDirectory}/events.jsonl`, "", { mode: 0o600 });
writeFileSync(`${reportDirectory}/suite.json`, JSON.stringify({ suite,
  command: qualityOnly ? "npm run test:quality:docker" : "npm run test:acceptance:docker",
  canonicalAcceptance: !qualityOnly, qualityMatrixRequested: qualityOnly }, null, 2) + "\n", { mode: 0o600 });
const ampereA1 = process.env.PLATFORM_PROFILE === "ampere-a1";
const ampereComposeFiles = ampereA1 ? ["compose.ampere-a1.yaml"] : [];
const revisions = captureReadinessRevisions();
const stages = [];
let imageDigest = null;
const securityContractFiles = JSON.parse(readFileSync("package.json", "utf8"))
  .scripts["test:security-corpus"].match(/dist\/tests\/[a-z0-9-]+\.test\.js/g);

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  const status = result.error ? 1 : result.status ?? 1;
  stages.push({ name: [command, ...args.filter(arg => arg !== reportDirectory)].join(" "),
    status: status === 0 ? "Passed" : "Failed", exitCode: status });
  return status;
}

const projectName = `personal-platform-acceptance-${process.pid}`;
let compose = [
  "compose",
  "--env-file",
  "/dev/null",
  "--project-name",
  projectName,
  "-f",
  "compose.yaml",
  "-f",
  "compose.acceptance.yaml",
  ...ampereComposeFiles.flatMap(file => ["-f", file]),
];

async function runAcceptance(args) {
  return new Promise(resolve => {
    const child = spawn("docker", args, { stdio: "inherit" });
    let handled = false;
    const monitor = setInterval(() => {
      if (handled || !existsSync(`${reportDirectory}/fault-request.json`)) return;
      let request;
      try { request = JSON.parse(readFileSync(`${reportDirectory}/fault-request.json`, "utf8")); }
      catch { return; } // The atomic domain boundary is reached; wait for a complete coordination record.
      handled = true;
      let faultStatus = 1;
      let before = null;
      let after = null;
      if (request.schemaVersion === "acceptance-api-crash-v1") {
        const id = spawnSync("docker", [...compose, "ps", "--all", "--quiet", "api"], { encoding: "utf8" });
        const containerId = id.status === 0 ? id.stdout.trim() : "";
        const inspect = () => {
          const observed = spawnSync("docker", ["inspect", "--format", "{{json .State}}", containerId], { encoding: "utf8" });
          try { return observed.status === 0 ? JSON.parse(observed.stdout) : null; } catch { return null; }
        };
        before = inspect();
        const killed = before?.Running === true ? run("docker", [...compose, "kill", "--signal", "SIGKILL", "api"]) : 1;
        const restarted = killed === 0
          ? run("docker", [...compose, "up", "--no-build", "--no-recreate", "--no-deps", "--wait", "api"]) : 1;
        after = inspect();
        if (restarted === 0 && after?.Running === true && after.StartedAt !== before.StartedAt) faultStatus = 0;
      }
      stages.push({ name: "api-process-loss-and-restart", status: faultStatus === 0 ? "Passed" : "Failed", exitCode: faultStatus });
      writeFileSync(`${reportDirectory}/fault-completed.json`, JSON.stringify({
        status: faultStatus === 0 ? "Passed" : "Failed", signal: "SIGKILL",
        before: before ? { startedAt: before.StartedAt, pid: before.Pid } : null,
        after: after ? { startedAt: after.StartedAt, pid: after.Pid } : null,
      }));
    }, 100);
    let finished = false;
    const finish = status => {
      if (finished) return;
      finished = true;
      clearInterval(monitor);
      stages.push({ name: "docker-acceptance-assertions", status: status === 0 ? "Passed" : "Failed", exitCode: status });
      resolve(status);
    };
    child.once("error", () => finish(1));
    child.once("close", status => finish(status ?? 1));
  });
}

const preflight = spawnSync(process.execPath, ["scripts/docker-preflight.mjs"], { encoding: "utf8" });
const preflightOutput = `${preflight.stdout ?? ""}${preflight.stderr ?? ""}`;
process.stdout.write(preflightOutput);
writeFileSync(`${reportDirectory}/docker-preflight.txt`, preflightOutput);
const preflightStatus = preflight.error ? 1 : preflight.status ?? 1;
stages.push({ name: "docker-preflight", status: preflightStatus === 0 ? "Passed" : "Failed", exitCode: preflightStatus });
if (preflightStatus !== 0) {
  saveReadinessReport({ directory: reportDirectory, runId, startedAt, stages, revisions, imageDigest });
  process.exit(preflightStatus);
}

let status = 1;
let ownsTopology = false;
try {
  for (const root of acceptanceReportRoots().filter(existsSync)) {
    for (const directory of readdirSync(root)) {
      const previous = `${root}/${directory}`;
      if (!existsSync(`${previous}/attempt.json`) || existsSync(`${previous}/retired.json`)
          || existsSync(`${previous}/success-topology.json`)) continue;
      const { projectName: pending } = JSON.parse(readFileSync(`${previous}/attempt.json`, "utf8"));
      if (Object.values(acceptanceResources(pending)).some(ids => ids.length > 0)) {
        throw new Error(`Review and retire the retained attempt at ${previous} before starting another run.`);
      }
    }
  }
  if (Object.values(acceptanceResources(projectName)).some(ids => ids.length > 0)) {
    throw new Error(`Compose project ${projectName} already has resources.`);
  }
  // The acceptance container must retain UID 1000 to read payloads written by
  // API and Worker. Grant only that UID access to the private report bind mount.
  const ownerUid = process.getuid();
  if (ownerUid !== 1000) {
    const acl = run("setfacl", ["-m", `u:1000:rwx,d:u:1000:rwx,d:u:${ownerUid}:rwx`, reportDirectory]);
    if (acl !== 0 || run("setfacl", ["-m", "u:1000:rw", `${reportDirectory}/events.jsonl`]) !== 0) {
      throw new Error("Could not grant the acceptance container access to the private report. Install the acl package.");
    }
  }
  const subnet = process.env.ACCEPTANCE_NETWORK_SUBNET;
  compose = configureAcceptanceNetwork({ compose, subnet, reportDirectory });
  const inputs = ["Dockerfile", ".dockerignore", "compose.yaml", "compose.acceptance.yaml", ...ampereComposeFiles,
    "package.json", "package-lock.json", "tsconfig.json", "scripts", "src", "tests"];
  status = run("tar", ["-czf", `${reportDirectory}/source.tar.gz`, ...inputs]);
  if (status !== 0) throw new Error("Could not preserve the acceptance source.");
  const configPath = `${reportDirectory}/compose.resolved.json`;
  const configFile = openSync(`${configPath}.partial`, "wx", 0o600);
  try {
    const config = spawnSync("docker", [...compose, "--profile", "test", "config", "--format", "json"],
      { stdio: ["ignore", configFile, "inherit"] });
    if (config.status !== 0) throw new Error("Could not preserve effective acceptance settings.");
  } finally {
    closeSync(configFile);
  }
  renameSync(`${configPath}.partial`, configPath);
  writeFileSync(`${reportDirectory}/attempt.json`, JSON.stringify({
    projectName, runId, startedAt, compose, sourceRevision: revisions.commit,
    reviewAfter: new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000).toISOString(),
  }) + "\n", { mode: 0o600, flag: "wx" });
  ownsTopology = true;
  // All app services use the same image. Build it once to avoid concurrent
  // multi-gigabyte exports of identical layers from Compose bake.
  status = run("docker", [...compose, "build", "api"]);
  if (status === 0) status = run("docker", [...compose, "up", "--no-build", "--wait", "redis"]);
  if (status === 0 && subnet !== undefined) {
    const observed = spawnSync("docker", ["network", "inspect", `${projectName}_default`], { encoding: "utf8" });
    writeFileSync(`${reportDirectory}/acceptance-network-readback.json`, observed.stdout ?? "", { mode: 0o600 });
    if (observed.status !== 0) throw new Error("acceptance_network_readback_unavailable");
    assertOwnedAcceptanceNetwork(JSON.parse(observed.stdout)[0], projectName, subnet);
    stages.push({ name: "acceptance-owned-network", status: "Passed", exitCode: 0 });
  }
  // Telegram must not lose its acknowledged update cursor when Redis restarts.
  const cursorKey = `telegram:acceptance-preflight:${projectName}:last_update_id`;
  if (status === 0) status = run("docker", [...compose, "exec", "-T", "redis", "redis-cli", "SET", cursorKey, "63"]);
  if (status === 0) status = run("docker", [...compose, "restart", "redis"]);
  if (status === 0) status = run("docker", [...compose, "up", "--no-build", "--wait", "redis"]);
  if (status === 0) {
    const recovered = spawnSync("docker", [...compose, "exec", "-T", "redis", "redis-cli", "--raw", "GET", cursorKey], { encoding: "utf8" });
    if (recovered.status !== 0 || recovered.stdout.trim() !== "63") {
      process.stderr.write("Telegram cursor persistence check failed after Redis restart.\n");
      status = 1;
      stages.push({ name: "telegram-cursor-persistence", status: "Failed", exitCode: 1 });
    }
  }
  if (status === 0) status = run("docker", [...compose, "exec", "-T", "redis", "redis-cli", "DEL", cursorKey]);
  if (status === 0) status = run("docker", [...compose, "up", "--no-build", "--wait"]);
  if (status === 0) {
    const api = spawnSync("docker", [...compose, "ps", "--quiet", "api"], { encoding: "utf8" });
    const image = spawnSync("docker", ["inspect", "--format", "{{.Image}}", api.stdout.trim()], { encoding: "utf8" });
    imageDigest = image.status === 0 ? image.stdout.trim() : null;
    const pinned = api.status === 0 && /^sha256:[a-f0-9]{64}$/.test(imageDigest ?? "");
    stages.push({ name: "acceptance-image-revision", status: pinned ? "Passed" : "Failed", exitCode: pinned ? 0 : 1 });
    if (!pinned) throw new Error("acceptance_image_revision_unavailable");
    const securityPattern = process.env.SECURITY_ACCEPTANCE_TEST_PATTERN;
    status = await runAcceptance([
      ...compose,
      "--profile",
      "test",
      "run",
      "--no-deps",
      "--use-aliases",
      "--env", `ACCEPTANCE_SUITE=${suite}`,
      ...(process.env.ACCEPTANCE_DIGITAL_CORPUS_ONLY === "1" ? ["--env", "ACCEPTANCE_DIGITAL_CORPUS_ONLY=1"] : []),
      "--volume", `${reportDirectory}:/readiness`,
      "--entrypoint", "node",
      "acceptance",
      "--test", "--test-concurrency=1", "--test-reporter=tap",
      "--test-reporter=./dist/scripts/readiness-reporter.mjs",
      "--test-reporter-destination=stdout", "--test-reporter-destination=/readiness/events.jsonl",
      ...(securityPattern ? [`--test-name-pattern=${securityPattern}`] : []),
      ...(qualityOnly ? [] : securityContractFiles),
      "dist/tests/acceptance/local-platform.acceptance.js",
    ]);
  }
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  status = 1;
  stages.push({ name: "acceptance-runner", status: "Failed", exitCode: 1 });
} finally {
  if (ownsTopology && status !== 0) {
    run("docker", [...compose, "logs", "--tail=100", "api", "worker"]);
  }
  if (ownsTopology) {
    const downStatus = finalizeAcceptanceTopology({ status, compose, projectName, reportDirectory, run });
    if (status === 0 && downStatus !== 0) status = downStatus;
  }
}

saveReadinessReport({ directory: reportDirectory, runId, startedAt, stages, revisions, imageDigest });
// A successful canonical run means the real Docker assertions passed. Readiness is
// a separate, stricter verdict, printed and persisted even when coverage is missing.
process.exit(status);
