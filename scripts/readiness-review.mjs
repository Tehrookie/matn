import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { buildReadinessReport, renderReadinessMarkdown } from "../src/readiness/report.mjs";
import { fingerprint } from "../src/readiness/quality.mjs";
import { captureReadinessRevisions } from "./readiness-report.mjs";

// Re-evaluation writes a separate immutable artifact; it never rewrites a historical run.
const [sourcePath, bundlePath, outputPath] = process.argv.slice(2);
if (!sourcePath || !bundlePath || !outputPath) throw new Error("Usage: node scripts/readiness-review.mjs SOURCE_REPORT OWNER_REVIEW_BUNDLE NEW_OUTPUT_JSON");
if (resolve(sourcePath) === resolve(outputPath) || existsSync(outputPath)) throw new Error("Review output must be new; historical reports are immutable");
const source = JSON.parse(readFileSync(sourcePath, "utf8"));
const bundle = JSON.parse(readFileSync(bundlePath, "utf8"));
const current = captureReadinessRevisions();
for (const key of ["sourceSha256", "contractsSha256", "dockerfileSha256", "composeSha256", "acceptanceComposeSha256", "ampereComposeSha256", "lockfileSha256", "acceptanceSuiteSha256", "readinessContractRevision"]) {
  if (current[key] !== source.revisions?.[key]) throw new Error(`Current review implementation differs from measured revision: ${key}`);
}
const events = readFileSync(resolve(dirname(sourcePath), "events.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
if (fingerprint(source.journeys) !== fingerprint(events.filter(event => event.type === "journey"))
  || fingerprint(source.evidence) !== fingerprint(events.filter(event => event.type === "evidence"))) throw new Error("Source event stream differs from archived report");
const report = buildReadinessReport({ ...source, events, reviewBundle: bundle });
report.review = { sourceReportFingerprint: fingerprint(source), bundleFingerprint: fingerprint(bundle), evaluatedAt: new Date().toISOString() };
mkdirSync(dirname(resolve(outputPath)), { recursive: true, mode: 0o700 });
writeFileSync(outputPath, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
writeFileSync(outputPath.replace(/\.json$/, "") + ".md", renderReadinessMarkdown(report), { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ verdict: report.verdict, coverage: report.coverage }));
