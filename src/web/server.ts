import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { createUuidV7 } from "../shared/identity.js";

const contentTypes: Record<string, string> = {
  ".ttf": "font/ttf",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

function extension(path: string): string {
  const index = path.lastIndexOf(".");
  return index === -1 ? "" : path.slice(index);
}

async function proxyToApi(
  request: IncomingMessage,
  response: ServerResponse,
  apiUrl: string,
  authorization?: string,
): Promise<void> {
  const incoming = new URL(request.url ?? "/", "http://localhost");
  const target = new URL(apiUrl);
  target.pathname = incoming.pathname.replace(/^\/api\//, "/");
  target.search = incoming.search;
  const headers: Record<string, string> = { "x-cause-id": createUuidV7() };
  if (authorization) headers.authorization = authorization;
  for (const name of [
    "content-type", "content-length", "idempotency-key", "range", "x-download-token",
    "accept", "last-event-id", "if-match", "mcp-protocol-version", "mcp-session-id",
  ]) {
    const value = request.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  const method = request.method ?? "GET";
  const init: RequestInit & { duplex?: "half" } = { method, headers };
  const search = method === "POST" && (/^\/collections\/[^/]+\/search$/.test(target.pathname) || target.pathname.startsWith("/rag/"));
  const abort = new AbortController();
  const cancel = () => { if (!response.writableEnded) abort.abort(); };
  if (search) {
    init.signal = abort.signal;
    response.once("close", cancel);
  }
  if (method !== "GET" && method !== "HEAD") {
    init.body = Readable.toWeb(request) as ReadableStream;
    init.duplex = "half";
  }
  try {
    const upstream = await fetch(target, init);
    const responseHeaders: Record<string, string> = {};
    for (const name of [
      "content-type", "content-length", "content-range", "accept-ranges", "cache-control", "connection", "mcp-session-id", "www-authenticate",
    ]) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders[name] = value;
    }
    response.writeHead(upstream.status, responseHeaders);
    if (!upstream.body) {
      response.end();
      return;
    }
    for await (const chunk of upstream.body) {
      if (!response.write(chunk)) await once(response, "drain", search ? { signal: abort.signal } : undefined);
    }
    response.end();
  } finally {
    if (search) response.removeListener("close", cancel);
  }
}

function ownerSessionCookie(request: IncomingMessage): string | undefined {
  const cookies = request.headers.cookie?.split(";") ?? [];
  for (const cookie of cookies) {
    const [name, value] = cookie.trim().split("=", 2);
    if (name === "platform_session" && value) return value;
  }
  return undefined;
}

async function openOwnerSession(
  response: ServerResponse,
  apiUrl: string,
  clientCredential: string,
  idempotencyKey: string,
): Promise<void> {
  const upstream = await fetch(new URL("/owner/sessions", apiUrl), {
    method: "POST",
    headers: {
      authorization: `ClientCredential ${clientCredential}`,
      "idempotency-key": idempotencyKey,
      "x-cause-id": createUuidV7(),
    },
  });
  const body = await upstream.json() as {
    sessionToken?: string;
    expiresAt?: string;
    clientIdentity?: { id: string; displayName: string };
    commandReceipt?: unknown;
    error?: unknown;
  };

  if (!upstream.ok || !body.sessionToken) {
    response.writeHead(upstream.status, {
      "content-type": "application/json; charset=utf-8",
    });
    response.end(JSON.stringify(body));
    return;
  }

  response.writeHead(201, {
    "content-type": "application/json; charset=utf-8",
    "set-cookie": `platform_session=${body.sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=900`,
    "cache-control": "no-store",
  });
  response.end(JSON.stringify({
    expiresAt: body.expiresAt,
    clientIdentity: body.clientIdentity,
    commandReceipt: body.commandReceipt,
  }));
}

export function createWebServer(options: {
  apiUrl: string;
  clientCredential: string;
  assetsDirectory?: string;
}) {
  const assetsDirectory =
    options.assetsDirectory ?? fileURLToPath(new URL("./public", import.meta.url));

  return createServer(async (request, response) => {
    try {
      if (request.method === "GET" && request.url === "/health") {
        await proxyToApi(request, response, options.apiUrl);
        return;
      }

      if (request.method === "POST" && request.url === "/api/owner/sessions") {
        await openOwnerSession(
          response,
          options.apiUrl,
          options.clientCredential,
          request.headers["idempotency-key"]?.toString() ?? createUuidV7(),
        );
        return;
      }

      if (request.url?.startsWith("/api/")) {
        const sessionToken = ownerSessionCookie(request);
        const pathname = new URL(request.url, "http://localhost").pathname;
        const externalRag = ["/api/rag/search", "/api/rag/source", "/api/rag/mcp"].includes(pathname);
        await proxyToApi(
          request,
          response,
          options.apiUrl,
          externalRag ? request.headers.authorization : sessionToken ? `Bearer ${sessionToken}` : undefined,
        );
        return;
      }

      const url = new URL(request.url ?? "/", "http://localhost");
      const { pathname } = url;
      if (pathname === "/" || pathname === "/experiment-review") {
        const comparison = pathname === "/experiment-review" || url.searchParams.has("experiment") || url.searchParams.has("workflowRun");
        response.writeHead(302, { location: (comparison ? "/compare" : "/workspace") + url.search });
        response.end();
        return;
      }
      const requestedPath = pathname === "/compare" ? "experiment-review.html"
        : /^\/fonts\/Tajawal-(Regular|Medium|Bold|ExtraBold)\.ttf$/.test(pathname) ? pathname.slice(1)
        : pathname === "/workspace" ? "index.html"
        : ["/app.js", "/platform.css", "/design-d.css", "/list-pages.js", "/operation-events.js", "/pdf-ingestion.js",
          "/experiment-review.js", "/experiment-client.js", "/appearance.js", "/masthead.js", "/locale.js", "/document-ir-preview.js", "/rag.js"].includes(pathname) ? pathname.slice(1)
        : undefined;
      if (!requestedPath) {
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        response.end("Page not found.");
        return;
      }
      const filePath = `${assetsDirectory}/${requestedPath}`;
      const file = await stat(filePath);
      response.writeHead(200, {
        "content-length": file.size,
        "content-type": contentTypes[extension(filePath)] ?? "application/octet-stream",
        "cache-control": "no-store",
      });
      createReadStream(filePath).pipe(response);
    } catch {
      if (response.destroyed) return;
      if (response.headersSent) { response.destroy(); return; }
      response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      response.end("Platform interface is temporarily unavailable.");
    }
  });
}
