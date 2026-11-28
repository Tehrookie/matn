import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadHermesConfig } from "./config.js";
import { HermesAdapter } from "./adapter.js";
import { HttpHermesPlatformClient } from "./platform-client.js";
import { createHermesMcpServer } from "./mcp.js";

const config = loadHermesConfig(process.env);
const adapter = new HermesAdapter({ config, platform: new HttpHermesPlatformClient({
  apiUrl: config.apiInternalUrl, clientCredential: config.clientCredential, requestTimeoutMs: config.requestTimeoutMs,
}), logger: { warn: () => process.stderr.write("[hermes-mcp] Owner review request failed.\n") } });
const server = createHermesMcpServer({ adapter,
  downloadRoot: process.env.HERMES_MCP_DOWNLOAD_ROOT ?? join(homedir(), ".hermes", "downloads", "personal-platform"),
  ...(process.env.HERMES_MCP_PUBLIC_DOWNLOAD_ROOT ? { publicDownloadRoot: process.env.HERMES_MCP_PUBLIC_DOWNLOAD_ROOT } : {}),
});
const shutdown = async () => { await adapter.stop(); await server.close(); };
process.once("SIGTERM", () => { void shutdown(); });
process.once("SIGINT", () => { void shutdown(); });
try { await server.connect(new StdioServerTransport()); }
catch { process.stderr.write("[hermes-mcp] Unable to start the local MCP transport.\n"); process.exitCode = 1; }
