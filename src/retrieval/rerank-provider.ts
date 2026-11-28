import { LocalModelRuntime } from "./local-model-runtime.js";
import { measureModel } from "./process-measurement.js";
import { retrievalRuntimeSettings } from "./runtime-settings.js";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface RerankCandidateInput {
  chunkId: string;
  text: string;
}

export interface RerankInput {
  provider: "bge-v2-m3" | "minilm-l6";
  query: string;
  candidates: RerankCandidateInput[];
  signal?: AbortSignal;
}

export interface RerankCandidateScore {
  chunkId: string;
  score: number;
}

export interface RerankProvider {
  rerank(input: RerankInput): Promise<RerankCandidateScore[]>;
  close?(): Promise<void>;
}


class PythonRerankProvider implements RerankProvider {
  private readonly runtime: LocalModelRuntime;
  constructor(
    private readonly pythonPath: string,
    private readonly scriptPath: string,
    private readonly modelPath: string,
    private readonly timeoutMs: number,
    private readonly modelKind: "bge" | "minilm",
  ) {
    const settings = retrievalRuntimeSettings();
    this.runtime = new LocalModelRuntime(pythonPath, scriptPath, modelPath, {
      timeoutMs:Number(process.env.RETRIEVAL_MODEL_TIMEOUT_MS || timeoutMs),
      idleMs:settings.idleMs,
      queueLimit:settings.queueLimit,
      threads:settings.threads, batchSize: settings.batchSize,
    });
  }
  close(): Promise<void> { return this.runtime.close(); }

  async rerank(input: RerankInput): Promise<RerankCandidateScore[]> {
    if (input.candidates.length === 0) return [];
    if (!existsSync(this.modelPath) || !existsSync(this.pythonPath) || !existsSync(this.scriptPath)) {
      throw new Error(`Pinned ${this.modelKind === "bge" ? "BGE" : "MiniLM"} runtime assets are unavailable`);
    }

    return measureModel(this.modelKind, async scratch => {
      const parsed = await this.runtime.invoke({ query:input.query, candidates:input.candidates, scratchPath:scratch }, input.signal);
      return { result:parsed.scores as RerankCandidateScore[], usage:parsed.resourceUsage };
    });
  }

}

export function createRerankProvider(options?: {
  pythonPath?: string | undefined;
  bgeModelPath?: string | undefined;
  bgeScriptPath?: string | undefined;
  minilmModelPath?: string | undefined;
  minilmScriptPath?: string | undefined;
}): RerankProvider {
  const pythonPath = options?.pythonPath ?? process.env.PYTHON_PATH ?? "/opt/pypdf/bin/python";
  const bge = new PythonRerankProvider(pythonPath,
    options?.bgeScriptPath ?? fileURLToPath(new URL("../execution/adapters/bge_rerank.py", import.meta.url)),
    options?.bgeModelPath ?? process.env.BGE_MODEL_PATH ?? "/opt/bge-models/bge-reranker-v2-m3",
    120_000, "bge");
  const minilm = new PythonRerankProvider(pythonPath,
    options?.minilmScriptPath ?? fileURLToPath(new URL("../execution/adapters/minilm_rerank.py", import.meta.url)),
    options?.minilmModelPath ?? process.env.MINILM_MODEL_PATH ?? "/opt/minilm-models/minilm-l6",
    120_000, "minilm");
  return { close: async () => { await Promise.all([bge.close(), minilm.close()]); }, async rerank(input) {
    if (input.provider === "minilm-l6") return minilm.rerank(input);
    if (input.provider === "bge-v2-m3") return bge.rerank(input);
    throw new Error("Unknown reranker provider");
  } };
}
