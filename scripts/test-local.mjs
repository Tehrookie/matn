import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { normalize } from "node:path";
import { fileURLToPath } from "node:url";

const files = process.argv.slice(2).map(file => normalize(file).replaceAll("\\", "/"));
if (files.some(file => !/^tests\/[\w-]+\.test\.(ts|mjs)$/.test(file) || !existsSync(file))) {
  console.error("Usage: npm test -- tests/<name>.test.ts [tests/<name>.test.mjs ...]");
  process.exit(1);
}

function runNode(args) {
  const result = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// tsc checks changed content incrementally, but leaves output for removed sources.
// Start clean after a layout change, an interrupted build, or a normal release build.
const stamp = "dist/.local-test-layout";
function layout() {
  const hash = createHash("sha256");
  for (const file of ["tsconfig.json", "package.json", "package-lock.json", "scripts/copy-assets.mjs"]) {
    hash.update(readFileSync(file));
  }
  for (const dir of ["src", "tests", "scripts", "dist"]) {
    const paths = readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter(path => path !== ".local-test-layout" && !path.split(/[/\\]/).includes("__pycache__"));
    hash.update(JSON.stringify(paths.sort()));
  }
  return hash.digest("hex");
}

if (!existsSync(stamp) || readFileSync(stamp, "utf8") !== layout()) {
  await import("./clean-build.mjs");
} else {
  rmSync(stamp);
}
runNode([fileURLToPath(import.meta.resolve("typescript/bin/tsc")), "-p", "tsconfig.json",
  "--incremental", "--tsBuildInfoFile", "dist/.local-tests.tsbuildinfo"]);
await import("./copy-assets.mjs");
writeFileSync(stamp, layout());

const selected = files.length ? files.map(file => file.endsWith(".ts") ? "dist/" + file.slice(0, -3) + ".js" : file)
  : ["dist/tests/*.test.js", "tests/readiness-*.test.mjs", "tests/experiment-review-preview.test.mjs"];
runNode(["--test", ...selected]);
