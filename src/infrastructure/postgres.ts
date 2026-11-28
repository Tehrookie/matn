import { Pool } from "pg";

import type { DatabaseHealth, DatabaseStatus } from "../control-plane/status.js";

interface MigrationRow {
  name: string;
}

export function createPostgresPool(connectionString: string): Pool {
  return new Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 5_000,
    query_timeout: Number(process.env.PG_QUERY_TIMEOUT_MS ?? 10_000),
  });
}

export function createPostgresHealth(pool: Pool): DatabaseHealth {
  return {
    async check(): Promise<DatabaseStatus> {
      try {
        const result = await pool.query<MigrationRow>(
          "SELECT name FROM public.schema_migrations ORDER BY applied_at DESC, name DESC LIMIT 1",
        );
        const migration = result.rows[0]?.name;
        return migration
          ? { status: "available", migration }
          : { status: "unavailable" };
      } catch {
        return { status: "unavailable" };
      }
    },
  };
}
