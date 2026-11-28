import type { Pool } from "pg";
import type { AzureDisclosurePlan as DisclosurePlan } from "../execution/service.js";

import type { AzureSubmissionStore } from "../execution/azure-di-store.js";
export type { AzureSubmissionStore } from "../execution/azure-di-store.js";

export function createPostgresAzureSubmissionStore(pool: Pool): AzureSubmissionStore {
  const audit = async (operationRunId: string, eventType: string, details: object = {}) => {
    await pool.query(`INSERT INTO execution.external_audit (operation_run_id, event_type, details)
      VALUES ($1,$2,$3::jsonb)`, [operationRunId, eventType, JSON.stringify(details)]);
  };
  return {
    async withAuthorizedRequest<T>(operationRunId: string, action: "Submit" | "Fetch" | "Delete",
      request: () => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const plan = await client.query<{ strict: boolean; easy_mode_grant_id: string | null }>(
          `SELECT disclosure.approved_at IS NOT NULL AS strict, disclosure.easy_mode_grant_id
             FROM execution.disclosure_plans disclosure
             JOIN execution.operation_runs run ON run.id = disclosure.operation_run_id
            WHERE run.id = $1 AND (run.status = 'Running'
              OR ($2 = 'Delete' AND run.status IN ('Succeeded','Failed','Cancelled')))`,
          [operationRunId, action]);
        const strict = plan.rows[0]?.strict === true;
        let allowed = strict;
        if (!strict && plan.rows[0]?.easy_mode_grant_id) {
          const grant = await client.query(
            `SELECT grant_record.id FROM security.easy_mode_grants grant_record
               JOIN providers.provider_revisions revision ON revision.id = grant_record.provider_revision_id
               JOIN execution.disclosure_plans disclosure ON disclosure.easy_mode_grant_id = grant_record.id
               JOIN execution.operation_runs run ON run.id = disclosure.operation_run_id
              WHERE run.id = $1 AND grant_record.revoked_at IS NULL
                AND (grant_record.expires_at IS NULL OR grant_record.expires_at > now())
                AND revision.state = 'Active' AND revision.id = run.provider_revision_id
                AND revision.revision = disclosure.plan->>'providerRevision'
                AND grant_record.capability_id = run.capability_id
                AND grant_record.data_category = disclosure.plan->'payload'->>'mediaType'
                AND (grant_record.destination = disclosure.plan->>'destination'
                  OR grant_record.region = disclosure.plan->>'region')
              FOR SHARE OF grant_record`, [operationRunId]);
          allowed = !!grant.rows[0];
        }
        await client.query(`INSERT INTO execution.external_audit (operation_run_id, event_type, details)
          VALUES ($1,$2,$3::jsonb)`, [operationRunId,
          allowed ? strict ? "StrictModeApproved" : "EasyModeMatched" : "DisclosureBlocked",
          JSON.stringify({ action, reason: allowed ? strict ? "plan_approved" : "live_grant_matched"
            : "authority_absent_or_revoked" })]);
        if (!allowed) {
          await client.query("COMMIT");
          throw new Error("azure_disclosure_revoked");
        }
        let result: T;
        try { result = await request(); }
        catch (error) { await client.query("COMMIT"); throw error; }
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* transaction already closed */ }
        throw error;
      } finally { client.release(); }
    },
    async authorizeRequest(operationRunId, action) {
      const result = await pool.query<{ allowed: boolean; strict: boolean }>(
        `SELECT disclosure.approved_at IS NOT NULL AS strict,
          (disclosure.approved_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM security.easy_mode_grants grant_record
            JOIN providers.provider_revisions revision ON revision.id = grant_record.provider_revision_id
           WHERE grant_record.id = disclosure.easy_mode_grant_id
             AND grant_record.revoked_at IS NULL
             AND (grant_record.expires_at IS NULL OR grant_record.expires_at > now())
             AND revision.state = 'Active' AND revision.id = run.provider_revision_id
             AND revision.revision = disclosure.plan->>'providerRevision'
             AND grant_record.capability_id = run.capability_id
             AND grant_record.data_category = disclosure.plan->'payload'->>'mediaType'
             AND (grant_record.destination = disclosure.plan->>'destination'
               OR grant_record.region = disclosure.plan->>'region')
        )) AS allowed FROM execution.disclosure_plans disclosure
          JOIN execution.operation_runs run ON run.id = disclosure.operation_run_id
         WHERE run.id = $1 AND (run.status = 'Running'
           OR ($2 = 'Delete' AND run.status IN ('Succeeded','Failed','Cancelled')))`,
        [operationRunId, action]);
      const allowed = result.rows[0]?.allowed === true;
      const strict = result.rows[0]?.strict === true;
      await audit(operationRunId, allowed
        ? strict ? "StrictModeApproved" : "EasyModeMatched" : "DisclosureBlocked",
      { action, reason: allowed ? strict ? "plan_approved" : "live_grant_matched"
        : "authority_absent_or_revoked" });
      return allowed;
    },
    async approvedPlan(operationRunId) {
      const result = await pool.query<{ plan: DisclosurePlan; remote_result_id: string | null;
        provider_revision: string; model_id: string }>(
        `SELECT disclosure.plan, submission.remote_result_id,
                revision.revision AS provider_revision, revision.configuration->>'modelId' AS model_id
           FROM execution.disclosure_plans disclosure
           JOIN execution.operation_runs run ON run.id = disclosure.operation_run_id
           JOIN providers.provider_revisions revision ON revision.id = run.provider_revision_id
           JOIN providers.capability_bindings binding ON binding.id = run.capability_binding_id
           LEFT JOIN execution.external_submissions submission ON submission.operation_run_id = run.id
          WHERE run.id = $1 AND run.status = 'Running'
            AND (disclosure.approved_at IS NOT NULL OR EXISTS (
              SELECT 1 FROM security.easy_mode_grants grant_record
                JOIN providers.provider_revisions grant_revision ON grant_revision.id = grant_record.provider_revision_id
               WHERE grant_record.id = disclosure.easy_mode_grant_id
                 AND grant_record.revoked_at IS NULL
                 AND (grant_record.expires_at IS NULL OR grant_record.expires_at > now())
                 AND grant_revision.state = 'Active' AND grant_revision.id = run.provider_revision_id
                 AND grant_revision.revision = disclosure.plan->>'providerRevision'
                 AND grant_record.capability_id = run.capability_id
                 AND grant_record.data_category = disclosure.plan->'payload'->>'mediaType'
                 AND (grant_record.destination = disclosure.plan->>'destination'
                   OR grant_record.region = disclosure.plan->>'region')))
            AND binding.adapter_id = 'azure-document-intelligence'`, [operationRunId]);
      const row = result.rows[0];
      return row ? { plan: row.plan, providerRevision: row.provider_revision,
        modelId: row.model_id, resultId: row.remote_result_id } : null;
    },
    async reserve(operationRunId) {
      const result = await pool.query(`INSERT INTO execution.external_submissions
        (operation_run_id, state, submitted_at) VALUES ($1,'Submitting',now())
        ON CONFLICT DO NOTHING RETURNING operation_run_id`, [operationRunId]);
      return result.rowCount === 1;
    },
    async submitted(operationRunId, resultId) {
      await pool.query(`UPDATE execution.external_submissions SET state = 'Submitted', remote_result_id = $2
        WHERE operation_run_id = $1`, [operationRunId, resultId]);
    },
    async ambiguous(operationRunId) {
      await pool.query(`UPDATE execution.external_submissions SET state = 'Ambiguous'
        WHERE operation_run_id = $1 AND state = 'Submitting'`, [operationRunId]);
    },
    async completed(operationRunId) {
      await pool.query(`UPDATE execution.external_submissions SET state = 'Completed', completed_at = now()
        WHERE operation_run_id = $1`, [operationRunId]);
    },
    async cleanupPending(operationRunId) {
      await pool.query(`UPDATE execution.external_submissions SET state = 'CleanupPending'
        WHERE operation_run_id = $1 AND deleted_at IS NULL`, [operationRunId]);
    },
    async deleted(operationRunId) {
      await pool.query(`UPDATE execution.external_submissions SET deleted_at = now()
        WHERE operation_run_id = $1`, [operationRunId]);
    },
    audit,
    async usage(operationRunId, details) {
      await pool.query(`INSERT INTO execution.external_audit (operation_run_id, event_type, details)
        SELECT $1, 'Usage', $2::jsonb WHERE NOT EXISTS
          (SELECT 1 FROM execution.external_audit WHERE operation_run_id = $1 AND event_type = 'Usage')
        ON CONFLICT DO NOTHING`,
      [operationRunId, JSON.stringify(details)]);
    },
    async pendingDeletion() {
      const result = await pool.query<{ operation_run_id: string; remote_result_id: string; plan: DisclosurePlan }>(
        `SELECT submission.operation_run_id, submission.remote_result_id, disclosure.plan
           FROM execution.external_submissions submission
           JOIN execution.operation_runs run ON run.id = submission.operation_run_id
           JOIN execution.disclosure_plans disclosure ON disclosure.operation_run_id = run.id
          WHERE submission.remote_result_id IS NOT NULL AND submission.deleted_at IS NULL
            AND (submission.state IN ('Completed', 'CleanupPending')
              OR run.status IN ('Succeeded', 'Failed', 'Cancelled')
              OR submission.submitted_at < now() - interval '23 hours')
            AND NOT EXISTS (SELECT 1 FROM execution.external_audit recent
              WHERE recent.operation_run_id = submission.operation_run_id
                AND recent.event_type IN ('DeleteAttempt', 'DisclosureBlocked')
                AND recent.occurred_at > now() - interval '1 minute')
          ORDER BY submission.submitted_at LIMIT 1`);
      const row = result.rows[0];
      return row ? { operationRunId: row.operation_run_id, resultId: row.remote_result_id, plan: row.plan } : null;
    },
  };
}
