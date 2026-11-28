/** Exact port of the Owner-selected v6 rules; no fitted weights or passage deletion. */
export const MINILM_ORDERING_REVISION = "minilm-independent-v6-native-with-retrieval-fallback";
export const MINILM_BASELINE_FLOOR = -4.879952430725098;
type Candidate = { chunkId: string; text?: string | undefined; rank?: number | undefined;
  stages?: { fusion?: { rank: number } | undefined; vector?: { rank: number } | undefined; lexical?: { rank: number } | undefined } | undefined };
function script(text: string) {
  const arabic = /[\u0621-\u064a]/u.test(text), latin = /[A-Za-z]/u.test(text);
  return arabic && latin ? "mixed" : arabic ? "arabic" : latin ? "latin" : "unknown";
}
export function orderMiniLM(candidates: Candidate[], scores: number[], query = "") {
  const ids = candidates.map(c => c.chunkId);
  if (!candidates.length || candidates.length !== scores.length || new Set(ids).size !== ids.length
    || scores.some(s => typeof s !== "number" || !Number.isFinite(s))) throw new Error("Invalid MiniLM candidates or scores");
  const native = ids.map((_, i) => i).sort((a, b) => scores[b]!-scores[a]!
    || (ids[a]! < ids[b]! ? -1 : ids[a]! > ids[b]! ? 1 : 0));
  const ranks = candidates.map(c => c.rank ?? c.stages?.fusion?.rank);
  if (ranks.some(r => r !== undefined && (!Number.isSafeInteger(r) || r < 1))) throw new Error("Invalid retrieval rank");
  const haveUpstream = ranks.every(r => r !== undefined) && new Set(ranks).size === ranks.length;
  const upstream = haveUpstream ? ids.map((_, i) => i).sort((a, b) => ranks[a]!-ranks[b]!) : [];
  const best = upstream.length ? candidates[upstream[0]!] : undefined;
  const queryScript = script(query), nativeWinnerScript = script(candidates[native[0]!]!.text ?? "");
  const disjoint = (queryScript === "arabic" && nativeWinnerScript === "latin")
    || (queryScript === "latin" && nativeWinnerScript === "arabic");
  const dual = best?.stages?.vector?.rank === 1 && best?.stages?.lexical?.rank === 1;
  const low = Math.max(...scores) < MINILM_BASELINE_FLOOR;
  const fallbackApplied = haveUpstream && (low || (disjoint && dual));
  return { revision: MINILM_ORDERING_REVISION,
    rankedIds: (fallbackApplied ? upstream : native).map(i => ids[i]!),
    nativeRankedIds: native.map(i => ids[i]!), fallbackApplied,
    reason: fallbackApplied && low ? "all-native-scores-below-existing-baseline-floor"
      : fallbackApplied ? "disjoint-scripts-with-dual-retrieval-confirmation" : "native-order",
    queryScript, nativeWinnerScript, discardedIds: [] as string[],
    answerability: "Unverified; all retrieved passages retained" };
}
