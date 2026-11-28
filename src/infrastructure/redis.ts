import { createClient, type RedisClientType } from "redis";

import type { CacheHealth, CacheStatus } from "../control-plane/status.js";

export function createRedisClient(url: string): RedisClientType {
  return createClient({ url, socket: { connectTimeout: 2_000 } });
}

export function createRedisHealth(client: RedisClientType): CacheHealth {
  return {
    async check(): Promise<CacheStatus> {
      try {
        return (await client.ping()) === "PONG"
          ? { status: "available" }
          : { status: "unavailable" };
      } catch {
        return { status: "unavailable" };
      }
    },
  };
}
