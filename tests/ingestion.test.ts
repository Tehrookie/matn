import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";

import {
  createIngestionService,
  IngestionError,
  IngestionFetchError,
  type IngestionRepository,
  type IngestionRequestRecord,
  type PayloadStore,
} from "../src/ingestion/service.js";
import { FetchBrokerError } from "../src/ingestion/fetch-broker.js";

function createHarness(fetchBroker: Parameters<typeof createIngestionService>[0]["fetchBroker"] = {
  async fetch() {
    throw new Error("Fetch Broker was not requested");
  },
}) {
  const requests = new Map<string, IngestionRequestRecord>();
  const payloads = new Map<string, Buffer>();
  const repository: IngestionRepository = {
    async createRequest(record) {
      const existing = requests.get(record.id);
      if (existing) return existing;
      requests.set(record.id, record);
      return record;
    },
    async findRequest(id) {
      return requests.get(id) ?? null;
    },
    async claimFetch(id) {
      const request = requests.get(id);
      if (!request || request.status !== "AwaitingFetch") return null;
      const claimed = { ...request, status: "Fetching" as const };
      requests.set(id, claimed);
      return claimed;
    },
    async recordUpload(id, upload) {
      const request = requests.get(id);
      assert(request);
      const updated = { ...request, inspection: upload, status: "Uploaded" as const };
      requests.set(id, updated);
      return updated;
    },
    async recordFetch(id, inspection) {
      const request = requests.get(id);
      assert(request);
      const updated = {
        ...request,
        status: "Uploaded" as const,
        expectedSizeBytes: inspection.sizeBytes,
        expectedSha256: inspection.sha256,
        inspection,
      };
      requests.set(id, updated);
      return updated;
    },
    async rejectRequest(id, rejectionCode) {
      const request = requests.get(id);
      assert(request);
      const updated = { ...request, status: "Rejected" as const, rejectionCode };
      requests.set(id, updated);
      return updated;
    },
    async quarantineRequest(id) {
      const request = requests.get(id);
      assert(request);
      const updated = { ...request, status: "Quarantined" as const };
      requests.set(id, updated);
      return updated;
    },
    async recordRecoveryAttempt(record) { return record; },
    async findRecoveryAttempts() { return []; },
    async findRecoveryAttempt() { return null; },
    async findPartialRecoveryReport() { return null; },
  };
  const payloadStore: PayloadStore = {
    async writeQuarantine(key, content, maximumBytes) {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of content) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.byteLength;
        if (size > maximumBytes) throw new Error("payload_too_large");
        chunks.push(bytes);
      }
      payloads.set(key, Buffer.concat(chunks));
    },
    async acceptQuarantine(key, digest) {
      const destinationKey = `objects/${digest}`;
      if (payloads.has(destinationKey)) return destinationKey;
      const bytes = payloads.get(key);
      assert(bytes);
      payloads.set(destinationKey, bytes);
      return destinationKey;
    },
    async discardQuarantine(key) {
      payloads.delete(key);
    },
    async read(key) {
      const bytes = payloads.get(key) ?? Buffer.alloc(0);
      return (async function* () { yield bytes; })();
    },
    async exists(key) {
      return payloads.has(key);
    },
    async write(key, content) {
      const chunks: Buffer[] = [];
      for await (const chunk of content) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      payloads.set(key, Buffer.concat(chunks));
    },
  };
  return {
    requests,
    payloads,
    service: createIngestionService({
      repository,
      payloadStore,
      artifacts: {
        async getDisposition(id) {
          const artifact = [...requests.values()].find((request) => request.artifactId === id);
          return artifact ? { id, resourceVersion: 1, disposition: "Available" as const } : null;
        },
        async acceptIngestion({ request }) {
          const updated = {
            ...request,
            status: "Accepted" as const,
            artifactId: "artifact-1",
            contentDescriptorId: "descriptor-1",
          };
          requests.set(request.id, updated);
          return updated;
        },
        async commitFullPdfRecovery({ request, artifactId, contentDescriptorId }) {
          const updated = {
            ...request,
            status: "Accepted" as const,
            artifactId,
            contentDescriptorId,
          };
          requests.set(request.id, updated);
          return updated;
        },
        async commitPartialPdfRecovery() {},
      },
      fetchBroker,
      maximumPayloadBytes: 1_024,
      clock: () => new Date("2026-09-05T12:00:00.000Z"),
      pdfSandbox: { recoverPdf: async () => { throw new Error("PDF recovery was not requested"); } },
    }),
  };
}

test("Owner streams a valid PDF through quarantine before an Artifact is accepted", async () => {
  const { service, payloads } = createHarness();
  const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF", "utf8");
  const session = await service.createSession({
    id: "ingestion-1",
    clientIdentityId: "web-identity",
    originalName: "letter.pdf",
    declaredMediaType: "application/pdf",
    expectedSizeBytes: pdf.byteLength,
    expectedSha256: "45a0c9cb285de42be92202ecf987556bbed9edd6095dae9e4152cb1f477977ce",
  });

  assert.equal(session.status, "AwaitingUpload");
  assert.equal(session.artifactId, undefined);

  const uploaded = await service.upload({
    ingestionRequestId: session.id,
    clientIdentityId: "web-identity",
    content: Readable.from([pdf.subarray(0, 8), pdf.subarray(8)]),
  });
  assert.equal(uploaded.status, "Uploaded");
  assert.equal(uploaded.detectedMediaType, "application/pdf");
  assert.equal([...payloads.keys()].some((key) => key.startsWith("quarantine/")), true);

  const accepted = await service.finalize({
    ingestionRequestId: session.id,
    clientIdentityId: "web-identity",
  });
  assert.equal(accepted.status, "Accepted");
  assert.equal(accepted.artifact?.contentDescriptor.mediaType, "application/pdf");
  assert.equal(accepted.artifact?.contentDescriptor.sizeBytes, pdf.byteLength);
  assert.equal(accepted.artifact?.provenance.ingestionRequestId, session.id);
  assert.equal([...payloads.keys()].some((key) => key.startsWith("quarantine/")), false);
});

test("Owner fetches a remote PDF through a trackable Ingestion Request before acceptance", async () => {
  const pdf = Buffer.from("%PDF-1.7\n%%EOF", "utf8");
  let statusWhileFetching: IngestionRequestRecord["status"] | undefined;
  let fetches = 0;
  const harness = createHarness({
    async fetch() {
      fetches += 1;
      statusWhileFetching = harness.requests.get("fetched-ingestion")?.status;
      return {
        mediaType: "application/pdf",
        content: Readable.from([pdf.subarray(0, 6), pdf.subarray(6)]),
      };
    },
  });

  const result = await harness.service.fetch({
    id: "fetched-ingestion",
    clientIdentityId: "web-identity",
    sourceUrl: "https://documents.example/report.pdf",
    originalName: "report.pdf",
    declaredMediaType: "application/pdf",
  });

  assert.equal(statusWhileFetching, "Fetching");
  assert.equal(result.status, "Accepted");
  assert.equal(result.actualSizeBytes, pdf.byteLength);
  assert.equal(result.actualSha256, "d5db70fbccdd8ccc6a553604b79a09cd33083b401340d546efa08a52142c972e");
  assert.equal(result.artifact?.provenance.ingestionRequestId, "fetched-ingestion");

  const replay = await harness.service.fetch({
    id: "fetched-ingestion",
    clientIdentityId: "web-identity",
    sourceUrl: "https://documents.example/report.pdf",
    originalName: "report.pdf",
    declaredMediaType: "application/pdf",
  });
  assert.equal(replay.artifact?.id, result.artifact?.id);
  assert.equal(fetches, 1);
});

test("a blocked remote source leaves a rejected Ingestion Request and no Artifact", async () => {
  const harness = createHarness({
    async fetch() {
      throw new FetchBrokerError("fetch_address_blocked");
    },
  });

  await assert.rejects(
    harness.service.fetch({
      id: "blocked-ingestion",
      clientIdentityId: "web-identity",
      sourceUrl: "http://169.254.169.254/latest/meta-data",
      originalName: "metadata",
      declaredMediaType: "application/octet-stream",
    }),
    (error: unknown) => error instanceof IngestionFetchError
      && error.code === "fetch_address_blocked"
      && error.ingestionRequestId === "blocked-ingestion",
  );
  assert.equal(harness.requests.get("blocked-ingestion")?.status, "Rejected");
  assert.equal(harness.requests.get("blocked-ingestion")?.artifactId, undefined);
  assert.equal(harness.payloads.size, 0);
});

test("a concurrent idempotent fetch cannot reject or delete the claimed request", async () => {
  const pdf = Buffer.from("%PDF-1.7\n%%EOF", "utf8");
  let releaseFetch: (() => void) | undefined;
  const started = new Promise<void>((resolve) => { releaseFetch = resolve; });
  let brokerEntered: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => { brokerEntered = resolve; });
  const harness = createHarness({
    async fetch() {
      brokerEntered?.();
      await started;
      return {
        mediaType: "application/pdf",
        content: Readable.from([pdf]),
      };
    },
  });
  const input = {
    id: "concurrent-fetch",
    clientIdentityId: "web-identity",
    sourceUrl: "https://documents.example/report.pdf",
    originalName: "report.pdf",
    declaredMediaType: "application/pdf",
  };

  const first = harness.service.fetch(input);
  await entered;
  await assert.rejects(
    harness.service.fetch(input),
    (error: unknown) => error instanceof IngestionError && error.code === "fetch_in_progress",
  );
  assert.equal(harness.requests.get(input.id)?.status, "Fetching");
  releaseFetch?.();

  const accepted = await first;
  assert.equal(accepted.status, "Accepted");
  assert.equal(harness.requests.get(input.id)?.status, "Accepted");
});

test("Ingestion rejects a declared media type that disagrees with the payload signature", async () => {
  const { service, payloads } = createHarness();
  const pdf = Buffer.from("%PDF-1.7\n%%EOF", "utf8");
  const session = await service.createSession({
    id: "ingestion-mismatch",
    clientIdentityId: "web-identity",
    originalName: "misleading.png",
    declaredMediaType: "image/png",
    expectedSizeBytes: pdf.byteLength,
    expectedSha256: "d5db70fbccdd8ccc6a553604b79a09cd33083b401340d546efa08a52142c972e",
  });

  await service.upload({
    ingestionRequestId: session.id,
    clientIdentityId: "web-identity",
    content: Readable.from([pdf]),
  });
  const rejected = await service.finalize({
    ingestionRequestId: session.id,
    clientIdentityId: "web-identity",
  });

  assert.equal(rejected.status, "Rejected");
  assert.equal(rejected.rejectionCode, "media_type_mismatch");
  assert.equal(rejected.artifact, undefined);
  assert.equal(payloads.size, 0);
});

test("retrying FinalizeIngestion returns the same Artifact and repairs an interrupted payload publish", async () => {
  const { service, payloads } = createHarness();
  const pdf = Buffer.from("%PDF-1.7\n%%EOF", "utf8");
  const session = await service.createSession({
    id: "ingestion-retry",
    clientIdentityId: "web-identity",
    originalName: "retry.pdf",
    declaredMediaType: "application/pdf",
    expectedSizeBytes: pdf.byteLength,
    expectedSha256: "d5db70fbccdd8ccc6a553604b79a09cd33083b401340d546efa08a52142c972e",
  });
  await service.upload({
    ingestionRequestId: session.id,
    clientIdentityId: "web-identity",
    content: Readable.from([pdf]),
  });

  const first = await service.finalize({
    ingestionRequestId: session.id,
    clientIdentityId: "web-identity",
  });
  payloads.delete("objects/d5db70fbccdd8ccc6a553604b79a09cd33083b401340d546efa08a52142c972e");
  payloads.set(`quarantine/${session.id}`, pdf);
  const retry = await service.finalize({
    ingestionRequestId: session.id,
    clientIdentityId: "web-identity",
  });

  assert.equal(first.artifact?.id, retry.artifact?.id);
  assert.equal(first.artifact?.contentDescriptor.id, retry.artifact?.contentDescriptor.id);
  assert.deepEqual(
    payloads.get("objects/d5db70fbccdd8ccc6a553604b79a09cd33083b401340d546efa08a52142c972e"),
    pdf,
  );
});

test("Ingestion rejects size, digest, and unsupported-type failures without creating Artifacts", async () => {
  const cases = [
    {
      id: "wrong-size",
      content: Buffer.from("%PDF-1.7\n%%EOF", "utf8"),
      mediaType: "application/pdf",
      expectedSizeBytes: 15,
      expectedSha256: "d5db70fbccdd8ccc6a553604b79a09cd33083b401340d546efa08a52142c972e",
      rejectionCode: "size_mismatch",
    },
    {
      id: "wrong-digest",
      content: Buffer.from("%PDF-1.7\n%%EOF", "utf8"),
      mediaType: "application/pdf",
      expectedSizeBytes: 14,
      expectedSha256: "0".repeat(64),
      rejectionCode: "digest_mismatch",
    },
    {
      id: "unsupported-type",
      content: Buffer.from("hello world", "utf8"),
      mediaType: "application/octet-stream",
      expectedSizeBytes: 11,
      expectedSha256: "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
      rejectionCode: "unsupported_media_type",
    },
  ];

  for (const failure of cases) {
    const { service, payloads } = createHarness();
    const session = await service.createSession({
      id: failure.id,
      clientIdentityId: "web-identity",
      originalName: failure.id,
      declaredMediaType: failure.mediaType,
      expectedSizeBytes: failure.expectedSizeBytes,
      expectedSha256: failure.expectedSha256,
    });
    await service.upload({
      ingestionRequestId: session.id,
      clientIdentityId: "web-identity",
      content: Readable.from([failure.content]),
    });
    const result = await service.finalize({
      ingestionRequestId: session.id,
      clientIdentityId: "web-identity",
    });
    assert.equal(result.rejectionCode, failure.rejectionCode);
    assert.equal(result.artifact, undefined);
    assert.equal(payloads.size, 0);
  }
});

test("Ingestion rejects archive payloads without unpacking or creating Artifacts", async () => {
  const archives = [
    { id: "nested-archive", content: Buffer.from("504b03041400000000006e65737465642e7a6970", "hex") },
    { id: "expansion-archive", content: Buffer.concat([Buffer.from("504b0304", "hex"), Buffer.alloc(28, 0xff)]) },
  ];

  for (const archive of archives) {
    const { service, payloads } = createHarness();
    const digest = createHash("sha256").update(archive.content).digest("hex");
    const session = await service.createSession({
      id: archive.id,
      clientIdentityId: "web-identity",
      originalName: `${archive.id}.zip`,
      declaredMediaType: "application/zip",
      expectedSizeBytes: archive.content.byteLength,
      expectedSha256: digest,
    });
    const uploaded = await service.upload({
      ingestionRequestId: session.id,
      clientIdentityId: "web-identity",
      content: Readable.from([archive.content]),
    });
    assert.equal(uploaded.detectedMediaType, "application/octet-stream");

    const rejected = await service.finalize({
      ingestionRequestId: session.id,
      clientIdentityId: "web-identity",
    });
    assert.equal(rejected.status, "Rejected");
    assert.equal(rejected.rejectionCode, "unsupported_media_type");
    assert.equal(rejected.artifact, undefined);
    assert.equal(payloads.size, 0);
  }
});

test("signature inspection distinguishes supported payloads from other ISO-BMFF content", async () => {
  const signatures = [
    ["image/png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
    ["image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ["audio/wav", Buffer.from("RIFF0000WAVE", "ascii")],
    ["audio/mpeg", Buffer.from("ID3metadata", "ascii")],
    ["audio/mpeg", Buffer.from([0xff, 0xfb, 0x90, 0x64])],
    ["video/mp4", Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 109, 112, 52, 50, 0, 0, 0, 0])],
    ["application/octet-stream", Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 104, 101, 105, 99, 0, 0, 0, 0])],
    ["application/octet-stream", Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 113, 116, 32, 32, 0, 0, 0, 0])],
  ] as const;

  for (const [expectedMediaType, content] of signatures) {
    const { service } = createHarness();
    const session = await service.createSession({
      id: `signature-${expectedMediaType}-${content.toString("hex")}`,
      clientIdentityId: "web-identity",
      originalName: "signature-sample",
      declaredMediaType: expectedMediaType,
      expectedSizeBytes: content.byteLength,
      expectedSha256: "0".repeat(64),
    });
    const uploaded = await service.upload({
      ingestionRequestId: session.id,
      clientIdentityId: "web-identity",
      content: Readable.from([content]),
    });
    assert.equal(uploaded.detectedMediaType, expectedMediaType);
  }
});
