import type { Pool, PoolClient } from "pg";

import {
  ProviderError,
  type OwnerDefaultView,
  type ProviderCatalogView,
  type ProviderRepository,
  type PlatformDefaultRevisionView,
} from "../providers/service.js";

interface OwnerDefaultRow {
  id: string;
  capability_id: string;
  revision: number;
  provider_revision_id: string;
  reason: string;
  catalog_snapshot_id: string;
  catalog_revision: string;
  created_at: Date;
}

function ownerDefaultView(row: OwnerDefaultRow): OwnerDefaultView {
  return {
    schemaVersion: "owner-default-v1",
    id: row.id,
    capability: row.capability_id,
    revision: row.revision,
    providerRevisionId: row.provider_revision_id,
    reason: row.reason,
    catalogSnapshot: { id: row.catalog_snapshot_id, revision: row.catalog_revision },
    createdAt: row.created_at.toISOString(),
  };
}

async function currentCatalogSnapshot(client: PoolClient, capability: string): Promise<unknown> {
  const result = await client.query<{ snapshot: unknown }>(
    "SELECT snapshot.snapshot FROM providers.current_catalog_snapshots current_snapshot "
    + "JOIN providers.catalog_snapshots snapshot ON snapshot.id = current_snapshot.catalog_snapshot_id "
    + "WHERE current_snapshot.capability_id = $1",
    [capability],
  );
  if (!result.rows[0]) throw new ProviderError("provider_catalog_not_found");
  return result.rows[0].snapshot;
}

export function createPostgresProviderRepository(pool: Pool): ProviderRepository {
  return {
    async getCatalog(capability) {
      const capabilityResult = await pool.query<{
        id: string;
        display_name: string;
        contract_revision: string;
        catalog_snapshot_id: string;
        catalog_revision: string;
        platform_provider_revision_id: string;
        platform_revision: number;
      }>(
        "SELECT capability.id, capability.display_name, capability.contract_revision, "
        + "current_snapshot.id AS catalog_snapshot_id, current_snapshot.revision AS catalog_revision, "
        + "platform_default.provider_revision_id AS platform_provider_revision_id, "
        + "COALESCE((SELECT MAX(revision) FROM providers.platform_default_revisions WHERE capability_id = capability.id), 0) AS platform_revision "
        + "FROM providers.capabilities capability "
        + "JOIN providers.platform_defaults platform_default ON platform_default.capability_id = capability.id "
        + "JOIN providers.current_catalog_snapshots catalog_pointer ON catalog_pointer.capability_id = capability.id "
        + "JOIN providers.catalog_snapshots current_snapshot ON current_snapshot.id = catalog_pointer.catalog_snapshot_id "
        + "WHERE capability.id = $1",
        [capability],
      );
      const capabilityRow = capabilityResult.rows[0];
      if (!capabilityRow) return null;

      const providerResult = await pool.query<{
        provider_id: string;
        display_name: string;
        administrative_state: "Enabled" | "Disabled";
        health: "Unknown" | "Healthy" | "Degraded" | "Unavailable";
        provider_revision_id: string;
        revision: string;
        revision_state: "Active" | "Retired" | "Revoked";
        selection_role: "Provider" | "Challenger";
        capacity_available: boolean;
        resources_available: boolean;
        availability_observed_at: Date | null;
        binding_id: string;
        adapter_id: string;
        adapter_revision: string;
        constraints: Record<string, unknown>;
      }>(
        "SELECT provider.id AS provider_id, provider.display_name, provider.administrative_state, "
        + "provider.health, revision.id AS provider_revision_id, revision.revision, "
        + "revision.state AS revision_state, "
        + "CASE WHEN revision.configuration->>'selectionRole' = 'Challenger' "
        + "AND NOT EXISTS (SELECT 1 FROM experiments.promotion_applications application "
        + "JOIN experiments.promotion_proposals proposal ON proposal.id = application.proposal_id "
        + "WHERE proposal.provider_revision_id = revision.id AND proposal.capability_id = $1) "
        + "THEN 'Challenger' ELSE 'Provider' END AS selection_role, "
        + "COALESCE(availability.capacity_available, false) AS capacity_available, "
        + "COALESCE(availability.resources_available, false) AS resources_available, "
        + "availability.observed_at AS availability_observed_at, binding.id AS binding_id, "
        + "binding.adapter_id, binding.adapter_revision, binding.constraints "
        + "FROM providers.providers provider "
        + "JOIN providers.provider_revisions revision ON revision.provider_id = provider.id "
        + "LEFT JOIN providers.provider_operational_availability availability "
        + "ON availability.provider_revision_id = revision.id "
        + "JOIN providers.capability_bindings binding ON binding.provider_revision_id = revision.id "
        + "AND binding.capability_id = $1 ORDER BY provider.display_name, revision.revision",
        [capability],
      );
      const profileResult = await pool.query<{
        profile_id: string;
        display_name: string;
        profile_revision_id: string;
        revision: string;
        state: "Active" | "Retired";
        default_provider_revision_id: string;
        settings: Record<string, unknown>;
      }>(
        "SELECT profile.id AS profile_id, profile.display_name, revision.id AS profile_revision_id, "
        + "revision.revision, revision.state, revision.default_provider_revision_id, revision.settings "
        + "FROM providers.profiles profile JOIN providers.profile_revisions revision "
        + "ON revision.profile_id = profile.id WHERE profile.capability_id = $1 "
        + "ORDER BY profile.display_name, revision.revision",
        [capability],
      );
      const ownerResult = await pool.query<OwnerDefaultRow>(
        "SELECT revision.id, revision.capability_id, revision.revision, revision.provider_revision_id, "
        + "revision.reason, revision.catalog_snapshot_id, snapshot.revision AS catalog_revision, revision.created_at "
        + "FROM providers.owner_defaults current_default JOIN providers.owner_default_revisions revision "
        + "ON revision.id = current_default.owner_default_revision_id JOIN providers.catalog_snapshots snapshot "
        + "ON snapshot.id = revision.catalog_snapshot_id WHERE current_default.capability_id = $1",
        [capability],
      );

      const providers = new Map<string, ProviderCatalogView["providers"][number]>();
      for (const row of providerResult.rows) {
        let provider = providers.get(row.provider_id);
        if (!provider) {
          provider = {
            id: row.provider_id,
            displayName: row.display_name,
            administrativeState: row.administrative_state,
            health: row.health,
            revisions: [],
          };
          providers.set(row.provider_id, provider);
        }
        let revision = provider.revisions.find(({ id }) => id === row.provider_revision_id);
        if (!revision) {
          revision = {
            id: row.provider_revision_id,
            revision: row.revision,
            state: row.revision_state,
            selectionRole: row.selection_role,
            availability: {
              capacity: row.capacity_available ? "Available" : "Unavailable",
              resources: row.resources_available ? "Available" : "Unavailable",
              observedAt: row.availability_observed_at?.toISOString() ?? null,
            },
            bindings: [],
          };
          provider.revisions.push(revision);
        }
        revision.bindings.push({
          id: row.binding_id,
          adapter: { id: row.adapter_id, revision: row.adapter_revision },
          constraints: row.constraints,
        });
      }
      const profiles = new Map<string, ProviderCatalogView["profiles"][number]>();
      for (const row of profileResult.rows) {
        let profile = profiles.get(row.profile_id);
        if (!profile) {
          profile = { id: row.profile_id, displayName: row.display_name, revisions: [] };
          profiles.set(row.profile_id, profile);
        }
        profile.revisions.push({
          id: row.profile_revision_id,
          revision: row.revision,
          state: row.state,
          defaultProviderRevisionId: row.default_provider_revision_id,
          settings: row.settings,
        });
      }
      const currentOwnerDefault = ownerResult.rows[0];
      return {
        schemaVersion: "provider-catalog-v1",
        capability: {
          id: capabilityRow.id,
          displayName: capabilityRow.display_name,
          contractRevision: capabilityRow.contract_revision,
        },
        catalogSnapshot: {
          id: capabilityRow.catalog_snapshot_id,
          revision: capabilityRow.catalog_revision,
        },
        providers: [...providers.values()],
        profiles: [...profiles.values()],
        defaults: {
          platform: { providerRevisionId: capabilityRow.platform_provider_revision_id, revision: capabilityRow.platform_revision },
          ...(currentOwnerDefault ? { owner: ownerDefaultView(currentOwnerDefault) } : {}),
        },
      };
    },

    async setOwnerDefault(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [input.capability]);
        const currentResult = await client.query<{ revision: number }>(
          "SELECT revision.revision FROM providers.owner_defaults current_default "
          + "JOIN providers.owner_default_revisions revision "
          + "ON revision.id = current_default.owner_default_revision_id "
          + "WHERE current_default.capability_id = $1 FOR UPDATE OF current_default",
          [input.capability],
        );
        const currentRevision = currentResult.rows[0]?.revision ?? 0;
        if (currentRevision !== input.expectedRevision) {
          throw new ProviderError("provider_default_version_conflict", { revision: currentRevision });
        }
        const eligible = await client.query(
          "SELECT 1 FROM providers.provider_revisions revision "
          + "JOIN providers.providers provider ON provider.id = revision.provider_id "
          + "JOIN providers.capability_bindings binding ON binding.provider_revision_id = revision.id "
          + "AND binding.capability_id = $2 WHERE revision.id = $1 AND revision.state = 'Active' "
          + "AND provider.administrative_state = 'Enabled' "
          + "AND COALESCE((revision.configuration->>'local')::boolean, false) "
          + "AND (COALESCE(revision.configuration->>'selectionRole', 'Provider') <> 'Challenger' "
          + "OR EXISTS (SELECT 1 FROM experiments.promotion_applications application "
          + "JOIN experiments.promotion_proposals proposal ON proposal.id = application.proposal_id "
          + "WHERE proposal.provider_revision_id = revision.id AND proposal.capability_id = $2)) "
          + "AND provider.health IN ('Healthy', 'Degraded')",
          [input.providerRevisionId, input.capability],
        );
        if (!eligible.rowCount) throw new ProviderError("provider_revision_not_eligible");
        const nextRevision = currentRevision + 1;
        const catalogRevision = "catalog-owner-default-" + input.capability + "-" + nextRevision;
        const baseSnapshot = await currentCatalogSnapshot(client, input.capability);
        await client.query(
          "INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at) "
          + "VALUES ($1, $2, $7::jsonb || jsonb_build_object('ownerDefault', "
          + "jsonb_build_object('capabilityId', $3::text, 'revision', $4::integer, "
          + "'providerRevisionId', $5::uuid)), $6)",
          [input.catalogSnapshotId, catalogRevision, input.capability, nextRevision,
            input.providerRevisionId, input.createdAt,
            JSON.stringify(baseSnapshot)],
        );
        await client.query(
          "INSERT INTO providers.owner_default_revisions "
          + "(id, capability_id, revision, provider_revision_id, reason, catalog_snapshot_id, created_at) "
          + "VALUES ($1, $2, $3, $4, $5, $6, $7)",
          [input.id, input.capability, nextRevision, input.providerRevisionId,
            input.reason, input.catalogSnapshotId, input.createdAt],
        );
        await client.query(
          "INSERT INTO providers.owner_defaults (capability_id, owner_default_revision_id) VALUES ($1, $2) "
          + "ON CONFLICT (capability_id) DO UPDATE "
          + "SET owner_default_revision_id = EXCLUDED.owner_default_revision_id",
          [input.capability, input.id],
        );
        await client.query(
          "UPDATE providers.current_catalog_snapshots SET catalog_snapshot_id = $2 WHERE capability_id = $1",
          [input.capability, input.catalogSnapshotId],
        );
        await client.query("COMMIT");
        return ownerDefaultView({
          id: input.id,
          capability_id: input.capability,
          revision: nextRevision,
          provider_revision_id: input.providerRevisionId,
          reason: input.reason,
          catalog_snapshot_id: input.catalogSnapshotId,
          catalog_revision: catalogRevision,
          created_at: input.createdAt,
        });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    async applyPromotion(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await client.query<{
          capability_id: string;
          provider_revision_id: string;
          catalog_snapshot_id: string;
          proposal: { eligible: boolean; gates: Array<{ passed: boolean }> };
        }>("SELECT capability_id, provider_revision_id, catalog_snapshot_id, proposal FROM experiments.promotion_proposals WHERE id = $1", [input.proposalId]);
        const proposal = result.rows[0];
        if (!proposal) throw new ProviderError("promotion_proposal_not_found");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [proposal.capability_id]);
        const alreadyApplied = await client.query("SELECT 1 FROM experiments.promotion_applications WHERE proposal_id = $1 AND scope = $2", [input.proposalId, input.scope]);
        if (alreadyApplied.rowCount) throw new ProviderError("promotion_already_applied");
        if ((!proposal.proposal.eligible || proposal.proposal.gates.some((gate) => !gate.passed)) && !input.overrideReason) {
          throw new ProviderError("promotion_gates_failed");
        }
        const current = input.scope === "Owner"
          ? await client.query<{ revision: number }>("SELECT revision.revision FROM providers.owner_defaults current_default JOIN providers.owner_default_revisions revision ON revision.id = current_default.owner_default_revision_id WHERE current_default.capability_id = $1 FOR UPDATE OF current_default", [proposal.capability_id])
          : await client.query<{ revision: number }>("SELECT revision FROM providers.platform_default_revisions WHERE capability_id = $1 ORDER BY revision DESC LIMIT 1", [proposal.capability_id]);
        const currentRevision = current.rows[0]?.revision ?? 0;
        if (currentRevision !== input.expectedRevision) throw new ProviderError("provider_default_version_conflict", { revision: currentRevision });
        const eligible = await client.query(
          "SELECT 1 FROM providers.provider_revisions revision JOIN providers.providers provider ON provider.id = revision.provider_id "
          + "JOIN providers.capability_bindings binding ON binding.provider_revision_id = revision.id AND binding.capability_id = $2 "
          + "JOIN providers.provider_operational_availability availability ON availability.provider_revision_id = revision.id "
          + "WHERE revision.id = $1 AND revision.state = 'Active' AND provider.administrative_state = 'Enabled' "
          + "AND COALESCE((revision.configuration->>'local')::boolean, false) "
          + "AND provider.health IN ('Healthy','Degraded') AND availability.capacity_available AND availability.resources_available",
          [proposal.provider_revision_id, proposal.capability_id],
        );
        if (!eligible.rowCount) throw new ProviderError("provider_revision_not_eligible");
        const snapshot = await currentCatalogSnapshot(client, proposal.capability_id);
        const nextRevision = currentRevision + 1;
        const catalogRevision = `catalog-promotion-${input.id}`;
        await client.query(
          "INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at) VALUES ($1,$2,$3::jsonb "
          + "|| jsonb_build_object('promotion', jsonb_build_object('proposalId',$4::uuid,'scope',$5::text,'providerRevisionId',$6::uuid)) "
          + "|| jsonb_build_object($8::text, jsonb_build_object('capabilityId',$9::text,'revision',$10::integer,'providerRevisionId',$6::uuid)), $7)",
          [input.catalogSnapshotId, catalogRevision, JSON.stringify(snapshot), input.proposalId,
            input.scope, proposal.provider_revision_id, input.createdAt,
            input.scope === "Owner" ? "ownerDefault" : "platformDefault", proposal.capability_id, nextRevision],
        );
        if (input.scope === "Owner") {
          await client.query(
            "INSERT INTO providers.owner_default_revisions (id, capability_id, revision, provider_revision_id, reason, catalog_snapshot_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
            [input.id, proposal.capability_id, nextRevision, proposal.provider_revision_id, input.reason, input.catalogSnapshotId, input.createdAt],
          );
          await client.query(
            "INSERT INTO providers.owner_defaults (capability_id, owner_default_revision_id) VALUES ($1,$2) ON CONFLICT (capability_id) DO UPDATE SET owner_default_revision_id = EXCLUDED.owner_default_revision_id",
            [proposal.capability_id, input.id],
          );
        } else {
          await client.query(
            "INSERT INTO providers.platform_default_revisions (id, capability_id, revision, provider_revision_id, reason, catalog_snapshot_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
            [input.id, proposal.capability_id, nextRevision, proposal.provider_revision_id, input.reason, input.catalogSnapshotId, input.createdAt],
          );
          await client.query(
            "UPDATE providers.platform_defaults SET provider_revision_id = $2, catalog_snapshot_id = $3 WHERE capability_id = $1",
            [proposal.capability_id, proposal.provider_revision_id, input.catalogSnapshotId],
          );
        }
        await client.query(
          "INSERT INTO experiments.promotion_applications (id, proposal_id, scope, default_revision_id, override_reason, actor, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
          [input.id, input.proposalId, input.scope, input.id, input.overrideReason ?? null, JSON.stringify(input.actor), input.createdAt],
        );
        await client.query(
          "UPDATE providers.current_catalog_snapshots SET catalog_snapshot_id = $2 WHERE capability_id = $1",
          [proposal.capability_id, input.catalogSnapshotId],
        );
        await client.query("COMMIT");
        if (input.scope === "Owner") return ownerDefaultView({
          id: input.id, capability_id: proposal.capability_id, revision: nextRevision,
          provider_revision_id: proposal.provider_revision_id, reason: input.reason,
          catalog_snapshot_id: input.catalogSnapshotId, catalog_revision: catalogRevision, created_at: input.createdAt,
        });
        const view: PlatformDefaultRevisionView = {
          schemaVersion: "platform-default-revision-v1", id: input.id, capability: proposal.capability_id,
          revision: nextRevision, providerRevisionId: proposal.provider_revision_id, reason: input.reason,
          catalogSnapshot: { id: input.catalogSnapshotId, revision: catalogRevision }, createdAt: input.createdAt.toISOString(),
        };
        return view;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
