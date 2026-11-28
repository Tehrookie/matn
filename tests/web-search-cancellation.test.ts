import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createWebServer } from "../src/web/server.js";

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: Server) {
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
}

test("Web forwards search-client disconnection to upstream after the POST body is complete", async () => {
  let upstreamClosed = false;
  let notifyStarted!: () => void;
  const started = new Promise<void>(resolve => { notifyStarted = resolve; });
  const api = createServer(async (req, res) => {
    for await (const _ of req) { /* consume the entire request body */ }
    res.once("close", () => { if (!res.writableEnded) upstreamClosed = true; });
    notifyStarted(); // Do not send headers: the model would still be running here.
  });
  const web = createWebServer({ apiUrl: await listen(api), clientCredential: "public-test-fixture" });
  const address = await listen(web);
  const client = request(`${address}/api/collections/public-fixture/search`, { method: "POST",
    headers: { "content-type": "application/json", cookie: "platform_session=public-fixture" } });
  client.on("error", () => {});
  try {
    client.end(JSON.stringify({ query: "public synthetic query" }));
    await Promise.race([started, delay(1000).then(() => { throw Error("Upstream request did not start"); })]);
    await delay(30);
    assert.equal(upstreamClosed, false, "finishing the POST body must not cancel search");
    client.destroy();
    for (let i = 0; i < 30 && !upstreamClosed; i++) await delay(10);
    assert.equal(upstreamClosed, true, "closing the browser transport must close the API search transport");
  } finally { client.destroy(); await close(web); await close(api); }
});

test("Web keeps successful search responses and normal API requests intact", async () => {
  const api = createServer((req, res) => { req.resume(); res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ path: req.url, ok: true })); });
  const web = createWebServer({ apiUrl: await listen(api), clientCredential: "public-test-fixture" });
  const address = await listen(web);
  try {
    for (const path of ["/api/collections/public-fixture/search", "/api/platform/status"]) {
      const response = await fetch(address+path, { method: "POST", body: "{}", signal: AbortSignal.timeout(1000) });
      assert.equal(response.status, 200); assert.equal((await response.json()).ok, true);
    }
  } finally { await close(web); await close(api); }
});
