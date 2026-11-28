import { randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { createUuidV7, digestSecret } from "../shared/identity.js";

import { workerActions, type WorkerAuthorization, type WorkerAction, type WorkerCredential } from "../security/worker.js";
export type { WorkerAuthorization, WorkerAction, WorkerCredential } from "../security/worker.js";

/** Trusted local composition only. A fresh process always gets an independent Identity and secret. */
export async function provisionLocalWorker(pool: Pool, label: string): Promise<WorkerCredential> {
  const workerInstanceId = `${label}/${createUuidV7()}`;
  const credential = randomBytes(32).toString("base64url");
  const identityId = createUuidV7();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`INSERT INTO security.client_identities
      (id, display_name, channel_kind, instance_id, channel_actions, created_at)
      VALUES ($1, 'Local Worker', 'Worker', $2, $3, now())`, [identityId, workerInstanceId, workerActions]);
    await client.query(`INSERT INTO security.client_credentials (id, client_identity_id, credential_digest, created_at)
      VALUES ($1,$2,$3,now())`, [createUuidV7(), identityId, digestSecret(credential)]);
    await client.query(`INSERT INTO security.authorization_grants (id, client_identity_id, granted_actions, created_at)
      VALUES ($1,$2,$3,now())`, [createUuidV7(), identityId, workerActions]);
    await client.query("COMMIT");
    return { workerInstanceId, credential };
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

/** Trusted credential maintenance; cannot restore a revoked Identity or Grant. */
export async function rotateWorkerCredential(pool: Pool, workerInstanceId: string): Promise<WorkerCredential> {
  const credential = randomBytes(32).toString("base64url");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const identity = await client.query<{ id: string }>(`SELECT id FROM security.client_identities
      WHERE channel_kind='Worker' AND instance_id=$1 AND revoked_at IS NULL FOR UPDATE`, [workerInstanceId]);
    if (!identity.rows[0]) throw new Error("worker_not_authorized");
    await client.query(`UPDATE security.client_credentials SET revoked_at=now()
      WHERE client_identity_id=$1 AND revoked_at IS NULL`, [identity.rows[0].id]);
    await client.query(`INSERT INTO security.client_credentials (id,client_identity_id,credential_digest,created_at)
      VALUES ($1,$2,$3,now())`, [createUuidV7(), identity.rows[0].id, digestSecret(credential)]);
    await client.query("COMMIT");
    return { workerInstanceId, credential };
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

export async function resolveWorkerAuthorization(pool: Pool, input: WorkerCredential): Promise<WorkerAuthorization> {
  const result = await pool.query<{ id: string; grant_id: string }>(`SELECT identity.id, grant_record.id AS grant_id
    FROM security.client_identities identity
    JOIN security.client_credentials credential ON credential.client_identity_id=identity.id
    JOIN security.authorization_grants grant_record ON grant_record.client_identity_id=identity.id
    WHERE identity.channel_kind='Worker' AND identity.instance_id=$1 AND credential.credential_digest=$2
    ORDER BY grant_record.created_at DESC LIMIT 1`, [input.workerInstanceId, digestSecret(input.credential)]);
  const row = result.rows[0];
  if (!row) throw new Error("worker_not_authorized");
  return { clientIdentityId: row.id, authorizationGrantId: row.grant_id,
    credentialDigest: digestSecret(input.credential), workerInstanceId: input.workerInstanceId };
}

/** Held in the same transaction as lease mutation/adoption; revocation serializes with it. */
export async function authorizeWorker(client: PoolClient, principal: WorkerAuthorization, action: WorkerAction): Promise<void> {
  const active = await client.query(`SELECT 1 FROM security.client_identities identity
    JOIN security.client_credentials credential ON credential.client_identity_id=identity.id
    JOIN security.authorization_grants grant_record ON grant_record.client_identity_id=identity.id
    WHERE identity.id=$1 AND identity.channel_kind='Worker' AND identity.instance_id=$2
      AND credential.credential_digest=$3 AND grant_record.id=$4
      AND identity.revoked_at IS NULL AND credential.revoked_at IS NULL AND grant_record.revoked_at IS NULL
      AND (grant_record.expires_at IS NULL OR grant_record.expires_at > clock_timestamp())
      AND $5=ANY(identity.channel_actions) AND $5=ANY(grant_record.granted_actions)
    FOR SHARE OF identity, credential, grant_record`,
  [principal.clientIdentityId, principal.workerInstanceId, principal.credentialDigest, principal.authorizationGrantId, action]);
  if (!active.rowCount) throw new Error("worker_not_authorized");
  await auditWorker(client, principal, action, "allowed");
}
export async function auditWorker(client: Pick<Pool, "query"> | PoolClient, principal: WorkerAuthorization,
  action: WorkerAction, outcome: "allowed" | "denied"): Promise<void> {
  await client.query(`INSERT INTO control_plane.audit_events
    (id,occurred_at,client_identity_id,authorization_grant_id,cause_chain,action,outcome)
    VALUES ($1,clock_timestamp(),$2,$3,$4,$5,$6)`,
  [createUuidV7(), principal.clientIdentityId, principal.authorizationGrantId, [principal.workerInstanceId], action, outcome]);
}
