import { readListWindow } from "./list-pagination.js";
import { mapListWindow, type ListWindow } from "../shared/list-pagination.js";
import type { Pool, PoolClient } from "pg";
import type { DisclosurePlan } from "../execution/service.js";
import { EasyModeError, type EasyModeGrant, type EasyModeRepository } from "../security/easy-mode.js";

type Db = Pool | PoolClient;

function grantRow(row: Record<string, unknown>): EasyModeGrant {
  return {
    id: row.id as string, providerRevision: row.provider_revision as string,
    capability: row.capability_id as "ExtractDigitalPdf", dataCategory: row.data_category as "application/pdf",
    ...(row.destination ? { destination: row.destination as string } : {}),
    ...(row.region ? { region: row.region as string } : {}),
    createdAt: (row.created_at as Date).toISOString(),
    expiresAt: row.expires_at ? (row.expires_at as Date).toISOString() : null,
    revokedAt: row.revoked_at ? (row.revoked_at as Date).toISOString() : null,
  };
}

export async function matchingEasyModeGrant(db: Db, providerRevisionId: string, plan: DisclosurePlan,
  now: Date): Promise<string | null> {
  const match = await db.query<{ id: string }>(
    `SELECT grant_record.id FROM security.easy_mode_grants grant_record
       JOIN providers.provider_revisions revision ON revision.id = grant_record.provider_revision_id
      WHERE revision.id = $1 AND revision.revision = $2 AND revision.state = 'Active'
        AND grant_record.capability_id = 'ExtractDigitalPdf'
        AND grant_record.data_category = $3
        AND (grant_record.destination = $4 OR grant_record.region = $5)
        AND grant_record.revoked_at IS NULL
        AND (grant_record.expires_at IS NULL OR grant_record.expires_at > $6)
      ORDER BY grant_record.created_at DESC LIMIT 1 FOR SHARE OF grant_record`,
    [providerRevisionId, plan.providerRevision, plan.payload.mediaType, plan.destination, plan.region, now]);
  return match.rows[0]?.id ?? null;
}

export function createPostgresEasyModeRepository(pool: Pool): EasyModeRepository {
  return {
    async create(input: { id: string; providerRevisionId: string; capability: "ExtractDigitalPdf";
      dataCategory: "application/pdf"; destination?: string; region?: string;
      expiresAt: Date | null; clientIdentityId: string; now: Date }): Promise<EasyModeGrant> {
      const result = await pool.query<Record<string, unknown>>(
        `WITH created AS (
           INSERT INTO security.easy_mode_grants
             (id, provider_revision_id, capability_id, data_category, destination, region,
              expires_at, created_by, created_at)
           SELECT $1, revision.id, $3, $4, $5, $6, $7, $8, $9
             FROM providers.provider_revisions revision
             JOIN providers.capability_bindings binding ON binding.provider_revision_id = revision.id
            WHERE revision.id = $2 AND revision.state = 'Active'
              AND binding.capability_id = $3 AND binding.adapter_id = 'azure-document-intelligence'
              AND binding.constraints->>'requiresDisclosure' = 'true'
           RETURNING *
         ) SELECT created.*, revision.revision AS provider_revision FROM created
           JOIN providers.provider_revisions revision ON revision.id = created.provider_revision_id`,
        [input.id, input.providerRevisionId, input.capability, input.dataCategory,
          input.destination ?? null, input.region ?? null, input.expiresAt,
          input.clientIdentityId, input.now]);
      if (!result.rows[0]) throw new EasyModeError("easy_mode_provider_ineligible");
      return grantRow(result.rows[0]);
    },
    async listPage(window: ListWindow) {
      return mapListWindow(await readListWindow(pool, window, {
        table: "security.easy_mode_grants", select: "grant_record.*, revision.revision AS provider_revision",
        from: "security.easy_mode_grants grant_record JOIN providers.provider_revisions revision ON revision.id = grant_record.provider_revision_id",
        ordinal: "grant_record.page_ordinal",
      }), grantRow);
    },
    async list(): Promise<EasyModeGrant[]> {
      const result = await pool.query<Record<string, unknown>>(
        `SELECT grant_record.*, revision.revision AS provider_revision
           FROM security.easy_mode_grants grant_record
           JOIN providers.provider_revisions revision ON revision.id = grant_record.provider_revision_id
          ORDER BY grant_record.created_at DESC`);
      return result.rows.map(grantRow);
    },
    async get(id: string): Promise<EasyModeGrant | null> {
      const result = await pool.query<Record<string, unknown>>(
        `SELECT grant_record.*, revision.revision AS provider_revision
           FROM security.easy_mode_grants grant_record
           JOIN providers.provider_revisions revision ON revision.id = grant_record.provider_revision_id
          WHERE grant_record.id = $1`, [id]);
      return result.rows[0] ? grantRow(result.rows[0]) : null;
    },
    async revoke(id: string, now: Date): Promise<EasyModeGrant | null> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await client.query<Record<string, unknown>>(
          `UPDATE security.easy_mode_grants SET revoked_at = COALESCE(revoked_at, $2)
            WHERE id = $1 RETURNING *`, [id, now]);
        if (!result.rows[0]) { await client.query("ROLLBACK"); return null; }
        await client.query(`INSERT INTO execution.external_audit (operation_run_id, event_type, details)
          SELECT operation_run_id, 'EasyModeRevoked', jsonb_build_object('grantId', $1::text)
            FROM execution.disclosure_plans WHERE easy_mode_grant_id = $1::uuid`, [id]);
        const revision = await client.query<{ revision: string }>(
          `SELECT revision FROM providers.provider_revisions WHERE id = $1`,
          [result.rows[0].provider_revision_id]);
        await client.query("COMMIT");
        return grantRow({ ...result.rows[0], provider_revision: revision.rows[0]!.revision });
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    },
  };
}
