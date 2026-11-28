import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createApiServer } from "../src/api/server.js";
import type { PlatformInterface } from "../src/control-plane/platform-interface.js";
import { transcriptionOverride, cloudTranscribeModels } from "../src/execution/cloud-transcribe-models.js";
import { AccessDeniedError } from "../src/security/access.js";
test("HTTP cloud catalog authenticates and cloud selection errors are 400; omitted choice preserves legacy local input", async (t) => {
  let seen: Parameters<PlatformInterface["startOperationRun"]>[0] | undefined;
  const server = createApiServer({ queryHealth: async () => ({ status: "ready", services: { api: "available", database: "available", cache: "available" }, databaseMigration: "test" }),
    platform: { async getClientCapabilities(input: any) { if (input.sessionToken !== "owner")
        throw new AccessDeniedError("invalid_owner_session"); return { capabilities: [] }; },
      async startOperationRun(input: any) { seen = input; transcriptionOverride(input); return { status: "AwaitingApproval" }; } } as unknown as PlatformInterface });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as {
    port: number;
  }).port}`;
  assert.equal((await fetch(base + "/transcription-models")).status, 401);
  assert.notEqual((await fetch(base + "/transcription-models", { headers: { authorization: "Bearer invalid" } })).status, 200);
  const catalog = await (await fetch(base + "/transcription-models", { headers: { authorization: "Bearer owner" } })).json();
  assert.equal(catalog.models.length, 6);
  assert.equal(catalog.defaultModelId, "microsoft/mai-transcribe-2");
  assert(!JSON.stringify(catalog).includes("providerRevisionId"));
  const post = (transcription?: unknown, extra = {}) => fetch(base + "/operation-runs", { method: "POST", headers: { authorization: "Bearer owner", "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ capability: "Transcribe", artifactId: randomUUID(), ...(transcription === undefined ? {} : { transcription }), ...extra }) });
  assert.equal((await post()).status, 202);
  assert.equal(seen?.transcription, undefined);
  assert.equal((await post({ mode: "cloud" })).status, 202);
  for (const model of cloudTranscribeModels)
    assert.equal((await post({ mode: "cloud", modelId: model.id })).status, 202);
  for (const choice of [null, [], {}, "cloud", { mode: "invalid" }, { mode: "cloud", modelId: 42 }, { mode: "cloud", endpoint: "http://evil" }, { mode: "cloud", modelId: "typo" }, { mode: "local", modelId: "x" }])
    assert.equal((await post(choice)).status, 400, JSON.stringify(choice));
  assert.equal((await post({ mode: "cloud" }, { profileRevisionId: randomUUID() })).status, 400);
});
