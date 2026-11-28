import assert from "node:assert/strict";
import test from "node:test";

import {
  createArtifactService,
  type ArtifactRepository,
} from "../src/artifacts/service.js";

const unavailableLifecycle = {
  async findArtifactDisplay() { throw new Error("display was not requested"); },
  async updateArtifactDisplay() { throw new Error("display update was not requested"); },
  async findArtifactDisposition() { throw new Error("disposition lookup was not requested"); },
  async requestDeletion() { throw new Error("deletion was not requested"); },
  async restoreArtifact() { throw new Error("restoration was not requested"); },
  async purgeArtifact() { throw new Error("purge was not requested"); },
  async findDueDeletionIds() { throw new Error("due deletion lookup was not requested"); },
  async commitFullPdfRecovery() { throw new Error("not implemented"); },
  async commitPartialPdfRecovery() { throw new Error("not implemented"); },
  async findBundleMembers() { throw new Error("not implemented"); },
  async createArtifactBundle() { throw new Error("not implemented"); },
} satisfies Pick<
  ArtifactRepository,
  | "findArtifactDisplay"
  | "updateArtifactDisplay"
  | "findArtifactDisposition"
  | "requestDeletion"
  | "restoreArtifact"
  | "purgeArtifact"
  | "findDueDeletionIds"
  | "commitFullPdfRecovery"
  | "commitPartialPdfRecovery"
  | "findBundleMembers"
  | "createArtifactBundle"
>;

test("a Download Grant streams only its bounded Artifact range once to its Client Identity", async () => {
  let used = false;
  const repository: ArtifactRepository = {
    ...unavailableLifecycle,
    async acceptIngestion() {
      throw new Error("ingestion acceptance was not requested");
    },
    async findAvailableArtifact(id) {
      return id === "artifact-1" ? {
        id,
        storageKey: "objects/private-storage-key",
        mediaType: "application/pdf",
        sizeBytes: 20,
        sha256: "a".repeat(64),
      } : null;
    },
    async createDownloadGrant(grant) {
      return grant.artifactId === "artifact-1" ? grant : null;
    },
    async consumeDownloadGrant(input) {
      if (
        used
        || input.id !== "download-1"
        || input.clientIdentityId !== "web-identity"
        || input.tokenDigest !== "ade42554507b1d51a1a31ece3dc35a05dbec1d3c9b6aeb9bd846327b39d09ffc"
        || (input.requestedBytes ?? 20) > 8
        || (input.rangeEndInclusive ?? 19) >= 20
      ) return null;
      used = true;
      return {
        artifactId: "artifact-1",
        representation: "original",
        storageKey: "objects/private-storage-key",
        mediaType: "application/pdf",
        sizeBytes: 20,
        maximumBytes: 8,
      };
    },
  };
  const service = createArtifactService({
    repository,
    payloadStore: {
      async delete() { throw new Error("deletion was not requested"); },
      async write() { throw new Error("write was not requested"); },
      async read(key, start, endInclusive) {
        assert.equal(key, "objects/private-storage-key");
        assert.equal(start, 4);
        assert.equal(endInclusive, 11);
        return (async function* () { yield Buffer.from("abcdefgh"); })();
      },
    },
    clock: () => new Date("2026-09-05T12:00:00.000Z"),
    createId: () => "unused-artifact-id",
    createToken: () => "download-secret",
    grantLifetimeMilliseconds: 60_000,
  });

  const grant = await service.createDownloadGrant({
    id: "download-1",
    artifactId: "artifact-1",
    clientIdentityId: "web-identity",
    representation: "original",
    maximumBytes: 8,
  });
  assert.deepEqual(grant, {
    id: "download-1",
    token: "download-secret",
    artifactId: "artifact-1",
    representation: "original",
    expiresAt: "2026-09-05T12:01:00.000Z",
    maximumUses: 1,
    maximumBytes: 8,
  });

  await assert.rejects(service.download({
    id: grant.id,
    token: grant.token,
    clientIdentityId: "other-identity",
    range: { start: 4, endInclusive: 11 },
  }), { code: "invalid_download_grant" });
  await assert.rejects(service.download({
    id: grant.id,
    token: grant.token,
    clientIdentityId: "web-identity",
    range: { start: 0, endInclusive: 8 },
  }), { code: "invalid_download_grant" });
  await assert.rejects(service.download({
    id: grant.id,
    token: grant.token,
    clientIdentityId: "web-identity",
    range: { start: 20, endInclusive: 20 },
  }), { code: "invalid_download_grant" });

  const download = await service.download({
    id: grant.id,
    token: grant.token,
    clientIdentityId: "web-identity",
    range: { start: 4, endInclusive: 11 },
  });
  assert.equal(download.statusCode, 206);
  assert.equal(download.contentRange, "bytes 4-11/20");
  const chunks: Buffer[] = [];
  for await (const chunk of download.content) chunks.push(Buffer.from(chunk));
  assert.deepEqual(Buffer.concat(chunks), Buffer.from("abcdefgh"));
  await assert.rejects(service.download({
    id: grant.id,
    token: grant.token,
    clientIdentityId: "web-identity",
    range: { start: 4, endInclusive: 11 },
  }), { code: "invalid_download_grant" });

  await assert.rejects(service.createDownloadGrant({
    id: "missing-grant",
    artifactId: "missing-artifact",
    clientIdentityId: "web-identity",
    representation: "original",
    maximumBytes: 8,
  }), { code: "artifact_not_available" });
});

test("a missing accepted payload fails before HTTP streaming begins", async () => {
  const service = createArtifactService({
    repository: {
      ...unavailableLifecycle,
      async acceptIngestion() { throw new Error("not requested"); },
      async findAvailableArtifact() { throw new Error("not requested"); },
      async createDownloadGrant() { throw new Error("not requested"); },
      async consumeDownloadGrant() {
        return {
          artifactId: "artifact-1",
          representation: "original",
          storageKey: "objects/missing",
          mediaType: "application/pdf",
          sizeBytes: 20,
          maximumBytes: 20,
        };
      },
    },
    payloadStore: {
      async delete() { throw new Error("deletion was not requested"); },
      async write() { throw new Error("write was not requested"); },
      async read() { throw new Error("ENOENT"); },
    },
    clock: () => new Date("2026-09-05T12:00:00.000Z"),
    createId: () => "unused",
    createToken: () => "unused",
  });

  await assert.rejects(service.download({
    id: "download-1",
    token: "download-secret",
    clientIdentityId: "web-identity",
  }), { code: "artifact_not_available" });
});

test("a whole Artifact download fits its limit and an expired grant is rejected", async () => {
  const grants = new Map<string, Parameters<ArtifactRepository["createDownloadGrant"]>[0] & { uses: number }>();
  let now = new Date("2026-09-05T12:00:00.000Z");
  let sequence = 0;
  const repository: ArtifactRepository = {
    ...unavailableLifecycle,
    async acceptIngestion() { throw new Error("not requested"); },
    async findAvailableArtifact(id) {
      return {
        id,
        storageKey: "objects/full",
        mediaType: "application/pdf",
        sizeBytes: 20,
        sha256: "a".repeat(64),
      };
    },
    async createDownloadGrant(grant) {
      grants.set(grant.id, { ...grant, uses: 0 });
      return grant;
    },
    async consumeDownloadGrant(input) {
      const grant = grants.get(input.id);
      if (
        !grant
        || input.clientIdentityId !== grant.clientIdentityId
        || input.tokenDigest !== grant.tokenDigest
        || input.now >= grant.expiresAt
        || grant.uses >= grant.maximumUses
        || (input.requestedBytes ?? 20) > grant.maximumBytes
      ) return null;
      grant.uses += 1;
      return {
        artifactId: grant.artifactId,
        representation: grant.representation,
        storageKey: "objects/full",
        mediaType: "application/pdf",
        sizeBytes: 20,
        maximumBytes: grant.maximumBytes,
      };
    },
  };
  const service = createArtifactService({
    repository,
    payloadStore: {
      async delete() { throw new Error("deletion was not requested"); },
      async write() { throw new Error("write was not requested"); },
      async read() {
        return (async function* () { yield Buffer.from("0123456789abcdefghij"); })();
      },
    },
    clock: () => now,
    createId: () => `download-${++sequence}`,
    createToken: (id) => `token-${id}`,
    grantLifetimeMilliseconds: 60_000,
  });

  const fullGrant = await service.createDownloadGrant({
    id: "download-full",
    artifactId: "artifact-1",
    clientIdentityId: "web-identity",
    representation: "original",
    maximumBytes: 20,
  });
  const full = await service.download({
    id: fullGrant.id,
    token: fullGrant.token,
    clientIdentityId: "web-identity",
  });
  assert.equal(full.statusCode, 200);
  assert.equal(full.contentRange, undefined);

  const expiringGrant = await service.createDownloadGrant({
    id: "download-expiring",
    artifactId: "artifact-1",
    clientIdentityId: "web-identity",
    representation: "original",
    maximumBytes: 20,
  });
  now = new Date("2026-09-05T12:02:00.000Z");
  await assert.rejects(service.download({
    id: expiringGrant.id,
    token: expiringGrant.token,
    clientIdentityId: "web-identity",
  }), { code: "invalid_download_grant" });
});

test("an Artifact Bundle payload is durably written before the Artifact becomes Available", async () => {
  const events: string[] = [];
  const service = createArtifactService({
    repository: {
      ...unavailableLifecycle,
      async createArtifactBundle(input: Parameters<ArtifactRepository["createArtifactBundle"]>[0]) {
        events.push("commit");
        assert.equal(input.storageKey, `accepted/bundles/bundle-1/${input.sha256}.json`);
        return {
          id: input.artifactId,
          storageKey: input.storageKey,
          mediaType: input.mediaType,
          sizeBytes: input.sizeBytes,
        };
      },
    } as unknown as ArtifactRepository,
    payloadStore: {
      async read() { throw new Error("read was not requested"); },
      async delete() { throw new Error("delete was not requested"); },
      async write(key, content) {
        events.push("write");
        assert.match(key, /^accepted\/bundles\/bundle-1\/[a-f0-9]{64}\.json$/);
        const chunks: Uint8Array[] = [];
        for await (const chunk of content) chunks.push(chunk);
        assert.match(Buffer.concat(chunks).toString("utf8"), /artifact-bundle-v1/);
      },
    },
    clock: () => new Date("2026-09-17T12:00:00.000Z"),
    createId: () => "generated-content-descriptor-id",
    createToken: () => "unused",
  });

  await service.createBundle({
    bundleArtifactId: "bundle-1",
    members: [{ memberArtifactId: "artifact-1", position: 1 }],
  });
  assert.deepEqual(events, ["write", "commit"]);
});

test("Artifact Read Model exposes accepted content metadata without storage locators", async () => {
  let disposition: "Available" | "Deleted" = "Available";
  const repository: ArtifactRepository = {
    ...unavailableLifecycle,
    async acceptIngestion() { throw new Error("unused"); },
    async createDownloadGrant() { throw new Error("unused"); },
    async consumeDownloadGrant() { throw new Error("unused"); },
    async findArtifactDisposition(id) { return { id, disposition, resourceVersion: 1 }; },
    async findAvailableArtifact(id) { return { id, storageKey: "objects/private-secret", mediaType: "text/markdown", sizeBytes: 55 * 1024 * 1024, sha256: "a".repeat(64) }; },
  };
  const service = createArtifactService({ repository, payloadStore: { async delete() {}, async write() {}, async read() { throw new Error("unused"); } }, clock: () => new Date(), createId: () => "unused", createToken: () => "unused", grantLifetimeMilliseconds: 60000 });
  const view = await service.get("artifact-output");
  assert("contentDescriptor" in view, "Channels need actual accepted content size before consuming a Download Grant");
  assert.deepEqual(view.contentDescriptor, { mediaType: "text/markdown", sizeBytes: 55 * 1024 * 1024, sha256: "a".repeat(64) });
  assert.doesNotMatch(JSON.stringify(view), /storageKey|objects\/private-secret/);
  disposition = "Deleted";
  assert(!("contentDescriptor" in await service.get("artifact-output")), "Deleted content has no downloadable descriptor");
});
