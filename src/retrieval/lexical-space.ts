export interface LexicalSpace {
  id: string;
  version: string;
  analyzer: "arabic-english-v1" | "standard";
  tokenizer: "unicode-word" | "standard";
  normalization: Array<"nfkc" | "casefold" | "strip-diacritics" | "arabic-norm" | "arabic-latin-boundaries">;
  fields: Array<{ name: string; weight: number }>;
  scorer: "bm25";
  parameters: {
    k1: number;
    b: number;
  };
}

export class LexicalSpaceMismatchError extends Error {
  readonly code = "lexical_space_mismatch";
  constructor(message: string) {
    super(message);
    this.name = "LexicalSpaceMismatchError";
  }
}

export const LEGACY_LEXICAL_SPACE: LexicalSpace = {
  id: "personal-platform-lexical-bm25-v1",
  version: "lexical-space-v1",
  analyzer: "arabic-english-v1",
  tokenizer: "unicode-word",
  normalization: ["nfkc", "casefold", "strip-diacritics", "arabic-norm"],
  fields: [{ name: "text", weight: 1.0 }],
  scorer: "bm25",
  parameters: {
    k1: 1.2,
    b: 0.75,
  },
};

/** Owner-authorized v2; v1 remains available for historical replay only. */
export const DEFAULT_LEXICAL_SPACE: LexicalSpace = {
  ...LEGACY_LEXICAL_SPACE,
  id: "personal-platform-lexical-bm25-v2",
  version: "lexical-space-v2",
  normalization: [...LEGACY_LEXICAL_SPACE.normalization, "arabic-latin-boundaries"],
};

export function assertLexicalSpacesMatch(expected: LexicalSpace, actual: LexicalSpace): void {
  if (!actual || typeof actual !== "object") {
    throw new LexicalSpaceMismatchError("Lexical space must be a non-null object");
  }
  if (expected.id !== actual.id) {
    throw new LexicalSpaceMismatchError(`Lexical space ID mismatch: expected '${expected.id}', received '${actual.id}'`);
  }
  if (expected.version !== actual.version) {
    throw new LexicalSpaceMismatchError(`Lexical space version mismatch: expected '${expected.version}', received '${actual.version}'`);
  }
  if (expected.analyzer !== actual.analyzer) {
    throw new LexicalSpaceMismatchError(`Lexical space analyzer mismatch: expected '${expected.analyzer}', received '${actual.analyzer}'`);
  }
  if (expected.tokenizer !== actual.tokenizer) {
    throw new LexicalSpaceMismatchError(`Lexical space tokenizer mismatch: expected '${expected.tokenizer}', received '${actual.tokenizer}'`);
  }
  if (expected.scorer !== actual.scorer) {
    throw new LexicalSpaceMismatchError(`Lexical space scorer mismatch: expected '${expected.scorer}', received '${actual.scorer}'`);
  }
  if (
    !actual.parameters ||
    typeof actual.parameters !== "object" ||
    expected.parameters.k1 !== actual.parameters.k1 ||
    expected.parameters.b !== actual.parameters.b
  ) {
    throw new LexicalSpaceMismatchError(
      `Lexical space BM25 parameters mismatch: expected k1=${expected.parameters.k1}, b=${expected.parameters.b}, received k1=${actual.parameters?.k1}, b=${actual.parameters?.b}`,
    );
  }
  if (!Array.isArray(actual.normalization)) {
    throw new LexicalSpaceMismatchError("Lexical space normalization must be an array");
  }
  const normExpected = [...expected.normalization].sort();
  const normActual = [...actual.normalization].sort();
  if (normExpected.length !== normActual.length || !normExpected.every((v, i) => v === normActual[i])) {
    throw new LexicalSpaceMismatchError(`Lexical space normalization mismatch`);
  }
  if (!Array.isArray(actual.fields) || expected.fields.length !== actual.fields.length) {
    throw new LexicalSpaceMismatchError(`Lexical space fields mismatch`);
  }
  for (let i = 0; i < expected.fields.length; i++) {
    const ef = expected.fields[i]!;
    const af = actual.fields[i];
    if (!af || ef.name !== af.name || ef.weight !== af.weight) {
      throw new LexicalSpaceMismatchError(`Lexical space field mismatch at index ${i}`);
    }
  }
}

export function normalizeLexicalText(text: string, space: LexicalSpace = DEFAULT_LEXICAL_SPACE): string {
  let result = text;
  // Strip zero-width formatting and directional characters (ZWSP, ZWNJ, ZWJ, LTR/RTL marks, BOM)
  result = result.replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, "");

  if (space.normalization.includes("nfkc")) {
    result = result.normalize("NFKC");
  }
  if (space.normalization.includes("casefold")) {
    result = result.toLowerCase();
  }
  if (space.normalization.includes("strip-diacritics")) {
    // Remove Arabic diacritics / tashkeel and Quranic marks
    result = result.replace(/[\u064B-\u065F\u0670]/g, "");
  }
  if (space.normalization.includes("arabic-norm")) {
    // Normalize Alef variants to bare Alef
    result = result.replace(/[\u0622\u0623\u0625\u0671]/g, "\u0627");
    // Normalize Yaa variants (Alef Maksura to Yaa)
    result = result.replace(/[\u0649]/g, "\u064A");
    // Normalize Taa Marbuta to Haa
    result = result.replace(/[\u0629]/g, "\u0647");
    // Strip Tatweel
    result = result.replace(/[\u0640]/g, "");
  }
  if (space.normalization.includes("arabic-latin-boundaries")) {
    // Normalize first so tatweel/diacritics cannot hide the script transition.
    result = result.replace(/(\p{Script=Arabic})(?=[A-Za-z])/gu, "$1 ")
      .replace(/([A-Za-z])(?=\p{Script=Arabic})/gu, "$1 ");
  }
  return result;
}

export function tokenizeLexicalText(text: string, space: LexicalSpace = DEFAULT_LEXICAL_SPACE): string[] {
  const normalized = normalizeLexicalText(text, space);
  const tokens = normalized.match(/[\p{L}\p{N}]+/gu);
  return tokens ? Array.from(tokens) : [];
}

export interface LexicalDocumentInput {
  id: string;
  text: string;
}

export interface LexicalSearchResult {
  id: string;
  score: number;
}

export function computeBm25Scores(
  query: string,
  documents: LexicalDocumentInput[],
  space: LexicalSpace = DEFAULT_LEXICAL_SPACE,
): LexicalSearchResult[] {
  const queryTokens = tokenizeLexicalText(query, space);
  if (queryTokens.length === 0 || documents.length === 0) {
    return [];
  }

  const { k1, b } = space.parameters;
  const N = documents.length;

  // Tokenize all documents and track doc lengths and term frequencies
  const docTokensList: string[][] = [];
  const docTermFreqs: Map<string, number>[] = [];
  let totalLength = 0;

  for (const doc of documents) {
    const tokens = tokenizeLexicalText(doc.text, space);
    docTokensList.push(tokens);
    totalLength += tokens.length;

    const tf = new Map<string, number>();
    for (const token of tokens) {
      tf.set(token, (tf.get(token) ?? 0) + 1);
    }
    docTermFreqs.push(tf);
  }

  const avgdl = totalLength / N || 1;

  // Unique query terms and document frequencies
  const uniqueQueryTokens = Array.from(new Set(queryTokens));
  const docFreq = new Map<string, number>();
  for (const token of uniqueQueryTokens) {
    let df = 0;
    for (const tf of docTermFreqs) {
      if (tf.has(token)) df++;
    }
    docFreq.set(token, df);
  }

  // Calculate scores
  const results: LexicalSearchResult[] = [];

  for (let i = 0; i < N; i++) {
    const doc = documents[i]!;
    const tf = docTermFreqs[i]!;
    const docLen = docTokensList[i]!.length;

    let score = 0;
    for (const token of uniqueQueryTokens) {
      const termFreq = tf.get(token) ?? 0;
      if (termFreq === 0) continue;

      const df = docFreq.get(token) ?? 0;
      // Robertson-Spärck Jones IDF
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const numerator = termFreq * (k1 + 1);
      const denominator = termFreq + k1 * (1 - b + b * (docLen / avgdl));
      score += idf * (numerator / denominator);
    }

    if (score > 0) {
      results.push({ id: doc.id, score });
    }
  }

  // Deterministic sort: score descending, tie-breaker id ascending
  results.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return results;
}
