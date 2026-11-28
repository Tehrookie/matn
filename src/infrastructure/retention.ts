import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { ArtifactError } from "../artifacts/service.js";

import type { ArtifactRetention, PinArtifactInput } from "../artifacts/retention.js";

export const retentionLock = "SELECT pg_advisory_xact_lock(126,1)";
export const retentionAgeMilliseconds = 30 * 24 * 60 * 60 * 1000;

export async function retentionProtection(client: PoolClient, artifactId: string, now: Date) {
  return (await client.query<{ reason: string | null }>(
    "SELECT artifacts.retention_protection($1,$2) AS reason", [artifactId, now])).rows[0]!.reason;
}

export async function cancelPolicyDeletion(client: PoolClient, artifactId: string, reason: string, now: Date) {
  const result = await client.query(`UPDATE artifacts.artifacts SET disposition='Available',deletion_origin=NULL,
    deletion_requested_at=NULL,purge_eligible_at=NULL,resource_version=resource_version+1
    WHERE id=$1 AND disposition='Deletion Requested' AND deletion_origin='Policy' RETURNING id`, [artifactId]);
  if (result.rowCount) await client.query(`INSERT INTO artifacts.retention_events
    (artifact_id,policy_revision,transition,reason,created_at) VALUES($1,'retention-v1','Cancelled',$2,$3)`, [artifactId,reason,now]);
  return Boolean(result.rowCount);
}

export function createPostgresRetentionRepository(pool: Pool) {
  async function findRetention(artifactId: string): Promise<ArtifactRetention | null> {
    const row = (await pool.query<{ retention_policy_revision: "retention-v1"; retention_class: ArtifactRetention["classification"]; retention_since: Date | null; owner_pinned: boolean }>(
      "SELECT retention_policy_revision,retention_class,retention_since,owner_pinned FROM artifacts.artifacts WHERE id=$1", [artifactId])).rows[0];
    return row ? { policyRevision: row.retention_policy_revision, classification: row.retention_class,
      since: row.retention_since?.toISOString() ?? null, pinned: row.owner_pinned } : null;
  }
  async function setPin(input: PinArtifactInput) {
    const client = await pool.connect();
    const requestDigest = createHash("sha256").update(JSON.stringify([input.artifactId,input.expectedVersion,input.pinned])).digest("hex");
    try {
      await client.query("BEGIN");
      await client.query(retentionLock);
      const previous = (await client.query<{ request_digest: string; result: { id: string; resourceVersion: number; pinned: boolean } }>(
        "SELECT request_digest,result FROM artifacts.pin_command_results WHERE client_identity_id=$1 AND idempotency_key=$2",
        [input.clientIdentityId,input.idempotencyKey])).rows[0];
      if (previous) {
        if (previous.request_digest !== requestDigest) throw new ArtifactError("idempotency_key_conflict");
        await client.query("COMMIT");
        return previous.result;
      }
      const row = (await client.query<{ resource_version: string; disposition: string; owner_pinned: boolean }>(
        "SELECT resource_version,disposition,owner_pinned FROM artifacts.artifacts WHERE id=$1 FOR UPDATE", [input.artifactId])).rows[0];
      if (!row) throw new ArtifactError("artifact_not_available");
      if (Number(row.resource_version) !== input.expectedVersion) throw new ArtifactError("version_conflict");
      if (row.disposition === "Deleted") throw new ArtifactError("invalid_artifact_state");
      if (input.pinned) await cancelPolicyDeletion(client,input.artifactId,"Owner pin",input.now);
      if (row.owner_pinned !== input.pinned) {
        await client.query("UPDATE artifacts.artifacts SET owner_pinned=$2,resource_version=resource_version+1 WHERE id=$1", [input.artifactId,input.pinned]);
        await client.query(`INSERT INTO artifacts.retention_events(artifact_id,client_identity_id,policy_revision,transition,reason,created_at)
          VALUES($1,$2,'retention-v1',$3,'Explicit Owner retention command',$4)`, [input.artifactId,input.clientIdentityId,input.pinned ? "Pinned" : "Unpinned",input.now]);
      }
      const version = (await client.query<{ resource_version: string }>("SELECT resource_version FROM artifacts.artifacts WHERE id=$1",[input.artifactId])).rows[0]!;
      const result = { id: input.artifactId, resourceVersion: Number(version.resource_version), pinned: input.pinned };
      await client.query("INSERT INTO artifacts.pin_command_results(client_identity_id,idempotency_key,request_digest,result) VALUES($1,$2,$3,$4)",
        [input.clientIdentityId,input.idempotencyKey,requestDigest,JSON.stringify(result)]);
      await client.query("COMMIT");
      return result;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  async function preview(now: Date, limit: number) {
    if (!Number.isSafeInteger(limit) || limit<1 || limit>1000) throw new ArtifactError("invalid_range");
    return (await pool.query<{ id: string; disposition: string; reason: string | null; eligible: boolean }>(`SELECT id,disposition,
      artifacts.retention_protection(id,$1) AS reason,
      (disposition='Available' AND retention_class IN ('Reproducible','UnselectedResult')
       AND retention_since <= $2 AND NOT owner_pinned AND artifacts.retention_protection(id,$1) IS NULL) AS eligible
      FROM artifacts.artifacts WHERE retention_class IN ('Reproducible','UnselectedResult')
       AND (retention_since <= $2 OR deletion_origin='Policy') AND disposition <> 'Deleted'
      ORDER BY retention_since,id LIMIT $3`, [now,new Date(now.getTime()-retentionAgeMilliseconds),limit])).rows;
  }
  async function reconcile(now: Date, limit: number) {
    if (!Number.isSafeInteger(limit) || limit<1 || limit>1000) throw new ArtifactError("invalid_range");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(retentionLock);
      // Cursor-free progress: protected candidates are excluded, so they cannot
      // starve later eligible records. Already requested rows leave this set.
      const rows = (await client.query<{ id: string; disposition: string; deletion_origin: string | null }>(`SELECT id,disposition,deletion_origin
        FROM artifacts.artifacts WHERE
         (disposition='Available' AND retention_class IN ('Reproducible','UnselectedResult') AND retention_since <= $2
          AND artifacts.retention_protection(id,$1) IS NULL)
         OR (disposition='Deletion Requested' AND deletion_origin='Policy' AND artifacts.retention_protection(id,$1) IS NOT NULL)
        ORDER BY retention_since,id LIMIT $3 FOR UPDATE`, [now,new Date(now.getTime()-retentionAgeMilliseconds),limit])).rows;
      const transitions: Array<{ id: string; transition: string }> = [];
      for (const row of rows) {
        const protection = await retentionProtection(client,row.id,now);
        if (row.deletion_origin === "Policy") {
          if (protection && await cancelPolicyDeletion(client,row.id,protection,now)) transitions.push({id:row.id,transition:"Cancelled"});
        } else if (!protection) {
          await client.query(`UPDATE artifacts.artifacts SET disposition='Deletion Requested',deletion_origin='Policy',
            deletion_requested_at=$2,purge_eligible_at=$3,resource_version=resource_version+1 WHERE id=$1`,
            [row.id,now,new Date(now.getTime()+7*24*60*60*1000)]);
          await client.query(`INSERT INTO artifacts.retention_events(artifact_id,policy_revision,transition,reason,created_at)
            VALUES($1,'retention-v1','Requested','Reproducible or unselected result retained for 30 days',$2)`, [row.id,now]);
          transitions.push({id:row.id,transition:"Requested"});
        }
      }
      await client.query("COMMIT");
      return transitions;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  return { findRetention, setPin, preview, reconcile };
}
