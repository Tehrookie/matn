import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
// Print presence only. Never interpolate credentials into argv, reports, or diagnostics.
const names = ["AZURE_DI_ENDPOINT", "AZURE_DI_REGION", "AZURE_DI_COST_PER_PAGE_USD", "AZURE_DI_COST_MODEL_REVISION",
  "AZURE_DI_KEY_ENVELOPE", "AZURE_DI_OWNER_KEY", "PLATFORM_RECOVERY_KEY", "TELEGRAM_BOT_TOKEN", "TELEGRAM_OWNER_USER_ID",
  "HERMES_CLIENT_CREDENTIAL", "HERMES_CLIENT_INSTANCE_ID"];
const configured = new Map();
if (existsSync(".env")) for (const line of readFileSync(".env", "utf8").split("\n")) {
  const match = /^([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line.trim());
  if (match && names.includes(match[1])) configured.set(match[1], Boolean(match[2].trim().replace(/^['"]|['"]$/g, "")));
}
const status = { schemaVersion: "readiness-live-preflight-v1", checkedAt: new Date().toISOString(),
  configuration: Object.fromEntries(names.map(name => [name, process.env[name]?.trim() ? "Present" : configured.get(name) ? "PresentInLocalEnv" : "Missing"])),
  hermesExecutable: spawnSync("sh", ["-c", "command -v hermes >/dev/null 2>&1"]).status === 0 ? "Present" : "Missing",
  authorization: "Pending explicit target/environment and Disclosure approvals; presence is not authorization",
  externalCallsMade: 0 };
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(status, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log(JSON.stringify(status, null, 2));
