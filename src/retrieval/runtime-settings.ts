/** Safe effective settings only: never expose unrelated environment or credentials. */
export function retrievalRuntimeSettings(env: NodeJS.ProcessEnv = process.env) {
  const integer = (name: string, fallback: number, maximum = Number.MAX_SAFE_INTEGER) => {
    const value = env[name] === undefined || env[name] === "" ? fallback : Number(env[name]);
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`Invalid ${name}`);
    return value;
  };
  const override = env.RETRIEVAL_MODEL_TIMEOUT_MS ? integer("RETRIEVAL_MODEL_TIMEOUT_MS", 120_000) : undefined;
  return {
    revision: "local-retrieval-runtime-settings-v2", device: "cpu", dtype: "float32",
    threads: integer("RETRIEVAL_MODEL_THREADS", 4, 64),
    batchSize: integer("RETRIEVAL_MODEL_BATCH_SIZE", 20, 20),
    batchSizeScope: "rerank inference only; query embedding is one query; indexing keeps its separate batch",
    maximumResidentProcesses: integer("RETRIEVAL_MODEL_MAX_PROCESSES", 2, 16),
    queueLimit: integer("RETRIEVAL_MODEL_QUEUE_LIMIT", 16),
    idleMs: integer("RETRIEVAL_MODEL_IDLE_MS", 120_000),
    timeoutsMs: { e5: override ?? 120_000,
      bge: override ?? 120_000, minilm: override ?? 120_000 },
  };
}

/** Measurement producers fail closed on incomplete or unsupported effective settings. */
export function isRetrievalRuntimeConfiguration(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const config = value as Record<string, unknown>;
  const integer = (key: string, max = Number.MAX_SAFE_INTEGER) =>
    typeof config[key] === "number" && Number.isSafeInteger(config[key]) && config[key] >= 1 && config[key] <= max;
  const timeouts = config.timeoutsMs as Record<string, unknown> | undefined;
  return config.revision === "local-retrieval-runtime-settings-v2" && config.device === "cpu" && config.dtype === "float32"
    && integer("threads",64) && integer("batchSize",20) && integer("maximumResidentProcesses",16)
    && integer("queueLimit") && integer("idleMs") && !!timeouts
    && ["e5","bge","minilm"].every(key => typeof timeouts[key] === "number"
      && Number.isSafeInteger(timeouts[key]) && timeouts[key] >= 1);
}
