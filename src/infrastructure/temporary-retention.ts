import { readFile, readdir, readlink, mkdir, lstat, realpath, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { retentionLock } from "./retention.js";

async function processStart(pid: number): Promise<string | null> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")")+2).split(" ")[19]!;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// A dead Worker does not prove its sandbox descendants have exited. Retain on
// unreadable process state, and on any process referring to the directory.
async function hasProcessReference(path: string): Promise<boolean> {
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if ((await readFile(`/proc/${entry}/cmdline`,"utf8")).includes(path)) return true;
      const cwd = await readlink(`/proc/${entry}/cwd`);
      if (cwd === path || cwd.startsWith(path+"/")) return true;
      for (const fd of await readdir(`/proc/${entry}/fd`)) {
        try {
          const target = await readlink(`/proc/${entry}/fd/${fd}`);
          if (target === path || target.startsWith(path+"/")) return true;
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true; }
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true; }
  }
  return false;
}

export function createTemporaryRetention(pool: Pool, input: { clock?: () => Date; root?: string; payloadStore?: { discardQuarantine(key: string): Promise<void> } } = {}) {
  const clock = input.clock ?? (() => new Date());
  const root = input.root ?? tmpdir();
  const scope = async () => `${hostname()}:${(await readFile("/proc/sys/kernel/random/boot_id","utf8")).trim()}`;
  return {
    async register(attemptId: string) {
      if (await realpath(root) !== root) throw new Error("invalid_temporary_root");
      const path = join(root,`worker-context-${randomUUID()}`);
      // Register before creating bytes; an interrupted mkdir is safely retryable.
      await pool.query(`INSERT INTO execution.temporary_directories
        (path,scope,attempt_id,owner_pid,owner_started,created_at) VALUES($1,$2,$3,$4,$5,$6)`,
        [path,await scope(),attemptId,process.pid,await processStart(process.pid),clock()]);
      await mkdir(path,{mode:0o700});
      return path;
    },
    async registerStaging(path: string, key: string) {
      const result=await pool.query(`UPDATE execution.temporary_directories SET staging_keys=array_append(staging_keys,$2)
        WHERE path=$1 AND cleaned_at IS NULL AND owner_pid=$3 AND $2 ~ ('^candidate/' || attempt_id::text || '/[0-9a-f-]{36}$') RETURNING path`,[path,key,process.pid]);
      if (!result.rowCount) throw new Error("invalid_temporary_owner");
    },
    async markCleaned(path: string) {
      await pool.query(`UPDATE execution.temporary_directories SET cleaned_at=$2,cleanup_reason='ExecutionContext closed'
        WHERE path=$1 AND cleaned_at IS NULL`,[path,clock()]);
    },
    async reconcile(options: { limit?: number; preview?: boolean } = {}) {
      const limit = options.limit ?? 20;
      if (!Number.isSafeInteger(limit) || limit<1 || limit>100) throw new Error("invalid_range");
      if (await realpath(root) !== root) throw new Error("invalid_temporary_root");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(retentionLock);
        const now = clock();
        const rows = (await client.query<{ path: string; owner_pid: number; owner_started: string; attempt_id: string; staging_keys: string[] }>(`SELECT t.path,t.owner_pid,t.owner_started,t.attempt_id,t.staging_keys
          FROM execution.temporary_directories t
          JOIN execution.job_attempts a ON a.id=t.attempt_id
          JOIN execution.jobs j ON j.id=a.job_id JOIN execution.operation_runs o ON o.id=j.operation_run_id
          WHERE t.scope=$1 AND t.cleaned_at IS NULL AND t.created_at <= $2
            AND a.status <> 'Running' AND j.status IN ('Succeeded','Failed','Cancelled')
            AND o.status IN ('Succeeded','Failed','Cancelled')
            AND (j.leased_until IS NULL OR j.leased_until<=$3)
            AND EXISTS(SELECT 1 FROM execution.raw_evidence e WHERE e.job_attempt_id=a.id)
          ORDER BY coalesce(t.checked_at,t.created_at),t.path LIMIT $4 FOR UPDATE OF t`,
          [await scope(),new Date(now.getTime()-24*60*60*1000),now,limit])).rows;
        const candidates: string[]=[];
        for (const row of rows) {
          if (!options.preview) await client.query("UPDATE execution.temporary_directories SET checked_at=$2 WHERE path=$1",[row.path,now]);
          if (dirname(row.path)!==root || !/^worker-context-[0-9a-f-]{36}$/.test(basename(row.path))) continue;
          if (await processStart(row.owner_pid) === row.owner_started || await hasProcessReference(row.path)) continue;
          try {
            const stat=await lstat(row.path);
            if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(row.path)!==row.path) continue;
          } catch (error) { if ((error as NodeJS.ErrnoException).code!=="ENOENT") throw error; }
          if (row.staging_keys.some(key=>!new RegExp(`^candidate/${row.attempt_id}/[0-9a-f-]{36}$`).test(key))) continue;
          if (row.staging_keys.length && !input.payloadStore) continue;
          // Staged keys cannot reclaim published/shared bytes or a checkpoint,
          // even if an invalid historical row ever pointed into this namespace.
          const durable=await client.query(`SELECT 1 FROM artifacts.payload_objects WHERE storage_key=ANY($1::text[]) AND deleted_at IS NULL
            UNION ALL SELECT 1 FROM execution.checkpoints WHERE storage_key=ANY($1::text[]) LIMIT 1`,[row.staging_keys]);
          if (durable.rowCount) continue;
          candidates.push(row.path);
          if (!options.preview) {
            for (const key of row.staging_keys) await input.payloadStore!.discardQuarantine(key);
            await rm(row.path,{recursive:true,force:true});
            await client.query(`UPDATE execution.temporary_directories SET cleaned_at=$2,
              cleanup_reason='retention-v1: abandoned 24h scratch; terminal owner, durable evidence, no process references' WHERE path=$1`,[row.path,now]);
          }
        }
        await client.query("COMMIT");
        return candidates;
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    },
  };
}
