import { readListWindow } from "./list-pagination.js";
import { mapListWindow, type ListWindow } from "../shared/list-pagination.js";
import type { Pool } from "pg";

import type {
  CommandReceiptRecord,
  ControlPlaneRepository,
  OwnerActionRequestRecord,
} from "../control-plane/platform-interface.js";
import { IdempotencyKeyConflictError } from "../control-plane/platform-interface.js";

function toOwnerActionRequest(row: {
  id: string;
  action_type: string;
  target_resource: string;
  proposed_change: Record<string, unknown>;
  reason: string;
  metadata: Record<string, unknown> | null;
  requested_by: string;
  authority: Record<string, unknown> | null;
  status: "PendingOwnerReview" | "Approved" | "Rejected";
  created_at: Date;
  decided_at: Date | null;
  decision: "Approved" | "Rejected" | null;
  decision_reason: string | null;
}) {
  return {
    id: row.id,
    actionType: row.action_type,
    targetResource: row.target_resource,
    proposedChange: row.proposed_change,
    reason: row.reason,
    ...(row.metadata ? { metadata: row.metadata } : {}),
    requestedBy: row.requested_by,
    authority: {
      clientIdentityId: String((row.authority as Record<string, unknown>)?.clientIdentityId ?? row.requested_by),
      ...(typeof (row.authority as Record<string, unknown>)?.clientDisplayName === "string"
        ? { clientDisplayName: (row.authority as Record<string, unknown>).clientDisplayName as string } : {}),
      ...(typeof (row.authority as Record<string, unknown>)?.authorizationGrantId === "string"
        ? { authorizationGrantId: (row.authority as Record<string, unknown>).authorizationGrantId as string } : {}),
    },
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.decided_at ? { decidedAt: new Date(row.decided_at).toISOString() } : {}),
    ...(row.decision ? { decision: row.decision } : {}),
    ...(row.decision_reason ? { decisionReason: row.decision_reason } : {}),
  };
}

export function createPostgresControlPlaneRepository(pool: Pool): ControlPlaneRepository {
  return {
    async resolveCommand(input): Promise<CommandReceiptRecord> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO control_plane.command_receipts
             (client_identity_id, command_type, idempotency_key, resource_id, expires_at, created_at,
              command_id, correlation_id, request_digest)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (client_identity_id, command_type, idempotency_key) DO NOTHING`,
          [
            input.clientIdentityId,
            input.commandType,
            input.idempotencyKey,
            input.resourceId,
            input.expiresAt,
            input.createdAt,
            input.commandId ?? null,
            input.correlationId ?? null,
            input.requestDigest ?? null,
          ],
        );
        const resolved = await client.query<{
          resource_id: string;
          expires_at: Date;
          command_id: string | null;
          correlation_id: string | null;
          request_digest: string | null;
          result: unknown | null;
        }>(
          `SELECT resource_id, expires_at, command_id, correlation_id, request_digest, result
             FROM control_plane.command_receipts
            WHERE client_identity_id = $1
              AND command_type = $2
              AND idempotency_key = $3`,
          [input.clientIdentityId, input.commandType, input.idempotencyKey],
        );
        const row = resolved.rows[0];
        if (!row) throw new Error("Command receipt could not be resolved.");
        if (input.requestDigest && row.request_digest !== input.requestDigest) {
          throw new IdempotencyKeyConflictError();
        }
        await client.query("COMMIT");
        return {
          resourceId: row.resource_id,
          expiresAt: row.expires_at,
          ...(row.command_id === null ? {} : { commandId: row.command_id }),
          ...(row.correlation_id === null ? {} : { correlationId: row.correlation_id }),
          ...(row.request_digest === null ? {} : { requestDigest: row.request_digest }),
          ...(row.result === null ? {} : { result: row.result }),
        };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async completeCommand(input) {
      const completed = await pool.query<{ result: unknown }>(
        `UPDATE control_plane.command_receipts
            SET result = COALESCE(result, $5::jsonb)
          WHERE client_identity_id = $1 AND command_type = $2 AND idempotency_key = $3
            AND resource_id = $4
        RETURNING result`,
        [
          input.clientIdentityId,
          input.commandType,
          input.idempotencyKey,
          input.resourceId,
          JSON.stringify(input.result),
        ],
      );
      if (!completed.rows[0]) throw new Error("Command receipt resource conflict.");
      return completed.rows[0].result;
    },

    async createOwnerActionRequest(request: OwnerActionRequestRecord): Promise<void> {
      await pool.query(
        `INSERT INTO control_plane.owner_action_requests (
          id, action_type, target_resource, proposed_change, reason, metadata,
          requested_by, authority, status, created_at, decided_at, decision, decision_reason
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (id) DO NOTHING`,
        [
          request.id,
          request.actionType,
          request.targetResource,
          JSON.stringify(request.proposedChange),
          request.reason,
          request.metadata ? JSON.stringify(request.metadata) : null,
          request.requestedBy,
          JSON.stringify(request.authority),
          request.status,
          new Date(request.createdAt),
          request.decidedAt ? new Date(request.decidedAt) : null,
          request.decision ?? null,
          request.decisionReason ?? null,
        ],
      );
    },

    async getOwnerActionRequest(id: string): Promise<OwnerActionRequestRecord | null> {
      const res = await pool.query<{
        id: string;
        action_type: string;
        target_resource: string;
        proposed_change: Record<string, unknown>;
        reason: string;
        metadata: Record<string, unknown> | null;
        requested_by: string;
        authority: Record<string, unknown> | null;
        status: "PendingOwnerReview" | "Approved" | "Rejected";
        created_at: Date;
        decided_at: Date | null;
        decision: "Approved" | "Rejected" | null;
        decision_reason: string | null;
      }>(
        `SELECT id, action_type, target_resource, proposed_change, reason, metadata,
                requested_by, authority, status, created_at, decided_at, decision, decision_reason
           FROM control_plane.owner_action_requests
          WHERE id = $1
          LIMIT 1`,
        [id],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        id: row.id,
        actionType: row.action_type,
        targetResource: row.target_resource,
        proposedChange: row.proposed_change,
        reason: row.reason,
        ...(row.metadata ? { metadata: row.metadata } : {}),
        requestedBy: row.requested_by,
        authority: {
          clientIdentityId: String((row.authority as Record<string, unknown>)?.clientIdentityId ?? row.requested_by),
          ...(typeof (row.authority as Record<string, unknown>)?.clientDisplayName === "string"
            ? { clientDisplayName: (row.authority as Record<string, unknown>).clientDisplayName as string } : {}),
          ...(typeof (row.authority as Record<string, unknown>)?.authorizationGrantId === "string"
            ? { authorizationGrantId: (row.authority as Record<string, unknown>).authorizationGrantId as string } : {}),
        },
        status: row.status,
        createdAt: new Date(row.created_at).toISOString(),
        ...(row.decided_at ? { decidedAt: new Date(row.decided_at).toISOString() } : {}),
        ...(row.decision ? { decision: row.decision } : {}),
        ...(row.decision_reason ? { decisionReason: row.decision_reason } : {}),
      };
    },

    async listOwnerActionRequestsPage(status: string | undefined, window: ListWindow) {
      return mapListWindow(await readListWindow<Parameters<typeof toOwnerActionRequest>[0]>(pool, window, {
        table: "control_plane.owner_action_requests", where: "($1::text IS NULL OR status = $1)", values: [status ?? null],
      }), toOwnerActionRequest);
    },

    async listOwnerActionRequests(status?: string): Promise<OwnerActionRequestRecord[]> {
      const res = await pool.query<Parameters<typeof toOwnerActionRequest>[0]>(
        `SELECT id, action_type, target_resource, proposed_change, reason, metadata,
                requested_by, authority, status, created_at, decided_at, decision, decision_reason
           FROM control_plane.owner_action_requests
          WHERE ($1::text IS NULL OR status = $1)
          ORDER BY created_at ASC`,
        [status ?? null],
      );
      return res.rows.map(toOwnerActionRequest);
    },
  };
}
