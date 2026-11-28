import { createHash } from "node:crypto";
import { tokenizeLexicalText } from "../../src/retrieval/lexical-space.js";
import type { RerankProvider, RerankInput, RerankCandidateScore } from "../../src/retrieval/rerank-provider.js";

export class DeterministicTestRerankProvider implements RerankProvider {
  public shouldFail = false;
  public failureMessage = "Simulated reranker model execution error";
  public failureQueries = new Set<string>();

  async rerank(input: RerankInput): Promise<RerankCandidateScore[]> {
    if (this.shouldFail || this.failureQueries.has(input.query.trim())) {
      throw new Error(this.failureMessage);
    }

    const queryTokens = tokenizeLexicalText(input.query);
    const uniqueQueryTokens = new Set(queryTokens);

    return input.candidates.map((c) => {
      const docTokens = tokenizeLexicalText(c.text);
      let matchCount = 0;
      for (const t of docTokens) {
        if (uniqueQueryTokens.has(t)) matchCount++;
      }
      const lexicalOverlapRatio = queryTokens.length > 0 ? Math.min(1.0, matchCount / queryTokens.length) : 0;

      // Deterministic semantic pseudo-score from sha256
      const hash = createHash("sha256")
        .update(`test-rerank:${input.query}:${c.chunkId}:${c.text.slice(0, 100)}`)
        .digest();
      const intVal = (hash[0]! << 8) | hash[1]!;
      const hashRatio = intVal / 65535; // [0, 1]

      // Combined rerank score: heavily weights relevance overlap + hash
      const score = Number((0.6 * lexicalOverlapRatio + 0.4 * hashRatio).toFixed(4));
      return {
        chunkId: c.chunkId,
        score,
      };
    });
  }
}

