import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReadinessReport } from "../src/readiness/report.mjs";
import { saveReadinessReport } from "../scripts/readiness-report.mjs";

const marker = "synthetic-secret-do-not-persist";

test("The real Node reporter excludes raw diagnostics and records skips and TODOs as missing", async t => {
  const directory = await mkdtemp(join(tmpdir(), "readiness-reporter-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = join(directory, "fixture.test.mjs");
  const output = join(directory, "events.jsonl");
  await writeFile(fixture, `import test from 'node:test';
    test('passed journey', t => {
      t.diagnostic('${marker}');
      t.diagnostic('readiness-evidence:' + JSON.stringify({ id: 'metrics-proof', gateId: 'asr-quality', status: 'Missing',
        journey: t.name, details: { metrics: { cer: 0.25 } }, rawEvidence: '${marker}' }));
    });
    test('skipped journey', { skip: true }, () => {});
    test('todo journey', { todo: true }, () => { throw new Error('${marker}'); });`);
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=./dist/scripts/readiness-reporter.mjs",
    `--test-reporter-destination=${output}`, fixture], { encoding: "utf8", env: environment });
  assert.equal(result.status, 0, result.stderr);
  const raw = await readFile(output, "utf8");
  assert.equal(raw.includes(marker), false);
  const events = raw.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(events.find(event => event.name === "passed journey").status, "Passed");
  assert.equal(events.find(event => event.name === "skipped journey").status, "Missing");
  assert.equal(events.find(event => event.name === "todo journey").status, "Missing");
  assert.equal(events.filter(event => event.type === "completion").length, 1);
  assert.equal(events.find(event => event.id === "metrics-proof").details.metrics.cer, 0.25);
  assert.equal(events.find(event => event.gateId === "security-corpus").status, "Missing");
  assert.equal(buildReadinessReport({ events, stages: [] }).verdict, "InsufficientCoverage");
});

test("A failed Docker preflight still leaves a durable report with explicit infrastructure failure", async t => {
  const directory = await mkdtemp(join(tmpdir(), "readiness-preflight-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "events.jsonl"), "");
  saveReadinessReport({ directory, runId: "failed-preflight", startedAt: "2026-10-03T00:00:00Z",
    stages: [{ name: "docker-preflight", status: "Failed", exitCode: 1 }] });
  const report = JSON.parse(await readFile(join(directory, "readiness.json"), "utf8"));
  assert.equal(report.verdict, "NotReady");
  assert.equal(report.coverage.failed.length, 0);
  assert(report.coverage.missing.includes("platform"));
  assert.match(await readFile(join(directory, "readiness.md"), "utf8"), /الحكم النهائي: \*\*غير جاهز\*\*/);
});

test("A corrupt evidence stream cannot be reported as a successful acceptance run", async t => {
  const directory = await mkdtemp(join(tmpdir(), "readiness-corrupt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "events.jsonl"), "{truncated");
  const report = saveReadinessReport({ directory, runId: "broken-stream", startedAt: "2026-10-03T00:00:00Z",
    stages: [{ name: "docker-acceptance", status: "Passed", exitCode: 0 }] });
  assert.equal(report.verdict, "NotReady");
  assert(report.stages.some(stage => stage.name === "evidence-stream" && stage.status === "Failed"));
});

test("Reports retain revision pins captured before execution instead of re-reading a changed workspace", async t => {
  const directory = await mkdtemp(join(tmpdir(), "readiness-revisions-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "events.jsonl"), "");
  const report = saveReadinessReport({ directory, runId: "pinned-source", startedAt: "2026-10-03T00:00:00Z", stages: [],
    revisions: { sourceSha256: "frozen-source-fingerprint" } });
  assert.equal(report.revisions.sourceSha256, "frozen-source-fingerprint");
});
