import assert from "node:assert/strict";
import test from "node:test";
import { validateArtifactDisplay } from "../src/artifacts/service.js";

test("Artifact Display preserves plain text and enforces exact typed bounds before PostgreSQL", () => {
  const valid = { displayName: "فاتورة الكهرباء", tags: ["البيت"], notes: "<script>alert(1)</script>\nنص", classifications: [] };
  assert.deepEqual(validateArtifactDisplay(valid), valid);
  assert.notEqual(validateArtifactDisplay(valid).tags, valid.tags);
  const limits = { displayName: "x".repeat(200), tags: Array.from({ length: 32 }, (_,i) => String(i).padStart(64,"x")),
    notes: "x".repeat(8000), classifications: [] };
  assert.deepEqual(validateArtifactDisplay(limits), limits);
  for (const invalid of [null, [], {}, { ...valid, extra: "x" }, { ...valid, notes: "\ud800" },
    { ...valid, displayName: "x".repeat(201) }, { ...valid, notes: "x".repeat(8001) },
    { ...valid, tags: ["x".repeat(65)] }, { ...valid, tags: [" "] }, { ...valid, tags: [null] },
    { ...valid, tags: ["x","x"] }, { ...valid, notes: "\u0000" }, { ...valid, classifications: Array(33).fill("a") }]) {
    assert.throws(() => validateArtifactDisplay(invalid), { code: "invalid_artifact_display" });
  }
});
