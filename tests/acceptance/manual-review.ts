import { collectListPages } from "../../src/web/public/list-pages.js";
import { readFile, readdir } from "node:fs/promises";
import { createPostgresAccessRepository } from "../../src/infrastructure/security.js";
import type { PlatformAction } from "../../src/security/access.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { HttpHermesPlatformClient } from "../../src/hermes/platform-client.js";
import type { ExperimentView } from "../../src/experiments/types.js";
import type { ManualReviewRecord, ManualReviewProtocol, ManualJudgment } from "../../src/experiments/manual-review.js";

/** Synthetic judgments explicitly test the contract; they never constitute Owner quality evidence. */
export async function verifyManualReview(input: { baseUrl: string; sessionCookie: string; experiment: ExperimentView }) {
  const headers = { cookie: input.sessionCookie, "content-type": "application/json" };
  const request = async (path: string, body?: unknown, key: string = randomUUID()) => fetch(`${input.baseUrl}/api${path}`, {
    headers: { ...headers, "idempotency-key": key }, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
  const json = async (path: string, body?: unknown, key?: string) => {
    const response = await request(path, body, key); assert(response.ok, `${path}: ${response.status} ${await response.clone().text()}`); return response.json();
  };
  const sample = input.experiment.trials.map(t => ({ trialId: t.id, artifactId: t.executionOutcome!.outputArtifacts!.find(o => o.port === "documentIr")!.artifactId }));
  const protocol: ManualReviewProtocol = { revision: "acceptance-fixture-129-v1", purpose: "IntegrationFixture", seed: "review-independent-129",
    blinded: true, randomized: true, sample,
    rubric: { revision: "fixture-fidelity-v1", criteria: [{ id: "fidelity", instruction: "Preserve source meaning and numbers",
      anchors: [{ value: "insufficient", description: "Meaning or number changed" }, { value: "sufficient", description: "Meaning and numbers preserved" }] }] } };
  const catalogBefore = await json(`/provider-catalog?capability=${input.experiment.manifest.evaluationTarget}`);
  const selectionsBefore = await json(`/experiments/${input.experiment.id}/selections`);
  const key = randomUUID();
  const review: ManualReviewRecord = await json(`/experiments/${input.experiment.id}/manual-reviews`, { protocol }, key);
  assert.equal(review.manifestFingerprint, input.experiment.manifestFingerprint);
  assert.equal(review.protocol.purpose, "IntegrationFixture"); assert.equal(review.items.length, 5);
  assert(review.authority.clientIdentityId); assert(review.authority.authorizationGrantId);
  assert.equal((await json(`/experiments/${input.experiment.id}/manual-reviews`, { protocol }, key)).id, review.id);
  assert.equal((await request(`/experiments/${input.experiment.id}/manual-reviews`, { protocol: { ...protocol, seed: "changed" } }, key)).status, 409);
  assert.equal((await request(`/experiments/${input.experiment.id}/manual-reviews`, { protocol: { ...protocol, sample: [{ ...sample[0], artifactId: "unrelated" }, sample[1]] } })).status, 400);
  let audit = await json(`/manual-reviews/${review.id}`);
  assert.equal(audit.report.agreementRate, null); assert.equal(audit.report.missingItems.length, 5);
  const judgments: ManualJudgment[] = [];
  for (const item of review.items) {
    const display = await json(`/manual-reviews/${review.id}/items/${item.id}`);
    assert(!("duplicateOf" in display)); assert(!("trialId" in display.results[0])); assert(!("variantId" in display.results[0]));
    const judgment = { itemId: item.id, supersedes: null, decision: item.kind === "Pairwise"
      ? item.results.find(r => r.trialId === sample[0]!.trialId)!.label : "Rejected",
      ratings: Object.fromEntries(item.results.map(r => [r.label, { fidelity: "sufficient" }])),
      ...(judgments.length === 0 ? {} : { reason: judgments.length === 1 ? "  " : "Integration fixture only; no real Owner judgment." }) };
    const judgmentKey = randomUUID();
    const saved: ManualJudgment = await json(`/manual-reviews/${review.id}/judgments`, { judgment }, judgmentKey);
    if (judgments.length < 2) assert.equal(saved.reason, "");
    assert(saved.authority.clientIdentityId); assert(saved.createdAt);
    assert.equal((await json(`/manual-reviews/${review.id}/judgments`, { judgment }, judgmentKey)).id, saved.id);
    judgments.push(saved);
  }
  audit = await json(`/manual-reviews/${review.id}`);
  assert.equal(audit.report.agreementRate, 1); assert.equal(audit.report.agreementDenominator, 2);
  const repeated = review.items.find(i => i.kind === "Acceptance" && i.duplicateOf)!;
  const old = judgments.find(j => j.itemId === repeated.id)!;
  const revision = { itemId: old.itemId, supersedes: old.id, decision: "Accepted", ratings: old.ratings, reason: "Fixture intentional contradiction; preserve both revisions." };
  const revisionKey = randomUUID();
  const revised = await json(`/manual-reviews/${review.id}/judgments`, { judgment: revision }, revisionKey);
  assert.equal((await json(`/manual-reviews/${review.id}/judgments`, { judgment: revision }, revisionKey)).id, revised.id);
  assert.equal((await request(`/manual-reviews/${review.id}/judgments`, { judgment: revision })).status, 409);
  audit = await json(`/manual-reviews/${review.id}`);
  assert.equal(audit.judgments.length, 6); assert.equal(audit.report.agreementRate, 0.5);
  const missing = { ...revision, supersedes: revised.id, ratings: { A: { fidelity: null } }, reason: "Fixture explicitly missing rating." };
  const concurrent = await Promise.all([request(`/manual-reviews/${review.id}/judgments`, { judgment: missing }), request(`/manual-reviews/${review.id}/judgments`, { judgment: missing })]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [201, 409]);
  audit = await json(`/manual-reviews/${review.id}`);
  assert.equal(audit.report.missingRatings, 1); assert.equal(audit.report.agreementDenominator, 1);
  assert.equal(audit.report.qualityApproval, false); assert.equal(audit.judgments.length, 7);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const rows = await pool.query("SELECT record FROM experiments.manual_judgments WHERE review_id=$1 ORDER BY sequence DESC", [review.id]);
    assert.deepEqual(rows.rows.map(r => r.record), audit.judgments);
    const continued = await collectListPages<ManualJudgment>(`/manual-reviews/${review.id}?limit=2`, "judgments", path => json(path));
    assert.deepEqual(continued, audit.judgments);
    const firstPage = await json(`/manual-reviews/${review.id}?limit=2`);
    assert(firstPage.nextCursor);
    assert.equal((await request(`/manual-reviews/${review.id}?limit=3&cursor=${firstPage.nextCursor}`)).status, 400);
    const saved = await pool.query("SELECT record FROM experiments.manual_reviews WHERE id=$1", [review.id]);
    const { commandReceipt: _receipt, ...storedReview } = review as ManualReviewRecord & { commandReceipt?: unknown };
    assert.deepEqual(saved.rows[0].record, storedReview);
    // Recover after the domain commit, before Control Plane stores its result.
    for (const [type, commandKey] of [["CreateManualReview", key], ["RecordManualJudgment", revisionKey]]) {
      await pool.query("UPDATE control_plane.command_receipts SET result=NULL WHERE command_type=$1 AND idempotency_key=$2 AND client_identity_id=$3",
        [type, commandKey, review.authority.clientIdentityId]);
    }
    assert.equal((await json(`/experiments/${input.experiment.id}/manual-reviews`, { protocol }, key)).id, review.id);
    assert.equal((await json(`/manual-reviews/${review.id}/judgments`, { judgment: revision }, revisionKey)).id, revised.id);
    assert.equal((await json(`/manual-reviews/${review.id}`)).judgments.length, 7);

  } finally { await pool.end(); }
  const hermes = new HttpHermesPlatformClient({ apiUrl: process.env.API_INTERNAL_URL ?? "http://api:3000", clientCredential: process.env.HERMES_CLIENT_CREDENTIAL ?? "local-hermes-development-credential" });
  const token = await hermes.ensureSession();
  for (const path of [`/experiments/${input.experiment.id}/manual-reviews`, `/manual-reviews/${review.id}/judgments`]) {
    const denied = await fetch(`${process.env.API_INTERNAL_URL ?? "http://api:3000"}${path}`, { method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify({ protocol, judgment: revision }) });
    assert.equal(denied.status, 403);
  }
  assert.deepEqual((await json(`/provider-catalog?capability=${input.experiment.manifest.evaluationTarget}`)).defaults, catalogBefore.defaults);
  assert.deepEqual(await json(`/experiments/${input.experiment.id}/selections`), selectionsBefore);
  return { reviewId: review.id, protocolFingerprint: review.protocolFingerprint, report: audit.report, judgmentRevisions: audit.judgments.length,
    evidenceKind: "IntegrationFixture", ownerQualityValidation: false };
}


export async function verifyManualReviewUpgrade() {
  const admin = new Pool({ connectionString: process.env.DATABASE_URL });
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/manual_review_upgrade_${randomUUID().replaceAll("-", "")}`;
  const pool = new Pool({ connectionString: url.toString() });
  try {
    await admin.query(`CREATE DATABASE "${url.pathname.slice(1)}"`);
    const directory = new URL("../../src/infrastructure/migrations/", import.meta.url);
    for (const file of (await readdir(directory)).filter(f => f.endsWith(".sql") && f < "0066").sort()) {
      await pool.query(await readFile(new URL(file, directory), "utf8"));
    }
    const migration = await readFile(new URL("0066_manual_review.sql", directory), "utf8");
    const actions = /VALUES\(ARRAY\[(.*?)\]::text\[\]/s.exec(migration)![1]!.match(/'([^']+)'/g)!.map(s => s.slice(1, -1)) as PlatformAction[];
    const ids: string[] = [];
    for (const [kind, allowed, expiry] of [["web", actions, false], ["web", ["GetExperiment"] as PlatformAction[], false], ["hermes", actions, false], ["web", actions, true]] as const) {
      const instanceId = randomUUID();
      await createPostgresAccessRepository(pool).bootstrapClientIdentity({ displayName: "T129 upgrade fixture", channelKind: kind, instanceId,
        clientCredential: randomUUID(), channelActions: allowed, grantedActions: allowed, policyActions: allowed, now: new Date(), createId: randomUUID });
      const id = (await pool.query<{ id: string }>("SELECT id FROM security.client_identities WHERE instance_id=$1", [instanceId])).rows[0]!.id;
      ids.push(id);
      if (expiry) await pool.query("UPDATE security.authorization_grants SET expires_at=now()+interval '1 day' WHERE client_identity_id=$1", [id]);
    }
    await pool.query(migration);
    for (let i = 0; i < ids.length; i++) {
      const row = (await pool.query(`SELECT i.channel_actions,g.granted_actions,p.allowed_actions FROM security.client_identities i
        JOIN security.authorization_grants g ON g.client_identity_id=i.id JOIN security.authorization_policies p ON p.client_identity_id=i.id WHERE i.id=$1`, [ids[i]])).rows[0]!;
      for (const values of Object.values(row) as string[][]) for (const action of ["CreateManualReview", "GetManualReview", "RecordManualJudgment"]) assert.equal(values.includes(action), i === 0);
    }
  } finally {
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS "${url.pathname.slice(1)}" WITH (FORCE)`);
    await admin.end();
  }
}
