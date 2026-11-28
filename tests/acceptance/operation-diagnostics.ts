import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { createPostgresAccessRepository } from "../../src/infrastructure/security.js";
import type { PlatformAction } from "../../src/security/access.js";

/** Reuses a genuinely failed, small, local PDF operation; no additional inference or submission. */
export async function verifyOperationDiagnostics(input: { baseUrl: string; sessionCookie: string; operationRunId: string }) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const action = "GetOperationRunDiagnostics";
  const url = `${input.baseUrl}/api/operation-runs/${input.operationRunId}/diagnostics`;
  const get = (cookie = input.sessionCookie, target = url) => fetch(target, { headers: { cookie }, cache: "no-store" });
  const op = (await pool.query("SELECT * FROM execution.operation_runs WHERE id=$1", [input.operationRunId])).rows[0]!;
  const identityId: string = op.client_identity_id;
  const authority = (await pool.query(`SELECT i.channel_actions,g.id AS grant_id,g.granted_actions,p.id AS policy_id,p.allowed_actions
    FROM security.client_identities i JOIN security.authorization_grants g ON g.client_identity_id=i.id AND g.revoked_at IS NULL
    JOIN security.authorization_policies p ON p.client_identity_id=i.id AND p.revoked_at IS NULL WHERE i.id=$1`, [identityId])).rows[0]!;
  const setActions = async (enabled: boolean) => {
    await pool.query("UPDATE security.client_identities SET channel_actions=$2 WHERE id=$1", [identityId, enabled ? [...authority.channel_actions, action] : authority.channel_actions]);
    await pool.query("UPDATE security.authorization_grants SET granted_actions=$2 WHERE id=$1", [authority.grant_id, enabled ? [...authority.granted_actions, action] : authority.granted_actions]);
    await pool.query("UPDATE security.authorization_policies SET allowed_actions=$2 WHERE id=$1", [authority.policy_id, enabled ? [...authority.allowed_actions, action] : authority.allowed_actions]);
  };
  const clientCookie = async (kind: "web" | "hermes") => {
    const credential = randomUUID();
    const instanceId = randomUUID();
    const actions: PlatformAction[] = ["OpenOwnerSession", "GetClientCapabilities", "GetOperationRun", action];
    await createPostgresAccessRepository(pool).bootstrapClientIdentity({ displayName: "T130 explicit fixture grant", channelKind: kind,
      instanceId, clientCredential: credential, channelActions: actions, grantedActions: actions, policyActions: actions, now: new Date(), createId: randomUUID });
    const response = await fetch(`${process.env.API_INTERNAL_URL}/owner/sessions`, { method: "POST",
      headers: { authorization: `ClientCredential ${credential}`, "idempotency-key": randomUUID() } });
    assert.equal(response.status, 201);
    return `platform_session=${(await response.json()).sessionToken}`;
  };
  try {
    assert.equal(op.status, "Failed");
    assert.equal((await get()).status, 403, "existing GetOperationRun authority never enables diagnostics");
    assert.equal((await fetch(url)).status, 401);
    await setActions(true); // Explicit synthetic Owner provisioning, restricted to isolated acceptance DB.
    const response = await get();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const view = await response.json();
    assert.deepEqual(view, { schemaVersion: "operation-diagnostics-v1", status: "Failed", phase: "Validation", reason: "Finished",
      lastFailure: "ValidationFailed", lastAttempt: { number: 1, status: "Failed" },
      retry: { safety: "ReplaySafe", automaticRetryScheduled: false }, missingEvidence: [] });
    assert(Buffer.byteLength(JSON.stringify(view)) < 1024);
    const attempt = (await pool.query(`SELECT a.* FROM execution.job_attempts a JOIN execution.jobs j ON j.id=a.job_id
      WHERE j.operation_run_id=$1 ORDER BY a.lease_generation DESC LIMIT 1`, [input.operationRunId])).rows[0]!;
    for (const value of [input.operationRunId, op.input_artifact_id, attempt.id, attempt.worker_instance_id]) {
      assert(!JSON.stringify(view).includes(value), "diagnostics expose no internal or payload identities");
    }
    const after = (await pool.query("SELECT * FROM execution.operation_runs WHERE id=$1", [input.operationRunId])).rows[0]!;
    assert.deepEqual(after, op, "query does not mutate or reclassify the failed Operation");
    assert.equal((await get(input.sessionCookie, url.replace(input.operationRunId, randomUUID()))).status, 404);
    const foreign = await clientCookie("web");
    const observed = await get(foreign, url.replace("/diagnostics", ""));
    assert.equal(observed.status, 200); assert.deepEqual((await observed.json()).allowedActions, []);
    assert.equal((await get(foreign)).status, 404, "ADR0040 observation does not grant foreign diagnostics");
    const hermes = await clientCookie("hermes");
    assert.equal((await get(hermes)).status, 403, "Hermes allowlist rejects diagnostics even if stored grants contain it");
    for (const [table, column, idColumn, id, values] of [
      ["security.authorization_grants", "granted_actions", "id", authority.grant_id, authority.granted_actions],
      ["security.authorization_policies", "allowed_actions", "id", authority.policy_id, authority.allowed_actions],
      ["security.client_identities", "channel_actions", "id", identityId, authority.channel_actions],
    ] as const) {
      await pool.query(`UPDATE ${table} SET ${column}=$2 WHERE ${idColumn}=$1`, [id, values]);
      assert.equal((await get()).status, 403, "each authority intersection is checked on every request");
      await setActions(true);
    }
    await pool.query("UPDATE security.authorization_grants SET revoked_at=now() WHERE id=$1", [authority.grant_id]);
    try { assert.equal((await get()).status, 401, "revocation invalidates the same previously authorized session"); }
    finally { await pool.query("UPDATE security.authorization_grants SET revoked_at=NULL WHERE id=$1", [authority.grant_id]); }
    await writeFile("/readiness/operation-diagnostics.json", JSON.stringify({ schemaVersion: "t130-verification-v1", view,
      checks: ["explicit_authority", "no_store", "no_mutation", "missing_resource", "cross_client_isolation", "hermes_denied",
        "grant_policy_channel_intersection", "grant_revocation"], newInference: false, externalSubmission: false }, null, 2) + "\n");
  } finally {
    await setActions(false);
    await pool.end();
  }
}
