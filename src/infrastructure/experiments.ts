import { readListWindow } from "./list-pagination.js";
import { mapListWindow, type ListWindow } from "../shared/list-pagination.js";
import type { ManualReviewRecord, ManualJudgment } from "../experiments/manual-review.js";
import type { Pool } from "pg";
import type {
  ExperimentRepository,
  ExperimentRecord,
  ExperimentTrialRecord,
} from "../experiments/repository.js";
import type {
  ExperimentStatus,
  ResultSelectionRecord,
  SelectionRecommendationRecord,
} from "../experiments/types.js";
import type { PromotionProposal } from "../experiments/promotion.js";
import type {
  CaseAdjudication,
  CorpusCaseMaterialization,
  CorpusReport,
} from "../experiments/corpus.js";
import { CorpusError } from "../experiments/corpus.js";

interface CorpusCaseMaterializationRow {
  corpus_id: string;
  case_id: string;
  case_revision: number;
  input_artifact_id: string;
  content_sha256: string;
  media_type: string;
  authority: CorpusCaseMaterialization["authority"];
  recorded_at: Date;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "23505";
}

function toCorpusCaseMaterialization(row: CorpusCaseMaterializationRow): CorpusCaseMaterialization {
  return {
    corpusId: row.corpus_id,
    caseId: row.case_id,
    caseRevision: Number(row.case_revision),
    inputArtifactId: row.input_artifact_id,
    contentSha256: row.content_sha256,
    mediaType: row.media_type,
    authority: row.authority,
    recordedAt: row.recorded_at.toISOString(),
  };
}

function toResultSelection(row: {
  id: string;
  experiment_id: string;
  trial_id: string | null;
  variant_id: string;
  case_id: string | null;
  artifact_id: string;
  workflow_output: ResultSelectionRecord["workflowOutput"] | null;
  target_purpose: string;
  selected_by: string;
  authority: Record<string, unknown> | null;
  reason: string;
  notes: string | null;
  created_at: Date;
}) {
  return {
    id: row.id,
    experimentId: row.experiment_id,
    ...(row.trial_id ? { trialId: row.trial_id } : {}),
    variantId: row.variant_id,
    ...(row.case_id ? { caseId: row.case_id } : {}),
    artifactId: row.artifact_id,
    ...(row.workflow_output ? { workflowOutput: row.workflow_output } : {}),
    targetPurpose: row.target_purpose,
    selectedBy: row.selected_by,
    authority: {
      clientIdentityId: String((row.authority as Record<string, unknown>)?.clientIdentityId ?? row.selected_by),
      ...(typeof (row.authority as Record<string, unknown>)?.clientDisplayName === "string"
        ? { clientDisplayName: (row.authority as Record<string, unknown>).clientDisplayName as string } : {}),
      ...(typeof (row.authority as Record<string, unknown>)?.authorizationGrantId === "string"
        ? { authorizationGrantId: (row.authority as Record<string, unknown>).authorizationGrantId as string } : {}),
    },
    reason: row.reason,
    ...(row.notes ? { notes: row.notes } : {}),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function toSelectionRecommendation(row: {
  id: string;
  experiment_id: string;
  variant_id: string;
  case_id: string | null;
  trial_id: string | null;
  artifact_id: string;
  workflow_output: ResultSelectionRecord["workflowOutput"] | null;
  target_purpose: string;
  reason: string;
  metrics: Record<string, number> | null;
  confidence: string | number | null;
  notes: string | null;
  recommended_by: string;
  authority: Record<string, unknown> | null;
  status: string;
  created_at: Date;
}) {
  return {
    id: row.id,
    experimentId: row.experiment_id,
    variantId: row.variant_id,
    ...(row.case_id ? { caseId: row.case_id } : {}),
    ...(row.trial_id ? { trialId: row.trial_id } : {}),
    artifactId: row.artifact_id,
    ...(row.workflow_output ? { workflowOutput: row.workflow_output } : {}),
    targetPurpose: row.target_purpose,
    reason: row.reason,
    ...(row.metrics ? { metrics: row.metrics } : {}),
    ...(row.confidence !== null && row.confidence !== undefined ? { confidence: Number(row.confidence) } : {}),
    ...(row.notes ? { notes: row.notes } : {}),
    recommendedBy: row.recommended_by,
    authority: {
      clientIdentityId: String((row.authority as Record<string, unknown>)?.clientIdentityId ?? row.recommended_by),
      ...(typeof (row.authority as Record<string, unknown>)?.clientDisplayName === "string"
        ? { clientDisplayName: (row.authority as Record<string, unknown>).clientDisplayName as string } : {}),
      ...(typeof (row.authority as Record<string, unknown>)?.authorizationGrantId === "string"
        ? { authorizationGrantId: (row.authority as Record<string, unknown>).authorizationGrantId as string } : {}),
    },
    status: "Recommended" as const,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export function createPostgresExperimentRepository(pool: Pool): ExperimentRepository {
  return {
    async createManualReview(record) {
      await pool.query("INSERT INTO experiments.manual_reviews(id,experiment_id,record) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING",
        [record.id, record.experimentId, JSON.stringify(record)]);
    },
    async getManualReview(id) {
      const r = await pool.query<{record: ManualReviewRecord}>("SELECT record FROM experiments.manual_reviews WHERE id=$1", [id]);
      return r.rows[0]?.record ?? null;
    },
    async appendManualJudgment(record) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT id FROM experiments.manual_reviews WHERE id=$1 FOR UPDATE", [record.reviewId]);
        const existing = await client.query("SELECT id FROM experiments.manual_judgments WHERE id=$1", [record.id]);
        if (existing.rowCount) { await client.query("COMMIT"); return true; }
        const head = await client.query<{id: string}>(`SELECT j.id FROM experiments.manual_judgments j
          WHERE review_id=$1 AND item_id=$2 AND NOT EXISTS(SELECT 1 FROM experiments.manual_judgments n WHERE n.supersedes=j.id)`, [record.reviewId,record.itemId]);
        if ((head.rows[0]?.id ?? null) !== record.supersedes) { await client.query("ROLLBACK"); return false; }
        await client.query("INSERT INTO experiments.manual_judgments(id,review_id,item_id,supersedes,record) VALUES($1,$2,$3,$4,$5)",
          [record.id,record.reviewId,record.itemId,record.supersedes,JSON.stringify(record)]);
        await client.query("COMMIT"); return true;
      } catch(error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    },
    async getManualJudgmentsPage(reviewId: string, window: ListWindow) {
      return mapListWindow(await readListWindow<{ record: ManualJudgment }>(pool, window, {
        table: "experiments.manual_judgments", column: "sequence", ordinal: "sequence",
        where: "review_id=$1", values: [reviewId],
      }), row => row.record);
    },
    async getManualJudgments(reviewId) {
      const r = await pool.query<{record: ManualJudgment}>("SELECT record FROM experiments.manual_judgments WHERE review_id=$1 ORDER BY sequence", [reviewId]);
      return r.rows.map(r => r.record);
    },

    async createExperimentWithTrials(record, trials) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        await client.query(
          `INSERT INTO experiments.experiments (
            id, name, description, status, origin, client_identity_id, manifest, manifest_fingerprint,
            created_at, started_at, completed_at, cancelled_at, cancellation_reason
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [record.id, record.name, record.description ?? null, record.status,
            JSON.stringify(record.origin), record.clientIdentityId ?? null,
            JSON.stringify(record.manifest), record.manifestFingerprint, record.createdAt,
            record.startedAt ?? null, record.completedAt ?? null, record.cancelledAt ?? null,
            record.cancellationReason ?? null],
        );
        for (const trial of trials) {
          await client.query(
            `INSERT INTO experiments.trials (
              id, experiment_id, case_id, variant_id, repetition_index, schedule_slot,
              operation_run_id, status, execution_outcome, evaluation_outcome, eligibility_outcome,
              created_at, started_at, completed_at, workflow_run_id, waiting_reason
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
            [trial.id, trial.experimentId, trial.caseId, trial.variantId,
              trial.repetitionIndex, trial.scheduleSlot, trial.operationRunId ?? null,
              trial.status, trial.executionOutcome ? JSON.stringify(trial.executionOutcome) : null,
              trial.evaluationOutcome ? JSON.stringify(trial.evaluationOutcome) : null,
              trial.eligibilityOutcome ? JSON.stringify(trial.eligibilityOutcome) : null,
              trial.createdAt, trial.startedAt ?? null, trial.completedAt ?? null,
              trial.workflowRunId ?? null, trial.waitingReason ? JSON.stringify(trial.waitingReason) : null],
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },

    async createExperiment(record: ExperimentRecord): Promise<void> {
      await this.createExperimentWithTrials(record, []);
    },

    async getExperiment(id: string): Promise<ExperimentRecord | null> {
      const res = await pool.query<{
        id: string;
        name: string;
        description: string | null;
        status: ExperimentStatus;
        origin: any;
        client_identity_id: string | null;
        manifest: any;
        manifest_fingerprint: string;
        created_at: Date;
        started_at: Date | null;
        completed_at: Date | null;
        cancelled_at: Date | null;
        cancellation_reason: string | null;
      }>(
        `SELECT id, name, description, status, origin, client_identity_id, manifest, manifest_fingerprint,
                created_at, started_at, completed_at, cancelled_at, cancellation_reason
           FROM experiments.experiments
          WHERE id = $1`,
        [id],
      );

      const row = res.rows[0];
      if (!row) return null;

      return {
        id: row.id,
        name: row.name,
        ...(row.description ? { description: row.description } : {}),
        status: row.status,
        origin: (typeof row.origin === "string" ? JSON.parse(row.origin) : row.origin) ?? { kind: "Owner" },
        ...(row.client_identity_id ? { clientIdentityId: row.client_identity_id } : {}),
        manifest: typeof row.manifest === "string" ? JSON.parse(row.manifest) : row.manifest,
        manifestFingerprint: row.manifest_fingerprint,
        createdAt: new Date(row.created_at),
        ...(row.started_at ? { startedAt: new Date(row.started_at) } : {}),
        ...(row.completed_at ? { completedAt: new Date(row.completed_at) } : {}),
        ...(row.cancelled_at ? { cancelledAt: new Date(row.cancelled_at) } : {}),
        ...(row.cancellation_reason ? { cancellationReason: row.cancellation_reason } : {}),
      };
    },

    async getRunningExperiments(): Promise<ExperimentRecord[]> {
      const result = await pool.query<{ id: string }>("SELECT id FROM experiments.experiments WHERE status = 'Running'");
      const records = await Promise.all(result.rows.map((row) => this.getExperiment(row.id)));
      return records.filter((record): record is ExperimentRecord => record !== null);
    },

    async getDrivableExperiments(cancelledIds = []): Promise<ExperimentRecord[]> {
      const result = await pool.query<{ id: string }>(
        `SELECT id FROM experiments.experiments
          WHERE (status = 'Running' OR (status IN ('Planned', 'AwaitingApproval', 'Held')
              AND origin->>'kind' = 'WorkflowStep') OR (status = 'Cancelled' AND (id = ANY($1::uuid[])
              OR EXISTS (SELECT 1 FROM experiments.trials t WHERE t.experiment_id = experiments.id
                AND t.status IN ('Pending', 'Running', 'AwaitingApproval', 'Held')))))
            AND client_identity_id IS NOT NULL
          ORDER BY created_at ASC`, [cancelledIds],
      );
      const records = await Promise.all(result.rows.map((row) => this.getExperiment(row.id)));
      return records.filter((record): record is ExperimentRecord => record !== null);
    },

    async hasPinnedCatalogSnapshot(id, capability, providerRevisionIds) {
      const result = await pool.query<{ snapshot: Record<string, unknown> }>(
        "SELECT snapshot FROM providers.catalog_snapshots WHERE id = $1 AND snapshot->'capability'->>'id' = $2",
        [id, capability],
      );
      const snapshot = result.rows[0]?.snapshot;
      if (!snapshot) return false;
      const entries = Array.isArray(snapshot.providers) ? snapshot.providers
        : snapshot.provider ? [snapshot.provider] : [];
      const pinned = new Set(entries.map((entry: any) => entry.revisionId));
      return providerRevisionIds.every((revisionId) => pinned.has(revisionId));
    },

    async acquireRunner() {
      const client = await pool.connect();
      try {
        const lock = await client.query<{ acquired: boolean }>(
          "SELECT pg_try_advisory_lock(hashtext('experiments-driver')) AS acquired",
        );
        if (!lock.rows[0]!.acquired) { client.release(); return null; }
        return async () => {
          try { await client.query("SELECT pg_advisory_unlock(hashtext('experiments-driver'))"); }
          catch (error) { client.release(true); throw error; }
          client.release();
        };
      } catch (error) { client.release(true); throw error; }
    },

    async claimExperiment(id: string, startedAt: Date, resumeRunning = false): Promise<boolean> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext('execution-admission-local'))");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        // An Experiment parked on a matching Disclosure Approval keeps its local
        // runner reservation, so a second Experiment can never overlap it.
        const result = await client.query(
          `UPDATE experiments.experiments SET status = 'Running', started_at = COALESCE(started_at, $2)
            WHERE id = $1 AND (status IN ('Planned', 'AwaitingApproval', 'Held') OR ($3 AND status = 'Running'))
              AND NOT EXISTS (SELECT 1 FROM experiments.experiments
                WHERE id <> $1 AND status IN ('Running', 'AwaitingApproval', 'Held'))
              AND NOT EXISTS (SELECT 1 FROM execution.jobs job JOIN execution.operation_runs op ON op.id = job.operation_run_id
                WHERE job.status = 'Running' AND job.leased_until >= $2 AND op.experiment_id IS DISTINCT FROM $1)`,
          [id, startedAt, resumeRunning],
        );
        await client.query("COMMIT");
        return result.rowCount === 1;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async updateExperimentStatus(
      id: string,
      status: ExperimentStatus,
      update: {
        startedAt?: Date | undefined;
        completedAt?: Date | undefined;
        cancelledAt?: Date | undefined;
        cancellationReason?: string | undefined;
      },
    ): Promise<void> {
      const clauses: string[] = ["status = $2"];
      const params: any[] = [id, status];
      let paramIndex = 3;

      if (update.startedAt !== undefined) {
        clauses.push(`started_at = $${paramIndex++}`);
        params.push(update.startedAt);
      }
      if (update.completedAt !== undefined) {
        clauses.push(`completed_at = $${paramIndex++}`);
        params.push(update.completedAt);
      }
      if (update.cancelledAt !== undefined) {
        clauses.push(`cancelled_at = $${paramIndex++}`);
        params.push(update.cancelledAt);
      }
      if (update.cancellationReason !== undefined) {
        clauses.push(`cancellation_reason = $${paramIndex++}`);
        params.push(update.cancellationReason);
      }

      await pool.query(
        `UPDATE experiments.experiments
            SET ${clauses.join(", ")}
          WHERE id = $1 AND (status <> 'Cancelled' OR $2 = 'Cancelled')`,
        params,
      );
    },

    async createTrials(trials: readonly ExperimentTrialRecord[]): Promise<void> {
      if (trials.length === 0) return;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        for (const t of trials) {
          await client.query(
            `INSERT INTO experiments.trials (
              id, experiment_id, case_id, variant_id, repetition_index, schedule_slot,
              operation_run_id, status, execution_outcome, evaluation_outcome, eligibility_outcome,
              created_at, started_at, completed_at, workflow_run_id, waiting_reason
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
            ON CONFLICT (experiment_id, case_id, variant_id, repetition_index) DO NOTHING`,
            [
              t.id,
              t.experimentId,
              t.caseId,
              t.variantId,
              t.repetitionIndex,
              t.scheduleSlot,
              t.operationRunId ?? null,
              t.status,
              t.executionOutcome ? JSON.stringify(t.executionOutcome) : null,
              t.evaluationOutcome ? JSON.stringify(t.evaluationOutcome) : null,
              t.eligibilityOutcome ? JSON.stringify(t.eligibilityOutcome) : null,
              t.createdAt,
              t.startedAt ?? null,
              t.completedAt ?? null,
              t.workflowRunId ?? null,
              t.waitingReason ? JSON.stringify(t.waitingReason) : null,
            ],
          );
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },

    async getTrials(experimentId: string): Promise<ExperimentTrialRecord[]> {
      const res = await pool.query<{
        id: string;
        experiment_id: string;
        case_id: string;
        variant_id: string;
        repetition_index: number;
        schedule_slot: number;
        operation_run_id: string | null;
        workflow_run_id: string | null;
        waiting_reason: { code: string; message: string } | null;
        status: any;
        execution_outcome: any;
        evaluation_outcome: any;
        eligibility_outcome: any;
        created_at: Date;
        started_at: Date | null;
        completed_at: Date | null;
      }>(
        `SELECT id, experiment_id, case_id, variant_id, repetition_index, schedule_slot,
                operation_run_id, workflow_run_id, waiting_reason, status, execution_outcome, evaluation_outcome, eligibility_outcome,
                created_at, started_at, completed_at
           FROM experiments.trials
          WHERE experiment_id = $1
          ORDER BY schedule_slot ASC`,
        [experimentId],
      );

      return res.rows.map((row) => ({
        id: row.id,
        experimentId: row.experiment_id,
        caseId: row.case_id,
        variantId: row.variant_id,
        repetitionIndex: row.repetition_index,
        scheduleSlot: row.schedule_slot,
        ...(row.operation_run_id ? { operationRunId: row.operation_run_id } : {}),
        ...(row.workflow_run_id ? { workflowRunId: row.workflow_run_id } : {}),
        ...(row.waiting_reason ? { waitingReason: row.waiting_reason } : {}),
        status: row.status,
        ...(row.execution_outcome
          ? { executionOutcome: typeof row.execution_outcome === "string" ? JSON.parse(row.execution_outcome) : row.execution_outcome }
          : {}),
        ...(row.evaluation_outcome
          ? { evaluationOutcome: typeof row.evaluation_outcome === "string" ? JSON.parse(row.evaluation_outcome) : row.evaluation_outcome }
          : {}),
        ...(row.eligibility_outcome
          ? { eligibilityOutcome: typeof row.eligibility_outcome === "string" ? JSON.parse(row.eligibility_outcome) : row.eligibility_outcome }
          : {}),
        createdAt: new Date(row.created_at),
        ...(row.started_at ? { startedAt: new Date(row.started_at) } : {}),
        ...(row.completed_at ? { completedAt: new Date(row.completed_at) } : {}),
      }));
    },

    async getTrial(trialId: string): Promise<ExperimentTrialRecord | null> {
      const res = await pool.query<{
        id: string;
        experiment_id: string;
        case_id: string;
        variant_id: string;
        repetition_index: number;
        schedule_slot: number;
        operation_run_id: string | null;
        workflow_run_id: string | null;
        waiting_reason: { code: string; message: string } | null;
        status: any;
        execution_outcome: any;
        evaluation_outcome: any;
        eligibility_outcome: any;
        created_at: Date;
        started_at: Date | null;
        completed_at: Date | null;
      }>(
        `SELECT id, experiment_id, case_id, variant_id, repetition_index, schedule_slot,
                operation_run_id, workflow_run_id, waiting_reason, status, execution_outcome, evaluation_outcome, eligibility_outcome,
                created_at, started_at, completed_at
           FROM experiments.trials
          WHERE id = $1`,
        [trialId],
      );

      const row = res.rows[0];
      if (!row) return null;

      return {
        id: row.id,
        experimentId: row.experiment_id,
        caseId: row.case_id,
        variantId: row.variant_id,
        repetitionIndex: row.repetition_index,
        scheduleSlot: row.schedule_slot,
        ...(row.operation_run_id ? { operationRunId: row.operation_run_id } : {}),
        ...(row.workflow_run_id ? { workflowRunId: row.workflow_run_id } : {}),
        ...(row.waiting_reason ? { waitingReason: row.waiting_reason } : {}),
        status: row.status,
        ...(row.execution_outcome
          ? { executionOutcome: typeof row.execution_outcome === "string" ? JSON.parse(row.execution_outcome) : row.execution_outcome }
          : {}),
        ...(row.evaluation_outcome
          ? { evaluationOutcome: typeof row.evaluation_outcome === "string" ? JSON.parse(row.evaluation_outcome) : row.evaluation_outcome }
          : {}),
        ...(row.eligibility_outcome
          ? { eligibilityOutcome: typeof row.eligibility_outcome === "string" ? JSON.parse(row.eligibility_outcome) : row.eligibility_outcome }
          : {}),
        createdAt: new Date(row.created_at),
        ...(row.started_at ? { startedAt: new Date(row.started_at) } : {}),
        ...(row.completed_at ? { completedAt: new Date(row.completed_at) } : {}),
      };
    },

    async updateTrial(trialId: string, update: Partial<ExperimentTrialRecord>): Promise<void> {
      const clauses: string[] = [];
      const params: any[] = [trialId];
      let paramIndex = 2;

      if (update.operationRunId !== undefined) {
        clauses.push(`operation_run_id = COALESCE(operation_run_id, $${paramIndex++})`);
        params.push(update.operationRunId);
      }
      if (update.workflowRunId !== undefined) {
        clauses.push(`workflow_run_id = COALESCE(workflow_run_id, $${paramIndex++})`);
        params.push(update.workflowRunId);
      }
      if (update.waitingReason !== undefined) {
        clauses.push(`waiting_reason = $${paramIndex++}`);
        params.push(JSON.stringify(update.waitingReason));
      } else if (update.status !== undefined) clauses.push("waiting_reason = NULL");
      if (update.status !== undefined) {
        clauses.push(`status = $${paramIndex++}`);
        params.push(update.status);
      }
      if (update.executionOutcome !== undefined) {
        clauses.push(`execution_outcome = $${paramIndex++}`);
        params.push(update.executionOutcome ? JSON.stringify(update.executionOutcome) : null);
      }
      if (update.evaluationOutcome !== undefined) {
        clauses.push(`evaluation_outcome = $${paramIndex++}`);
        params.push(update.evaluationOutcome ? JSON.stringify(update.evaluationOutcome) : null);
      }
      if (update.eligibilityOutcome !== undefined) {
        clauses.push(`eligibility_outcome = $${paramIndex++}`);
        params.push(update.eligibilityOutcome ? JSON.stringify(update.eligibilityOutcome) : null);
      }
      if (update.startedAt !== undefined) {
        clauses.push(`started_at = $${paramIndex++}`);
        params.push(update.startedAt);
      }
      if (update.completedAt !== undefined) {
        clauses.push(`completed_at = $${paramIndex++}`);
        params.push(update.completedAt);
      }

      if (clauses.length === 0) return;

      await pool.query(
        `UPDATE experiments.trials
            SET ${clauses.join(", ")}
          WHERE id = $1 AND status IN ('Pending', 'Running', 'AwaitingApproval', 'Held')`,
        params,
      );
    },

    async createResultSelection(selection: ResultSelectionRecord): Promise<void> {
      await pool.query(
        `INSERT INTO experiments.result_selections (
          id, experiment_id, trial_id, variant_id, case_id, artifact_id,
          target_purpose, selected_by, authority, reason, notes, created_at, workflow_output
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (id) DO NOTHING`,
        [
          selection.id,
          selection.experimentId,
          selection.trialId ?? null,
          selection.variantId,
          selection.caseId ?? null,
          selection.artifactId,
          selection.targetPurpose,
          selection.selectedBy,
          JSON.stringify(selection.authority),
          selection.reason,
          selection.notes ?? null,
          new Date(selection.createdAt),
          selection.workflowOutput ? JSON.stringify(selection.workflowOutput) : null,
        ],
      );
    },

    async getResultSelectionsPage(experimentId: string, window: ListWindow) {
      return mapListWindow(await readListWindow<Parameters<typeof toResultSelection>[0]>(pool, window, {
        table: "experiments.result_selections", where: "experiment_id = $1", values: [experimentId],
      }), toResultSelection);
    },

    async getResultSelections(experimentId: string): Promise<ResultSelectionRecord[]> {
      const res = await pool.query<Parameters<typeof toResultSelection>[0]>(
        `SELECT id, experiment_id, trial_id, variant_id, case_id, artifact_id,
                target_purpose, selected_by, authority, reason, notes, created_at, workflow_output
           FROM experiments.result_selections
          WHERE experiment_id = $1
          ORDER BY created_at ASC`,
        [experimentId],
      );

      return res.rows.map(toResultSelection);
    },
    async getResultSelection(id): Promise<ResultSelectionRecord | null> {
      const result = await pool.query<{ experiment_id: string }>(
        "SELECT experiment_id FROM experiments.result_selections WHERE id = $1", [id],
      );
      if (!result.rows[0]) return null;
      return (await this.getResultSelections(result.rows[0].experiment_id)).find((item) => item.id === id) ?? null;
    },

    async createSelectionRecommendation(recommendation: SelectionRecommendationRecord): Promise<void> {
      await pool.query(
        `INSERT INTO experiments.selection_recommendations (
          id, experiment_id, variant_id, trial_id, artifact_id,
          target_purpose, reason, metrics, confidence, notes,
          recommended_by, authority, status, created_at, case_id, workflow_output
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) ON CONFLICT (id) DO NOTHING`,
        [
          recommendation.id,
          recommendation.experimentId,
          recommendation.variantId,
          recommendation.trialId ?? null,
          recommendation.artifactId,
          recommendation.targetPurpose,
          recommendation.reason,
          recommendation.metrics ? JSON.stringify(recommendation.metrics) : null,
          recommendation.confidence ?? null,
          recommendation.notes ?? null,
          recommendation.recommendedBy,
          JSON.stringify(recommendation.authority),
          recommendation.status,
          new Date(recommendation.createdAt),
          recommendation.caseId ?? null,
          recommendation.workflowOutput ? JSON.stringify(recommendation.workflowOutput) : null,
        ],
      );
    },

    async getSelectionRecommendationsPage(experimentId: string, window: ListWindow) {
      return mapListWindow(await readListWindow<Parameters<typeof toSelectionRecommendation>[0]>(pool, window, {
        table: "experiments.selection_recommendations", where: "experiment_id = $1", values: [experimentId],
      }), toSelectionRecommendation);
    },

    async getSelectionRecommendations(experimentId: string): Promise<SelectionRecommendationRecord[]> {
      const res = await pool.query<Parameters<typeof toSelectionRecommendation>[0]>(
        `SELECT id, experiment_id, variant_id, trial_id, artifact_id,
                target_purpose, reason, metrics, confidence, notes,
                recommended_by, authority, status, created_at, case_id, workflow_output
           FROM experiments.selection_recommendations
          WHERE experiment_id = $1
          ORDER BY created_at ASC`,
        [experimentId],
      );

      return res.rows.map(toSelectionRecommendation);
    },

    async getSelectionRecommendation(id: string): Promise<SelectionRecommendationRecord | null> {
      const res = await pool.query<{
        id: string;
        experiment_id: string;
        variant_id: string;
        case_id: string | null;
        trial_id: string | null;
        artifact_id: string;
        workflow_output: ResultSelectionRecord["workflowOutput"] | null;
        target_purpose: string;
        reason: string;
        metrics: Record<string, number> | null;
        confidence: string | number | null;
        notes: string | null;
        recommended_by: string;
        authority: Record<string, unknown> | null;
        status: string;
        created_at: Date;
      }>(
        `SELECT id, experiment_id, variant_id, trial_id, artifact_id,
                target_purpose, reason, metrics, confidence, notes,
                recommended_by, authority, status, created_at, case_id, workflow_output
           FROM experiments.selection_recommendations
          WHERE id = $1
          LIMIT 1`,
        [id],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        id: row.id,
        experimentId: row.experiment_id,
        variantId: row.variant_id,
        ...(row.case_id ? { caseId: row.case_id } : {}),
        ...(row.trial_id ? { trialId: row.trial_id } : {}),
        artifactId: row.artifact_id,
        ...(row.workflow_output ? { workflowOutput: row.workflow_output } : {}),
        targetPurpose: row.target_purpose,
        reason: row.reason,
        ...(row.metrics ? { metrics: row.metrics } : {}),
        ...(row.confidence !== null && row.confidence !== undefined ? { confidence: Number(row.confidence) } : {}),
        ...(row.notes ? { notes: row.notes } : {}),
        recommendedBy: row.recommended_by,
        authority: {
          clientIdentityId: String((row.authority as Record<string, unknown>)?.clientIdentityId ?? row.recommended_by),
          ...(typeof (row.authority as Record<string, unknown>)?.clientDisplayName === "string"
            ? { clientDisplayName: (row.authority as Record<string, unknown>).clientDisplayName as string } : {}),
          ...(typeof (row.authority as Record<string, unknown>)?.authorizationGrantId === "string"
            ? { authorizationGrantId: (row.authority as Record<string, unknown>).authorizationGrantId as string } : {}),
        },
        status: "Recommended" as const,
        createdAt: new Date(row.created_at).toISOString(),
      };
    },
    async createPromotionProposal(proposal): Promise<void> {
      await pool.query(
        "INSERT INTO experiments.promotion_proposals (id, selection_id, experiment_id, capability_id, provider_revision_id, catalog_snapshot_id, proposal, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        [proposal.id, proposal.selectionId, proposal.experimentId, proposal.capability, proposal.providerRevisionId,
          proposal.catalogSnapshotId, JSON.stringify(proposal), new Date(proposal.createdAt)],
      );
    },
    async getPromotionProposal(id): Promise<PromotionProposal | null> {
      const result = await pool.query<{ proposal: PromotionProposal }>(
        "SELECT proposal FROM experiments.promotion_proposals WHERE id = $1", [id],
      );
      return result.rows[0]?.proposal ?? null;
    },
    async createCorpusCaseMaterialization(materialization): Promise<void> {
      try {
        await pool.query(
          `INSERT INTO experiments.corpus_case_materializations
             (corpus_id, case_id, case_revision, input_artifact_id, content_sha256, media_type, authority, recorded_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [materialization.corpusId, materialization.caseId, materialization.caseRevision,
            materialization.inputArtifactId, materialization.contentSha256, materialization.mediaType,
            JSON.stringify(materialization.authority), new Date(materialization.recordedAt)],
        );
      } catch (error) {
        // The primary key is (corpus, case, case revision), so a second materialization of
        // the same revision is a conflict the Owner must resolve with a new case revision.
        if (isUniqueViolation(error)) {
          throw new CorpusError("corpus_case_already_materialized",
            `Case '${materialization.caseId}' revision ${materialization.caseRevision} already has a materialized document.`);
        }
        throw error;
      }
    },
    async getCorpusCaseMaterializations(corpusId): Promise<CorpusCaseMaterialization[]> {
      const result = await pool.query<CorpusCaseMaterializationRow>(
        `SELECT corpus_id, case_id, case_revision, input_artifact_id, content_sha256, media_type, authority, recorded_at
           FROM experiments.corpus_case_materializations WHERE corpus_id = $1
          ORDER BY case_id, case_revision`, [corpusId],
      );
      return result.rows.map(toCorpusCaseMaterialization);
    },
    async createCorpusReport(report): Promise<void> {
      try {
        await pool.query(
          `INSERT INTO experiments.corpus_reports
             (id, corpus_id, corpus_revision, corpus_fingerprint, experiment_id, status, verdict, report, authority, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [report.id, report.corpusId, report.corpusRevision, report.corpusFingerprint, report.experimentId,
            report.status, report.verdict, JSON.stringify(report), JSON.stringify(report.authority),
            new Date(report.createdAt)],
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new CorpusError("corpus_report_identity_conflict",
            "A Corpus Report with this identity already exists.");
        }
        throw error;
      }
    },
    async getCorpusReport(id): Promise<CorpusReport | null> {
      const result = await pool.query<{ report: CorpusReport; status: string; published_at: Date | null; review: CorpusReport["review"] | null }>(
        "SELECT report, status, published_at, review FROM experiments.corpus_reports WHERE id = $1", [id],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        ...row.report,
        status: row.status as CorpusReport["status"],
        ...(row.published_at ? { publishedAt: row.published_at.toISOString() } : {}),
        ...(row.review ? { review: row.review } : {}),
      };
    },
    async publishCorpusReport(id, publishedAt, review): Promise<boolean> {
      const result = await pool.query(
        `UPDATE experiments.corpus_reports SET status = 'Published', published_at = $2, review = $3
          WHERE id = $1 AND status = 'Draft'`,
        [id, publishedAt, JSON.stringify(review)],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async createCaseAdjudication(adjudication): Promise<void> {
      try {
        await pool.query(
          `INSERT INTO experiments.case_adjudications
             (id, report_id, corpus_id, case_id, case_revision, supersedes_id, adjudication, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [adjudication.id, adjudication.reportId, adjudication.corpusId, adjudication.caseId,
            adjudication.caseRevision, adjudication.supersedesAdjudicationId ?? null,
            JSON.stringify(adjudication), new Date(adjudication.createdAt)],
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new CorpusError("case_adjudication_identity_conflict",
            "A Case Adjudication with this identity already exists.");
        }
        throw error;
      }
    },
    async getCaseAdjudications(reportId): Promise<CaseAdjudication[]> {
      const result = await pool.query<{ adjudication: CaseAdjudication }>(
        "SELECT adjudication FROM experiments.case_adjudications WHERE report_id = $1 ORDER BY created_at, id",
        [reportId],
      );
      return result.rows.map((row) => row.adjudication);
    },
  };
}

export function createInMemoryExperimentRepository(): ExperimentRepository {
  const experiments = new Map<string, ExperimentRecord>();
  const trials = new Map<string, ExperimentTrialRecord>();
  const selections: ResultSelectionRecord[] = [];
  const recommendations: SelectionRecommendationRecord[] = [];
  const proposals = new Map<string, PromotionProposal>();
  const materializations = new Map<string, CorpusCaseMaterialization>();
  const reports = new Map<string, CorpusReport>();
  const adjudications: CaseAdjudication[] = [];

  const manualReviews = new Map<string, ManualReviewRecord>();
  const manualJudgments: ManualJudgment[] = [];
  let runnerActive = false;
  return {
    async createManualReview(record) { if (!manualReviews.has(record.id)) manualReviews.set(record.id, structuredClone(record)); },
    async getManualReview(id) { return structuredClone(manualReviews.get(id) ?? null); },
    async appendManualJudgment(record) {
      if (manualJudgments.some(j => j.id === record.id)) return true;
      const head = manualJudgments.filter(j => j.reviewId === record.reviewId && j.itemId === record.itemId).at(-1);
      if ((head?.id ?? null) !== record.supersedes) return false;
      manualJudgments.push(structuredClone(record)); return true;
    },
    async getManualJudgments(id) { return structuredClone(manualJudgments.filter(j => j.reviewId === id)); },

    async createExperimentWithTrials(record, newTrials) {
      if (experiments.has(record.id)) throw new Error("experiment_identity_conflict");
      experiments.set(record.id, { ...record });
      for (const trial of newTrials) trials.set(trial.id, { ...trial });
    },

    async createExperiment(record: ExperimentRecord): Promise<void> {
      experiments.set(record.id, { ...record });
    },

    async getExperiment(id: string): Promise<ExperimentRecord | null> {
      const e = experiments.get(id);
      return e ? { ...e } : null;
    },

    async getRunningExperiments(): Promise<ExperimentRecord[]> {
      return Array.from(experiments.values()).filter((experiment) => experiment.status === "Running").map((experiment) => ({ ...experiment }));
    },

    async getDrivableExperiments(cancelledIds = []): Promise<ExperimentRecord[]> {
      return Array.from(experiments.values())
        .filter((experiment) => ((experiment.status === "Cancelled" && (cancelledIds.includes(experiment.id)
          || [...trials.values()].some(trial => trial.experimentId === experiment.id && ["Pending", "Running", "AwaitingApproval", "Held"].includes(trial.status)))) || experiment.status === "Running" || ((experiment.status === "Planned" || (experiment.status === "AwaitingApproval" || experiment.status === "Held"))
          && experiment.origin.kind === "WorkflowStep"))
          && experiment.clientIdentityId !== undefined)
        .map((experiment) => ({ ...experiment }));
    },

    async hasPinnedCatalogSnapshot(): Promise<boolean> {
      return true;
    },

    async acquireRunner() {
      if (runnerActive) return null;
      runnerActive = true;
      return async () => { runnerActive = false; };
    },

    async claimExperiment(id: string, startedAt: Date, resumeRunning = false): Promise<boolean> {
      const experiment = experiments.get(id);
      if (!experiment || (experiment.status !== "Planned" && experiment.status !== "AwaitingApproval" && experiment.status !== "Held" && !(resumeRunning && experiment.status === "Running"))
        || Array.from(experiments.values()).some(
          (candidate) => candidate.id !== id
            && (candidate.status === "Running" || (candidate.status === "AwaitingApproval" || candidate.status === "Held")))) return false;
      experiment.status = "Running";
      experiment.startedAt = experiment.startedAt ?? startedAt;
      return true;
    },

    async updateExperimentStatus(
      id: string,
      status: ExperimentStatus,
      update: {
        startedAt?: Date | undefined;
        completedAt?: Date | undefined;
        cancelledAt?: Date | undefined;
        cancellationReason?: string | undefined;
      },
    ): Promise<void> {
      const e = experiments.get(id);
      if (!e || (e.status === "Cancelled" && status !== "Cancelled")) return;
      e.status = status;
      if (update.startedAt !== undefined) e.startedAt = update.startedAt;
      if (update.completedAt !== undefined) e.completedAt = update.completedAt;
      if (update.cancelledAt !== undefined) e.cancelledAt = update.cancelledAt;
      if (update.cancellationReason !== undefined) e.cancellationReason = update.cancellationReason;
    },

    async createTrials(newTrials: readonly ExperimentTrialRecord[]): Promise<void> {
      for (const t of newTrials) {
        trials.set(t.id, { ...t });
      }
    },

    async getTrials(experimentId: string): Promise<ExperimentTrialRecord[]> {
      return Array.from(trials.values())
        .filter((t) => t.experimentId === experimentId)
        .sort((a, b) => a.scheduleSlot - b.scheduleSlot)
        .map((t) => ({ ...t }));
    },

    async getTrial(trialId: string): Promise<ExperimentTrialRecord | null> {
      const t = trials.get(trialId);
      return t ? { ...t } : null;
    },

    async updateTrial(trialId: string, update: Partial<ExperimentTrialRecord>): Promise<void> {
      const t = trials.get(trialId);
      if (!t || !["Pending", "Running", "AwaitingApproval", "Held"].includes(t.status)) return;
      const operationRunId = t.operationRunId ?? update.operationRunId;
      Object.assign(t, update);
      if (operationRunId) t.operationRunId = operationRunId;
    },

    async createResultSelection(selection: ResultSelectionRecord): Promise<void> {
      if (!selections.some((saved) => saved.id === selection.id)) selections.push({ ...selection });
    },



    async getResultSelections(experimentId: string): Promise<ResultSelectionRecord[]> {
      return selections.filter((s) => s.experimentId === experimentId).map((s) => ({ ...s }));
    },
    async getResultSelection(id): Promise<ResultSelectionRecord | null> {
      return selections.find((selection) => selection.id === id) ?? null;
    },
    async createSelectionRecommendation(recommendation: SelectionRecommendationRecord): Promise<void> {
      recommendations.push({ ...recommendation });
    },


    async getSelectionRecommendations(experimentId: string): Promise<SelectionRecommendationRecord[]> {
      return recommendations.filter((r) => r.experimentId === experimentId).map((r) => ({ ...r }));
    },
    async getSelectionRecommendation(id: string): Promise<SelectionRecommendationRecord | null> {
      return recommendations.find((r) => r.id === id) ?? null;
    },
    async createPromotionProposal(proposal): Promise<void> {
      proposals.set(proposal.id, structuredClone(proposal));
    },
    async getPromotionProposal(id): Promise<PromotionProposal | null> {
      const proposal = proposals.get(id);
      return proposal ? structuredClone(proposal) : null;
    },
    async createCorpusCaseMaterialization(materialization): Promise<void> {
      const key = `${materialization.corpusId}:${materialization.caseId}:${materialization.caseRevision}`;
      if (materializations.has(key)) throw new CorpusError("corpus_case_already_materialized",
        `Case '${materialization.caseId}' revision ${materialization.caseRevision} already has a materialized document.`);
      materializations.set(key, structuredClone(materialization));
    },
    async getCorpusCaseMaterializations(corpusId): Promise<CorpusCaseMaterialization[]> {
      return [...materializations.values()]
        .filter((item) => item.corpusId === corpusId)
        .map((item) => structuredClone(item));
    },
    async createCorpusReport(report): Promise<void> {
      if (reports.has(report.id)) throw new CorpusError("corpus_report_identity_conflict",
        "A Corpus Report with this identity already exists.");
      reports.set(report.id, structuredClone(report));
    },
    async getCorpusReport(id): Promise<CorpusReport | null> {
      const report = reports.get(id);
      return report ? structuredClone(report) : null;
    },
    async publishCorpusReport(id, publishedAt, review): Promise<boolean> {
      const report = reports.get(id);
      if (!report || report.status === "Published") return false;
      report.status = "Published";
      report.publishedAt = publishedAt.toISOString();
      report.review = structuredClone(review);
      return true;
    },
    async createCaseAdjudication(adjudication): Promise<void> {
      if (adjudications.some((item) => item.id === adjudication.id)) {
        throw new CorpusError("case_adjudication_identity_conflict",
          "A Case Adjudication with this identity already exists.");
      }
      adjudications.push(structuredClone(adjudication));
    },
    async getCaseAdjudications(reportId): Promise<CaseAdjudication[]> {
      return adjudications.filter((item) => item.reportId === reportId).map((item) => structuredClone(item));
    },
  };
}
