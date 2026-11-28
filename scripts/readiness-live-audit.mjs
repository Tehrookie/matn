import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { cpus, release, totalmem } from "node:os";
import { evaluateLiveEvidence } from "../src/readiness/live.mjs";
import { fingerprint } from "../src/readiness/quality.mjs";
import { captureReadinessRevisions } from "./readiness-report.mjs";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function differences(before, after, prefix = "") {
  if (fingerprint(before ?? null) === fingerprint(after ?? null)) return [];
  if (!before || !after || typeof before !== "object" || typeof after !== "object") return [prefix];
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    .flatMap(key => differences(before[key], after[key], prefix ? `${prefix}.${key}` : key));
}

/** Offline compatibility inspection only: never changes a capsule or grants authorization. */
export function auditLiveEvidence(manifest, target, root = process.cwd()) {
  if (manifest.schemaVersion !== "readiness-live-audit-manifest-v1" || !manifest.evidence?.length) {
    throw new Error("Invalid live audit manifest");
  }
  const ids = new Set();
  const records = manifest.evidence.map(entry => {
    const path = resolve(root, entry.path);
    const local = relative(resolve(root), path);
    if (!entry.id || ids.has(entry.id) || !["live-external", "live-channels"].includes(entry.kind)
      || isAbsolute(entry.path) || local === ".." || local.startsWith("../")
      || !/^[a-f0-9]{64}$/.test(entry.sha256 ?? "")) throw new Error("Invalid live evidence entry");
    ids.add(entry.id);
    const bytes = readFileSync(path);
    if (sha256(bytes) !== entry.sha256) throw new Error(`Live evidence digest mismatch: ${entry.id}`);
    const evidence = JSON.parse(bytes);
    if (evidence.schemaVersion !== "readiness-live-evidence-v1" || !evidence.binding) {
      throw new Error(`Unsupported live evidence capsule: ${entry.id}`);
    }
    return {
      id: entry.id, kind: entry.kind, path: entry.path, sha256: entry.sha256,
      historicalAssessment: evaluateLiveEvidence(entry.kind, evidence, evidence.binding),
      targetAssessment: evaluateLiveEvidence(entry.kind, evidence, target),
      changedBindingFields: differences(evidence.binding, target),
      operationRunId: evidence.operation?.id ?? null,
      workflowRunId: evidence.workflow?.id ?? null,
      actualCostUsd: evidence.measurement?.costUsd ?? null,
      channels: evidence.channels?.map(item => ({ channel: item.channel, transport: item.transport,
        requestId: item.requestId, resultArtifactId: item.resultArtifactId,
        clientIdentityId: item.clientIdentityId, authorizationGrantId: item.authorizationGrantId,
        artifactSha256: item.artifactSha256, deliveredArtifactSha256: item.deliveredArtifactSha256,
        clientHandshakeId: item.clientHandshakeId ?? null,
        inboundUpdateId: item.inboundUpdateId ?? null, outboundMessageId: item.outboundMessageId ?? null })) ?? [],
    };
  });
  return {
    schemaVersion: "readiness-live-audit-v1", auditedAt: new Date().toISOString(),
    manifestFingerprint: fingerprint(manifest), target,
    scope: "Pinned historical evidence compatibility; no collection, rebinding, approval or readiness decision",
    externalCallsMade: 0, records,
  };
}

function currentTarget() {
  return { runId: null, revisions: { ...captureReadinessRevisions(), imageDigest: null },
    environment: { platform: process.platform, kernel: release(), runtime: process.version,
      cpuModel: cpus()[0]?.model ?? "Unknown", logicalCpus: cpus().length, memoryBytes: totalmem() } };
}

export function main(args) {
  const [manifestPath, targetPath, outputPath] = args;
  if (args.length !== 3) throw new Error("Usage: node scripts/readiness-live-audit.mjs MANIFEST TARGET_REPORT_OR_--current NEW_OUTPUT_JSON");
  if (existsSync(outputPath)) throw new Error("Audit output must be new; historical evidence is immutable");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  let target;
  if (targetPath === "--current") target = currentTarget();
  else {
    const report = JSON.parse(readFileSync(targetPath, "utf8"));
    if (report.schemaVersion !== "platform-readiness-report-v1" || !report.runId || !report.revisions || !report.environment) {
      throw new Error("Target must be an actual platform readiness report");
    }
    target = { runId: report.runId, revisions: report.revisions, environment: report.environment };
  }
  const audit = auditLiveEvidence(manifest, target);
  writeFileSync(outputPath, JSON.stringify(audit, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  const passed = audit.records.filter(item => item.targetAssessment.status === "Passed").length;
  const bindingCompatible = audit.records.filter(item => item.changedBindingFields.length === 0).length;
  console.log(JSON.stringify({ records: audit.records.length, bindingCompatible, passed, outputPath }));
  return passed === audit.records.length ? 0 : 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
