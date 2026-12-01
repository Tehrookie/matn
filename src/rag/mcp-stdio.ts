import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRagMcpServer } from "./mcp.js";
import { RagError, type RagService } from "./service.js";

const token = process.env.MATN_RAG_CLIENT_TOKEN?.trim();
const url = new URL(process.env.MATN_RAG_WEB_URL ?? "http://127.0.0.1:8080");
if (!token || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
  process.stderr.write("The Matn MCP bridge requires a Web URL and a read token.\n");
  process.exit(1);
}

async function read<T>(path: string, options: RequestInit = {}, signal?: AbortSignal): Promise<T> {
  const response = await fetch(new URL(path, url), {
    ...options,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new RagError(response.status, response.status === 401 ? "rag_token_invalid" : "matn_search_unavailable");
  }
  return await response.json() as T;
}

const server = createRagMcpServer({
  search: (query, signal) => read<Awaited<ReturnType<RagService["externalSearch"]>>>("/api/rag/search",
    { method: "POST", body: JSON.stringify({ query }) }, signal),
  fetch: id => read<Awaited<ReturnType<RagService["externalFetch"]>>>(`/api/rag/source?id=${encodeURIComponent(id)}`),
});
await server.connect(new StdioServerTransport());
