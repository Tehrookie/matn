export interface ArtifactRetention {
  policyRevision: "retention-v1";
  classification: "Unclassified" | "Original" | "Reproducible" | "UnselectedResult";
  since: string | null;
  pinned: boolean;
}
export interface PinArtifactInput {
  artifactId: string; clientIdentityId: string; idempotencyKey: string;
  expectedVersion: number; pinned: boolean; now: Date;
}
