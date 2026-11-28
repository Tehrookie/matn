import { createHash } from "node:crypto";
import type { EmbeddingSpace } from "./types.js";

export const E5_MODEL_HASHES: Readonly<Record<string, string>> = {
  "config.json": "69137736cab8b8903a07fe8afaafdda25aac55415a12a55d1bffa9f581abf959",
  "model.safetensors": "1a55775f53449dac10a2bcbc312469fac40b96d53198c407081a831f81c98477",
  "sentencepiece.bpe.model": "cfc8146abe2a0488e9e2a0c56de7952f7c11ab059eca145a0a727afce0db2865",
  "special_tokens_map.json": "d05497f1da52c5e09554c0cd874037a083e1dc1b9cfd48034d1c717f1afc07a7",
  "tokenizer.json": "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
  "tokenizer_config.json": "a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b",
};

export const DEFAULT_E5_EMBEDDING_SPACE: EmbeddingSpace = {
  id: "intfloat-multilingual-e5-small-v1",
  model: "intfloat/multilingual-e5-small",
  modelRevision: "614241f622f53c4eeff9890bdc4f31cfecc418b3",
  passagePrefix: "passage: ",
  queryPrefix: "query: ",
  dimensions: 384,
  distanceMetric: "Cosine",
  maxTokens: 512,
  pooling: "mean",
  normalization: "l2",
  fileHashes: { ...E5_MODEL_HASHES },
};

export class EmbeddingSpaceMismatchError extends Error {
  readonly code = "embedding_space_mismatch";

  constructor(
    message: string,
    readonly expected?: EmbeddingSpace,
    readonly actual?: EmbeddingSpace,
  ) {
    super(message);
    this.name = "EmbeddingSpaceMismatchError";
  }
}

export function computeEmbeddingSpaceFingerprint(space: EmbeddingSpace): string {
  const canonical = JSON.stringify({
    dimensions: space.dimensions,
    distanceMetric: space.distanceMetric,
    fileHashes: Object.fromEntries(Object.entries(space.fileHashes).sort(([a], [b]) => a.localeCompare(b))),
    id: space.id,
    maxTokens: space.maxTokens,
    model: space.model,
    modelRevision: space.modelRevision,
    normalization: space.normalization,
    passagePrefix: space.passagePrefix,
    pooling: space.pooling,
    queryPrefix: space.queryPrefix,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function assertEmbeddingSpacesMatch(
  expected: EmbeddingSpace,
  actual: EmbeddingSpace,
): void {
  if (
    expected.id !== actual.id
    || expected.model !== actual.model
    || expected.modelRevision !== actual.modelRevision
    || expected.passagePrefix !== actual.passagePrefix
    || expected.queryPrefix !== actual.queryPrefix
    || expected.dimensions !== actual.dimensions
    || expected.distanceMetric !== actual.distanceMetric
    || expected.maxTokens !== actual.maxTokens
    || expected.pooling !== actual.pooling
    || expected.normalization !== actual.normalization
    || Object.keys(expected.fileHashes).length !== Object.keys(actual.fileHashes ?? {}).length
    || Object.entries(expected.fileHashes).some(([name, hash]) => actual.fileHashes?.[name] !== hash)
  ) {
    throw new EmbeddingSpaceMismatchError(
      `Embedding space mismatch: expected ${expected.id} (${expected.model}@${expected.modelRevision}, dim=${expected.dimensions}, metric=${expected.distanceMetric}, pool=${expected.pooling}), `
      + `got ${actual.id} (${actual.model}@${actual.modelRevision}, dim=${actual.dimensions}, metric=${actual.distanceMetric}, pool=${actual.pooling})`,
      expected,
      actual,
    );
  }
}
