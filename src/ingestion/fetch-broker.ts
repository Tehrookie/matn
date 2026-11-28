import { lookup as dnsLookup } from "node:dns/promises";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, Socket } from "node:net";

export type FetchBrokerErrorCode =
  | "fetch_scheme_not_allowed"
  | "fetch_credentials_not_allowed"
  | "fetch_address_blocked"
  | "fetch_dns_failed"
  | "fetch_redirect_invalid"
  | "fetch_redirect_limit_exceeded"
  | "fetch_http_error"
  | "fetch_payload_too_large"
  | "fetch_timed_out"
  | "fetch_unavailable";

export class FetchBrokerError extends Error {
  constructor(readonly code: FetchBrokerErrorCode) {
    super(code);
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface FetchTransportResponse {
  statusCode: number;
  headers: Record<string, string>;
  content: AsyncIterable<Uint8Array>;
}

export type FetchTransport = (input: {
  url: URL;
  address: string;
  family: 4 | 6;
  signal: AbortSignal;
}) => Promise<FetchTransportResponse>;

export interface FetchedSource {
  mediaType: string;
  content: AsyncIterable<Uint8Array>;
}

export interface PinnedFetchProxy {
  url: string;
  failureCode(): FetchBrokerErrorCode | undefined;
  close(): Promise<void>;
}

const blockedAddresses = new BlockList();
const publicIpv6Addresses = new BlockList();
publicIpv6Addresses.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) blockedAddresses.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
  ["2001::", 23],
  ["2002::", 16],
  ["2620:4f:8000::", 48],
  ["3fff::", 20],
] as const) blockedAddresses.addSubnet(network, prefix, "ipv6");

export function isBlockedAddress({ address, family }: ResolvedAddress): boolean {
  if (isIP(address) !== family) return true;
  if (family === 6 && address.toLowerCase().startsWith("::ffff:")) {
    const mapped = address.slice("::ffff:".length);
    if (isIP(mapped) === 4) return blockedAddresses.check(mapped, "ipv4");
  }
  if (family === 6 && !publicIpv6Addresses.check(address, "ipv6")) return true;
  return blockedAddresses.check(address, family === 4 ? "ipv4" : "ipv6");
}

export async function resolvePublicAddresses(hostname: string): Promise<ResolvedAddress[]> {
  try {
    const addresses = await dnsLookup(hostname, { all: true, verbatim: true });
    return addresses.map(({ address, family }) => ({
      address,
      family: family === 6 ? 6 : 4,
    }));
  } catch {
    throw new FetchBrokerError("fetch_dns_failed");
  }
}

export const nodeFetchTransport: FetchTransport = ({ url, address, family, signal }) => new Promise((resolve, reject) => {
  const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
    method: "GET",
    headers: {
      accept: "*/*",
      "user-agent": "personal-processing-platform-fetch-broker/1",
    },
    signal,
    lookup: (_hostname, lookupOptions, callback) => {
      if (lookupOptions.all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    },
  }, (response) => {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(response.headers)) {
      const first = Array.isArray(value) ? value[0] : value;
      if (first !== undefined) headers[name.toLowerCase()] = first;
    }
    resolve({
      statusCode: response.statusCode ?? 0,
      headers,
      content: response,
    });
  });
  request.on("error", reject);
  request.end();
});

export function parseSourceUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new FetchBrokerError("fetch_scheme_not_allowed");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FetchBrokerError("fetch_scheme_not_allowed");
  }
  if (url.username || url.password) throw new FetchBrokerError("fetch_credentials_not_allowed");
  return url;
}

export function createFetchBroker(options: {
  maximumBytes: number;
  timeoutMilliseconds: number;
  maximumRedirects: number;
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  request?: FetchTransport;
}) {
  const resolveAddresses = options.resolve ?? resolvePublicAddresses;
  const transport = options.request ?? nodeFetchTransport;

  async function beforeDeadline<T>(operation: Promise<T>, deadline: number): Promise<T> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new FetchBrokerError("fetch_timed_out");
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new FetchBrokerError("fetch_timed_out")),
            remaining,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    async fetch(sourceUrl: string): Promise<FetchedSource> {
      let url = parseSourceUrl(sourceUrl);
      const deadline = Date.now() + options.timeoutMilliseconds;
      for (let redirects = 0; ; redirects += 1) {
        const hostname = url.hostname.startsWith("[") && url.hostname.endsWith("]")
          ? url.hostname.slice(1, -1)
          : url.hostname;
        const literalFamily = isIP(hostname);
        const addresses = literalFamily
          ? [{ address: hostname, family: literalFamily as 4 | 6 }]
          : await beforeDeadline(resolveAddresses(hostname), deadline);
        if (addresses.length === 0) throw new FetchBrokerError("fetch_dns_failed");
        if (addresses.some(isBlockedAddress)) throw new FetchBrokerError("fetch_address_blocked");

        const controller = new AbortController();
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new FetchBrokerError("fetch_timed_out");
        const timer = setTimeout(() => controller.abort(), remaining);
        let response: FetchTransportResponse;
        try {
          const selected = addresses[0]!;
          response = await beforeDeadline(
            transport({ url, ...selected, signal: controller.signal }),
            deadline,
          );
        } catch (error) {
          clearTimeout(timer);
          if (controller.signal.aborted) throw new FetchBrokerError("fetch_timed_out");
          if (error instanceof FetchBrokerError) throw error;
          throw new FetchBrokerError("fetch_unavailable");
        }

        if (response.statusCode >= 300 && response.statusCode < 400) {
          clearTimeout(timer);
          await response.content[Symbol.asyncIterator]().return?.();
          if (redirects >= options.maximumRedirects) {
            throw new FetchBrokerError("fetch_redirect_limit_exceeded");
          }
          const location = response.headers.location;
          if (!location) throw new FetchBrokerError("fetch_redirect_invalid");
          try {
            url = parseSourceUrl(new URL(location, url).toString());
          } catch (error) {
            if (error instanceof FetchBrokerError) throw error;
            throw new FetchBrokerError("fetch_redirect_invalid");
          }
          continue;
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          clearTimeout(timer);
          await response.content[Symbol.asyncIterator]().return?.();
          throw new FetchBrokerError("fetch_http_error");
        }

        const declaredLength = response.headers["content-length"];
        if (declaredLength !== undefined) {
          const length = Number(declaredLength);
          if (!Number.isSafeInteger(length) || length < 0 || length > options.maximumBytes) {
            clearTimeout(timer);
            await response.content[Symbol.asyncIterator]().return?.();
            throw new FetchBrokerError("fetch_payload_too_large");
          }
        }
        const mediaType = response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase()
          || "application/octet-stream";
        const guardedContent = (async function* () {
          let size = 0;
          try {
            for await (const chunk of response.content) {
              if (controller.signal.aborted) throw new FetchBrokerError("fetch_timed_out");
              size += chunk.byteLength;
              if (size > options.maximumBytes) {
                throw new FetchBrokerError("fetch_payload_too_large");
              }
              yield chunk;
            }
          } catch (error) {
            if (controller.signal.aborted && !(error instanceof FetchBrokerError)) {
              throw new FetchBrokerError("fetch_timed_out");
            }
            throw error;
          } finally {
            clearTimeout(timer);
          }
        })();
        return { mediaType, content: guardedContent };
      }
    },
  };
}

export async function createPinnedFetchProxy(options: {
  maximumBytes: number;
  timeoutMilliseconds: number;
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
}): Promise<PinnedFetchProxy> {
  const resolveAddresses = options.resolve ?? resolvePublicAddresses;
  const sockets = new Set<Socket>();
  let recordedFailure: FetchBrokerErrorCode | undefined;
  let transferredBytes = 0;

  async function approvedAddress(hostname: string): Promise<ResolvedAddress> {
    const literalFamily = isIP(hostname);
    const addresses = literalFamily
      ? [{ address: hostname, family: literalFamily as 4 | 6 }]
      : await resolveAddresses(hostname);
    if (addresses.length === 0) throw new FetchBrokerError("fetch_dns_failed");
    if (addresses.some(isBlockedAddress)) throw new FetchBrokerError("fetch_address_blocked");
    return addresses[0]!;
  }

  function rememberFailure(error: unknown): void {
    recordedFailure = error instanceof FetchBrokerError ? error.code : "fetch_unavailable";
  }

  function accountBytes(length: number): boolean {
    transferredBytes += length;
    if (transferredBytes <= options.maximumBytes) return true;
    rememberFailure(new FetchBrokerError("fetch_payload_too_large"));
    return false;
  }

  const server: Server = createHttpServer();

  server.on("connection", (socket) => {
    sockets.add(socket);
    // A proxy client may close a keep-alive or CONNECT socket as soon as it
    // has the response it needs. Treat that reset as a connection-local
    // condition instead of allowing an unhandled Socket error to terminate
    // the Worker process and strand its leased job.
    socket.on("error", () => undefined);
    socket.once("close", () => sockets.delete(socket));
  });

  server.on("request", async (request, response) => {
    try {
      const url = parseSourceUrl(request.url ?? "");
      if (url.protocol !== "http:") throw new FetchBrokerError("fetch_scheme_not_allowed");
      const hostname = url.hostname.startsWith("[") && url.hostname.endsWith("]")
        ? url.hostname.slice(1, -1)
        : url.hostname;
      const selected = await approvedAddress(hostname);
      const headers = { ...request.headers };
      delete headers["proxy-connection"];
      const upstream = httpRequest(url, {
        method: request.method,
        headers,
        lookup: (_hostname, lookupOptions, callback) => {
          if (lookupOptions.all) callback(null, [selected]);
          else callback(null, selected.address, selected.family);
        },
      }, (upstreamResponse) => {
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.on("data", (chunk: Buffer) => {
          if (!accountBytes(chunk.byteLength)) {
            upstreamResponse.destroy();
            upstream.destroy();
            response.destroy();
          }
        });
        upstreamResponse.pipe(response);
      });
      upstream.setTimeout(options.timeoutMilliseconds, () => upstream.destroy(new Error("fetch_timed_out")));
      upstream.on("error", (error) => {
        rememberFailure(error.message === "fetch_timed_out" ? new FetchBrokerError("fetch_timed_out") : error);
        if (!response.headersSent) response.writeHead(502);
        response.end();
      });
      request.pipe(upstream);
    } catch (error) {
      rememberFailure(error);
      if (!response.headersSent) response.writeHead(502);
      response.end();
    }
  });

  server.on("connect", async (request, clientSocket, head) => {
    try {
      const target = new URL(`http://${request.url ?? ""}`);
      const hostname = target.hostname.startsWith("[") && target.hostname.endsWith("]")
        ? target.hostname.slice(1, -1)
        : target.hostname;
      const port = target.port ? Number(target.port) : 443;
      if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
        throw new FetchBrokerError("fetch_redirect_invalid");
      }
      const selected = await approvedAddress(hostname);
      const upstream = createServerConnection(selected, port, options.timeoutMilliseconds);
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      upstream.once("connect", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.on("data", (chunk: Buffer) => {
          if (!accountBytes(chunk.byteLength)) {
            upstream.destroy();
            clientSocket.destroy();
          }
        });
        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
      });
      upstream.once("error", (error) => {
        rememberFailure(error);
        clientSocket.destroy();
      });
    } catch (error) {
      rememberFailure(error);
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new FetchBrokerError("fetch_unavailable");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    failureCode: () => recordedFailure,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createServerConnection(
  address: ResolvedAddress,
  port: number,
  timeoutMilliseconds: number,
): Socket {
  const socket = new Socket();
  socket.setTimeout(timeoutMilliseconds, () => socket.destroy(new Error("fetch_timed_out")));
  socket.connect({ host: address.address, port, family: address.family });
  return socket;
}
