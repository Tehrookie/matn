export interface QdrantPointPayload {
  collectionId: string;
  collectionRevision: number;
  membershipId: string;
  documentRevisionId: string;
  chunkId: string;
  text: string;
  pageIndex?: number | undefined;
  pageLabel?: string | undefined;
  regionIds: string[];
  embeddingSpaceId: string;
  [key: string]: unknown;
}

export interface QdrantPoint {
  id: string;
  vector: number[];
  payload: QdrantPointPayload;
}

export interface QdrantSearchResult {
  id: string;
  score: number;
  payload: QdrantPointPayload;
}

export class QdrantClient {
  constructor(private readonly baseUrl: string) {}

  async healthCheck(): Promise<boolean> {
    try {
      const response = await fetch(`${this.baseUrl}/healthz`);
      return response.ok;
    } catch {
      return false;
    }
  }

  async createCollection(
    name: string,
    vectorSize: number,
    distance: "Cosine" | "Euclid" | "Dot" = "Cosine",
  ): Promise<void> {
    const response = await fetch(`${this.baseUrl}/collections/${name}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        vectors: {
          size: vectorSize,
          distance,
        },
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      // If collection already exists, ignore or throw
      if (response.status === 409 || text.includes("already exists")) {
        return;
      }
      throw new Error(`Failed to create Qdrant collection ${name}: ${response.status} ${text}`);
    }
  }

  async deleteCollection(name: string): Promise<boolean> {
    const response = await fetch(`${this.baseUrl}/collections/${name}`, {
      method: "DELETE",
    });
    return response.ok;
  }

  async getCollection(name: string): Promise<{ status: string; pointsCount: number } | null> {
    const response = await fetch(`${this.baseUrl}/collections/${name}`);
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`Failed to get Qdrant collection ${name}: ${response.status}`);
    }
    const data = await response.json() as {
      result?: {
        status?: string;
        points_count?: number;
      };
    };
    return {
      status: data.result?.status ?? "unknown",
      pointsCount: data.result?.points_count ?? 0,
    };
  }

  async countPoints(name: string, filter?: Record<string, unknown>, allowMissing = false): Promise<number> {
    const response = await fetch(`${this.baseUrl}/collections/${name}/points/count`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ exact: true, ...(filter ? { filter } : {}) }),
    });
    if (response.status === 404 && allowMissing) return 0;
    if (!response.ok) {
      throw new Error(`Failed to count Qdrant points for ${name}: ${response.status}`);
    }
    const data = await response.json() as { result?: { count?: number } };
    return data.result?.count ?? 0;
  }

  async upsertPoints(name: string, points: QdrantPoint[]): Promise<void> {
    if (points.length === 0) return;

    // Batch upsert in batches of 100
    const batchSize = 100;
    for (let i = 0; i < points.length; i += batchSize) {
      const batch = points.slice(i, i + batchSize);
      const response = await fetch(`${this.baseUrl}/collections/${name}/points?wait=true`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ points: batch }),
      });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`Failed to upsert points into ${name}: ${response.status} ${text}`);
      }
    }
  }

  async deletePoints(
    name: string,
    pointsOrFilter: { points?: string[]; filter?: Record<string, unknown> },
  ): Promise<void> {
    const response = await fetch(`${this.baseUrl}/collections/${name}/points/delete?wait=true`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(pointsOrFilter),
    });
    if (response.status === 404) return;
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Failed to delete points from ${name}: ${response.status} ${text}`);
    }
  }

  async search(
    name: string,
    vector: number[],
    limit: number = 10,
    filter?: Record<string, unknown>,
  ): Promise<QdrantSearchResult[]> {
    const response = await fetch(`${this.baseUrl}/collections/${name}/points/search`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        vector,
        limit,
        with_payload: true,
        ...(filter ? { filter } : {}),
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Failed to search Qdrant collection ${name}: ${response.status} ${text}`);
    }

    const data = await response.json() as {
      result?: Array<{
        id: string;
        score: number;
        payload: QdrantPointPayload;
      }>;
    };

    return (data.result ?? []).map((hit) => ({
      id: hit.id,
      score: hit.score,
      payload: hit.payload,
    }));
  }
}
