import { spawn } from "node:child_process";
import { createSecurityTapConsumer } from "../dist/src/experiments/security-proof-tap.js";

import {
  SECURITY_CASE_PROOFS,
  evaluateSecurityProofRun,
  validateSecurityProofBindings,
} from "../dist/src/experiments/security-corpus-proofs.js";

function laneBindings(lane) {
  return Object.values(SECURITY_CASE_PROOFS).flat().filter((binding) => binding.lane === lane);
}
async function runLane(command, args, bindings, environment = {}) {
  const outcomes = new Map();
  const child = spawn(command, args, {
    cwd: process.cwd(),
    env: { ...process.env, ...environment },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tap = createSecurityTapConsumer(outcomes);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => tap.consume(chunk));
  child.stderr.resume();
  const code = await new Promise((resolve) => {
    child.once("error", () => resolve(1));
    child.once("close", (status) => resolve(status ?? 1));
  });
  tap.finish();

  const recordedAt = new Date().toISOString();
  return bindings.filter((binding) => code !== 0 || outcomes.has(binding.testName)).map((binding) => ({
    proofId: binding.proofId,
    status: outcomes.get(binding.testName) === "Passed" && code === 0 ? "Passed" : "Failed",
    recordedAt,
  }));
}
validateSecurityProofBindings();
const contractBindings = laneBindings("Contract");
const dockerBindings = laneBindings("DockerAcceptance");
const contractFiles = [...new Set(contractBindings.map((binding) =>
  `dist/${binding.testFile.replace(/\.ts$/, ".js")}`))];
const observations = await runLane(process.execPath, [
  "--test",
  "--test-reporter=tap",
  "--test-concurrency=1",
  ...contractFiles,
], contractBindings);

if (!process.argv.includes("--contract-only")) {
  const pattern = "^(?:" + [...new Set(dockerBindings.map((binding) => binding.testName))]
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")$";
  observations.push(...await runLane("npm", ["run", "test:acceptance:docker"], dockerBindings, {
    SECURITY_ACCEPTANCE_TEST_PATTERN: pattern,
  }));
}

const report = evaluateSecurityProofRun(observations);
process.stdout.write(JSON.stringify(report, null, 2) + "\n");
process.exitCode = report.verdict === "Valid" ? 0 : 1;
