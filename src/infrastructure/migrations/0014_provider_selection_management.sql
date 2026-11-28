CREATE TABLE providers.profiles (
  id uuid PRIMARY KEY,
  capability_id text NOT NULL REFERENCES providers.capabilities(id),
  display_name text NOT NULL,
  UNIQUE (capability_id, display_name)
);

CREATE TABLE providers.profile_revisions (
  id uuid PRIMARY KEY,
  profile_id uuid NOT NULL REFERENCES providers.profiles(id),
  revision text NOT NULL,
  state text NOT NULL CHECK (state IN ('Active', 'Retired')),
  default_provider_revision_id uuid NOT NULL REFERENCES providers.provider_revisions(id),
  settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
  catalog_snapshot_id uuid NOT NULL REFERENCES providers.catalog_snapshots(id),
  created_at timestamptz NOT NULL,
  UNIQUE (profile_id, revision)
);

CREATE TABLE providers.owner_default_revisions (
  id uuid PRIMARY KEY,
  capability_id text NOT NULL REFERENCES providers.capabilities(id),
  revision integer NOT NULL CHECK (revision > 0),
  provider_revision_id uuid NOT NULL REFERENCES providers.provider_revisions(id),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  catalog_snapshot_id uuid NOT NULL REFERENCES providers.catalog_snapshots(id),
  created_at timestamptz NOT NULL,
  UNIQUE (capability_id, revision)
);

CREATE TABLE providers.owner_defaults (
  capability_id text PRIMARY KEY REFERENCES providers.capabilities(id),
  owner_default_revision_id uuid NOT NULL UNIQUE REFERENCES providers.owner_default_revisions(id)
);

CREATE TABLE providers.provider_operational_availability (
  provider_revision_id uuid PRIMARY KEY REFERENCES providers.provider_revisions(id),
  capacity_available boolean NOT NULL,
  resources_available boolean NOT NULL,
  observed_at timestamptz NOT NULL
);

INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES (
  '01990000-0000-7000-8000-000000000002',
  true,
  true,
  now()
);

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
SELECT
  '01990000-0000-7000-8000-000000000016',
  'catalog-2026-09-09-t10',
  snapshot || jsonb_build_object(
    'profiles',
    jsonb_build_array(jsonb_build_object(
      'id', '01990000-0000-7000-8000-000000000014',
      'revisionId', '01990000-0000-7000-8000-000000000015',
      'revision', 'inspect-pdf-standard-v1'
    ))
  ),
  now()
FROM providers.catalog_snapshots
WHERE id = '01990000-0000-7000-8000-000000000004';

INSERT INTO providers.profiles (id, capability_id, display_name)
VALUES (
  '01990000-0000-7000-8000-000000000014',
  'InspectPdf',
  'Standard'
);

INSERT INTO providers.profile_revisions
  (id, profile_id, revision, state, default_provider_revision_id, settings,
   catalog_snapshot_id, created_at)
VALUES (
  '01990000-0000-7000-8000-000000000015',
  '01990000-0000-7000-8000-000000000014',
  'inspect-pdf-standard-v1',
  'Active',
  '01990000-0000-7000-8000-000000000002',
  '{}'::jsonb,
  '01990000-0000-7000-8000-000000000016',
  now()
);

UPDATE providers.platform_defaults
SET catalog_snapshot_id = '01990000-0000-7000-8000-000000000016'
WHERE capability_id = 'InspectPdf';

ALTER TABLE execution.selection_decisions
  ADD COLUMN profile_revision_id uuid REFERENCES providers.profile_revisions(id),
  ADD COLUMN effective_settings jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(effective_settings) = 'object');

CREATE FUNCTION execution.reject_selection_decision_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Selection Decisions are immutable';
END;
$$;

CREATE TRIGGER immutable_selection_decisions
BEFORE UPDATE OR DELETE ON execution.selection_decisions
FOR EACH ROW EXECUTE FUNCTION execution.reject_selection_decision_change();

CREATE FUNCTION providers.reject_immutable_record_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'published provider catalog records are immutable';
  END IF;
  IF TG_TABLE_NAME = 'provider_revisions'
     AND (OLD.provider_id, OLD.revision, OLD.configuration)
         IS DISTINCT FROM (NEW.provider_id, NEW.revision, NEW.configuration) THEN
    RAISE EXCEPTION 'published Provider Revision content is immutable';
  END IF;
  IF TG_TABLE_NAME = 'profile_revisions'
     AND (OLD.profile_id, OLD.revision, OLD.default_provider_revision_id,
          OLD.settings, OLD.catalog_snapshot_id, OLD.created_at)
         IS DISTINCT FROM (NEW.profile_id, NEW.revision, NEW.default_provider_revision_id,
                           NEW.settings, NEW.catalog_snapshot_id, NEW.created_at) THEN
    RAISE EXCEPTION 'published Profile Revision content is immutable';
  END IF;
  IF TG_TABLE_NAME = 'owner_default_revisions' THEN
    RAISE EXCEPTION 'published Owner Default Revision is immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER immutable_provider_revisions
BEFORE UPDATE OR DELETE ON providers.provider_revisions
FOR EACH ROW EXECUTE FUNCTION providers.reject_immutable_record_update();

CREATE TRIGGER immutable_profile_revisions
BEFORE UPDATE OR DELETE ON providers.profile_revisions
FOR EACH ROW EXECUTE FUNCTION providers.reject_immutable_record_update();

CREATE TRIGGER immutable_owner_default_revisions
BEFORE UPDATE OR DELETE ON providers.owner_default_revisions
FOR EACH ROW EXECUTE FUNCTION providers.reject_immutable_record_update();

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(channel_actions || ARRAY['GetProviderCatalog', 'SetOwnerDefault']) AS action
   )
 WHERE channel_kind = 'web' AND revoked_at IS NULL;

UPDATE security.authorization_grants grant_record
   SET granted_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(granted_actions || ARRAY['GetProviderCatalog', 'SetOwnerDefault']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web' AND grant_record.revoked_at IS NULL;

UPDATE security.authorization_policies policy
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(allowed_actions || ARRAY['GetProviderCatalog', 'SetOwnerDefault']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web' AND policy.revoked_at IS NULL;
