import { loadHermesConfig } from "./config.js";
import { HttpHermesPlatformClient } from "./platform-client.js";
import { HermesAdapter } from "./adapter.js";
import { StdioHermesTransport } from "./transport.js";

// Stdin is a trusted local boundary: only the Owner-controlled runtime can supply
// tasks. It is never exposed as an unauthenticated remote listener.
const config = loadHermesConfig(process.env);
const transport = new StdioHermesTransport(process.stdin, process.stdout);
const adapter = new HermesAdapter({
  config, transport,
  platform: new HttpHermesPlatformClient({
    apiUrl: config.apiInternalUrl,
    clientCredential: config.clientCredential,
    requestTimeoutMs: config.requestTimeoutMs,
  }),
  logger: { warn: () => process.stderr.write("[hermes] Owner review request failed.\n") },
});

let stopping = false;
const shutdown = () => {
  stopping = true;
  process.stdin.destroy();
  void adapter.stop();
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
try {
  while (!stopping && !transport.closed) {
    const task = await transport.pollNextTask();
    if (task) await adapter.processTask(task);
  }
} catch {
  if (!stopping) {
    process.stderr.write("[hermes] Invalid task input or unavailable transport.\n");
    process.exitCode = 1;
  }
} finally {
  await adapter.stop();
}
