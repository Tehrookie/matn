// Run from the root of a fresh installation.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const template = readFileSync(".env.example", "utf8");
const settings = new Set([
  "POSTGRES_PASSWORD", "WEB_CLIENT_CREDENTIAL", "PLATFORM_TOKEN_SECRET",
  "TELEGRAM_CLIENT_CREDENTIAL", "HERMES_CLIENT_CREDENTIAL",
]);
const configuration = template.replace(/^(\w+)=.*$/gm, (line, name) => {
  if (!settings.delete(name)) return line;
  return name + "=" + randomBytes(32).toString("hex");
});
if (settings.size) throw new Error("Incomplete installation template");
try {
  writeFileSync(".env", configuration, { flag: "wx", mode: 0o600 });
  console.log("Created private .env for this installation.");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.error("Existing .env preserved. Review its credentials before startup.");
  process.exitCode = 1;
}
