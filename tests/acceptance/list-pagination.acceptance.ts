import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { createListPagination, PaginationError } from "../../src/shared/list-pagination.js";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { suiteTests } from "./suite.js";
import { createPostgresAccessRepository } from "../../src/infrastructure/security.js";
import { createPostgresBackupRepository } from "../../src/infrastructure/backup.js";
import { HttpHermesPlatformClient } from "../../src/hermes/platform-client.js";
import { collectListPages } from "../../src/web/public/list-pages.js";
import type { PlatformAction } from "../../src/security/access.js";

const test = suiteTests("integration");

test("#131 PostgreSQL/HTTP bounded lists freeze admission, reauthorize cursors and paginate client filters", async t => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const api = process.env.API_INTERNAL_URL!;
  const actions: PlatformAction[] = ["OpenOwnerSession", "GetClientCapabilities", "ListBackups", "ListRestores",
    "ListEasyModeGrants", "GetOwnerActionRequest", "GetResultSelections", "GetSelectionRecommendation", "GetRecoveryAttempt",
    "CreateIngestionSession", "UploadIngestionPayload", "FinalizeIngestion"];
  const backups: string[] = [];
  const requests: string[] = [];
  const restores: string[] = [];
  const grants: string[] = [];
  const experimentId = randomUUID();
  const ingestionId = randomUUID();
  t.after(async () => {
    try {
      await pool.query("DELETE FROM ingestion.recovery_attempts WHERE ingestion_request_id=$1", [ingestionId]);
      await pool.query("DELETE FROM ingestion.requests WHERE id=$1", [ingestionId]);
      await pool.query("DELETE FROM experiments.selection_recommendations WHERE experiment_id=$1", [experimentId]);
      await pool.query("DELETE FROM experiments.result_selections WHERE experiment_id=$1", [experimentId]);
      await pool.query("DELETE FROM experiments.experiments WHERE id=$1", [experimentId]);
      await pool.query("DELETE FROM control_plane.restores WHERE id=ANY($1::uuid[])", [restores]);
      await pool.query("DELETE FROM security.easy_mode_grants WHERE id=ANY($1::uuid[])", [grants]);
      await pool.query("DELETE FROM control_plane.backups WHERE id=ANY($1::uuid[])", [backups]);
      await pool.query("DELETE FROM control_plane.owner_action_requests WHERE id=ANY($1::uuid[])", [requests]);
    } finally { await pool.end(); }
  });
  async function session(channelKind = "web") {
    const credential = `pagination-${randomUUID()}`;
    await createPostgresAccessRepository(pool).bootstrapClientIdentity({ displayName: "Pagination fixture", channelKind,
      instanceId: randomUUID(), clientCredential: credential, grantedActions: actions, policyActions: actions,
      channelActions: actions, now: new Date(), createId: randomUUID });
    const response = await fetch(`${api}/owner/sessions`, { method: "POST", headers: {
      authorization: `ClientCredential ${credential}`, "idempotency-key": randomUUID(),
    } });
    assert.equal(response.status, 201);
    const value = await response.json();
    return { identity: value.clientIdentity.id as string, token: value.sessionToken as string, credential };
  }
  const owner = await session();
  const other = await session();
  async function get(path: string, token = owner.token) {
    return fetch(`${api}${path}`, { headers: { authorization: `Bearer ${token}` } });
  }
  async function page(path: string) {
    const response = await get(path);
    assert.equal(response.status, 200, `${path.split("?")[0]}: ${await response.clone().text()}`);
    return response.json();
  }
  await pool.query(`INSERT INTO experiments.experiments (id,name,status,manifest,manifest_fingerprint,created_at)
    VALUES ($1,'Pagination fixture','Planned','{}','fixture',now())`, [experimentId]);
  await pool.query(`INSERT INTO ingestion.requests
    (id,client_identity_id,original_name,declared_media_type,expected_size_bytes,expected_sha256,quarantine_key,status,created_at)
    VALUES ($1::uuid,$2,'pagination.pdf','application/pdf',1,$3,$1::text,'AwaitingUpload',now())`, [ingestionId, owner.identity, "a".repeat(64)]);
  // Empty and final pages preserve each endpoint's named envelope.
  for (const [path, key] of [[`/experiments/${experimentId}/selections`, "selections"],
    [`/experiments/${experimentId}/recommendations`, "recommendations"],
    [`/ingestion-requests/${ingestionId}/recovery-attempts`, "attempts"]] as const) {
    assert.deepEqual(await page(path), { [key]: [], nextCursor: null });
  }
  for (const [path, key] of [["/restores", "restores"], ["/easy-mode-grants", "grants"]] as const) {
    const value = await page(`${path}?limit=1`);
    assert(Array.isArray(value[key]));
    assert(value[key].length <= 1);
    assert(value.nextCursor === null || typeof value.nextCursor === "string");
  }
  // One real, valid tiny Artifact satisfies the existing selection/retention guard.
  // This is local PDF construction and ingestion; it invokes no inference model.
  const pdf = execFileSync("/opt/pypdf/bin/python", ["-c",
    "import io,sys; from pypdf import PdfWriter; w=PdfWriter(); w.add_blank_page(width=72,height=72); b=io.BytesIO(); w.write(b); sys.stdout.buffer.write(b.getvalue())"]);
  async function command(path: string, method: string, body?: BodyInit, contentType = "application/json") {
    const response = await fetch(`${api}${path}`, { method, ...(body === undefined ? {} : { body }), headers: {
      authorization: `Bearer ${owner.token}`, "idempotency-key": randomUUID(), "content-type": contentType,
    } });
    assert(response.ok, `${path}: ${response.status} ${await response.clone().text()}`);
    return response.json();
  }
  const source = await command("/ingestion-sessions", "POST", JSON.stringify({ originalName: "pagination-fixture.pdf",
    declaredMediaType: "application/pdf", expectedSizeBytes: pdf.length, expectedSha256: createHash("sha256").update(pdf).digest("hex") }));
  await command(`/ingestion-requests/${source.id}/content`, "PUT", new Uint8Array(pdf), "application/pdf");
  const accepted = await command(`/ingestion-requests/${source.id}/finalize`, "POST");
  const artifactId = accepted.artifact.id;
  // Same-timestamp, scoped lists use the same bounded repository path, not model processing.
  const selectionIds: string[] = [];
  const attemptIds: string[] = [];
  const recommendationIds: string[] = [];
  const azure = (await pool.query<{ id: string }>(`SELECT provider_revision_id AS id FROM providers.capability_bindings
    WHERE adapter_id='azure-document-intelligence' LIMIT 1`)).rows[0]!.id;
  for (let index = 0; index < 3; index++) {
    const selectionId = randomUUID(); selectionIds.push(selectionId);
    await pool.query(`INSERT INTO experiments.result_selections
      (id,experiment_id,variant_id,artifact_id,target_purpose,selected_by,authority,reason,created_at)
      VALUES ($1,$2,'fixture',$3,'integration',$4,'{}','Pagination fixture','2026-01-01')`,
      [selectionId, experimentId, artifactId, owner.identity]);
    const recommendationId = randomUUID(); recommendationIds.push(recommendationId);
    await pool.query(`INSERT INTO experiments.selection_recommendations
      (id,experiment_id,variant_id,artifact_id,target_purpose,recommended_by,authority,reason,created_at)
      VALUES ($1,$2,'fixture',$3,'integration',$4,'{}','Pagination fixture','2026-01-01')`,
      [recommendationId, experimentId, artifactId, owner.identity]);
    const attemptId = randomUUID(); attemptIds.push(attemptId);
    await pool.query(`INSERT INTO ingestion.recovery_attempts
      (id,ingestion_request_id,tool,tool_version,budget,outcome,redacted_evidence,created_at)
      VALUES ($1,$2,'qpdf','fixture','{}','RecoveryFailed','{}','2026-01-01')`, [attemptId, ingestionId]);
    const restoreId = randomUUID(); restores.push(restoreId);
    await pool.query(`INSERT INTO control_plane.restores
      (id,client_identity_id,source_backup_directory,status,phase,created_at)
      VALUES ($1,$2,'/fixture/no-payload','Failed','Failed','2026-01-01')`, [restoreId, owner.identity]);
    const grantId = randomUUID(); grants.push(grantId);
    await pool.query(`INSERT INTO security.easy_mode_grants
      (id,provider_revision_id,capability_id,data_category,region,created_by,created_at)
      VALUES ($1,$2,'ExtractDigitalPdf','application/pdf','fixture',$3,'2026-01-01')`, [grantId, azure, owner.identity]);
  }
  for (const [path, key, ids] of [
    [`/experiments/${experimentId}/selections?limit=2`, "selections", selectionIds],
    [`/experiments/${experimentId}/recommendations?limit=2`, "recommendations", recommendationIds],
    [`/ingestion-requests/${ingestionId}/recovery-attempts?limit=2`, "attempts", attemptIds],
    ["/restores?limit=2", "restores", restores], ["/easy-mode-grants?limit=2", "grants", grants],
  ] as const) {
    const values = await collectListPages<{ id: string }>(path, key, value => page(value));
    assert.deepEqual(values.filter(value => ids.includes(value.id)).map(value => value.id), [...ids].reverse());
  }
  const scoped = await page(`/experiments/${experimentId}/selections?limit=1`);
  assert.equal((await get(`/experiments/${randomUUID()}/selections?limit=1&cursor=${scoped.nextCursor}`)).status, 400);
  const grantFirst = await page("/easy-mode-grants?limit=1");
  await pool.query("UPDATE security.easy_mode_grants SET revoked_at=now() WHERE id=$1", [grants[1]]);
  const grantNext = await page(`/easy-mode-grants?limit=1&cursor=${grantFirst.nextCursor}`);
  assert.equal(grantNext.grants[0].id, grants[1]);
  assert(grantNext.grants[0].revokedAt, "revocation is read live, not frozen in the cursor");
  async function backup() {
    const id = randomUUID(); backups.push(id);
    await pool.query(`INSERT INTO control_plane.backups (id,client_identity_id,status,backup_directory,created_at)
      VALUES ($1,$2,'Failed','/fixture/no-payload','2026-01-01T00:00:00.123456Z')`, [id, owner.identity]);
    return id;
  }
  for (let index = 0; index < 5; index++) await backup();
  const first = await page("/backups?limit=2");
  assert.deepEqual(first.backups.map((row: { id: string }) => row.id), backups.slice(-2).reverse());
  assert(first.nextCursor);
  const next = `/backups?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`;
  const late = await backup(); // Even a backdated insert is outside this walk.
  const deleted = backups[2]!;
  await pool.query("DELETE FROM control_plane.backups WHERE id=$1", [deleted]);
  const remaining = await collectListPages<{ id: string }>(next, "backups", path => page(path));
  const actual = [...first.backups, ...remaining].map((row: { id: string }) => row.id);
  assert.deepEqual(actual.filter(id => backups.includes(id)), backups.filter(id => id !== deleted && id !== late).reverse());
  assert.equal(new Set(actual).size, actual.length);
  const { listBackupRecordsPage } = createPostgresBackupRepository(pool);
  assert(listBackupRecordsPage);
  let now = Date.now();
  const paginate = createListPagination(randomBytes(32), () => new Date(now));
  const scope = { resource: "backups", identity: owner.identity };
  const expiring = await paginate({ limit: 1 }, scope, window => listBackupRecordsPage(window));
  assert(expiring.nextCursor);
  now += 86_400_001;
  await assert.rejects(paginate({ limit: 1, cursor: expiring.nextCursor }, scope,
    window => listBackupRecordsPage(window)), PaginationError);
  const last = await listBackupRecordsPage({ limit: 2, boundary: "0", after: "0" });
  assert.deepEqual(last.items, []);
  assert(!JSON.stringify(first).includes("page_ordinal"));
  assert(!JSON.stringify(first).includes("boundary"));
  for (const path of ["/backups?limit=0", "/backups?limit=101", "/backups?limit=1.5", "/backups?limit=1e1",
    "/backups?limit=", "/backups?limit=1&limit=2", "/backups?cursor=", "/backups?cursor=x",
    `/backups?limit=3&cursor=${first.nextCursor}`, `/restores?limit=2&cursor=${first.nextCursor}`,
    `/backups?limit=2&cursor=${first.nextCursor.slice(0, -8)}aaaaaaaa`]) {
    const response = await get(path);
    assert.equal(response.status, 400, path.split("&cursor=")[0]);
    assert.equal((await response.json()).error.code, "invalid_page_request");
  }
  assert.equal((await get(next, other.token)).status, 400, "a cursor cannot move to a different Client Identity");
  await pool.query("UPDATE security.authorization_grants SET granted_actions=ARRAY['OpenOwnerSession'] WHERE client_identity_id=$1", [owner.identity]);
  assert.equal((await get(next)).status, 403, "current grant is checked on every page");
  await pool.query("UPDATE security.authorization_grants SET granted_actions=$2::text[] WHERE client_identity_id=$1", [owner.identity, actions]);
  assert.equal((await get(next)).status, 200);
  // The filter stays part of the encrypted cursor context. Values are live.
  for (const status of ["Rejected", "Rejected", "Rejected", "Approved"]) {
    const id = randomUUID(); requests.push(id);
    await pool.query(`INSERT INTO control_plane.owner_action_requests
      (id,action_type,target_resource,proposed_change,reason,requested_by,authority,status,created_at)
      VALUES ($1,'Fixture','fixture','{}','Pagination integration',$2,'{}',$3,'2026-01-01')`, [id, owner.identity, status]);
  }
  const filtered = await page("/owner-action-requests?limit=1&status=Rejected");
  assert.equal(filtered.requests[0].id, requests[2]);
  assert(filtered.nextCursor);
  const different = await get(`/owner-action-requests?limit=1&status=Approved&cursor=${filtered.nextCursor}`);
  assert.equal(different.status, 400);
  assert.equal((await get("/owner-action-requests?status=unknown")).status, 400);
  await pool.query("UPDATE control_plane.owner_action_requests SET status='Approved' WHERE id=$1", [requests[1]]);
  const rest = await page(`/owner-action-requests?limit=1&status=Rejected&cursor=${filtered.nextCursor}`);
  assert.equal(rest.requests[0].id, requests[0]);
  const hermes = await session("hermes");
  const client = new HttpHermesPlatformClient({ apiUrl: api, clientCredential: hermes.credential });
  // Force two pages through the actual client and HTTP adapter, then change filter.
  for (let index = 0; index < 51; index++) {
    const id = randomUUID(); requests.push(id);
    await pool.query(`INSERT INTO control_plane.owner_action_requests
      (id,action_type,target_resource,proposed_change,reason,requested_by,authority,status,created_at)
      VALUES ($1,'Fixture','fixture','{}','Pagination client',$2,'{}','Rejected',now())`, [id, owner.identity]);
  }
  const clientRejected = await client.listOwnerActionRequests({ status: "Rejected" });
  assert(clientRejected.some(row => row.id === requests[0]));
  assert(clientRejected.length >= 53);
  const clientApproved = await client.listOwnerActionRequests({ status: "Approved" });
  assert(clientApproved.some(row => row.id === requests[1]));
  assert(clientApproved.every(row => row.status === "Approved"));
  assert.equal(new Set(clientRejected.map(row => row.id)).size, clientRejected.length);
  assert.equal((await page("/owner-action-requests?status=Rejected")).requests.length, 50);
  assert.equal((await page("/owner-action-requests?status=Rejected&limit=100")).nextCursor, null);
  const publicFiles = await fetch(`${process.env.WEB_BASE_URL ?? "http://web:8080"}/list-pages.js`);
  assert.equal(publicFiles.status, 200);
  assert((await publicFiles.text()).includes("collectListPages"));
});


test("#131 migration preserves existing records, timestamp ties and owned sequence allocation", async t => {
  const url = new URL(process.env.DATABASE_URL!);
  const name = `pagination_upgrade_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: url.toString() });
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: url.toString() });
  let passed = false;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    const directory = new URL("../../src/infrastructure/migrations/", import.meta.url);
    for (const file of (await readdir(directory)).filter(file => file.endsWith(".sql") && file < "0067").sort()) {
      await pool.query(await readFile(new URL(file, directory), "utf8"));
    }
    await createPostgresAccessRepository(pool).bootstrapClientIdentity({ displayName: "Pagination migration fixture", channelKind: "web",
      instanceId: randomUUID(), clientCredential: `fixture-${randomUUID()}`, grantedActions: ["OpenOwnerSession"],
      policyActions: ["OpenOwnerSession"], channelActions: ["OpenOwnerSession"], now: new Date(), createId: randomUUID });
    const identity = (await pool.query<{ id: string }>("SELECT id FROM security.client_identities LIMIT 1")).rows[0]!.id;
    const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
    for (const id of [...ids].reverse()) await pool.query(`INSERT INTO control_plane.backups
      (id,client_identity_id,status,backup_directory,created_at) VALUES($1,$2,'Failed','/fixture/no-payload','2026-01-01')`, [id, identity]);
    const before = await pool.query("SELECT to_jsonb(b) AS record FROM control_plane.backups b ORDER BY id");
    await pool.query(await readFile(new URL("0067_list_pagination.sql", directory), "utf8"));
    const after = await pool.query("SELECT to_jsonb(b)-'page_ordinal' AS record FROM control_plane.backups b ORDER BY id");
    assert.deepEqual(after.rows, before.rows);
    assert.deepEqual((await pool.query("SELECT id FROM control_plane.backups ORDER BY page_ordinal")).rows.map(r => r.id), ids);
    const id = randomUUID();
    const inserted = await pool.query(`INSERT INTO control_plane.backups
      (id,client_identity_id,status,backup_directory,created_at) VALUES($1,$2,'Failed','/fixture/no-payload','2025-01-01') RETURNING page_ordinal`, [id, identity]);
    assert.equal(inserted.rows[0].page_ordinal, "4");
    await assert.rejects(pool.query("UPDATE control_plane.backups SET page_ordinal=5 WHERE id=$1", [id]), /admission order is immutable/);
    passed = true;
  } finally {
    await pool.end();
    if (passed) await admin.query(`DROP DATABASE "${name}"`);
    else t.diagnostic(`Retained #131-owned failed migration fixture database: ${name}`);
    await admin.end();
  }
});
