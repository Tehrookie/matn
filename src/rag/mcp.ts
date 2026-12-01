import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { questionText, RagError, type RagService } from "./service.js";

export function createRagMcpServer(source: {
  search(query: string, signal?: AbortSignal): ReturnType<RagService["externalSearch"]>;
  fetch(id: string): ReturnType<RagService["externalFetch"]>;
}) {
  const server = new Server({ name: "matn-search", version: "1.0.0" }, { capabilities: { tools: {} } });
  const readonlyTool = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
    { name: "search", description: "Search the permitted Matn collection for matching passages.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
      annotations: readonlyTool },
    { name: "fetch", description: "Read an exact matching passage returned by Matn search.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
      annotations: readonlyTool },
  ] }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    try {
      let value;
      if (params.name === "search") {
        const { results } = await source.search(questionText(params.arguments?.query), signal);
        value = { results: results.map(({ id, title, url }) => ({ id, title, url })) };
      } else if (params.name === "fetch" && typeof params.arguments?.id === "string") {
        const { id, title, url, text, documentRevisionId, pageIndex, pageLabel } = await source.fetch(params.arguments.id);
        value = { id, title, url, text, metadata: { documentRevisionId, pageIndex, pageLabel } };
      } else {
        throw new RagError(400, "invalid_tool_request");
      }
      return { structuredContent: value, content: [{ type: "text", text: JSON.stringify(value) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof RagError ? error.code : "matn_search_unavailable" }] };
    }
  });
  return server;
}
