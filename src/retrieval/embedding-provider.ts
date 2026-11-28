import { retrievalRuntimeSettings } from "./runtime-settings.js";
import { LocalModelRuntime } from "./local-model-runtime.js";
import { measureModel } from "./process-measurement.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { EmbeddingSpace } from "./types.js";
import { assertEmbeddingSpacesMatch, DEFAULT_E5_EMBEDDING_SPACE } from "./embedding-space.js";

export interface EmbeddingProvider {
  embedPassages(texts: string[], space: EmbeddingSpace, signal?: AbortSignal): Promise<number[][]>;
  embedQuery(query: string, space: EmbeddingSpace, signal?: AbortSignal): Promise<number[]>;
  close?(): Promise<void>;
}

export class DeterministicTestEmbeddingProvider implements EmbeddingProvider {
  async embedPassages(texts: string[], space: EmbeddingSpace): Promise<number[][]> {
    if (!space || typeof space.dimensions !== "number" || space.dimensions <= 0) {
      assertEmbeddingSpacesMatch(DEFAULT_E5_EMBEDDING_SPACE, space);
    }
    const prefix = space.passagePrefix ?? "";
    return texts.map((text) => this.generateVector(prefix + text, space.dimensions));
  }

  async embedQuery(query: string, space: EmbeddingSpace): Promise<number[]> {
    if (!space || typeof space.dimensions !== "number" || space.dimensions <= 0) {
      assertEmbeddingSpacesMatch(DEFAULT_E5_EMBEDDING_SPACE, space);
    }
    const prefix = space.queryPrefix ?? "";
    return this.generateVector(prefix + query, space.dimensions);
  }

  generateVector(text: string, dimensions: number): number[] {
    // Generate deterministic floats from SHA-256 hash chunks
    const vector: number[] = new Array(dimensions);
    let hash = createHash("sha256").update(text).digest();

    for (let i = 0; i < dimensions; i++) {
      if (i > 0 && i % 16 === 0) {
        hash = createHash("sha256").update(hash).digest();
      }
      const byteIdx = (i % 16) * 2;
      const intVal = (hash[byteIdx]! << 8) | hash[byteIdx + 1]!;
      // Map to [-1, 1]
      vector[i] = (intVal / 32767.5) - 1.0;
    }

    // L2 Normalize
    let norm = 0;
    for (let i = 0; i < dimensions; i++) {
      norm += vector[i]! * vector[i]!;
    }
    norm = Math.sqrt(norm);
    if (norm > 0) {
      for (let i = 0; i < dimensions; i++) {
        vector[i] = vector[i]! / norm;
      }
    }
    return vector;
  }
}

export class PythonE5EmbeddingProvider implements EmbeddingProvider {
  private readonly runtime: LocalModelRuntime;
  constructor(
    private readonly pythonPath: string,
    private readonly scriptPath: string,
    private readonly modelPath: string,
  ) {
    const settings = retrievalRuntimeSettings();
    this.runtime = new LocalModelRuntime(pythonPath, scriptPath, modelPath, {
      timeoutMs: settings.timeoutsMs.e5,
      idleMs: settings.idleMs,
      queueLimit: settings.queueLimit,
      threads: settings.threads,
    });
  }

  close(): Promise<void> { return this.runtime.close(); }

  async embedPassages(texts: string[], space: EmbeddingSpace, signal?: AbortSignal): Promise<number[][]> {
    assertEmbeddingSpacesMatch(DEFAULT_E5_EMBEDDING_SPACE, space);
    if (texts.length === 0) return [];
    const prefixed = texts.map((t) => space.passagePrefix + t);
    return this.invokePython(prefixed, signal);
  }

  async embedQuery(query: string, space: EmbeddingSpace, signal?: AbortSignal): Promise<number[]> {
    assertEmbeddingSpacesMatch(DEFAULT_E5_EMBEDDING_SPACE, space);
    const prefixed = [space.queryPrefix + query];
    const results = await this.invokePython(prefixed, signal);
    const vector = results[0];
    if (!vector) throw new Error("No embedding vector returned for query");
    return vector;
  }

  private async invokePython(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    return measureModel("e5", async scratch => {
      const parsed = await this.runtime.invoke({ texts, scratchPath:scratch }, signal);
      return { result: parsed.vectors as number[][], usage: parsed.resourceUsage };
    });
  }

}

export function createEmbeddingProvider(options?: {
  pythonPath?: string;
  scriptPath?: string;
  modelPath?: string;
  forceDeterministic?: boolean;
}): EmbeddingProvider {
  if (options?.forceDeterministic) {
    return new DeterministicTestEmbeddingProvider();
  }

  const modelPath = options?.modelPath
    ?? process.env.E5_MODEL_PATH
    ?? "/opt/e5-models/intfloat-multilingual-e5-small";
  const pythonPath = options?.pythonPath
    ?? process.env.PYTHON_PATH
    ?? "/opt/pypdf/bin/python";
  const scriptPath = options?.scriptPath
    ?? fileURLToPath(new URL("../execution/adapters/e5_embed.py", import.meta.url));

  if (existsSync(modelPath) && existsSync(pythonPath)) {
    return new PythonE5EmbeddingProvider(pythonPath, scriptPath, modelPath);
  }

  throw new Error(`E5 embedding runtime is unavailable: model=${modelPath}, python=${pythonPath}`);
}
