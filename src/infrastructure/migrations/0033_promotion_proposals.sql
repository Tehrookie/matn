CREATE TABLE experiments.promotion_proposals (
  id uuid PRIMARY KEY,
  selection_id uuid NOT NULL REFERENCES experiments.result_selections(id),
  experiment_id uuid NOT NULL REFERENCES experiments.experiments(id),
  capability_id text NOT NULL REFERENCES providers.capabilities(id),
  provider_revision_id uuid NOT NULL REFERENCES providers.provider_revisions(id),
  catalog_snapshot_id uuid NOT NULL REFERENCES providers.catalog_snapshots(id),
  proposal jsonb NOT NULL CHECK (jsonb_typeof(proposal) = 'object'),
  created_at timestamptz NOT NULL
);

CREATE TABLE providers.current_catalog_snapshots (
  capability_id text PRIMARY KEY REFERENCES providers.capabilities(id),
  catalog_snapshot_id uuid NOT NULL REFERENCES providers.catalog_snapshots(id)
);
INSERT INTO providers.current_catalog_snapshots (capability_id, catalog_snapshot_id)
SELECT platform_default.capability_id, COALESCE(owner_revision.catalog_snapshot_id, platform_default.catalog_snapshot_id)
FROM providers.platform_defaults platform_default
LEFT JOIN providers.owner_defaults owner_default ON owner_default.capability_id = platform_default.capability_id
LEFT JOIN providers.owner_default_revisions owner_revision ON owner_revision.id = owner_default.owner_default_revision_id;

CREATE TABLE providers.platform_default_revisions (
  id uuid PRIMARY KEY,
  capability_id text NOT NULL REFERENCES providers.capabilities(id),
  revision integer NOT NULL CHECK (revision > 0),
  provider_revision_id uuid NOT NULL REFERENCES providers.provider_revisions(id),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  catalog_snapshot_id uuid NOT NULL REFERENCES providers.catalog_snapshots(id),
  created_at timestamptz NOT NULL,
  UNIQUE (capability_id, revision)
);

CREATE TABLE experiments.promotion_applications (
  id uuid PRIMARY KEY,
  proposal_id uuid NOT NULL REFERENCES experiments.promotion_proposals(id),
  scope text NOT NULL CHECK (scope IN ('Owner', 'Platform')),
  default_revision_id uuid NOT NULL,
  override_reason text,
  actor jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (proposal_id, scope)
);

CREATE FUNCTION experiments.reject_promotion_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'promotion history is immutable';
END;
$$;
CREATE TRIGGER immutable_promotion_proposals BEFORE UPDATE OR DELETE ON experiments.promotion_proposals
FOR EACH ROW EXECUTE FUNCTION experiments.reject_promotion_history_change();
CREATE TRIGGER immutable_promotion_applications BEFORE UPDATE OR DELETE ON experiments.promotion_applications
FOR EACH ROW EXECUTE FUNCTION experiments.reject_promotion_history_change();
CREATE TRIGGER immutable_platform_default_revisions BEFORE UPDATE OR DELETE ON providers.platform_default_revisions
FOR EACH ROW EXECUTE FUNCTION experiments.reject_promotion_history_change();

UPDATE security.client_identities SET channel_actions = ARRAY(
  SELECT DISTINCT action FROM unnest(channel_actions || ARRAY[
    'CreatePromotionProposal', 'GetPromotionProposal', 'ApplyOwnerPromotion'
  ]) AS action
) WHERE channel_kind = 'web' AND revoked_at IS NULL
  AND channel_actions @> ARRAY['CreateResultSelection', 'SetOwnerDefault'];
UPDATE security.authorization_grants grant_record SET granted_actions = ARRAY(
  SELECT DISTINCT action FROM unnest(granted_actions || ARRAY[
    'CreatePromotionProposal', 'GetPromotionProposal', 'ApplyOwnerPromotion'
  ]) AS action
) FROM security.client_identities identity WHERE identity.id = grant_record.client_identity_id
  AND identity.channel_kind = 'web' AND grant_record.revoked_at IS NULL
  AND grant_record.granted_actions @> ARRAY['CreateResultSelection', 'SetOwnerDefault'];
UPDATE security.authorization_policies policy SET allowed_actions = ARRAY(
  SELECT DISTINCT action FROM unnest(allowed_actions || ARRAY[
    'CreatePromotionProposal', 'GetPromotionProposal', 'ApplyOwnerPromotion'
  ]) AS action
) FROM security.client_identities identity WHERE identity.id = policy.client_identity_id
  AND identity.channel_kind = 'web' AND policy.revoked_at IS NULL
  AND policy.allowed_actions @> ARRAY['CreateResultSelection', 'SetOwnerDefault'];
