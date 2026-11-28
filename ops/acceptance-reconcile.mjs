// Run only inside an explicitly identified, isolated acceptance API container.
import { Pool } from "pg";
import { HttpPlatformClient } from "/app/dist/src/telegram/platform-client.js";
import { createPostgresExecutionRepository } from "/app/dist/src/infrastructure/execution.js";
import { randomUUID } from "node:crypto";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const apiUrl = "http://127.0.0.1:3000";
const platform = new HttpPlatformClient({
  apiUrl,
  clientCredential: process.env.WEB_CLIENT_CREDENTIAL,
  clientInstanceId: process.env.WEB_CLIENT_INSTANCE_ID,
});
const reason = "Retire this isolated acceptance attempt after preserving the original failure";
try {
  if (process.argv.includes("--restore-fixture-leases")) {
    // The backup/restore journey creates future-dated claims manually. A real
    // Worker never executes these claims. The host has already checked its PID
    // namespace is idle, and the original database is archived.
    const { rows } = await pool.query(`
      SELECT j.id, j.leased_until, a.worker_instance_id,
        EXISTS(SELECT 1 FROM execution.control_requests cr WHERE cr.job_id=j.id
          AND cr.request_type='Cancellation' AND cr.status='Pending') AS pending_cancellation
      FROM execution.jobs j LEFT JOIN execution.job_attempts a
        ON a.job_id=j.id AND a.lease_generation=j.lease_generation AND a.status='Running'
      WHERE j.status NOT IN ('Succeeded','Failed','Cancelled')`);
    const fixtureWorker = /^restore-worker-[a-f0-9-]{36}$/;
    if (rows.length && rows.length <= 2
        && rows.every(row => fixtureWorker.test(row.worker_instance_id)
          && row.leased_until && row.pending_cancellation)) {
      const clock = new Date(Math.max(...rows.map(row => row.leased_until.getTime())) + 1);
      const result = await createPostgresExecutionRepository(pool).reconcile({ now: clock, limit: rows.length });
      console.log(JSON.stringify({ restoreFixtureJobs: rows.map(row => row.id), fixtureClock: clock, result }));
      process.exitCode = 0;
    } else {
      process.exitCode = 1;
    }
  } else {
    const experiments = await pool.query("SELECT id FROM experiments.experiments WHERE status IN ('Running','AwaitingApproval','Held')");
    for (const { id } of experiments.rows) {
      const key = randomUUID();
      const response = await fetch(`${apiUrl}/experiments/${id}/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${await platform.ensureSession()}`, "content-type": "application/json",
          "x-cause-id": key, "idempotency-key": key },
        body: JSON.stringify({ reason }),
      });
      if (!response.ok) throw new Error(`Acceptance experiment cancellation failed with HTTP ${response.status}`);
    }
    const workflows = await pool.query("SELECT id FROM workflows.workflow_runs WHERE status NOT IN ('Succeeded','Failed','Cancelled')");
    for (const { id } of workflows.rows) await platform.cancelWorkflowRun(id, randomUUID(), reason);
    const operations = await pool.query("SELECT id FROM execution.operation_runs WHERE status NOT IN ('Succeeded','Failed','Cancelled')");
    for (const { id } of operations.rows) await platform.cancelOperationRun(id, randomUUID(), reason);
    console.log(JSON.stringify({ cancelledExperiments: experiments.rowCount,
      cancelledWorkflows: workflows.rowCount, cancelledOperations: operations.rowCount }));
  }
} finally {
  await pool.end();
}
