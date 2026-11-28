import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { canonicalizeJson, createPrng, seededShuffle } from "./manifest.js";
import { ExperimentError } from "./errors.js";
import type { ExperimentRecord, ExperimentTrialRecord } from "./repository.js";
import type { ResultSelectionAuthority } from "./types.js";

export interface ManualReviewProtocol {
  revision: string;
  purpose: "OwnerReview" | "IntegrationFixture";
  rubric: { revision: string; criteria: Array<{ id: string; instruction: string; anchors: Array<{ value: string; description: string }> }> };
  sample: Array<{ trialId: string; artifactId: string }>;
  seed: number | string;
  blinded: boolean;
  randomized: boolean;
}
export interface ReviewResult {
  label: string;
  trialId: string;
  artifactId: string;
  contentSha256: string;
  sourceArtifactId: string;
  variantId: string;
  caseId: string;
  operationRunId?: string | undefined;
  workflowRunId?: string | undefined;
}
export interface ManualReviewItem {
  id: string;
  kind: "Pairwise" | "Acceptance";
  duplicateOf?: string;
  results: ReviewResult[];
}
export interface ManualReviewRecord {
  id: string;
  experimentId: string;
  manifestFingerprint: string;
  protocol: ManualReviewProtocol;
  protocolFingerprint: string;
  items: ManualReviewItem[];
  authority: ResultSelectionAuthority;
  createdAt: string;
}
export interface ManualJudgment {
  id: string;
  reviewId: string;
  itemId: string;
  supersedes: string | null;
  decision: "A" | "B" | "Tie" | "Accepted" | "Rejected" | "Undecided";
  ratings: Record<string, Record<string, string | null>>;
  /** Optional reviewer note; omitted input is persisted as an empty string. */
  reason: string;
  authority: ResultSelectionAuthority;
  createdAt: string;
}
export function reviewDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalizeJson(value))).digest("hex");
}
function invalid(message: string): never { throw new ExperimentError("invalid_manual_review", message); }
function text(value: unknown): value is string { return typeof value === "string" && !!value.trim() && value.length <= 4000; }

export function validateManualProtocol(value: unknown): ManualReviewProtocol {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("A fixed manual review protocol is required.");
  const p = value as ManualReviewProtocol;
  if (!text(p.revision) || !["OwnerReview", "IntegrationFixture"].includes(p.purpose)
    || typeof p.blinded !== "boolean" || typeof p.randomized !== "boolean"
    || !(typeof p.seed === "number" && Number.isFinite(p.seed) || text(p.seed))) invalid("Specify revision, purpose, seed and independent blinding/randomization.");
  if (!p.rubric || !text(p.rubric.revision) || !Array.isArray(p.rubric.criteria)
    || p.rubric.criteria.length < 1 || p.rubric.criteria.length > 10) invalid("A revision and 1–10 rubric criteria are required.");
  const ids = new Set<string>();
  for (const c of p.rubric.criteria) {
    if (!c || !text(c.id) || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(c.id) || ["constructor", "prototype", "__proto__"].includes(c.id) || ids.has(c.id) || !text(c.instruction) || !Array.isArray(c.anchors)
      || c.anchors.length < 2 || c.anchors.length > 10) invalid("Unique criteria with instructions and 2–10 anchors are required.");
    ids.add(c.id);
    const anchors = new Set<string>();
    for (const a of c.anchors) {
      if (!a || !text(a.value) || anchors.has(a.value) || !text(a.description)) invalid("Anchors require unique values and concrete descriptions.");
      anchors.add(a.value);
    }
  }
  if (!Array.isArray(p.sample) || p.sample.length < 2 || p.sample.length > 12) invalid("Pin 2–12 distinct Trial/Artifact sample entries.");
  const samples = new Set<string>();
  for (const s of p.sample) {
    if (!s || !text(s.trialId) || !text(s.artifactId) || samples.has(s.trialId)) invalid("Sample Trial IDs must be distinct with one explicit output each.");
    samples.add(s.trialId);
  }
  // Keep only the supported contract fields, so supplied approval/authority is never trusted.
  return { revision: p.revision, purpose: p.purpose, seed: p.seed, blinded: p.blinded, randomized: p.randomized,
    rubric: { revision: p.rubric.revision, criteria: p.rubric.criteria.map(c => ({ id: c.id, instruction: c.instruction,
      anchors: c.anchors.map(a => ({ value: a.value, description: a.description })) })) },
    sample: p.sample.map(s => ({ trialId: s.trialId, artifactId: s.artifactId })) };
}

export async function buildManualReview(input: { id: string; experiment: ExperimentRecord; trials: ExperimentTrialRecord[];
  protocol: ManualReviewProtocol; authority: ResultSelectionAuthority; createdAt: string;
  readContent: (id: string) => Promise<{ sha256: string } | undefined> }): Promise<ManualReviewRecord> {
  const { protocol } = input;
  const results: ReviewResult[] = [];
  for (const s of protocol.sample) {
    const t = input.trials.find(t => t.id === s.trialId && t.status === "Succeeded"
      && t.executionOutcome?.outputArtifacts?.some(a => a.artifactId === s.artifactId));
    if (!t) invalid("Every sampled Artifact must be a successful output of its pinned Trial.");
    const content = await input.readContent(s.artifactId);
    if (!content || !/^[a-f0-9]{64}$/.test(content.sha256)) invalid("Sampled Artifacts must remain available with a verified Content Descriptor.");
    results.push({ label: "", ...s, contentSha256: content.sha256,
      sourceArtifactId: input.experiment.manifest.inputSet.cases.find(c => c.caseId === t.caseId)!.inputArtifactId, variantId: t.variantId, caseId: t.caseId,
      operationRunId: t.operationRunId, workflowRunId: t.workflowRunId });
  }
  // Review seed is independent of the execution schedule seed.
  const prng = createPrng(protocol.seed);
  const items: ManualReviewItem[] = [];
  const add = (kind: ManualReviewItem["kind"], values: ReviewResult[], duplicateOf?: string) => {
    const ordered = protocol.randomized ? seededShuffle(values, prng) : values;
    const id = createHash("sha256").update(`${input.id}:${items.length}`).digest("hex").slice(0, 24);
    items.push({ id, kind, ...(duplicateOf ? { duplicateOf } : {}),
      results: ordered.map((r, index) => ({ ...r, label: index === 0 ? "A" : "B" })) });
  };
  for (const r of results) add("Acceptance", [r]);
  for (let i = 0; i < results.length; i++) for (let j = i + 1; j < results.length; j++) {
    if (results[i]!.caseId === results[j]!.caseId && results[i]!.variantId !== results[j]!.variantId) add("Pairwise", [results[i]!, results[j]!]);
  }
  const pair = items.find(i => i.kind === "Pairwise");
  if (!pair) invalid("The sample needs two distinct Variants of the same input case for a pairwise comparison.");
  add("Acceptance", items[0]!.results, items[0]!.id);
  add("Pairwise", pair.results, pair.id);
  return { id: input.id, experimentId: input.experiment.id, manifestFingerprint: input.experiment.manifestFingerprint,
    protocol, protocolFingerprint: reviewDigest(protocol), items: protocol.randomized ? seededShuffle(items, prng) : items,
    authority: input.authority, createdAt: input.createdAt };
}

export function validateManualJudgment(review: ManualReviewRecord, value: unknown): Pick<ManualJudgment, "itemId" | "supersedes" | "decision" | "ratings" | "reason"> {
  if (!value || typeof value !== "object") invalid("A judgment is required.");
  const j = value as ManualJudgment;
  const item = review.items.find(i => i.id === j.itemId);
  if (!item || !(j.supersedes === null || text(j.supersedes))) invalid("Pin an item and previous judgment (or null).");
  const reason = j.reason === undefined ? "" : j.reason;
  if (typeof reason !== "string" || reason.length > 4000) invalid("An optional judgment note must be a string of at most 4000 characters.");
  if (!(item.kind === "Pairwise" ? ["A", "B", "Tie", "Undecided"] : ["Accepted", "Rejected", "Undecided"]).includes(j.decision)) invalid("Decision does not match the review item kind.");
  if (!j.ratings || typeof j.ratings !== "object" || Array.isArray(j.ratings)
    || !isDeepStrictEqual(Object.keys(j.ratings).sort(), item.results.map(r => r.label).sort())) invalid("Provide ratings independently for each displayed result.");
  const ratings: ManualJudgment["ratings"] = {};
  for (const r of item.results) {
    const row = j.ratings[r.label];
    if (!row || typeof row !== "object" || Array.isArray(row)
      || !isDeepStrictEqual(Object.keys(row).sort(), review.protocol.rubric.criteria.map(c => c.id).sort())) invalid("All criteria must have explicit values; null records missing evidence.");
    ratings[r.label] = {};
    for (const c of review.protocol.rubric.criteria) {
      const v = row[c.id];
      if (v !== null && !c.anchors.some(a => a.value === v)) invalid("Ratings must use a declared anchor or null.");
      ratings[r.label]![c.id] = v!;
    }
  }
  return { itemId: item.id, supersedes: j.supersedes, decision: j.decision, ratings, reason: reason.trim() };
}

export function manualReviewReport(review: ManualReviewRecord, judgments: ManualJudgment[]) {
  const superseded = new Set(judgments.map(j => j.supersedes));
  const latest = judgments.filter(j => !superseded.has(j.id));
  const head = (id: string) => latest.find(j => j.itemId === id);
  const normalized = (item: ManualReviewItem, j: ManualJudgment) => ({
    decision: j.decision === "A" || j.decision === "B" ? item.results.find(r => r.label === j.decision)!.trialId : j.decision,
    ratings: Object.fromEntries(item.results.map(r => [r.trialId, j.ratings[r.label]])),
  });
  const consistency = review.items.filter(i => i.duplicateOf).map(i => {
    const original = review.items.find(o => o.id === i.duplicateOf)!;
    const a = head(original.id), b = head(i.id);
    const missing = !a || !b || a.decision === "Undecided" || b.decision === "Undecided"
      || [a, b].some(j => Object.values(j.ratings).some(row => Object.values(row).includes(null)));
    return { itemId: i.id, originalItemId: original.id, kind: i.kind, status: missing ? "Missing" :
      isDeepStrictEqual(normalized(original, a!), normalized(i, b!)) ? "Agreed" : "Disagreed" };
  });
  const measured = consistency.filter(c => c.status !== "Missing");
  return { plannedItems: review.items.length, judgedItems: latest.length, missingItems: review.items.filter(i => !head(i.id)).map(i => i.id),
    missingRatings: latest.reduce((n, j) => n + Object.values(j.ratings).reduce((m, row) => m + Object.values(row).filter(v => v === null).length, 0), 0),
    consistency, agreementNumerator: measured.filter(c => c.status === "Agreed").length, agreementDenominator: measured.length,
    agreementRate: measured.length ? measured.filter(c => c.status === "Agreed").length / measured.length : null,
    evidenceKind: review.protocol.purpose, qualityApproval: false as const };
}

/** Blinded item endpoint excludes identity and duplicate mapping; the audit endpoint preserves all provenance. */
export function manualReviewPresentation(review: ManualReviewRecord, itemId: string) {
  const item = review.items.find(i => i.id === itemId);
  if (!item) invalid("Unknown review item.");
  return { reviewId: review.id, itemId, kind: item.kind, protocolFingerprint: review.protocolFingerprint,
    purpose: review.protocol.purpose, rubric: review.protocol.rubric,
    blinded: review.protocol.blinded, randomized: review.protocol.randomized,
    results: item.results.map(r => ({ label: r.label, artifactId: r.artifactId, contentSha256: r.contentSha256, sourceArtifactId: r.sourceArtifactId,
      ...(!review.protocol.blinded ? { variantId: r.variantId, trialId: r.trialId, caseId: r.caseId } : {}) })) };
}
