import { DEFAULT_E5_EMBEDDING_SPACE } from "./embedding-space.js";
import { DEFAULT_LEXICAL_SPACE, type LexicalSpace } from "./lexical-space.js";
import { RetrievalError, type EmbeddingSpace } from "./types.js";

export type RetrievalProfileName = "Fast" | "Balanced" | "Quality";
export type SearchMode = "vector" | "lexical" | "hybrid";

export interface RetrievalRerankConfig {
  enabled: boolean;
  provider: "bge-v2-m3" | "minilm-l6";
  model: string;
  modelRevision: string;
  topN: number;
  orderingPolicy?: "minilm-independent-v6-native-with-retrieval-fallback";
}

export interface RetrievalProfile {
  id: string;
  name: RetrievalProfileName;
  revision: string;
  mode: SearchMode;
  stages: Array<"vector" | "lexical">;
  fusion: {
    algorithm: "rrf";
    k: number;
    weights: {
      vector: number;
      lexical: number;
    };
    tieBreaker: "chunk_id_asc";
  };
  rerank?: RetrievalRerankConfig | undefined;
  embeddingSpace: EmbeddingSpace;
  lexicalSpace: LexicalSpace;
}

export const BGE_MODEL_ID = "BAAI/bge-reranker-v2-m3";
export const BGE_MODEL_REVISION = "953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e";
export const MINILM_MODEL_ID = "unicamp-dl/mMiniLM-L6-v2-mmarco-v2";
export const MINILM_MODEL_REVISION = "8ed6820748716827e99e8f39505eaa121169c1a1";

export const FAST_RETRIEVAL_PROFILE: RetrievalProfile = {
  id: "01990000-0000-7000-8000-0000000000f1",
  name: "Fast",
  revision: "retrieval-fast-v2",
  mode: "vector",
  stages: ["vector"],
  fusion: {
    algorithm: "rrf",
    k: 60,
    weights: {
      vector: 1.0,
      lexical: 0.0,
    },
    tieBreaker: "chunk_id_asc",
  },
  // Fast profile has NO rerank
  rerank: undefined,
  embeddingSpace: DEFAULT_E5_EMBEDDING_SPACE,
  lexicalSpace: DEFAULT_LEXICAL_SPACE,
};

export const BALANCED_RETRIEVAL_PROFILE: RetrievalProfile = {
  id: "01990000-0000-7000-8000-0000000000f6",
  name: "Balanced",
  revision: "retrieval-balanced-minilm-l6-v6-v1",
  mode: "hybrid",
  stages: ["vector", "lexical"],
  fusion: {
    algorithm: "rrf",
    k: 60,
    weights: {
      vector: 1.0,
      lexical: 1.0,
    },
    tieBreaker: "chunk_id_asc",
  },
  rerank: { enabled: true, provider: "minilm-l6", model: MINILM_MODEL_ID,
    modelRevision: MINILM_MODEL_REVISION, topN: 20,
    orderingPolicy: "minilm-independent-v6-native-with-retrieval-fallback" },
  embeddingSpace: DEFAULT_E5_EMBEDDING_SPACE,
  lexicalSpace: DEFAULT_LEXICAL_SPACE,
};

export const QUALITY_RETRIEVAL_PROFILE: RetrievalProfile = {
  id: "01990000-0000-7000-8000-0000000000f7",
  name: "Quality",
  revision: "retrieval-quality-bge-fp32-v3",
  mode: "hybrid",
  stages: ["vector", "lexical"],
  fusion: {
    algorithm: "rrf",
    k: 60,
    weights: {
      vector: 1.0,
      lexical: 1.0,
    },
    tieBreaker: "chunk_id_asc",
  },
  rerank: {
    enabled: true,
    provider: "bge-v2-m3",
    model: BGE_MODEL_ID,
    modelRevision: BGE_MODEL_REVISION,
    topN: 20,
  },
  embeddingSpace: DEFAULT_E5_EMBEDDING_SPACE,
  lexicalSpace: DEFAULT_LEXICAL_SPACE,
};

export interface ResolveRetrievalProfileOptions {
  profile?: string | undefined;
  mode?: SearchMode | undefined;
  enableRerank?: boolean | undefined;
  embeddingSpace?: EmbeddingSpace | undefined;
  lexicalSpace?: LexicalSpace | undefined;
}

export function resolveRetrievalProfile(options: ResolveRetrievalProfileOptions = {}): RetrievalProfile {
  let baseProfile: RetrievalProfile;

  if (options.profile !== undefined) {
    if (options.profile === "Fast") {
      baseProfile = FAST_RETRIEVAL_PROFILE;
    } else if (options.profile === "Quality") {
      baseProfile = QUALITY_RETRIEVAL_PROFILE;
    } else if (options.profile === "Balanced") {
      baseProfile = BALANCED_RETRIEVAL_PROFILE;
    } else {
      throw new RetrievalError("invalid_request", `Invalid retrieval profile '${options.profile}'. Must be one of: Fast, Balanced, Quality.`);
    }
  } else {
    // Default profile is Balanced
    baseProfile = BALANCED_RETRIEVAL_PROFILE;
  }

  // Clone profile to avoid mutating globals
  const resolved: RetrievalProfile = {
    ...baseProfile,
    embeddingSpace: options.embeddingSpace ?? baseProfile.embeddingSpace,
    lexicalSpace: options.lexicalSpace ?? baseProfile.lexicalSpace,
    fusion: { ...baseProfile.fusion, weights: { ...baseProfile.fusion.weights } },
  };

  // Handle explicit mode override
  const mode = options.mode ?? baseProfile.mode;
  if (!["vector", "lexical", "hybrid"].includes(mode)) {
    throw new RetrievalError("invalid_request", `Invalid search mode '${mode}'. Must be one of: vector, lexical, hybrid.`);
  }
  resolved.mode = mode;
  if (mode === "vector") {
    resolved.stages = ["vector"];
    resolved.fusion.weights = { vector: 1.0, lexical: 0.0 };
  } else if (mode === "lexical") {
    resolved.stages = ["lexical"];
    resolved.fusion.weights = { vector: 0.0, lexical: 1.0 };
  } else {
    resolved.stages = ["vector", "lexical"];
    resolved.fusion.weights = { vector: 1.0, lexical: 1.0 };
  }

  // Owner decision: Balanced uses L6/v6, Quality uses native BGE FP32.
  // Explicit bypass never selects another model; Fast remains without rerank.
  resolved.rerank = options.enableRerank === false || !baseProfile.rerank
    ? undefined : { ...baseProfile.rerank };

  return resolved;
}
