import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { AccessDeniedError, type AuthorizedClient, type PlatformAction } from "../security/access.js";
import { RetrievalError } from "../retrieval/types.js";
import { createRagMcpServer } from "./mcp.js";
import { questionText, RagError, uuidPattern, type RagService } from "./service.js";

export function createRagHttp(options: {
  service: RagService;
  authorizeOwner(sessionToken: string, action: PlatformAction, causeChain: string[]): Promise<AuthorizedClient>;
}) {
  const { service } = options;
  return async function handleRagRequest(input: {
    request: IncomingMessage; response: ServerResponse; url: URL; causeChain: string[];
    readJson(): Promise<unknown>;
  }) {
    const { request, response, url, causeChain } = input;
    const method = request.method;
    const abort = new AbortController();
    const close = () => { if (!response.writableEnded) abort.abort(); };
    response.once("close", close);
    response.setHeader("cache-control", "no-store");
    const reply = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(value));
    };
    const body = async () => {
      const value = await input.readJson();
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new RagError(400, "invalid_request");
      return value as Record<string, unknown>;
    };
    const owner = async (action: PlatformAction) => {
      const token = request.headers.authorization?.startsWith("Bearer ") ? request.headers.authorization.slice(7) : "";
      if (!token) throw new RagError(401, "authentication_required");
      return options.authorizeOwner(token, action, causeChain);
    };

    try {
      if (url.pathname === "/rag/mcp") {
        const collectionId = await service.authorize(request.headers.authorization);
        const server = createRagMcpServer({
          search: (query, signal) => service.externalSearch(collectionId, query, signal),
          fetch: id => service.externalFetch(collectionId, id),
        });
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        response.once("close", () => { void server.close(); });
        // The SDK's wrapper exposes optional callbacks as getters returning undefined.
        await server.connect(transport as Transport);
        await transport.handleRequest(request, response, method === "POST" ? await input.readJson() : undefined);
        return;
      }
      if (url.pathname === "/rag/search" && method === "POST") {
        const collectionId = await service.authorize(request.headers.authorization);
        const params = await body();
        if ("collectionId" in params) throw new RagError(400, "collection_is_bound_to_token");
        reply(200, await service.externalSearch(collectionId, questionText(params.query), abort.signal));
        return;
      }
      if (url.pathname === "/rag/source" && method === "GET") {
        const collectionId = await service.authorize(request.headers.authorization);
        reply(200, await service.externalFetch(collectionId, url.searchParams.get("id") ?? ""));
        return;
      }
      if (url.pathname === "/rag/providers" && method === "GET") {
        await owner("SearchCollection");
        reply(200, { providers: service.providers() });
        return;
      }
      if (url.pathname === "/rag/prepare" && method === "POST") {
        const client = await owner("SearchCollection");
        const { collectionId, provider, model, question } = await body();
        if (typeof collectionId !== "string" || !uuidPattern.test(collectionId)) throw new RagError(400, "invalid_collection");
        reply(200, await service.prepare({ ownerId: client.clientIdentityId, collectionId, providerId: provider,
          model, question: questionText(question), signal: abort.signal }));
        return;
      }
      if (url.pathname === "/rag/answer" && method === "POST") {
        const client = await owner("SearchCollection");
        const { previewId, confirmed } = await body();
        if (confirmed !== true || typeof previewId !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(previewId)) {
          throw new RagError(400, "confirmation_required");
        }
        reply(200, await service.answer(client.clientIdentityId, previewId, abort.signal));
        return;
      }
      if (url.pathname === "/rag/connection" && ["GET", "POST", "DELETE"].includes(method ?? "")) {
        const client = await owner("SearchCollection");
        if (client.channelKind !== "web" || !client.availableActions.includes("CreateCollection")) {
          throw new RagError(403, "connection_management_forbidden");
        }
        const collectionId = url.searchParams.get("collectionId") ?? "";
        if (!uuidPattern.test(collectionId)) throw new RagError(400, "invalid_collection");
        if (method === "GET") reply(200, await service.connection(collectionId));
        else if (method === "POST") reply(201, await service.issueToken(collectionId));
        else {
          await service.revokeToken(collectionId);
          reply(200, { active: false });
        }
        return;
      }
      throw new RagError(404, "rag_route_not_found");
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) { response.destroy(); return; }
      if (error instanceof RagError) reply(error.status, { error: { code: error.code } });
      else if (error instanceof AccessDeniedError) reply(error.code === "action_not_authorized" ? 403 : 401, { error: { code: error.code } });
      else if (error instanceof RetrievalError) reply(error.code === "collection_not_found" ? 404 : 409, { error: { code: error.code } });
      else if (error instanceof SyntaxError || (error instanceof Error && error.message === "request_too_large")) {
        reply(400, { error: { code: "invalid_request" } });
      } else reply(503, { error: { code: "rag_unavailable" } });
    } finally {
      response.removeListener("close", close);
    }
  };
}
