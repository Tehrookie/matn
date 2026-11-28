ALTER TABLE artifacts.payload_objects
  ADD COLUMN deleted_at timestamptz;

ALTER TABLE artifacts.artifacts
  ADD COLUMN deletion_requested_at timestamptz,
  ADD COLUMN purge_eligible_at timestamptz,
  ADD CONSTRAINT artifact_deletion_dates_check CHECK (
    (disposition = 'Available' AND deletion_requested_at IS NULL AND purge_eligible_at IS NULL)
    OR (disposition = 'Deletion Requested' AND deletion_requested_at IS NOT NULL AND purge_eligible_at IS NOT NULL)
    OR disposition = 'Deleted'
  );

CREATE TABLE artifacts.deletion_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  artifact_id uuid NOT NULL REFERENCES artifacts.artifacts(id),
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  stage text NOT NULL CHECK (stage IN ('Requested', 'Restored', 'Purged')),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL
);

CREATE INDEX artifact_deletion_events_artifact_created
  ON artifacts.deletion_events (artifact_id, created_at, id);

COMMENT ON TABLE artifacts.deletion_events IS
  'Append-only Owner reasons and lifecycle stages for Artifact deletion.';
COMMENT ON COLUMN artifacts.payload_objects.deleted_at IS
  'Physical payload deletion confirmation; independent from Artifact Disposition.';

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(channel_actions || ARRAY[
       'RequestArtifactDeletion', 'RestoreArtifact'
     ]) AS action
   )
 WHERE channel_kind = 'web' AND revoked_at IS NULL;

UPDATE security.authorization_grants grant_record
   SET granted_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(granted_actions || ARRAY[
       'RequestArtifactDeletion', 'RestoreArtifact'
     ]) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.revoked_at IS NULL
   AND grant_record.revoked_at IS NULL;

UPDATE security.authorization_policies policy
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(allowed_actions || ARRAY[
       'RequestArtifactDeletion', 'RestoreArtifact'
     ]) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.revoked_at IS NULL
   AND policy.revoked_at IS NULL;
