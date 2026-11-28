import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { CloudTranscribeDisclosurePlan } from "../execution/service.js";
import type { CloudTranscribeStore, CloudSubmission } from "../execution/cloud-transcribe-store.js";
export type { CloudTranscribeStore, CloudSubmission } from "../execution/cloud-transcribe-store.js";

export function createPostgresCloudTranscribeStore(pool: Pool): CloudTranscribeStore {
  const retainedEvidence = "((state='Completed' AND result IS NOT NULL) OR (state='Failed' AND ((terminal_status='error' AND failure_evidence IS NOT NULL) OR reconciliation_evidence IS NOT NULL)))";
  const audit = (id: string, event: string, details: object) => pool.query("INSERT INTO execution.external_audit(operation_run_id,event_type,details) VALUES($1,$2,$3::jsonb)", [id, event, JSON.stringify(details)]);
  return {
    async approvedPlan(id) {
      const found = await pool.query<{
        plan: CloudTranscribeDisclosurePlan;
      }>(`SELECT plan FROM execution.disclosure_plans WHERE operation_run_id=$1 AND approved_at IS NOT NULL
   AND plan->>'purpose'='Audio transcription'`, [id]);
      if (!found.rows[0])
        throw new Error("cloud_disclosure_not_approved");
      return found.rows[0].plan;
    },
    async reserve(id) {
      const result = await pool.query(`INSERT INTO execution.cloud_transcribe_submissions(operation_run_id,state)
  VALUES($1,'Submitting') ON CONFLICT DO NOTHING RETURNING operation_run_id`, [id]);
      return result.rowCount === 1;
    },
    async get(id) {
      const result = await pool.query<CloudSubmission>(`SELECT state,remote_file_id AS "remoteFileId",remote_job_id AS "remoteJobId",
  terminal_status AS "terminalStatus",result,${retainedEvidence} AS "evidenceRetained",file_deleted_at IS NOT NULL AS "fileDeleted",job_deleted_at IS NOT NULL AS "jobDeleted"
  FROM execution.cloud_transcribe_submissions WHERE operation_run_id=$1`, [id]);
      return result.rows[0] ?? null;
    },
    async remote(id, ids) {
      await pool.query(`UPDATE execution.cloud_transcribe_submissions SET remote_file_id=COALESCE($2,remote_file_id),
  remote_job_id=COALESCE($3,remote_job_id), terminal_status=COALESCE($4,terminal_status),state='Submitted'
  WHERE operation_run_id=$1 AND state IN ('Submitting','Submitted')`, [id, ids.fileId ?? null, ids.jobId ?? null, ids.terminalStatus ?? null]);
    },
    async complete(id, result) {
      await pool.query(`UPDATE execution.cloud_transcribe_submissions SET state='Completed',result=$2::jsonb,completed_at=now()
  WHERE operation_run_id=$1`, [id, JSON.stringify(result)]);
    },
    async fail(id, evidence) {
      await pool.query(`UPDATE execution.cloud_transcribe_submissions SET state='Failed',failure_evidence=$2::jsonb
  WHERE operation_run_id=$1 AND state<>'Completed'`, [id, JSON.stringify(evidence)]);
    },
    async deleted(id, kind, httpStatus) {
      const column = kind === "job" ? "job_deleted_at" : "file_deleted_at";
      await pool.query(`UPDATE execution.cloud_transcribe_submissions SET ${column}=now(), cleanup_outcomes=jsonb_set(cleanup_outcomes,ARRAY[$2::text],$3::jsonb) WHERE operation_run_id=$1`, [id, kind, JSON.stringify({ httpStatus, status: httpStatus === 204 ? "Deleted" : "AlreadyAbsent", observedAt: new Date().toISOString() })]);
    },
    async pendingCleanup() {
      const rows = await pool.query<{
        operation_run_id: string;
      }>(`SELECT operation_run_id FROM execution.cloud_transcribe_submissions
  WHERE ${retainedEvidence} AND terminal_status IN ('completed','error')
   AND (reconciliation_checked_at IS NULL OR reconciliation_checked_at < now()-interval '1 minute') AND
  ((remote_job_id IS NOT NULL AND job_deleted_at IS NULL) OR (remote_file_id IS NOT NULL AND file_deleted_at IS NULL))
  ORDER BY created_at LIMIT 10`);
      return rows.rows.map(r => r.operation_run_id);
    },
    async pendingReconciliation() {
      // A dead Worker cannot mark its submission Failed. Recover only after the local
      // execution is terminal and no leased attempt can still be using the remote job.
      const abandoned = await pool.query<{operation_run_id:string}>(`UPDATE execution.cloud_transcribe_submissions submission
        SET state='Failed',failure_evidence=COALESCE(failure_evidence,jsonb_build_object('reason','local_execution_terminal_after_worker_loss','observedTerminalStatus',terminal_status)),terminal_status=NULL
        FROM execution.operation_runs run WHERE run.id=submission.operation_run_id
          AND submission.state IN ('Submitting','Submitted') AND submission.remote_job_id IS NOT NULL
          AND run.status IN ('Failed','Cancelled') AND NOT EXISTS(SELECT 1 FROM execution.jobs job
            WHERE job.operation_run_id=run.id AND job.status='Running' AND job.leased_until>now())
        RETURNING submission.operation_run_id`);
      for(const row of abandoned.rows) await audit(row.operation_run_id,"SubmitAmbiguous",{phase:"Abandoned",reason:"local_execution_terminal_after_worker_loss"});
      const result = await pool.query<{
        operation_run_id: string;
      }>(`SELECT operation_run_id FROM execution.cloud_transcribe_submissions submission
    JOIN execution.operation_runs run ON run.id=submission.operation_run_id
    WHERE run.status IN ('Failed','Cancelled')
      AND NOT EXISTS(SELECT 1 FROM execution.jobs job WHERE job.operation_run_id=run.id AND job.status='Running' AND job.leased_until>now())
      AND state='Failed' AND remote_job_id IS NOT NULL AND job_deleted_at IS NULL
     AND terminal_status IS DISTINCT FROM 'error' AND reconciliation_evidence IS NULL
     AND (reconciliation_checked_at IS NULL OR reconciliation_checked_at < now()-interval '1 minute')
    ORDER BY submission.created_at LIMIT 10`);
      return result.rows.map(row => row.operation_run_id);
    },
    async reconciled(id, status, evidence) {
      await pool.query(`UPDATE execution.cloud_transcribe_submissions SET terminal_status=$2,reconciliation_evidence=$3::jsonb
    WHERE operation_run_id=$1 AND state='Failed'`, [id, status, JSON.stringify(evidence)]);
    },
    async checkedReconciliation(id) {
      await pool.query("UPDATE execution.cloud_transcribe_submissions SET reconciliation_checked_at=now() WHERE operation_run_id=$1", [id]);
    },
    async request(id, claim, action, send, requestPath) {
      const requestId = randomUUID();
      const details = { requestId, action, ...(requestPath ? { path: requestPath } : {}) };
      await audit(id, action === "Send" ? "SubmitAttempt" : action === "Delete" ? "DeleteAttempt" : "Fetch", { ...details, phase: "Requested" });
      const client = await pool.connect();
      let blocked = false;
      try {
        await client.query("BEGIN");
        const found = await client.query(`SELECT run.id FROM execution.operation_runs run
   JOIN execution.disclosure_plans plan ON plan.operation_run_id=run.id
   JOIN providers.provider_revisions revision ON revision.id=run.provider_revision_id
   JOIN providers.providers provider ON provider.id=revision.provider_id
   JOIN security.client_identities identity ON identity.id=run.client_identity_id
   JOIN artifacts.artifacts artifact ON artifact.id=run.input_artifact_id
   JOIN artifacts.content_descriptors descriptor ON descriptor.id=artifact.content_descriptor_id
   JOIN artifacts.payload_objects payload ON payload.sha256=descriptor.sha256
   WHERE run.id=$1 AND plan.approved_at IS NOT NULL AND plan.plan->>'purpose'='Audio transcription'
   AND revision.revision=plan.plan->>'providerRevision'
   AND (($2='Delete' AND EXISTS(SELECT 1 FROM execution.cloud_transcribe_submissions WHERE operation_run_id=run.id AND ${retainedEvidence}))
   OR ($2='Reconcile' AND run.status IN ('Failed','Cancelled')
      AND NOT EXISTS(SELECT 1 FROM execution.jobs job WHERE job.operation_run_id=run.id AND job.status='Running' AND job.leased_until>now())
      AND EXISTS(SELECT 1 FROM execution.cloud_transcribe_submissions WHERE operation_run_id=run.id AND state='Failed' AND remote_job_id IS NOT NULL))
   OR ($2 IN ('Send','Fetch') AND run.status='Running' AND revision.state='Active' AND provider.administrative_state='Enabled' AND identity.revoked_at IS NULL AND artifact.disposition='Available'
   AND payload.deleted_at IS NULL AND descriptor.sha256=plan.plan->'payload'->>'sha256'
   AND descriptor.size_bytes=(plan.plan->'payload'->>'sizeBytes')::bigint
   AND NOT EXISTS(SELECT 1 FROM artifacts.quarantined_artifacts q WHERE q.artifact_id=artifact.id AND q.repaired_at IS NULL)
   AND NOT EXISTS(SELECT 1 FROM execution.control_requests control JOIN execution.jobs cj ON cj.id=control.job_id
    WHERE cj.operation_run_id=run.id AND control.request_type='Cancellation' AND control.status='Pending')
   AND EXISTS(SELECT 1 FROM execution.jobs job JOIN execution.job_attempts attempt ON attempt.job_id=job.id
    WHERE job.operation_run_id=run.id AND job.status='Running' AND job.leased_until>now()
    AND attempt.id=$3 AND attempt.status='Running' AND attempt.lease_generation=job.lease_generation AND job.lease_token=$4 AND job.lease_generation=$5)))
   FOR SHARE OF plan,artifact,payload,revision,provider,identity`, [id, action, claim?.attemptId ?? null, claim?.leaseToken ?? null, claim?.leaseGeneration ?? null]);
        if (!found.rows[0]) {
          blocked = true;
          throw new Error("cloud_disclosure_revoked");
        }
        const result = await send(async (receipt) => {
          await audit(id, action === "Send" ? (receipt.httpStatus >= 200 && receipt.httpStatus < 300 ? "SubmitAccepted" : "SubmitAttempt") : action === "Delete" ? (receipt.httpStatus === 204 || receipt.httpStatus === 404 ? "DeleteSucceeded" : "DeleteFailed") : "Fetch", { ...details, phase: "Response", ...receipt, ...(action === "Delete" ? { outcome: receipt.httpStatus === 204 ? "Deleted" : receipt.httpStatus === 404 ? "AlreadyAbsent" : "Failed" } : {}) });
        });
        await client.query("COMMIT");
        return result;
      }
      catch (error) {
        await client.query("ROLLBACK");
        await audit(id, blocked ? "DisclosureBlocked" : action === "Send" ? "SubmitAmbiguous" : action === "Delete" ? "DeleteFailed" : "Fetch", { ...details, phase: blocked ? "Blocked" : "Failed", reason: blocked ? "authority_absent_or_revoked" : "request_did_not_complete" });
        throw error;
      }
      finally {
        client.release();
      }
    },
  };
}
