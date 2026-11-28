import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import { createPostgresArtifactRepository } from "../../src/infrastructure/artifacts.js";
import { createPostgresAccessRepository } from "../../src/infrastructure/security.js";
import { hermesActions, type PlatformAction } from "../../src/security/access.js";

export const displayFixture = { displayName: "فاتورة الكهرباء", tags: ["البيت"],
  notes: '<img src=x onerror="globalThis.displayExecuted=true">', classifications: ["فواتير"] };
const empty = { displayName: "", tags: [], notes: "", classifications: [] };

/** Real Web → API → PostgreSQL command and denial boundaries. */
export async function verifyArtifactDisplay(input: {
  pool: Pool; baseUrl: string; cookie: string; first: string; second: string;
}) {
  const { pool, baseUrl, cookie, first, second } = input;
  const repository = createPostgresArtifactRepository(pool);
  const request = async (id: string, body?: unknown, key = randomUUID(), auth = cookie) => {
    const response = await fetch(`${baseUrl}/api/artifacts/${id}/display`, {
      method: body === undefined ? "GET" : "POST",
      headers: { cookie: auth, "content-type": "application/json", "idempotency-key": key },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, value: await response.json() };
  };
  const immutable = async () => (await pool.query(`SELECT to_jsonb(a) - 'resource_version' AS artifact,
    to_jsonb(d) AS descriptor, (SELECT jsonb_agg(to_jsonb(p)) FROM artifacts.operation_provenance p WHERE p.artifact_id=a.id) AS operation_provenance,
    (SELECT jsonb_agg(to_jsonb(i)) FROM ingestion.requests i WHERE i.artifact_id=a.id) AS ingestion
    FROM artifacts.artifacts a JOIN artifacts.content_descriptors d ON d.id=a.content_descriptor_id
    WHERE a.id=ANY($1::uuid[]) ORDER BY a.id`, [[first, second]])).rows;
  const runs = async () => (await pool.query(`SELECT to_jsonb(r) AS run, to_jsonb(s) AS selection
    FROM execution.operation_runs r JOIN execution.selection_decisions s ON s.operation_run_id=r.id
    WHERE r.input_artifact_id=ANY($1::uuid[]) ORDER BY r.id`, [[first,second]])).rows;
  const before = await immutable(), runBefore = await runs();
  assert.deepEqual((await request(first)).value.display, empty);
  assert.equal((await request(first, undefined, undefined, "")).status, 401);
  const key = randomUUID(), body = { expectedVersion: 1, display: displayFixture };
  const firstResult = await request(first, body, key);
  assert.equal(firstResult.status, 200, JSON.stringify(firstResult));
  assert.equal(firstResult.value.resourceVersion, 2);
  assert.deepEqual(firstResult.value.display, displayFixture);
  assert.deepEqual(await request(first, body, key), firstResult);
  assert.equal((await request(first, { ...body, expectedVersion: 2 }, key)).status, 409);
  assert.equal((await request(first, { ...body, display: empty }, key)).status, 409);
  assert.equal((await request(first, body)).status, 409);
  assert.deepEqual((await request(second)).value.display, empty);
  assert.deepEqual(await immutable(), before);
  assert.deepEqual(await runs(), runBefore);

  // Concurrent edits at one expectedVersion: exactly one commits.
  const races = await Promise.all([request(first, { expectedVersion: 2, display: displayFixture }),
    request(first, { expectedVersion: 2, display: empty })]);
  assert.deepEqual(races.map(r => r.status).sort(), [200,409]);
  // The original receipt is stable even after a subsequent successful command.
  assert.deepEqual(await request(first, body, key), firstResult);
  const identity = (await pool.query<{ client_identity_id: string }>(
    "SELECT client_identity_id FROM artifacts.display_command_results WHERE artifact_id=$1 LIMIT 1", [first])).rows[0]!.client_identity_id;
  const direct = { artifactId: first, clientIdentityId: identity, idempotencyKey: key,
    expectedVersion: 1, display: displayFixture, updatedAt: new Date() };
  assert.equal((await repository.updateArtifactDisplay(direct)).resourceVersion, 2);
  await assert.rejects(repository.updateArtifactDisplay({ ...direct, display: empty }), { code: "idempotency_key_conflict" });

  // Force a failure after the sidecar/version write but before receipt commit.
  const trigger = `display_rollback_${randomUUID().replaceAll("-", "")}`, rollbackKey = randomUUID();
  const snapshot = await repository.findArtifactDisplay(first);
  await pool.query(`CREATE FUNCTION artifacts.${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.idempotency_key='${rollbackKey}' THEN RAISE EXCEPTION 'test receipt failure'; END IF; RETURN NEW; END $$`);
  await pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON artifacts.display_command_results FOR EACH ROW EXECUTE FUNCTION artifacts.${trigger}()`);
  try {
    await assert.rejects(repository.updateArtifactDisplay({ ...direct, idempotencyKey: rollbackKey,
      expectedVersion: 3, display: { ...empty, notes: "rollback probe" } }), /test receipt failure/);
    assert.deepEqual(await repository.findArtifactDisplay(first), snapshot);
  } finally {
    await pool.query(`DROP TRIGGER ${trigger} ON artifacts.display_command_results`);
    await pool.query(`DROP FUNCTION artifacts.${trigger}()`);
  }
  for (const display of [{ ...empty, notes: "x".repeat(8001) }, { ...empty, tags: ["x".repeat(65)] },
    { ...empty, classifications: Array(33).fill("a") }, { ...empty, displayName: "x".repeat(201) },
    { ...empty, tags: ["duplicate","duplicate"] }, { ...empty, notes: "bad\u0000text" }, { ...empty, extra: true }]) {
    assert.equal((await request(first, { expectedVersion: 3, display })).status, 400);
  }
  // Recover the gap between Artifacts' commit and Control Plane completion.
  await pool.query("UPDATE control_plane.command_receipts SET result=NULL WHERE command_type='UpdateArtifactDisplay' AND idempotency_key=$1 AND client_identity_id=$2", [key,identity]);
  assert.deepEqual(await request(first, body, key), firstResult);
  const credential = randomUUID();
  await createPostgresAccessRepository(pool).bootstrapClientIdentity({ displayName: "T125 Hermes denial",
    channelKind: "hermes", instanceId: randomUUID(), clientCredential: credential,
    channelActions: hermesActions, grantedActions: hermesActions, policyActions: hermesActions, now: new Date(), createId: randomUUID });
  const api = process.env.API_INTERNAL_URL!;
  const sessionResponse = await fetch(`${api}/owner/sessions`, { method: "POST",
    headers: { authorization: `ClientCredential ${credential}`, "idempotency-key": randomUUID() } });
  assert.equal(sessionResponse.status, 201);
  const session = await sessionResponse.json();
  for (const method of ["GET", "POST"]) {
    const denial = await fetch(`${api}/artifacts/${first}/display`, { method,
      headers: { authorization: `Bearer ${session.sessionToken}`, "content-type": "application/json", "idempotency-key": randomUUID() },
      ...(method === "POST" ? { body: JSON.stringify({ expectedVersion: 3, display: empty }) } : {}) });
    assert.equal(denial.status, 403);
  }
  const audit = await pool.query(`SELECT action, cause_chain FROM control_plane.audit_events
    WHERE action IN ('GetArtifactDisplay','UpdateArtifactDisplay') AND $1=ANY(cause_chain)`, [first]);
  assert(audit.rowCount! > 0);
  assert(!JSON.stringify(audit.rows).includes(displayFixture.notes));
  assert(!JSON.stringify(audit.rows).includes(displayFixture.displayName));
  await repository.requestDeletion({ artifactId: first, clientIdentityId: identity, idempotencyKey: randomUUID(),
    expectedVersion: 3, reason: "T125 lifecycle", requestedAt: new Date(), purgeEligibleAt: new Date(Date.now()+60_000) });
  assert.equal((await request(first)).value.disposition, "Deletion Requested");
  assert.equal((await request(first, { expectedVersion: 4, display: empty })).status, 409);
  assert.equal((await repository.findAvailableArtifact(first)), null);
  await repository.restoreArtifact({ artifactId: first, clientIdentityId: identity, idempotencyKey: randomUUID(),
    expectedVersion: 4, reason: "T125 restore", restoredAt: new Date() });
  assert.equal((await request(first, { expectedVersion: 5, display: displayFixture })).status, 200);
  await repository.requestDeletion({ artifactId: first, clientIdentityId: identity, idempotencyKey: randomUUID(),
    expectedVersion: 6, reason: "T125 tombstone", requestedAt: new Date(), purgeEligibleAt: new Date() });
  const purged = await repository.purgeArtifact({ artifactId: first, clientIdentityId: identity, expectedVersion: 7,
    reason: "T125 shared bytes", purgedAt: new Date(), allowBeforeEligibleAt: true,
    deletePayload: async () => { throw new Error("Shared payload must not be removed"); } });
  assert.equal("payloadPurged" in purged && purged.payloadPurged, false);
  const tombstone = await request(first);
  assert.equal(tombstone.value.disposition, "Deleted");
  assert.deepEqual(tombstone.value.display, displayFixture);
  assert(!tombstone.value.allowedActions.includes("UpdateArtifactDisplay"));
  assert.equal((await request(first, { expectedVersion: 8, display: empty })).status, 409);
  assert.equal(await repository.findAvailableArtifact(first), null);
  assert(await repository.findAvailableArtifact(second));
}

export async function verifyArtifactDisplayUpgrade() {
  const admin = new Pool({ connectionString: process.env.DATABASE_URL });
  const url = new URL(process.env.DATABASE_URL!); url.pathname = `/display_upgrade_${randomUUID().replaceAll("-", "")}`;
  const pool = new Pool({ connectionString: url.toString() });
  try {
    await admin.query(`CREATE DATABASE "${url.pathname.slice(1)}"`);
    const directory = new URL("../../src/infrastructure/migrations/", import.meta.url);
    for (const file of (await readdir(directory)).filter(f => f.endsWith(".sql") && f < "0062").sort()) {
      await pool.query(await readFile(new URL(file, directory), "utf8"));
    }
    const migration = await readFile(new URL("0062_artifact_display.sql", directory), "utf8");
    const actions = /VALUES\(ARRAY\[(.*?)\]::text\[\]/s.exec(migration)![1]!.match(/'([^']+)'/g)!.map(s=>s.slice(1,-1)) as PlatformAction[];
    const repo = createPostgresAccessRepository(pool), ids: string[] = [];
    for (const [kind, allowed, expiry] of [["web",actions,false],["web",["GetArtifact"],false],["hermes",hermesActions,false],["web",actions,true]] as const) {
      const instanceId = randomUUID();
      await repo.bootstrapClientIdentity({ displayName:"Upgrade fixture",channelKind:kind,instanceId,
        clientCredential:randomUUID(),channelActions:allowed,grantedActions:allowed,policyActions:allowed,now:new Date(),createId:randomUUID });
      const id = (await pool.query<{ id: string }>("SELECT id FROM security.client_identities WHERE instance_id=$1",[instanceId])).rows[0]!.id;
      ids.push(id);
      if (expiry) await pool.query("UPDATE security.authorization_grants SET expires_at=now()+interval '1 day' WHERE client_identity_id=$1",[id]);
    }
    const legacy = randomUUID(), descriptor = randomUUID();
    await pool.query("INSERT INTO artifacts.payload_objects(sha256,storage_key,size_bytes,created_at) VALUES($1,'test-display-legacy',1,now())", ["a".repeat(64)]);
    await pool.query("INSERT INTO artifacts.content_descriptors(id,media_type,size_bytes,sha256,created_at) VALUES($1,'application/pdf',1,$2,now())", [descriptor,"a".repeat(64)]);
    await pool.query("INSERT INTO artifacts.artifacts(id,content_descriptor_id,disposition,created_at) VALUES($1,$2,'Available',now())",[legacy,descriptor]);
    await pool.query(migration);
    const artifacts = createPostgresArtifactRepository(pool);
    assert.deepEqual((await artifacts.findArtifactDisplay(legacy))!.display,empty);
    assert.equal((await artifacts.findArtifactDisplay(legacy))!.resourceVersion,1);
    for (let i=0;i<ids.length;i++) {
      const row=(await pool.query(`SELECT i.channel_actions,g.granted_actions,p.allowed_actions FROM security.client_identities i
        JOIN security.authorization_grants g ON g.client_identity_id=i.id JOIN security.authorization_policies p ON p.client_identity_id=i.id WHERE i.id=$1`,[ids[i]])).rows[0]!;
      for (const values of Object.values(row) as string[][]) assert.equal(values.includes("UpdateArtifactDisplay"),i===0);
    }
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM artifacts.display_records")).rows[0].n,0);
    await artifacts.updateArtifactDisplay({artifactId:legacy,clientIdentityId:ids[0]!,idempotencyKey:randomUUID(),expectedVersion:1,display:displayFixture,updatedAt:new Date()});
    assert.deepEqual((await artifacts.findArtifactDisplay(legacy))!.display,displayFixture);
  } finally { await pool.end(); await admin.end(); }
}
