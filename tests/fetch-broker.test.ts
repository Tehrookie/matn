import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";

import {
  createFetchBroker,
  FetchBrokerError,
  nodeFetchTransport,
  type FetchTransport,
} from "../src/ingestion/fetch-broker.js";

function response(
  statusCode: number,
  headers: Record<string, string>,
  chunks: readonly Buffer[] = [],
) {
  return {
    statusCode,
    headers,
    content: Readable.from(chunks),
  };
}

function harness(options: {
  addresses?: Record<string, string[]>;
  responses?: ReturnType<typeof response>[];
  maximumBytes?: number;
}) {
  const requests: Parameters<FetchTransport>[0][] = [];
  const responses = [...(options.responses ?? [])];
  const broker = createFetchBroker({
    maximumBytes: options.maximumBytes ?? 1_024,
    timeoutMilliseconds: 1_000,
    maximumRedirects: 2,
    resolve: async (hostname) => (options.addresses?.[hostname] ?? ["93.184.216.34"])
      .map((address) => ({ address, family: address.includes(":") ? 6 as const : 4 as const })),
    request: async (input) => {
      requests.push(input);
      const next = responses.shift();
      assert(next, "unexpected Fetch Broker request");
      return next;
    },
  });
  return { broker, requests };
}

test("Fetch Broker streams an approved HTTP source through its DNS-pinned address", async () => {
  const { broker, requests } = harness({
    responses: [response(200, { "content-type": "application/pdf", "content-length": "14" }, [
      Buffer.from("%PDF-1.7\n"),
      Buffer.from("%%EOF"),
    ])],
  });

  const fetched = await broker.fetch("https://documents.example/report.pdf");
  const chunks: Buffer[] = [];
  for await (const chunk of fetched.content) chunks.push(Buffer.from(chunk));

  assert.deepEqual(Buffer.concat(chunks), Buffer.from("%PDF-1.7\n%%EOF"));
  assert.equal(fetched.mediaType, "application/pdf");
  assert.deepEqual(requests.map(({ address }) => address), ["93.184.216.34"]);
});

test("Fetch Broker rejects a redirect to loopback before making the redirected request", async () => {
  const { broker, requests } = harness({
    responses: [response(302, { location: "http://127.0.0.1/admin" })],
  });

  await assert.rejects(
    broker.fetch("https://documents.example/report.pdf"),
    (error: unknown) => error instanceof FetchBrokerError && error.code === "fetch_address_blocked",
  );
  assert.equal(requests.length, 1);
});

test("Fetch Broker rejects private and metadata DNS answers before transport", async () => {
  for (const address of [
    "10.1.2.3",
    "169.254.169.254",
    "192.88.99.1",
    "fd00::1",
    "100::1",
    "64:ff9b:1::1",
    "2001:2::1",
    "3fff::1",
  ]) {
    const { broker, requests } = harness({
      addresses: { "documents.example": [address] },
    });
    await assert.rejects(
      broker.fetch("https://documents.example/report.pdf"),
      (error: unknown) => error instanceof FetchBrokerError && error.code === "fetch_address_blocked",
    );
    assert.equal(requests.length, 0);
  }

  const mixed = harness({
    addresses: { "documents.example": ["93.184.216.34", "127.0.0.1"] },
  });
  await assert.rejects(
    mixed.broker.fetch("https://documents.example/report.pdf"),
    (error: unknown) => error instanceof FetchBrokerError && error.code === "fetch_address_blocked",
  );
  assert.equal(mixed.requests.length, 0);

  await assert.rejects(
    harness({}).broker.fetch("http://[::1]/admin"),
    (error: unknown) => error instanceof FetchBrokerError && error.code === "fetch_address_blocked",
  );
});

test("Fetch Broker permits globally routable IPv6 answers", async () => {
  const { broker, requests } = harness({
    addresses: { "documents.example": ["2606:4700:4700::1111"] },
    responses: [response(200, { "content-type": "application/pdf" }, [Buffer.from("%PDF-")])],
  });
  const fetched = await broker.fetch("https://documents.example/report.pdf");
  for await (const _chunk of fetched.content) {
    // Consume the guarded stream.
  }
  assert.deepEqual(requests.map(({ address }) => address), ["2606:4700:4700::1111"]);
});

test("production transport opens a real socket at the pinned address while preserving the HTTP host", async (context) => {
  const receivedHosts: string[] = [];
  const server = createServer((request, response) => {
    receivedHosts.push(request.headers.host ?? "");
    response.writeHead(200, {
      "content-type": "application/pdf",
      "content-length": "14",
    });
    response.write("%PDF-1.7\n");
    response.end("%%EOF");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === "object");

  const result = await nodeFetchTransport({
    url: new URL(`http://documents.example:${address.port}/report.pdf`),
    address: "127.0.0.1",
    family: 4,
    signal: new AbortController().signal,
  });
  const chunks: Buffer[] = [];
  for await (const chunk of result.content) chunks.push(Buffer.from(chunk));

  assert.equal(result.statusCode, 200);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from("%PDF-1.7\n%%EOF"));
  assert.deepEqual(receivedHosts, [`documents.example:${address.port}`]);
});

test("Fetch Broker stops a response that exceeds the configured byte limit", async () => {
  const { broker } = harness({
    maximumBytes: 8,
    responses: [response(200, { "content-type": "application/pdf" }, [
      Buffer.from("%PDF-"),
      Buffer.from("too-large"),
    ])],
  });

  const fetched = await broker.fetch("https://documents.example/report.pdf");
  await assert.rejects(
    async () => {
      for await (const _chunk of fetched.content) {
        // Consume the guarded response stream.
      }
    },
    (error: unknown) => error instanceof FetchBrokerError && error.code === "fetch_payload_too_large",
  );
});

test("Fetch Broker rejects unsupported schemes and excessive redirects with safe codes", async () => {
  const unsupported = harness({}).broker;
  await assert.rejects(
    unsupported.fetch("file:///etc/passwd"),
    (error: unknown) => error instanceof FetchBrokerError && error.code === "fetch_scheme_not_allowed",
  );

  const { broker } = harness({
    responses: [
      response(302, { location: "https://documents.example/2" }),
      response(302, { location: "https://documents.example/3" }),
      response(302, { location: "https://documents.example/4" }),
    ],
  });
  await assert.rejects(
    broker.fetch("https://documents.example/1"),
    (error: unknown) => error instanceof FetchBrokerError && error.code === "fetch_redirect_limit_exceeded",
  );
});

test("Fetch Broker bounds DNS resolution by the fetch timeout", async () => {
  const broker = createFetchBroker({
    maximumBytes: 1_024,
    timeoutMilliseconds: 10,
    maximumRedirects: 2,
    resolve: async () => new Promise(() => undefined),
    request: async () => {
      throw new Error("transport must not run");
    },
  });

  await assert.rejects(
    broker.fetch("https://documents.example/report.pdf"),
    (error: unknown) => error instanceof FetchBrokerError && error.code === "fetch_timed_out",
  );
});


test("Fetch Broker re-resolves a same-host redirect and blocks DNS rebinding before transport", async () => {
  let resolutions = 0;
  const addresses: string[] = [];
  const broker = createFetchBroker({ maximumBytes: 1024, timeoutMilliseconds: 1000, maximumRedirects: 2,
    resolve: async () => [{ address: ++resolutions === 1 ? "93.184.216.34" : "127.0.0.1", family: 4 }],
    request: async ({ address }) => {
      addresses.push(address);
      return response(302, { location: "https://documents.example/rebound" });
    },
  });
  await assert.rejects(broker.fetch("https://documents.example/original"),
    (error: unknown) => error instanceof FetchBrokerError && error.code === "fetch_address_blocked");
  assert.equal(resolutions, 2);
  assert.deepEqual(addresses, ["93.184.216.34"]);
});

test("Fetch Broker resolves a cross-host redirect independently and blocks a private destination", async () => {
  const resolved: string[] = [];
  const connected: string[] = [];
  const broker = createFetchBroker({ maximumBytes: 1024, timeoutMilliseconds: 1000, maximumRedirects: 2,
    resolve: async (hostname) => {
      resolved.push(hostname);
      return [{ address: hostname === "documents.example" ? "93.184.216.34" : "10.1.2.3", family: 4 }];
    },
    request: async ({ url }) => {
      connected.push(url.hostname);
      return response(302, { location: "https://internal.example/admin" });
    },
  });
  await assert.rejects(broker.fetch("https://documents.example/original"),
    (error: unknown) => error instanceof FetchBrokerError && error.code === "fetch_address_blocked");
  assert.deepEqual(resolved, ["documents.example", "internal.example"]);
  assert.deepEqual(connected, ["documents.example"]);
});
