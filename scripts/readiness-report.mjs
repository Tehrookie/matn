import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { cpus, totalmem, release } from "node:os";
import { spawnSync } from "node:child_process";
import { buildReadinessReport, renderReadinessMarkdown } from "../src/readiness/report.mjs";

const digest = path => createHash("sha256").update(readFileSync(path)).digest("hex");
function sourceFingerprint(directories = ["src", "tests", "scripts"], include = () => true) {
  const hash = createHash("sha256");
  const visit = directory => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && include(path)) hash.update(JSON.stringify({ path, sha256: digest(path) }));
    }
  };
  for (const directory of directories) visit(directory);
  return hash.digest("hex");
}

export function captureReadinessRevisions() {
  const git = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
  return { commit: git.status === 0 ? git.stdout.trim() : "Unknown",
    contractsSha256: digest("docs/contracts/platform-interface.md"), dockerfileSha256: digest("Dockerfile"),
    composeSha256: digest("compose.yaml"), acceptanceComposeSha256: digest("compose.acceptance.yaml"),
    ...(process.env.PLATFORM_PROFILE === "ampere-a1"
      ? { ampereComposeSha256: digest("compose.ampere-a1.yaml") } : {}),
    lockfileSha256: digest("package-lock.json"), acceptanceSuiteSha256: digest("tests/acceptance/local-platform.acceptance.ts"),
    sourceSha256: sourceFingerprint(),
    applicationSha256: sourceFingerprint(["src"], path => !path.startsWith("src/readiness/")),
    readinessContractRevision: "platform-readiness-report-v1" };
}

export function saveReadinessReport({ directory, runId, startedAt, stages, revisions = captureReadinessRevisions(), imageDigest = null, reviewBundle }) {
  let events = [];
  try { events = readFileSync(`${directory}/events.jsonl`, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)); }
  catch { stages.push({ name: "evidence-stream", status: "Failed", exitCode: 1 }); }
  const report = buildReadinessReport({ runId, startedAt, completedAt: new Date().toISOString(), events, stages,
    environment: { platform: process.platform, kernel: release(), runtime: process.version,
      cpuModel: cpus()[0]?.model ?? "Unknown", logicalCpus: cpus().length, memoryBytes: totalmem() },
    revisions: { ...revisions, imageDigest }, reviewBundle });
  writeFileSync(`${directory}/readiness.json`, JSON.stringify(report, null, 2) + "\n");
  writeFileSync(`${directory}/readiness.md`, renderReadinessMarkdown(report));
  process.stdout.write(`Readiness: ${report.verdict}; report: ${directory}/readiness.md\n`);
  return report;
}
