import { accessSync, constants, mkdirSync, chmodSync, copyFileSync, existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const projectDirectory = fileURLToPath(new URL("../", import.meta.url));
const hermesHome = process.env.HERMES_HOME || join(homedir(), ".hermes");
const downloads = join(hermesHome, "downloads", "personal-platform");

function executable(name) {
  for (const directory of (process.env.PATH || "").split(delimiter)) {
    const candidate = join(directory, name);
    try { accessSync(candidate, constants.X_OK); return realpathSync(candidate); } catch { /* next PATH entry */ }
  }
  throw new Error(`${name} is required on PATH.`);
}

try {
  const docker = executable("docker");
  const hermes = executable("hermes");
  const composeConfig = spawnSync(docker, ["compose", "config", "--format", "json"], { cwd: projectDirectory, encoding: "utf8" });
  if (composeConfig.status !== 0) throw new Error("Docker Compose configuration could not be loaded.");
  // Parse locally without logging the Compose environment or client credentials.
  const projectName = JSON.parse(composeConfig.stdout).name;
  if (typeof projectName !== "string" || !projectName) throw new Error("Compose project name is missing.");
  const args = ["compose", "--project-directory", projectDirectory, "--project-name", projectName,
    "-f", join(projectDirectory, "compose.yaml"), "run", "--rm", "--no-deps", "-T",
    "--user", `${process.getuid()}:${process.getgid()}`,
    "--volume", `${downloads}:/var/lib/hermes-downloads`,
    "--env", "HERMES_MCP_DOWNLOAD_ROOT=/var/lib/hermes-downloads",
    "--env", `HERMES_MCP_PUBLIC_DOWNLOAD_ROOT=${downloads}`,
    "hermes", "node", "dist/src/hermes/mcp-main.js"];
  if (process.argv.includes("--dry-run")) {
    console.log(JSON.stringify({ mcp_servers: { personal_platform: { command: docker, args } } }, null, 2));
  } else {
    mkdirSync(downloads, { recursive: true, mode: 0o700 });
    chmodSync(downloads, 0o700);
    const config = join(hermesHome, "config.yaml");
    if (existsSync(config)) {
      const backup = `${config}.before-platform-mcp-${Date.now()}`;
      copyFileSync(config, backup, constants.COPYFILE_EXCL);
      chmodSync(backup, 0o600);
    }
    // The Owner requested installation: answer only overwrite/enable prompts.
    // Hermes owns config merging, tool discovery and preservation of other servers.
    const installed = spawnSync(hermes, ["mcp", "add", "personal_platform", "--command", docker, "--args", ...args], {
      cwd: projectDirectory, input: "y\ny\n", stdio: ["pipe", "pipe", "inherit"], encoding: "utf8",
      env: { ...process.env, HERMES_HOME: hermesHome },
    });
    process.stdout.write(installed.stdout ?? "");
    if (installed.status !== 0 || !installed.stdout?.includes("Saved 'personal_platform'")) throw new Error("Hermes MCP registration was not confirmed; inspect the CLI output.");
    console.log("Start a new Hermes session, or use /reload-mcp, to load personal_platform.");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Hermes MCP installation failed.");
  process.exitCode = 1;
}
