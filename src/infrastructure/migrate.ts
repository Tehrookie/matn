import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { createPostgresPool } from "./postgres.js";
import { requiredEnvironment } from "./config.js";

const migrationsDirectory = fileURLToPath(new URL("./migrations", import.meta.url));
const pool = createPostgresPool(requiredEnvironment("DATABASE_URL"));

try {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  const migrationNames = (await readdir(migrationsDirectory))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  for (const name of migrationNames) {
    const alreadyApplied = await pool.query(
      "SELECT 1 FROM public.schema_migrations WHERE name = $1",
      [name.replace(/\.sql$/, "")],
    );
    if (alreadyApplied.rowCount) continue;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(await readFile(new URL(`./migrations/${name}`, import.meta.url), "utf8"));
      await client.query("INSERT INTO public.schema_migrations (name) VALUES ($1)", [
        name.replace(/\.sql$/, ""),
      ]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
} finally {
  await pool.end();
}
