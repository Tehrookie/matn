import type {
  ProviderAdministrativeState,
  ProviderHealth,
} from "./selection.js";

export interface ProviderCatalogView {
  schemaVersion: "provider-catalog-v1";
  capability: {
    id: string;
    displayName: string;
    contractRevision: string;
  };
  catalogSnapshot: { id: string; revision: string };
  providers: Array<{
    id: string;
    displayName: string;
    administrativeState: ProviderAdministrativeState;
    health: ProviderHealth;
    revisions: Array<{
      id: string;
      revision: string;
      state: "Active" | "Retired" | "Revoked";
      selectionRole: "Provider" | "Challenger";
      availability: {
        capacity: "Available" | "Unavailable";
        resources: "Available" | "Unavailable";
        observedAt: string | null;
      };
      bindings: Array<{
        id: string;
        adapter: { id: string; revision: string };
        constraints: Record<string, unknown>;
      }>;
    }>;
  }>;
  profiles: Array<{
    id: string;
    displayName: string;
    revisions: Array<{
      id: string;
      revision: string;
      state: "Active" | "Retired";
      defaultProviderRevisionId: string;
      settings: Record<string, unknown>;
    }>;
  }>;
  defaults: {
    platform: { providerRevisionId: string; revision: number };
    owner?: OwnerDefaultView;
  };
}

export interface OwnerDefaultView {
  schemaVersion: "owner-default-v1";
  id: string;
  capability: string;
  revision: number;
  providerRevisionId: string;
  reason: string;
  catalogSnapshot: { id: string; revision: string };
  createdAt: string;
}

export interface ProviderRepository {
  getCatalog(capability: string): Promise<ProviderCatalogView | null>;
  setOwnerDefault(input: {
    id: string;
    catalogSnapshotId: string;
    capability: string;
    providerRevisionId: string;
    expectedRevision: number;
    reason: string;
    createdAt: Date;
  }): Promise<OwnerDefaultView>;
  applyPromotion(input: {
    id: string;
    catalogSnapshotId: string;
    proposalId: string;
    scope: "Owner" | "Platform";
    expectedRevision: number;
    reason: string;
    overrideReason?: string;
    actor: { clientIdentityId: string; authorizationGrantId: string };
    createdAt: Date;
  }): Promise<OwnerDefaultView | PlatformDefaultRevisionView>;
}

export interface PlatformDefaultRevisionView {
  schemaVersion: "platform-default-revision-v1";
  id: string;
  capability: string;
  revision: number;
  providerRevisionId: string;
  reason: string;
  catalogSnapshot: { id: string; revision: string };
  createdAt: string;
}

export class ProviderError extends Error {
  constructor(
    readonly code:
      | "provider_catalog_not_found"
      | "provider_revision_not_eligible"
      | "profile_revision_not_found"
      | "provider_default_version_conflict"
      | "invalid_provider_default_reason"
      | "invalid_run_override"
      | "provider_selection_unavailable"
      | "promotion_proposal_not_found"
      | "promotion_gates_failed"
      | "promotion_already_applied"
      | "invalid_promotion_command",
    readonly current?: unknown,
  ) {
    super(code);
  }
}

export function createProviderService(dependencies: {
  repository: ProviderRepository;
  clock: () => Date;
  createId: () => string;
}) {
  return {
    async getCatalog(input: { capability: string }): Promise<ProviderCatalogView> {
      const catalog = await dependencies.repository.getCatalog(input.capability);
      if (!catalog) throw new ProviderError("provider_catalog_not_found");
      return catalog;
    },

    async setOwnerDefault(input: {
      id?: string;
      capability: string;
      providerRevisionId: string;
      expectedRevision: number;
      reason: string;
    }): Promise<OwnerDefaultView> {
      const reason = input.reason.trim();
      if (reason.length < 1 || reason.length > 500) {
        throw new ProviderError("invalid_provider_default_reason");
      }
      return dependencies.repository.setOwnerDefault({
        id: input.id ?? dependencies.createId(),
        catalogSnapshotId: dependencies.createId(),
        capability: input.capability,
        providerRevisionId: input.providerRevisionId,
        expectedRevision: input.expectedRevision,
        reason,
        createdAt: dependencies.clock(),
      });
    },
    async applyPromotion(input: {
      id: string;
      proposalId: string;
      scope: "Owner" | "Platform";
      expectedRevision: number;
      reason: string;
      confirmed: boolean;
      overrideReason?: string;
      actor: { clientIdentityId: string; authorizationGrantId: string };
    }): Promise<OwnerDefaultView | PlatformDefaultRevisionView> {
      const reason = input.reason?.trim();
      const overrideReason = input.overrideReason?.trim();
      if (input.confirmed !== true || !reason || reason.length > 500
        || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0
        || (input.overrideReason !== undefined && (!overrideReason || overrideReason.length > 500))) {
        throw new ProviderError("invalid_promotion_command");
      }
      return dependencies.repository.applyPromotion({
        id: input.id,
        catalogSnapshotId: dependencies.createId(),
        proposalId: input.proposalId,
        scope: input.scope,
        expectedRevision: input.expectedRevision,
        reason,
        ...(overrideReason ? { overrideReason } : {}),
        actor: input.actor,
        createdAt: dependencies.clock(),
      });
    },
  };
}
