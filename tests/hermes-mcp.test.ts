import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHermesMcpServer } from "../src/hermes/mcp.js";
import type { HermesMcpOptions } from "../src/hermes/mcp.js";
import type { HermesTaskOutcome } from "../src/hermes/types.js";

const root = "019a0000-0000-7000-8000-000000000001";
const artifactId = "019a0000-0000-7000-8000-000000000002";

async function connect(t: test.TestContext, options: HermesMcpOptions): Promise<Client> {
  const server = createHermesMcpServer(options);
  const client = new Client({ name: "hermes-tool-contract", version: "1" });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

test("Hermes MCP discovers one scoped task tool without exposing credentials", async t => {
  const client = await connect(t, {
    adapter: { processTask: async () => { throw new Error("unused"); }, stop: async () => {} },
    downloadRoot: "/unused",
  });
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name), ["platform_task"]);
  assert.equal(JSON.stringify(tools).includes("clientCredential"), false);
});

test("Hermes MCP rejects privileged tasks, path injection and identity overrides before dispatch", async t => {
  let dispatched = false;
  const client = await connect(t, { downloadRoot: "/unused", adapter: {
    processTask: async () => { dispatched = true; throw new Error("must not dispatch"); }, stop: async () => {},
  } });
  for (const task of [
    { kind: "approve_disclosure_plan" }, { kind: "set_owner_default" },
    { kind: "get_artifact", artifactId: "../../private" },
    { kind: "get_artifact", artifactId, clientCredential: "secret" },
    { kind: "run_operation", capability: "InspectPdf", artifactId, inputPayload: "ignored-input" },
    ...["../cancel", "%2e%2e", "..", ".", "extract?query=1", "extract#fragment", "step\\other"].map(stepId => ({ kind: "rerun_step", workflowRunId: artifactId, stepId })),
  ]) {
    const result = await client.callTool({ name: "platform_task", arguments: { task, task_id: "bad-input" } });
    assert.equal(result.isError, true);
    assert.equal(JSON.stringify(result).includes("secret"), false);
  }
  assert.equal(dispatched, false);
});

test("Hermes MCP stores a verified private download and returns no binary content or grant token", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hermes-mcp-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const client = await connect(t, { downloadRoot: directory, publicDownloadRoot: "/owner/downloads", adapter: {
    stop: async () => {},
    processTask: async task => ({
      taskId: task.taskId, ownerRequestId: task.ownerRequestId, status: "succeeded",
      correlationId: task.ownerRequestId, causationId: task.ownerRequestId, causeChain: [task.ownerRequestId], completedAt: new Date().toISOString(),
      data: task.kind === "get_artifact"
        ? { contentDescriptor: { sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824", sizeBytes: 5, mediaType: "text/plain" } }
        : { contentBase64: "aGVsbG8=", byteSize: 5, mediaType: "text/plain", grantReceipt: { id: root, artifactId, maximumBytes: 5 } },
    }),
  } });
  const result = await client.callTool({ name: "platform_task", arguments: {
    task: { kind: "download_artifact", artifactId }, task_id: "download", owner_request_id: root,
  } });
  assert.equal(result.isError, false);
  const text = (result.content as { text: string }[])[0]!.text;
  assert.equal(text.includes("contentBase64"), false);
  assert.equal(text.includes("aGVsbG8="), false);
  const outcome = JSON.parse(text) as HermesTaskOutcome & { data: { localPath: string; sha256: string } };
  assert.equal(outcome.ownerRequestId, root);
  assert.equal(outcome.data.sha256, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  assert.ok(outcome.data.localPath.startsWith("/owner/downloads/"));
  const saved = await readdir(directory);
  assert.equal(saved.length, 1);
  assert.equal(await readFile(join(directory, saved[0]!), "utf8"), "hello");
  assert.equal((await stat(join(directory, saved[0]!))).mode & 0o777, 0o600);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
});

test("Hermes MCP fails a mismatched download closed without creating a file", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hermes-mcp-corrupt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const client = await connect(t, { downloadRoot: directory, adapter: {
    stop: async () => {}, processTask: async task => ({
      taskId: task.taskId, ownerRequestId: task.ownerRequestId, status: "succeeded",
      correlationId: root, causationId: root, causeChain: [root], completedAt: new Date().toISOString(),
      data: task.kind === "get_artifact"
        ? { contentDescriptor: { sha256: "a".repeat(64), sizeBytes: 5, mediaType: "text/plain" } }
        : { contentBase64: "aGVsbG8=", byteSize: 5, mediaType: "text/plain", grantReceipt: { artifactId } },
    }),
  } });
  const result = await client.callTool({ name: "platform_task", arguments: { task: { kind: "download_artifact", artifactId }, task_id: "corrupt", owner_request_id: root } });
  assert.equal(result.isError, true);
  assert.equal(JSON.stringify(result).includes("aGVsbG8="), false);
  assert.deepEqual(await readdir(directory), []);
});

test("Hermes MCP sanitizes unexpected failures and refuses a download above its configured bound", async t => {
  let calls = 0;
  const client = await connect(t, { downloadRoot: "/unused", adapter: {
    stop: async () => {}, processTask: async () => { calls++; throw new Error("ClientCredential private-value /private/path"); },
  } });
  const oversized = await client.callTool({ name: "platform_task", arguments: {
    task: { kind: "download_artifact", artifactId, maximumBytes: 17 * 1024 * 1024 }, task_id: "oversized",
  } });
  assert.equal(oversized.isError, true);
  assert.equal(calls, 0);
  const failed = await client.callTool({ name: "platform_task", arguments: { task: { kind: "get_artifact", artifactId }, task_id: "unavailable" } });
  assert.equal(failed.isError, true);
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(failed).includes("private"), false);
  const outcome = JSON.parse((failed.content as { text: string }[])[0]!.text) as HermesTaskOutcome;
  assert.equal(outcome.taskId, "unavailable");
  assert.match(outcome.ownerRequestId, /^[0-9a-f-]{36}$/i);
  assert.equal(outcome.correlationId, outcome.ownerRequestId);
});
