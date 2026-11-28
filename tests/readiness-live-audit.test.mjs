import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { auditLiveEvidence } from "../scripts/readiness-live-audit.mjs";
import { fixtures, context } from "./readiness-fixtures.mjs";

test("live audit verifies original bytes and rejects rebinding and controlled transport", () => {
  const root = mkdtempSync(join(tmpdir(), "live-audit-"));
  try {
    const evidence = fixtures().bundle.live["live-channels"];
    const bytes = JSON.stringify(evidence);
    writeFileSync(join(root, "channels.json"), bytes);
    const manifest = { schemaVersion: "readiness-live-audit-manifest-v1", evidence: [{ id: "channels",
      kind: "live-channels", path: "channels.json", sha256: createHash("sha256").update(bytes).digest("hex") }] };
    assert.equal(auditLiveEvidence(manifest, context, root).records[0].targetAssessment.status, "Passed");
    const changed = structuredClone(context);
    changed.revisions.imageDigest = "different-image";
    const record = auditLiveEvidence(manifest, changed, root).records[0];
    assert.equal(record.historicalAssessment.status, "Passed");
    assert.equal(record.targetAssessment.status, "Missing");
    assert.deepEqual(record.changedBindingFields, ["revisions.imageDigest"]);
    assert.equal(readFileSync(join(root, "channels.json"), "utf8"), bytes);
    evidence.channels[0].transport = "Controlled";
    const controlled = JSON.stringify(evidence);
    writeFileSync(join(root, "channels.json"), controlled);
    assert.throws(() => auditLiveEvidence(manifest, context, root), /digest mismatch/);
    manifest.evidence[0].sha256 = createHash("sha256").update(controlled).digest("hex");
    assert.equal(auditLiveEvidence(manifest, context, root).records[0].targetAssessment.status, "Missing");
    manifest.evidence.push(manifest.evidence[0]);
    assert.throws(() => auditLiveEvidence(manifest, context, root), /Invalid live evidence entry/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("live audit preserves absent billing and actual historical failure", () => {
  const root = mkdtempSync(join(tmpdir(), "live-audit-"));
  try {
    const evidence = fixtures().bundle.live["live-external"];
    evidence.measurement.costUsd = null;
    const run = () => {
      const bytes = JSON.stringify(evidence);
      writeFileSync(join(root, "azure.json"), bytes);
      return auditLiveEvidence({ schemaVersion: "readiness-live-audit-manifest-v1", evidence: [{
        id: "azure", kind: "live-external", path: "azure.json",
        sha256: createHash("sha256").update(bytes).digest("hex"),
      }] }, context, root).records[0];
    };
    assert.equal(run().targetAssessment.status, "Missing");
    assert.equal(run().actualCostUsd, null);
    evidence.operation.status = "Failed";
    assert.equal(run().historicalAssessment.status, "Failed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("live audit CLI refuses to overwrite evidence or accept a fabricated target report", () => {
  const root = mkdtempSync(join(tmpdir(), "live-audit-"));
  try {
    const output = join(root, "output.json"), target = join(root, "target.json"), manifest = join(root, "manifest.json");
    writeFileSync(output, "preserved");
    let result = spawnSync(process.execPath, ["scripts/readiness-live-audit.mjs", "absent", "--current", output], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /output must be new/);
    assert.equal(readFileSync(output, "utf8"), "preserved");
    writeFileSync(target, "{}"); writeFileSync(manifest, "{}");
    result = spawnSync(process.execPath, ["scripts/readiness-live-audit.mjs", manifest, target, join(root, "new.json")], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /actual platform readiness report/);

    const evidence = fixtures().bundle.live["live-external"];
    evidence.measurement.costUsd = null;
    const bytes = JSON.stringify(evidence);
    writeFileSync(join(root, "azure.json"), bytes);
    writeFileSync(target, JSON.stringify({ schemaVersion: "platform-readiness-report-v1", ...context }));
    writeFileSync(manifest, JSON.stringify({ schemaVersion: "readiness-live-audit-manifest-v1", evidence: [{
      id: "azure", kind: "live-external", path: "azure.json",
      sha256: createHash("sha256").update(bytes).digest("hex"),
    }] }));
    const cli = join(process.cwd(), "scripts/readiness-live-audit.mjs");
    result = spawnSync(process.execPath, [cli, manifest, target, join(root, "billing-gap.json")], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 2);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.bindingCompatible, 1, "missing billing does not imply a changed target");
    assert.equal(summary.passed, 0, "a matching binding cannot supply missing actual billing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
