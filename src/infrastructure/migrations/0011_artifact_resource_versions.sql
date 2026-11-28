ALTER TABLE artifacts.artifacts
  ADD COLUMN resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0);

ALTER TABLE ingestion.requests
  ADD COLUMN resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0);

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(channel_actions || ARRAY['GetArtifact']) AS action
   )
 WHERE channel_kind = 'web' AND revoked_at IS NULL;

UPDATE security.authorization_grants grant_record
   SET granted_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(granted_actions || ARRAY['GetArtifact']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web' AND grant_record.revoked_at IS NULL;

UPDATE security.authorization_policies policy
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(allowed_actions || ARRAY['GetArtifact']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web' AND policy.revoked_at IS NULL;
