import type { Pool, QueryResultRow } from "pg";
import type { ListWindow, ListWindowResult } from "../shared/list-pagination.js";

/** Query fragments are repository-owned constants. Only values come from requests. */
export async function readListWindow<T extends QueryResultRow>(pool: Pool, window: ListWindow, query: {
  table: string; select?: string; from?: string; where?: string; values?: unknown[]; ordinal?: string; column?: string;
}): Promise<ListWindowResult<T>> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Drain earlier writers before taking the admission high-water mark. Later
    // inserts receive larger ordinals, even with equal/backdated created_at.
    if (window.boundary === undefined) await client.query(`LOCK TABLE ${query.table} IN SHARE MODE`);
    const boundary = window.boundary ?? (await client.query<{ boundary: string }>(
      `SELECT COALESCE(MAX(${query.column ?? "page_ordinal"}), 0)::text AS boundary FROM ${query.table}`)).rows[0]!.boundary;
    const values = [...(query.values ?? []), boundary, window.after ?? boundary, window.limit];
    const n = values.length;
    const ordinal = query.ordinal ?? `${query.table}.page_ordinal`;
    const result = await client.query<T & { __page_position: string }>(
      `SELECT ${query.select ?? "*"}, ${ordinal}::text AS __page_position FROM ${query.from ?? query.table}
       WHERE (${query.where ?? "TRUE"}) AND ${ordinal} <= $${n - 2}::bigint
         AND ${ordinal} ${window.after === undefined ? "<=" : "<"} $${n - 1}::bigint
       ORDER BY ${ordinal} DESC LIMIT $${n}::integer`, values);
    await client.query("COMMIT");
    return { items: result.rows, boundary, positions: result.rows.map(row => row.__page_position) };
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
