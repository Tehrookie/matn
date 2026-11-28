import assert from "node:assert/strict";
import test from "node:test";
import { documentImageDimensions } from "../src/documents/image.js";

// Actual normalized PNG from the synthetic PDF/Worker fixture, not a Provider JSON snapshot.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAGCAYAAAD+Bd/7AAAAFklEQVR4nGMUCVjwnwEPYMInOVgUAACNOwIPEe5HMwAAAABJRU5ErkJggg==", "base64");
test("document image validation rejects truncated/corrupt PNG bytes before Artifact adoption", () => {
  assert.deepEqual(documentImageDimensions(png), { width: 8, height: 6 });
  assert.throws(() => documentImageDimensions(png.subarray(0, -1)), /invalid_document_image_payload/);
  const corrupted = Buffer.from(png);
  corrupted[45] = corrupted[45]! ^ 1;
  assert.throws(() => documentImageDimensions(corrupted), /invalid_document_image_payload/);
});
