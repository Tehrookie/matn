import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, symlink, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { directoryBytes } from "../src/shared/process-measurement.js";
import { measureApiSearch, measureModel } from "../src/retrieval/process-measurement.js";

test("API resource evidence separates real child peaks and never adds their RSS maxima", async () => {
  const measured = await measureApiSearch(async () => {
    for (const role of ["first", "second"]) await measureModel(role, scratch => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", `
        require('node:fs').writeFileSync(require('node:path').join(process.env.TMPDIR, 'scratch'), Buffer.alloc(4096));
        const memory = Buffer.alloc(8 * 1024 * 1024, 1);
        const until = Date.now() + 100; while (Date.now() < until) Math.sqrt(Math.random());
        const used = process.resourceUsage();
        console.log(JSON.stringify({ result: memory.length, usage: { cpuMilliseconds: (used.userCPUTime + used.systemCPUTime) / 1000, peakRssBytes: used.maxRSS * 1024 } }));
      `], { env: { ...process.env, TMPDIR: scratch } });
      let output = ""; child.stdout.on("data", chunk => { output += chunk; });
      child.once("error", reject); child.once("close", code => code === 0 ? resolve(JSON.parse(output)) : reject(new Error("child failed")));
    }));
    return "done";
  });
  assert.equal(measured.result, "done");
  const { processes } = measured.resourceMeasurement;
  assert.equal(processes.length, 3);
  assert(processes.every(item => item.cpuMilliseconds > 0 && item.peakRssBytes > 0));
  assert.equal(measured.resourceMeasurement.peakMemoryBytes, Math.max(...processes.map(item => item.peakRssBytes)));
  assert.equal(processes[1]!.temporaryStorageBytes, 4096);
  assert.equal(processes[2]!.temporaryStorageBytes, 4096);
});
test("scratch measurement includes nested files without following a symlink out of scope", async () => {
  const root = await mkdtemp(join(tmpdir(), "measurement-test-"));
  try {
    await mkdir(join(root, "nested")); await writeFile(join(root, "nested", "file"), Buffer.alloc(23));
    await symlink("/proc", join(root, "outside"));
    assert.equal(await directoryBytes(root), 23);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("scratch observation tolerates disappeared files but preserves other filesystem failures", async () => {
  assert.equal(await directoryBytes("/nonexistent-measurement-directory"), 0);
  await assert.rejects(directoryBytes("bad\0path"), { code: "ERR_INVALID_ARG_VALUE" });
});

test("Worker RSS retains an actual model descendant after that process exits", async () => {
  const { startResourceMeasurement } = await import("../src/execution/worker-resources.js");
  const startedAt = new Date();
  const measurement = await startResourceMeasurement(startedAt);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", "const bytes = Buffer.alloc(16 * 1024 * 1024, 1); setTimeout(() => { process.exit(bytes[0] === 1 ? 0 : 1); }, 200);"]);
      child.once("error", reject); child.once("close", code => code === 0 ? resolve() : reject(new Error("child failed")));
    });
    const observed = await measurement.finish({ completedAt: new Date(), sandboxUsagePath: "/nonexistent-measurement-sidecar", temporaryStorageBytes: 0 });
    assert(observed.measurement!.sampledChildPeakRssBytes > 16 * 1024 * 1024);
    assert.equal(observed.measurement!.childRssReadable, true);
    assert.equal(observed.peakMemoryBytes, Math.max(observed.measurement!.workerPeakRssBytes,
      observed.measurement!.sampledChildPeakRssBytes, observed.measurement!.sandboxPeakRssBytes));
  } finally { measurement.stop(); }
});
