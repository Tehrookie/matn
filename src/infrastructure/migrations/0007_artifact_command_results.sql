ALTER TABLE control_plane.command_receipts
  ADD COLUMN IF NOT EXISTS result jsonb;

UPDATE security.client_identities
   SET channel_actions = array_remove(channel_actions, 'PurgeArtifactNow')
 WHERE channel_kind = 'web' AND revoked_at IS NULL;

UPDATE security.authorization_grants grant_record
   SET granted_actions = array_remove(granted_actions, 'PurgeArtifactNow')
  FROM security.client_identities identity
 WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.revoked_at IS NULL
   AND grant_record.revoked_at IS NULL;

UPDATE security.authorization_policies policy
   SET allowed_actions = array_remove(allowed_actions, 'PurgeArtifactNow')
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.revoked_at IS NULL
   AND policy.revoked_at IS NULL;

COMMENT ON COLUMN control_plane.command_receipts.result IS
  'Persisted successful command result returned by idempotent deletion command replays.';
