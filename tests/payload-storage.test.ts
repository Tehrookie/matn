import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createFilePayloadStore } from "../src/infrastructure/payload-storage.js";

test("failed payload publication preserves the previously readable object", async t => {
  const root = await mkdtemp(join(tmpdir(), "payload-atomic-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createFilePayloadStore(root);
  await store.write("object", [Buffer.from("verified original")]);
  const broken = async function* () {
    yield Buffer.from("incomplete replacement");
    throw new Error("writer_interrupted");
  };
  await assert.rejects(store.write("object", broken()), /writer_interrupted/);
  assert.equal(await readFile(join(root, "object"), "utf8"), "verified original");
  assert.deepEqual(await readdir(root), ["object"]);
  await store.write("object", [Buffer.from("verified replacement")]);
  assert.equal(await readFile(join(root, "object"), "utf8"), "verified replacement");
});

test("accepted storage is prepared without removing quarantine before domain acceptance", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "personal-platform-payloads-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = createFilePayloadStore(root);
  const key = "quarantine/ingestion-1";
  const content = Buffer.from("%PDF-1.7\n%%EOF", "utf8");
  const digest = "d5db70fbccdd8ccc6a553604b79a09cd33083b401340d546efa08a52142c972e";

  await store.writeQuarantine(key, Readable.from([content]), 1_024);
  const acceptedKey = await store.acceptQuarantine(key, digest);

  const quarantineChunks: Buffer[] = [];
  for await (const chunk of await store.read(key, 0, content.byteLength - 1)) {
    quarantineChunks.push(Buffer.from(chunk));
  }
  assert.deepEqual(Buffer.concat(quarantineChunks), content);

  await store.discardQuarantine(key);
  const acceptedChunks: Buffer[] = [];
  for await (const chunk of await store.read(acceptedKey, 0, content.byteLength - 1)) {
    acceptedChunks.push(Buffer.from(chunk));
  }
  assert.deepEqual(Buffer.concat(acceptedChunks), content);
});
