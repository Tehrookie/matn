import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

export async function verifyRagIntegration(input: {
  baseUrl: string;
  sessionCookie: string;
  collectionId: string;
  transcriptArtifactId: string;
  transcript: string;
}) {
  const { baseUrl, sessionCookie, collectionId, transcriptArtifactId, transcript } = input;
  const requests: Array<{ path: string | undefined; body: any }> = [];
  const fixture = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push({ path: request.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: "الإجابة من المصدر [1]." } }] }));
  });
  fixture.listen(8098, "0.0.0.0");
  await once(fixture, "listening");
  const command = (path: string, method: string, data?: Record<string, unknown>, token?: string) =>
    fetch(`${baseUrl}/api/rag/${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token === undefined ? { cookie: sessionCookie } : { authorization: `Bearer ${token}` }),
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
  const connection = `connection?collectionId=${collectionId}`;
  try {
    const providerCatalog = await command("providers", "GET");
    assert.equal(providerCatalog.status, 200);
    const providers = (await providerCatalog.json()).providers;
    for (const provider of ["ollama", "lm-studio"]) {
      assert(providers.some((entry: { id: string; cloud: boolean }) => entry.id === provider && !entry.cloud));
      const before = requests.length;
      const model = `test-${provider}`;
      const prepared = await command("prepare", "POST", { collectionId, provider, model, question: transcript });
      assert.equal(prepared.status, 200);
      const preview = await prepared.json();
      assert.equal(preview.sources[0].documentRevisionId, transcriptArtifactId);
      assert.equal(requests.length, before, "Preparing the question must not contact the model");
      assert.equal((await command("answer", "POST", { previewId: preview.previewId })).status, 400);
      assert.equal(requests.length, before);
      const payload = { previewId: preview.previewId, confirmed: true };
      const answered = await command("answer", "POST", payload);
      assert.equal(answered.status, 200);
      assert.equal((await answered.json()).answer, "الإجابة من المصدر [1].");
      assert.equal(requests.length, before + 1);
      assert.equal(requests[before]!.path, "/v1/chat/completions");
      assert.equal(requests[before]!.body.model, model);
      assert.equal(JSON.parse(requests[before]!.body.messages[1].content).sources[0].text, transcript);
      assert.equal((await command("answer", "POST", payload)).status, 409);
      assert.equal(requests.length, before + 1);
    }

    assert.equal((await command("search", "POST", { query: transcript })).status, 401);
    const issued = await command(connection, "POST");
    assert.equal(issued.status, 201);
    const { token } = await issued.json();
    assert.equal((await command("prepare", "POST", { collectionId, question: transcript }, token)).status, 401);
    assert.equal((await command("search", "POST", { query: transcript, collectionId }, token)).status, 400);
    const search = await command("search", "POST", { query: transcript }, token);
    assert.equal(search.status, 200);
    const [hit] = (await search.json()).results;
    assert.equal(hit.documentRevisionId, transcriptArtifactId);
    assert.equal(hit.text, transcript);
    const source = await command("source?id=" + encodeURIComponent(hit.id), "GET", undefined, token);
    assert.equal(source.status, 200);
    assert.equal((await source.json()).text, transcript);

    const client = new Client({ name: "matn-acceptance", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(baseUrl + "/api/rag/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    await client.connect(transport as Transport);
    try {
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["search", "fetch"]);
      const indexed = await client.callTool({ name: "search", arguments: { query: transcript } });
      assert(!indexed.isError);
      const found = indexed.structuredContent as { results: Array<{ id: string }> };
      assert.equal(found.results[0]?.id, hit.id);
      const passage = await client.callTool({ name: "fetch", arguments: { id: hit.id } });
      assert(!passage.isError);
      assert.equal((passage.structuredContent as { text: string }).text, transcript);
    } finally {
      await client.close();
    }
    assert.equal((await command(connection, "DELETE")).status, 200);
    assert.equal((await command("search", "POST", { query: transcript }, token)).status, 401);
  } finally {
    await new Promise<void>((resolve, reject) => fixture.close(error => error ? reject(error) : resolve()));
  }
}
