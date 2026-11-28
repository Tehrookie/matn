export type ServiceAvailability = "available" | "unavailable";

export interface DatabaseStatus {
  status: ServiceAvailability;
  migration?: string;
}

export interface CacheStatus {
  status: ServiceAvailability;
}

export interface PlatformStatus {
  status: "ready" | "not_ready";
  services: {
    api: "available";
    database: ServiceAvailability;
    cache: ServiceAvailability;
  };
  databaseMigration: string | null;
}

export interface DatabaseHealth {
  check(): Promise<DatabaseStatus>;
}

export interface CacheHealth {
  check(): Promise<CacheStatus>;
}

export interface PlatformStatusDependencies {
  database: DatabaseHealth;
  cache: CacheHealth;
}

export function createPlatformStatusQuery(dependencies: PlatformStatusDependencies) {
  return async function queryStatus(): Promise<PlatformStatus> {
    const [database, cache] = await Promise.all([
      dependencies.database.check(),
      dependencies.cache.check(),
    ]);

    return {
      status:
        database.status === "available" && cache.status === "available"
          ? "ready"
          : "not_ready",
      services: {
        api: "available",
        database: database.status,
        cache: cache.status,
      },
      databaseMigration: database.migration ?? null,
    };
  };
}

export type PlatformStatusQuery = ReturnType<typeof createPlatformStatusQuery>;
