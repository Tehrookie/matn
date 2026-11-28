import type { Pool } from "pg";
import type { WorkflowDefinitionPayload } from "../workflows/workflow.js";
import { WorkflowError } from "../workflows/service.js";
import type {
  WorkflowRepository,
  WorkflowDefinitionView,
  WorkflowOutputManifestView,
  WorkflowRunView,
  WorkflowStepInstanceStatus,
  WorkflowStepInstanceView,
} from "../workflows/service.js";

const WORKFLOW_STEP_GENERATION_SELECT = `
  SELECT wsg.id, wsi.step_id, wsg.generation, wsg.status, wsg.inputs, wsg.outputs,
         wsg.operation_run_id, wsg.experiment_id, wsg.experiment_created, wsg.selection_id
    FROM workflows.workflow_step_generations wsg
    JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
   WHERE wsi.workflow_run_id = $1 AND wsi.step_id = $2 AND wsg.generation = $3`;

export function createPostgresWorkflowRepository(pool: Pool): WorkflowRepository {
  return {
    async listStaleOperationRunIds(workflowRunId, activeIds) {
      const result = await pool.query<{ operation_run_id: string }>(
        `SELECT DISTINCT COALESCE(wsg.operation_run_id, wsg.id) AS operation_run_id
           FROM workflows.workflow_step_generations wsg
           JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
          WHERE wsi.workflow_run_id = $1 AND wsg.status IN ('Stale', 'Cancelled')
            AND ($2::uuid[] IS NULL OR COALESCE(wsg.operation_run_id, wsg.id) = ANY($2::uuid[]))`,
        [workflowRunId, activeIds ?? null],
      );
      return result.rows.map((row) => row.operation_run_id);
    },
    async applyResultSelectionTransition(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        const run = await client.query<{ status: string }>(
          "SELECT status FROM workflows.workflow_runs WHERE id = $1 FOR UPDATE",
          [input.workflowRunId],
        );
        if (!run.rows[0] || ["Succeeded", "Failed", "Cancelled"].includes(run.rows[0].status)) {
          throw new WorkflowError("invalid_workflow_state", "Workflow Run is no longer active.");
        }
        const current = await client.query<{ generation: number; selection_id: string | null }>(
          `SELECT generation, selection_id FROM workflows.workflow_step_generations
            WHERE workflow_step_instance_id = $1 ORDER BY generation DESC LIMIT 1`,
          [input.stepInstanceId],
        );
        if (current.rows[0] && current.rows[0].generation !== input.expectedGeneration) {
          throw new WorkflowError("invalid_workflow_state", "Result Selection Gate changed before this decision was applied.");
        }
        if (current.rows[0]?.selection_id === input.selectionId) {
          throw new WorkflowError("result_selection_unchanged", "Result Selection is already pinned by this gate.");
        }
        for (const stepId of input.downstreamStepIds) {
          await client.query(
            `UPDATE workflows.workflow_step_generations SET status = 'Stale'
              WHERE id IN (
                SELECT DISTINCT ON (wsi.id) wsg.id
                  FROM workflows.workflow_step_generations wsg
                  JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
                 WHERE wsi.workflow_run_id = $1 AND (wsi.step_id = $2 OR wsi.definition_step_id = $2)
                 ORDER BY wsi.id, wsg.generation DESC
              ) AND status <> 'Stale'`,
            [input.workflowRunId, stepId],
          );
        }
        await client.query(
          `INSERT INTO workflows.workflow_step_generations
            (id, workflow_step_instance_id, generation, status, inputs, outputs,
             status_reason, experiment_id, selection_id, created_at, completed_at)
           VALUES ($1, $2, $3, 'Succeeded', $4, $5, $6, $7, $8, $9, $9)`,
          [input.generationId, input.stepInstanceId, input.nextGeneration,
            JSON.stringify({ experiment: input.experimentId }),
            JSON.stringify({ selectedArtifact: input.artifactId }),
            JSON.stringify(input.statusReason), input.experimentId, input.selectionId, input.now],
        );
        await client.query(
          `UPDATE workflows.workflow_runs
              SET status = 'Running', current_step_id = $1, status_reason = $2,
                  output_manifest_id = null, updated_at = $3
            WHERE id = $4`,
          [input.stepId, JSON.stringify(input.statusReason), input.now, input.workflowRunId],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async publishDefinition(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        await client.query(
          `INSERT INTO workflows.workflow_definitions (id, display_name, description, created_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, description = EXCLUDED.description`,
          [input.id, input.displayName, input.description ?? null, input.now],
        );
        await client.query(
          `SELECT id FROM workflows.workflow_definitions WHERE id = $1 FOR UPDATE`,
          [input.id],
        );

        const replay = await client.query<{
          revision_id: string;
          revision: number;
          state: "Active" | "Retired";
          definition: WorkflowDefinitionPayload;
          created_at: Date;
        }>(
          `SELECT id AS revision_id, revision, state, definition, created_at
             FROM workflows.workflow_definition_revisions
            WHERE command_id = $1`,
          [input.commandId],
        );
        if (replay.rows[0]) {
          await client.query("COMMIT");
          const row = replay.rows[0];
          return {
            schemaVersion: "workflow-definition-v1",
            id: input.id,
            revision: row.revision,
            revisionId: row.revision_id,
            displayName: input.displayName,
            ...(input.description ? { description: input.description } : {}),
            state: row.state,
            definition: row.definition,
            createdAt: row.created_at.toISOString(),
          };
        }

        const revResult = await client.query<{ next_revision: string }>(
          `SELECT COALESCE(MAX(revision), 0) + 1 AS next_revision
             FROM workflows.workflow_definition_revisions
            WHERE workflow_definition_id = $1`,
          [input.id],
        );
        const nextRevision = Number.parseInt(revResult.rows[0]!.next_revision, 10);

        await client.query(
          `INSERT INTO workflows.workflow_definition_revisions
             (id, workflow_definition_id, command_id, revision, state, definition, created_at)
           VALUES ($1, $2, $3, $4, 'Active', $5, $6)`,
          [input.revisionId, input.id, input.commandId, nextRevision, JSON.stringify(input.definition), input.now],
        );

        await client.query("COMMIT");

        return {
          schemaVersion: "workflow-definition-v1",
          id: input.id,
          revision: nextRevision,
          revisionId: input.revisionId,
          displayName: input.displayName,
          ...(input.description ? { description: input.description } : {}),
          state: "Active",
          definition: input.definition,
          createdAt: input.now.toISOString(),
        };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },

    async getDefinition(id, revision) {
      const query = revision !== undefined
        ? `SELECT d.id, d.display_name, d.description, r.id AS revision_id, r.revision, r.state, r.definition, r.created_at
             FROM workflows.workflow_definitions d
             JOIN workflows.workflow_definition_revisions r ON r.workflow_definition_id = d.id
            WHERE d.id = $1 AND r.revision = $2`
        : `SELECT d.id, d.display_name, d.description, r.id AS revision_id, r.revision, r.state, r.definition, r.created_at
             FROM workflows.workflow_definitions d
             JOIN workflows.workflow_definition_revisions r ON r.workflow_definition_id = d.id
            WHERE d.id = $1 AND r.state = 'Active'
            ORDER BY r.revision DESC
            LIMIT 1`;
      const params = revision !== undefined ? [id, revision] : [id];
      const result = await pool.query<{
        id: string;
        display_name: string;
        description: string | null;
        revision_id: string;
        revision: number;
        state: "Active" | "Retired";
        definition: WorkflowDefinitionPayload;
        created_at: Date;
      }>(query, params);

      if (result.rows.length === 0) return null;
      const row = result.rows[0]!;
      return {
        schemaVersion: "workflow-definition-v1",
        id: row.id,
        revision: row.revision,
        revisionId: row.revision_id,
        displayName: row.display_name,
        ...(row.description ? { description: row.description } : {}),
        state: row.state,
        definition: row.definition,
        createdAt: row.created_at.toISOString(),
      };
    },

    async getDefinitionByRevisionId(revisionId) {
      const result = await pool.query<{
        id: string;
        display_name: string;
        description: string | null;
        revision_id: string;
        revision: number;
        state: "Active" | "Retired";
        definition: WorkflowDefinitionPayload;
        created_at: Date;
      }>(
        `SELECT d.id, d.display_name, d.description, r.id AS revision_id, r.revision, r.state, r.definition, r.created_at
           FROM workflows.workflow_definitions d
           JOIN workflows.workflow_definition_revisions r ON r.workflow_definition_id = d.id
          WHERE r.id = $1`,
        [revisionId],
      );
      if (result.rows.length === 0) return null;
      const row = result.rows[0]!;
      return {
        schemaVersion: "workflow-definition-v1",
        id: row.id,
        revision: row.revision,
        revisionId: row.revision_id,
        displayName: row.display_name,
        ...(row.description ? { description: row.description } : {}),
        state: row.state,
        definition: row.definition,
        createdAt: row.created_at.toISOString(),
      };
    },

    async createWorkflowRun(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [input.workflowRunId]);
        const existing = await client.query(
          `SELECT 1 FROM workflows.workflow_runs WHERE id = $1`,
          [input.workflowRunId],
        );
        if (existing.rowCount) {
          await client.query("COMMIT");
          const replay = await this.getWorkflowRun(input.workflowRunId, input.clientIdentityId);
          if (!replay) throw new Error("Existing Workflow Run is not owned by the requesting client.");
          return replay;
        }
        const firstStepId = input.stepInstances[0]?.stepId;
        const initialReason = {
          kind: "RunningStep",
          code: "workflow_started",
          message: `Workflow run started at step ${firstStepId ?? "initial"}.`,
        };

        await client.query(
          `INSERT INTO workflows.workflow_runs
             (id, workflow_definition_revision_id, client_identity_id, status, current_step_id,
              inputs, origin_context, policies, status_reason, created_at, updated_at)
           VALUES ($1, $2, $3, 'Running', $4, $5, $6, $7, $8, $9, $9)`,
          [
            input.workflowRunId,
            input.definitionRevisionId,
            input.clientIdentityId,
            firstStepId ?? null,
            JSON.stringify(input.inputs),
            JSON.stringify(input.originContext),
            JSON.stringify(input.policies),
            JSON.stringify(initialReason),
            input.now,
          ],
        );

        for (const step of input.stepInstances) {
          await client.query(
            `INSERT INTO workflows.workflow_step_instances (id, workflow_run_id, step_id, step_index, definition_step_id, member_position, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [step.id, input.workflowRunId, step.stepId, step.stepIndex, step.definitionStepId ?? step.stepId, step.memberPosition ?? null, input.now],
          );
        }

        await client.query(
          `INSERT INTO workflows.workflow_step_generations
             (id, workflow_step_instance_id, generation, status, inputs, created_at)
           VALUES ($1, $2, 1, 'Pending', $3, $4)`,
          [
            input.firstStepGeneration.id,
            input.firstStepGeneration.stepInstanceId,
            JSON.stringify(input.firstStepGeneration.inputs),
            input.now,
          ],
        );

        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }

      const created = await this.getWorkflowRun(input.workflowRunId);
      if (!created) throw new Error("Failed to read back created workflow run.");
      return created;
    },

    async getWorkflowRun(id, clientIdentityId) {
      const runResult = await pool.query<{
        id: string;
        definition_id: string;
        revision: number;
        revision_id: string;
        status: "Pending" | "Running" | "Held" | "Succeeded" | "Failed" | "Cancelled";
        current_step_id: string | null;
        hold_requested: boolean;
        hold_at_step_id: string | null;
        status_reason: { kind: string; code: string; message: string } | null;
        inputs: Record<string, string>;
        origin_context: { correlationId: string; causationId: string; clientIdentityId: string };
        policies: Record<string, unknown>;
        output_manifest_id: string | null;
        error: { code: string; message: string } | null;
        created_at: Date;
        updated_at: Date;
      }>(
        `SELECT r.id, d.id AS definition_id, rev.revision, rev.id AS revision_id,
                r.status, r.current_step_id, r.hold_requested, r.hold_at_step_id,
                r.status_reason, r.inputs,
                r.origin_context, r.policies, r.output_manifest_id, r.error,
                r.created_at, r.updated_at
           FROM workflows.workflow_runs r
           JOIN workflows.workflow_definition_revisions rev ON rev.id = r.workflow_definition_revision_id
           JOIN workflows.workflow_definitions d ON d.id = rev.workflow_definition_id
          WHERE r.id = $1
            AND ($2::uuid IS NULL OR r.client_identity_id = $2)`,
        [id, clientIdentityId ?? null],
      );

      if (runResult.rows.length === 0) return null;
      const run = runResult.rows[0]!;

      // Fetch step instances and generations
      const stepsResult = await pool.query<{
        step_id: string;
        step_index: number;
        definition_step_id: string | null;
        member_position: number | null;
        generation: number;
        status: string;
        operation_run_id: string | null;
        experiment_id: string | null;
        selection_id: string | null;
        inputs: Record<string, string>;
        outputs: Record<string, string> | null;
        status_reason: { kind: string; code: string; message: string } | null;
      }>(
        `SELECT DISTINCT ON (wsi.id)
                wsi.step_id, wsi.step_index, wsi.definition_step_id, wsi.member_position,
                COALESCE(wsg.generation, 1) AS generation,
                COALESCE(wsg.status, 'Pending') AS status,
                wsg.operation_run_id,
                wsg.experiment_id,
                wsg.selection_id,
                COALESCE(wsg.inputs, '{}'::jsonb) AS inputs,
                wsg.outputs,
                wsg.status_reason
           FROM workflows.workflow_step_instances wsi
           LEFT JOIN workflows.workflow_step_generations wsg ON wsg.workflow_step_instance_id = wsi.id
          WHERE wsi.workflow_run_id = $1
          ORDER BY wsi.id, wsg.generation DESC NULLS LAST`,
        [id],
      );

      const stepInstances: WorkflowStepInstanceView[] = stepsResult.rows
        .map((row) => ({
          stepId: row.step_id,
          stepIndex: row.step_index,
          ...(row.definition_step_id ? { definitionStepId: row.definition_step_id } : {}),
          ...(row.member_position !== null && row.member_position !== undefined ? { memberPosition: row.member_position } : {}),
          generation: row.generation,
          status: row.status as WorkflowStepInstanceStatus,
          ...(row.operation_run_id ? { operationRunId: row.operation_run_id } : {}),
          ...(row.experiment_id ? { experimentId: row.experiment_id } : {}),
          ...(row.selection_id ? { selectionId: row.selection_id } : {}),
          boundInputs: row.inputs,
          ...(row.outputs ? { outputs: row.outputs } : {}),
          ...(row.status_reason ? { statusReason: row.status_reason } : {}),
        }))
        .sort((a, b) => {
          if (a.stepIndex !== b.stepIndex) return a.stepIndex - b.stepIndex;
          if ((a.memberPosition ?? 0) !== (b.memberPosition ?? 0)) return (a.memberPosition ?? 0) - (b.memberPosition ?? 0);
          return a.stepId.localeCompare(b.stepId);
        });

      // Output manifest if exists
      let outputManifest: WorkflowOutputManifestView | undefined;
      if (run.output_manifest_id) {
        const manifestResult = await pool.query<{
          id: string;
          outputs: Record<string, string>;
          created_at: Date;
        }>(
          `SELECT id, outputs, created_at FROM workflows.workflow_output_manifests WHERE id = $1`,
          [run.output_manifest_id],
        );
        if (manifestResult.rows.length > 0) {
          const m = manifestResult.rows[0]!;
          outputManifest = {
            schemaVersion: "workflow-output-manifest-v1",
            id: m.id,
            workflowRunId: run.id,
            outputs: m.outputs,
            createdAt: m.created_at.toISOString(),
          };
        }
      }

      return {
        schemaVersion: "workflow-run-v1",
        id: run.id,
        workflowDefinitionId: run.definition_id,
        workflowDefinitionRevision: run.revision,
        workflowDefinitionRevisionId: run.revision_id,
        status: run.status,
        ...(run.current_step_id ? { currentStepId: run.current_step_id } : {}),
        holdRequested: run.hold_requested,
        ...(run.hold_at_step_id ? { holdAtStepId: run.hold_at_step_id } : {}),
        ...(run.status_reason ? { statusReason: run.status_reason } : {}),
        inputs: run.inputs,
        originContext: run.origin_context,
        policies: run.policies,
        stepInstances,
        ...(outputManifest ? { outputManifest } : {}),
        ...(run.error ? { error: run.error } : {}),
        createdAt: run.created_at.toISOString(),
        updatedAt: run.updated_at.toISOString(),
      };
    },

    async assignStepOperationRun(input) {
      const result = await pool.query(
        `UPDATE workflows.workflow_step_generations
            SET operation_run_id = $1, status = 'Running'
          WHERE id = $2 AND status IN ('Pending', 'Running')
            AND NOT EXISTS (SELECT 1 FROM workflows.workflow_step_generations newer
              WHERE newer.workflow_step_instance_id = workflow_step_generations.workflow_step_instance_id
                AND newer.generation > workflow_step_generations.generation)`,
        [input.operationRunId, input.stepGenerationId],
      );
      return result.rowCount === 1;
    },

    async completeStepGeneration(input) {
      const result = await pool.query(
        `UPDATE workflows.workflow_step_generations
            SET status = 'Succeeded', outputs = $1, completed_at = $2
          WHERE id = $3 AND status IN ('Pending', 'Running', 'AwaitingApproval', 'AwaitingSelection')
            AND NOT EXISTS (SELECT 1 FROM workflows.workflow_step_generations newer
              WHERE newer.workflow_step_instance_id = workflow_step_generations.workflow_step_instance_id
                AND newer.generation > workflow_step_generations.generation)`,
        [JSON.stringify(input.outputs), input.now, input.stepGenerationId],
      );
      return result.rowCount === 1;
    },

    async failStepGeneration(input) {
      const result = await pool.query(
        `UPDATE workflows.workflow_step_generations
            SET status = 'Failed', status_reason = $1, completed_at = $2
          WHERE id = $3 AND status IN ('Pending', 'Running', 'AwaitingApproval', 'AwaitingSelection')
            AND NOT EXISTS (SELECT 1 FROM workflows.workflow_step_generations newer
              WHERE newer.workflow_step_instance_id = workflow_step_generations.workflow_step_instance_id
                AND newer.generation > workflow_step_generations.generation)`,
        [JSON.stringify(input.statusReason), input.now, input.stepGenerationId],
      );
      return result.rowCount === 1;
    },

    async cancelStepGeneration(input) {
      const result = await pool.query(
        `UPDATE workflows.workflow_step_generations
            SET status = 'Cancelled', status_reason = $1, completed_at = $2
          WHERE id = $3 AND status IN ('Pending', 'Running', 'AwaitingApproval', 'AwaitingSelection')
            AND NOT EXISTS (SELECT 1 FROM workflows.workflow_step_generations newer
              WHERE newer.workflow_step_instance_id = workflow_step_generations.workflow_step_instance_id
                AND newer.generation > workflow_step_generations.generation)`,
        [JSON.stringify(input.statusReason), input.now, input.stepGenerationId],
      );
      return result.rowCount === 1;
    },

    async createNextStepGeneration(input) {
      await pool.query(
        `INSERT INTO workflows.workflow_step_generations
           (id, workflow_step_instance_id, generation, status, inputs, outputs, status_reason,
            experiment_id, experiment_created, selection_id, created_at, completed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (workflow_step_instance_id, generation) DO NOTHING`,
        [
          input.id,
          input.stepInstanceId,
          input.generation,
          input.status ?? "Pending",
          JSON.stringify(input.inputs),
          input.outputs ? JSON.stringify(input.outputs) : null,
          input.statusReason ? JSON.stringify(input.statusReason) : null,
          input.experimentId ?? null,
          input.experimentCreated ?? false,
          input.selectionId ?? null,
          input.now,
          input.status === "Succeeded" ? input.now : null,
        ],
      );
    },

    async updateStepGeneration(input) {
      const clauses: string[] = [];
      const params: unknown[] = [input.stepGenerationId];
      let paramIndex = 2;
      if (input.status !== undefined) {
        clauses.push(`status = $${paramIndex++}`);
        params.push(input.status);
      }
      if (input.outputs !== undefined) {
        clauses.push(`outputs = $${paramIndex++}`);
        params.push(JSON.stringify(input.outputs));
      }
      if (input.statusReason !== undefined) {
        clauses.push(`status_reason = $${paramIndex++}`);
        params.push(JSON.stringify(input.statusReason));
      }
      if (input.experimentId !== undefined) {
        clauses.push(`experiment_id = COALESCE(experiment_id, $${paramIndex++})`);
        params.push(input.experimentId);
      }
      if (input.experimentCreated !== undefined) {
        clauses.push(`experiment_created = $${paramIndex++}`);
        params.push(input.experimentCreated);
      }
      if (clauses.length === 0) return;
      const result = await pool.query(
        `UPDATE workflows.workflow_step_generations
            SET ${clauses.join(", ")}
          WHERE id = $1 AND status IN ('Pending', 'Running', 'AwaitingApproval', 'AwaitingSelection')
            AND NOT EXISTS (SELECT 1 FROM workflows.workflow_step_generations newer
              WHERE newer.workflow_step_instance_id = workflow_step_generations.workflow_step_instance_id
                AND newer.generation > workflow_step_generations.generation)`,
        params,
      );
      return result.rowCount === 1;
    },

    async findStepGenerationId(workflowRunId, stepId, generation) {
      const result = await pool.query<{ id: string }>(
        `SELECT wsg.id
           FROM workflows.workflow_step_generations wsg
           JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
          WHERE wsi.workflow_run_id = $1 AND wsi.step_id = $2 AND wsg.generation = $3`,
        [workflowRunId, stepId, generation],
      );
      return result.rows[0]?.id ?? null;
    },

    async findStepInstanceId(workflowRunId, stepId) {
      const result = await pool.query<{ id: string }>(
        "SELECT id FROM workflows.workflow_step_instances WHERE workflow_run_id = $1 AND step_id = $2",
        [workflowRunId, stepId],
      );
      if (result.rows.length === 0) throw new Error(`Step instance not found: ${workflowRunId}/${stepId}`);
      return result.rows[0]!.id;
    },

    async getStepGeneration(workflowRunId, stepId, generation) {
      const result = await pool.query<{
        id: string;
        step_id: string;
        generation: number;
        status: string;
        inputs: Record<string, string>;
        outputs: Record<string, string> | null;
        operation_run_id: string | null;
        experiment_id: string | null;
        experiment_created: boolean;
        selection_id: string | null;
      }>(WORKFLOW_STEP_GENERATION_SELECT, [workflowRunId, stepId, generation]);
      const row = result.rows[0];
      if (!row) return null;
      return {
        id: row.id,
        stepId: row.step_id,
        generation: row.generation,
        status: row.status as WorkflowStepInstanceStatus,
        inputs: row.inputs ?? {},
        outputs: row.outputs,
        operationRunId: row.operation_run_id,
        experimentId: row.experiment_id,
        experimentCreated: row.experiment_created,
        selectionId: row.selection_id,
      };
    },

    async updateWorkflowRunStatus(input) {
      await pool.query(
        `UPDATE workflows.workflow_runs
            SET status = $1,
                current_step_id = COALESCE($2, current_step_id),
                status_reason = COALESCE($3, status_reason),
                error = COALESCE($4, error),
                updated_at = $5
          WHERE id = $6
            AND NOT (status IN ('Succeeded', 'Failed', 'Cancelled') AND $1 IN ('Running', 'Held')
              AND COALESCE($3::jsonb->>'code', '') NOT IN ('step_rerun_requested', 'result_restored_from_cache'))
            AND NOT ($1 = 'Running' AND status = 'Held' AND hold_requested)
            AND ($1 <> 'Held' OR (hold_requested AND status IN ('Pending', 'Running', 'Held')))
            AND ($7::uuid IS NULL OR EXISTS (
              SELECT 1 FROM workflows.workflow_step_generations wsg
               WHERE wsg.id = $7 AND wsg.status <> 'Stale'
                 AND NOT EXISTS (SELECT 1 FROM workflows.workflow_step_generations newer
                   WHERE newer.workflow_step_instance_id = wsg.workflow_step_instance_id AND newer.generation > wsg.generation)
            ))`,
        [
          input.status,
          input.currentStepId ?? null,
          input.statusReason ? JSON.stringify(input.statusReason) : null,
          input.error ? JSON.stringify(input.error) : null,
          input.now,
          input.workflowRunId,
          input.expectedStepGenerationId ?? null,
        ],
      );
    },

    async completeWorkflowRun(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        const locked = await client.query<{ status: string; hold_requested: boolean }>(
          "SELECT status, hold_requested FROM workflows.workflow_runs WHERE id = $1 FOR UPDATE",
          [input.workflowRunId],
        );
        if (!locked.rows[0] || locked.rows[0].hold_requested || ["Held", "Succeeded", "Failed", "Cancelled"].includes(locked.rows[0].status)) {
          await client.query("ROLLBACK");
          return false;
        }
        if (input.expectedSteps) {
          const latest = await client.query<{ step_id: string; generation: number; status: WorkflowStepInstanceStatus }>(
            `SELECT wsi.step_id, COALESCE(wsg.generation, 1) AS generation,
                    COALESCE(wsg.status, 'Pending') AS status
               FROM workflows.workflow_step_instances wsi
               LEFT JOIN LATERAL (
                 SELECT generation, status FROM workflows.workflow_step_generations
                  WHERE workflow_step_instance_id = wsi.id ORDER BY generation DESC LIMIT 1
               ) wsg ON true
              WHERE wsi.workflow_run_id = $1`,
            [input.workflowRunId],
          );
          const expected = new Map(input.expectedSteps.map((step) => [step.stepId, step]));
          if (latest.rows.length !== expected.size || latest.rows.some((step) => {
            const match = expected.get(step.step_id);
            return !match || match.generation !== step.generation || match.status !== step.status;
          })) {
            await client.query("ROLLBACK");
            return false;
          }
        }
        await client.query(
          `INSERT INTO workflows.workflow_output_manifests (id, workflow_run_id, outputs, created_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (workflow_run_id) DO UPDATE SET outputs = EXCLUDED.outputs, created_at = EXCLUDED.created_at`,
          [input.manifestId, input.workflowRunId, JSON.stringify(input.outputs), input.now],
        );
        const manifest = await client.query<{ id: string }>(
          `SELECT id FROM workflows.workflow_output_manifests WHERE workflow_run_id = $1`,
          [input.workflowRunId],
        );
        const manifestId = manifest.rows[0]!.id;
        const reason = {
          kind: "Completed",
          code: "workflow_succeeded",
          message: "Workflow completed successfully with all outputs.",
        };
        await client.query(
          `UPDATE workflows.workflow_runs
              SET status = 'Succeeded', output_manifest_id = $1, status_reason = $2, updated_at = $3
            WHERE id = $4`,
          [manifestId, JSON.stringify(reason), input.now, input.workflowRunId],
        );
        await client.query("COMMIT");
        return true;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },

    async listActiveWorkflowRuns(cancelledIds = []) {
      const result = await pool.query<{ id: string }>(
        `SELECT id FROM workflows.workflow_runs r WHERE status IN ('Pending', 'Running', 'Held')
          OR (id = ANY($1::uuid[]) AND EXISTS (SELECT 1 FROM workflows.workflow_step_instances i
            JOIN workflows.workflow_step_generations g ON g.workflow_step_instance_id=i.id
            WHERE i.workflow_run_id=r.id AND g.status IN ('Stale', 'Cancelled')))
          OR (status = 'Cancelled' AND (id = ANY($1::uuid[]) OR EXISTS (
            SELECT 1 FROM workflows.workflow_step_instances i JOIN workflows.workflow_step_generations g ON g.workflow_step_instance_id = i.id
             WHERE i.workflow_run_id = r.id AND g.status IN ('Pending', 'Running', 'AwaitingApproval', 'AwaitingSelection')
               AND NOT EXISTS (SELECT 1 FROM workflows.workflow_step_generations newer WHERE newer.workflow_step_instance_id = i.id AND newer.generation > g.generation))))
          ORDER BY created_at ASC`, [cancelledIds],
      );
      return result.rows.map((r) => r.id);
    },

    async createMemberStepInstances(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        for (const m of input.members) {
          await client.query(
            `INSERT INTO workflows.workflow_step_instances
               (id, workflow_run_id, step_id, step_index, definition_step_id, member_position, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (workflow_run_id, step_id) DO NOTHING`,
            [m.id, input.workflowRunId, m.stepId, m.stepIndex, m.definitionStepId, m.memberPosition, input.now],
          );
          const instRes = await client.query<{ id: string }>(
            `SELECT id FROM workflows.workflow_step_instances WHERE workflow_run_id = $1 AND step_id = $2`,
            [input.workflowRunId, m.stepId],
          );
          const actualInstId = instRes.rows[0]!.id;
          await client.query(
            `INSERT INTO workflows.workflow_step_generations
               (id, workflow_step_instance_id, generation, status, inputs, created_at)
             VALUES ($1, $2, 1, 'Pending', $3, $4)
             ON CONFLICT (workflow_step_instance_id, generation) DO NOTHING`,
            [m.generationId, actualInstId, JSON.stringify(m.inputs), input.now],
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

    async markDownstreamGenerationsStale(input) {
      if (input.stepIds.length === 0) return;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(126,1)");
        for (const stepId of input.stepIds) {
          const genResults = await client.query<{ id: string }>(
            `SELECT DISTINCT ON (wsi.id) wsg.id
               FROM workflows.workflow_step_generations wsg
               JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
              WHERE wsi.workflow_run_id = $1 AND (wsi.step_id = $2 OR wsi.definition_step_id = $2)
              ORDER BY wsi.id, wsg.generation DESC`,
            [input.workflowRunId, stepId],
          );
          for (const row of genResults.rows) {
            await client.query(
              `UPDATE workflows.workflow_step_generations
                  SET status = 'Stale'
                WHERE id = $1 AND status != 'Stale'`,
              [row.id],
            );
          }
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },

    async requestHold(input) {
      const result = await pool.query(
        `UPDATE workflows.workflow_runs
            SET hold_requested = true,
                hold_at_step_id = $1,
                updated_at = $2
          WHERE id = $3 AND status IN ('Pending', 'Running', 'Held')
          RETURNING id`,
        [input.atStepId ?? null, input.now, input.workflowRunId],
      );
      return result.rowCount === 1;
    },

    async clearHold(input) {
      await pool.query(
        `UPDATE workflows.workflow_runs
            SET hold_requested = false,
                hold_at_step_id = null,
                updated_at = $1
          WHERE id = $2`,
        [input.now, input.workflowRunId],
      );
    },

    async clearOutputManifest(input) {
      await pool.query(
        `UPDATE workflows.workflow_runs
            SET output_manifest_id = null,
                updated_at = $1
          WHERE id = $2`,
        [input.now, input.workflowRunId],
      );
    },

    async getStepGenerations(workflowRunId, stepId) {
      const result = await pool.query<{
        id: string;
        generation: number;
        status: string;
        inputs: Record<string, string>;
        outputs: Record<string, string> | null;
        operation_run_id: string | null;
        status_reason: { kind: string; code: string; message: string } | null;
        experiment_id: string | null;
        selection_id: string | null;
      }>(
        `SELECT wsg.id, wsg.generation, wsg.status, wsg.inputs, wsg.outputs, wsg.operation_run_id,
                wsg.status_reason, wsg.experiment_id, wsg.selection_id
           FROM workflows.workflow_step_generations wsg
           JOIN workflows.workflow_step_instances wsi ON wsi.id = wsg.workflow_step_instance_id
          WHERE wsi.workflow_run_id = $1 AND wsi.step_id = $2
          ORDER BY wsg.generation DESC`,
        [workflowRunId, stepId],
      );
      return result.rows.map((row) => ({
        id: row.id,
        generation: row.generation,
        status: row.status,
        inputs: row.inputs,
        outputs: row.outputs,
        operationRunId: row.operation_run_id,
        ...(row.status_reason ? { statusReason: row.status_reason } : {}),
        experimentId: row.experiment_id,
        selectionId: row.selection_id,
      }));
    },
  };
}
