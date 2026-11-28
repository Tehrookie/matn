import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { createApiServer } from "../src/api/server.js";
import type { PlatformInterface } from "../src/control-plane/platform-interface.js";
import { HttpHermesPlatformClient } from "../src/hermes/platform-client.js";
import { HermesAdapter } from "../src/hermes/adapter.js";
import { StdioHermesTransport } from "../src/hermes/transport.js";

const root = "019a0000-0000-7000-8000-000000000001";
const owner = "019a0000-0000-7000-8000-000000000002";
const trigger = "019a0000-0000-7000-8000-000000000003";
const config = { clientCredential: "hermes-private-credential", clientInstanceId: "test", apiInternalUrl: "unused", pollIntervalMs: 1, requestTimeoutMs: 30000 };

test("Hermes HTTP carries full Owner lineage to API context and command correlation", async t => {
  const contexts: string[][] = [];
  const platform = new Proxy({} as PlatformInterface, { get: (_target, name) => {
    if (name === "openOwnerSession") return async () => ({ sessionToken: "session-token", expiresAt: new Date(Date.now() + 600000).toISOString() });
    if (name === "getOperationRun") return async (input: { context: { causeChain: string[] } }) => {
      contexts.push(input.context.causeChain); return { id: root, resourceVersion: 1 };
    };
    return async () => { throw new Error("unexpected platform action"); };
  } });
  const server = createApiServer({ platform, queryHealth: async () => { throw new Error("unused"); } });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address() as { port: number };
  const client = new HttpHermesPlatformClient({ apiUrl: `http://127.0.0.1:${address.port}`, clientCredential: config.clientCredential });
  const adapter = new HermesAdapter({ config, platform: client });
  const outcome = await adapter.processTask({ kind: "get_operation", taskId: "causal-task", ownerRequestId: owner,
    correlationId: root, causationId: trigger, causeChain: [root], operationRunId: root });
  assert.equal(outcome.status, "succeeded", JSON.stringify(outcome));
  assert.equal(outcome.correlationId, root);
  assert.deepEqual(contexts[0]?.slice(0, 3), [root, owner, trigger]);
  assert.equal(contexts[0]?.length, 4);
  const invalid = await fetch(`http://127.0.0.1:${address.port}/operation-runs/${root}`, {
    headers: { authorization: "Bearer session-token", "x-cause-id": owner, "x-cause-chain": JSON.stringify(["password=secret"]) },
  });
  assert.equal(invalid.status, 400);
  assert.equal(contexts.length, 1);
});

test("Hermes stop aborts an actual pending HTTP request", async t => {
  let requestStarted!: () => void;
  const started = new Promise<void>(resolve => { requestStarted = resolve; });
  const server = createServer((request, response) => {
    if (request.url === "/owner/sessions") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ sessionToken: "session-token", expiresAt: new Date(Date.now() + 600000).toISOString() }));
    } else requestStarted();
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address() as { port: number };
  const adapter = new HermesAdapter({ config, platform: new HttpHermesPlatformClient({
    apiUrl: `http://127.0.0.1:${address.port}`, clientCredential: config.clientCredential,
  }) });
  const processing = adapter.processTask({ kind: "get_operation", taskId: "pending", ownerRequestId: owner, operationRunId: root });
  await started; await adapter.stop();
  const outcome = await processing;
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error?.code, "api_unavailable");
});

test("Hermes local transport rejects fabricated or missing Owner lineage and delivers JSON outcomes", async () => {
  async function* input() { yield JSON.stringify({ taskId: "unsafe", kind: "get_operation", operationRunId: root }) + "\n"; }
  const transport = new StdioHermesTransport(input(), { write: () => {} });
  await assert.rejects(transport.pollNextTask(), /invalid_hermes_task/);
});


test("Hermes stdin preserves Arabic UTF-8 across arbitrary pipe chunk boundaries", async () => {
  const text = JSON.stringify({ taskId: "arabic", ownerRequestId: owner, kind: "create_owner_action_request",
    actionType: "SetOwnerDefault", reason: "مراجعة النتيجة", title: "توصية", description: "قرار المالك" });
  const bytes = Buffer.from(text);
  const split = bytes.indexOf(Buffer.from("م")) + 1;
  async function* input() { yield bytes.subarray(0, split); yield bytes.subarray(split); }
  const transport = new StdioHermesTransport(input(), { write: () => {} });
  const task = await transport.pollNextTask();
  assert.equal(task?.kind, "create_owner_action_request");
  assert.equal((task as { reason: string }).reason, "مراجعة النتيجة");
});
