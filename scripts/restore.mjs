#!/usr/bin/env node
import { parseArgs } from "node:util";
import { resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import pg from "pg";
import { createRestoreRuntime } from "../dist/src/backup/restore-runtime.js";
import { createClient } from "redis";
import { RestoreError } from "../dist/src/backup/restore-service.js";

let controlPool;
let targetPool;
let redis;
try {
  const { values } = parseArgs({ options: {
    "backup-dir": { type: "string" },
    "backup-id": { type: "string" },
    "backup-storage-root": { type: "string", default: process.env.BACKUP_STORAGE_ROOT },
    "control-db": { type: "string", default: process.env.CONTROL_DATABASE_URL },
    "target-db": { type: "string", default: process.env.TARGET_DATABASE_URL },
    "target-payloads": { type: "string", default: process.env.TARGET_PAYLOAD_STORAGE_ROOT },
    "qdrant-url": { type: "string", default: process.env.TARGET_QDRANT_URL },
    "redis-url": { type: "string", default: process.env.TARGET_REDIS_URL },
    "client-identity-id": { type: "string", default: process.env.RESTORE_CLIENT_IDENTITY_ID },
    help: { type: "boolean", short: "h" },
  }, allowPositionals: false });
  if (values.help) {
    process.stdout.write(`Usage: node scripts/restore.mjs --backup-dir <path> [options]

Required options (or named environment variables):
  --control-db <url>           CONTROL_DATABASE_URL: migrated audit/control database
  --target-db <url>            TARGET_DATABASE_URL: isolated empty database
  --target-payloads <path>     TARGET_PAYLOAD_STORAGE_ROOT: empty payload root
  --qdrant-url <url>           TARGET_QDRANT_URL: isolated empty Qdrant
  --redis-url <url>            TARGET_REDIS_URL: isolated empty Redis database
  --client-identity-id <uuid>  RESTORE_CLIENT_IDENTITY_ID: authorized Web identity
  --backup-dir <path>         Existing backup directory
  --backup-id <uuid>          Alternative backup ID under --backup-storage-root
  --backup-storage-root <dir> BACKUP_STORAGE_ROOT
Recovery key is accepted only via PLATFORM_RECOVERY_KEY.
`);
  } else {
    const requireValue = name => {
      if (!values[name]) throw new Error("restore_configuration_required");
      return values[name];
    };
    const controlUrl = requireValue("control-db");
    const targetUrl = requireValue("target-db");
    const payloadRoot = resolve(requireValue("target-payloads"));
    const qdrantUrl = requireValue("qdrant-url");
    const redisUrl = requireValue("redis-url");
    const clientIdentityId = requireValue("client-identity-id");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientIdentityId)) {
      throw new Error("invalid_client_identity");
    }
    const endpointIdentity = (value, kind) => {
      const url = new URL(value);
      const protocols = kind === "postgres" ? ["postgres:", "postgresql:"]
        : kind === "redis" ? ["redis:", "rediss:"] : ["http:", "https:"];
      if (!protocols.includes(url.protocol) || !url.hostname
        || (kind === "redis" && (!/^\/\d*$/.test(url.pathname || "/")
          || !Number.isSafeInteger(Number(url.pathname.slice(1) || "0"))))) {
        throw new Error("restore_destination_not_isolated");
      }
      const host = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase())
        ? "loopback" : url.hostname.toLowerCase();
      const defaultPort = kind === "postgres" ? "5432" : kind === "redis" ? "6379" : url.protocol === "https:" ? "443" : "80";
      const path = kind === "redis" ? `/${Number(url.pathname.slice(1) || "0")}`
        : decodeURIComponent(url.pathname).replace(/\/$/, "");
      return `${host}:${url.port || defaultPort}${path}`;
    };
    const backupStorageRoot = values["backup-storage-root"] ?? (values["backup-dir"] ? resolve(values["backup-dir"]) : requireValue("backup-storage-root"));
    if (!values["backup-dir"] && !values["backup-id"]) throw new Error("backup_source_required");
    const targetDatabaseIdentity = endpointIdentity(targetUrl, "postgres");
    const targetRedisIdentity = endpointIdentity(redisUrl, "redis");
    const targetQdrantIdentity = endpointIdentity(qdrantUrl, "qdrant");
    if (endpointIdentity(controlUrl, "postgres") === targetDatabaseIdentity
      || (process.env.DATABASE_URL && endpointIdentity(process.env.DATABASE_URL, "postgres") === targetDatabaseIdentity)
      || endpointIdentity(process.env.QDRANT_URL ?? "http://127.0.0.1:6333", "qdrant") === targetQdrantIdentity
      || (process.env.REDIS_URL && endpointIdentity(process.env.REDIS_URL, "redis") === targetRedisIdentity)) {
      throw new Error("restore_destination_not_isolated");
    }
    async function canonicalPath(path) {
      const absolute = resolve(path);
      try { return await realpath(absolute); }
      catch (error) {
        if (error.code !== "ENOENT") throw error;
        const parent = resolve(absolute, "..");
        if (parent === absolute) return absolute;
        return resolve(await canonicalPath(parent), absolute.slice(parent.length + (parent === sep ? 0 : 1)));
      }
    }
    const targetPath = await canonicalPath(payloadRoot);
    const sourceRoots = [backupStorageRoot, process.env.PAYLOAD_STORAGE_ROOT, process.env.BACKUP_STORAGE_ROOT, values["backup-dir"]].filter(Boolean);
    for (const root of sourceRoots) {
      const sourcePath = await canonicalPath(root);
      if (targetPath === sourcePath || targetPath.startsWith(sourcePath === sep ? sep : `${sourcePath}${sep}`)
        || sourcePath.startsWith(targetPath === sep ? sep : `${targetPath}${sep}`)) {
        throw new Error("restore_destination_not_isolated");
      }
    }
    controlPool = new pg.Pool({ connectionString: controlUrl });
    targetPool = new pg.Pool({ connectionString: targetUrl });
    const identity = await controlPool.query(
      `SELECT identity.id FROM security.client_identities identity
        WHERE identity.id = $1 AND identity.channel_kind = 'web' AND identity.revoked_at IS NULL
          AND 'RestoreBackup' = ANY(identity.channel_actions)
          AND EXISTS (SELECT 1 FROM security.authorization_grants grant_record
            WHERE grant_record.client_identity_id = identity.id AND grant_record.revoked_at IS NULL
              AND (grant_record.expires_at IS NULL OR grant_record.expires_at > now())
              AND 'RestoreBackup' = ANY(grant_record.granted_actions))
          AND EXISTS (SELECT 1 FROM security.authorization_policies policy
            WHERE policy.client_identity_id = identity.id AND policy.revoked_at IS NULL
              AND 'RestoreBackup' = ANY(policy.allowed_actions))`, [clientIdentityId],
    );
    if (identity.rowCount !== 1) throw new Error("action_not_authorized");
    // Ensure durable audit migrations exist before touching the destination.
    await controlPool.query("SELECT id FROM control_plane.restores LIMIT 0");
    redis = createClient({ url: redisUrl, socket: { connectTimeout: 2_000, reconnectStrategy: false } });
    redis.on("error", () => undefined);
    await redis.connect();
    const service = createRestoreRuntime({ controlPool, targetPool, redis, qdrantUrl,
      payloadStorageRoot: payloadRoot, backupStorageRoot,
      defaultRecoveryKey: process.env.PLATFORM_RECOVERY_KEY });
    const result = await service.restore({ clientIdentityId,
      ...(values["backup-dir"] ? { backupDirectory: resolve(values["backup-dir"]) } : { backupId: values["backup-id"] }),
      recoveryKey: process.env.PLATFORM_RECOVERY_KEY });
    process.stdout.write(`Restore ${result.id}: ${result.status}; quarantined artifacts: ${result.quarantinedArtifactsCount}\n`);
  }
} catch (error) {
  const safeCodes = new Set(["restore_configuration_required", "invalid_client_identity", "restore_destination_not_isolated",
    "restore_destination_not_clean", "restore_preflight_failed", "backup_source_required", "action_not_authorized"]);
  const code = error instanceof RestoreError ? error.code
    : safeCodes.has(error?.message) ? error.message : "restore_failed";
  process.stderr.write(`Restore failed: ${code}\n`);
  process.exitCode = 1;
} finally {
  if (redis?.isOpen) await redis.quit().catch(() => redis.destroy());
  await Promise.allSettled([controlPool?.end(), targetPool?.end()]);
}
