-- Migration 0043: Verified Consistent Backup and Live Payload Pinning

CREATE TABLE IF NOT EXISTS control_plane.backups (
  id uuid PRIMARY KEY,
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  status text NOT NULL CHECK (status IN ('Pending', 'InProgress', 'Completed', 'Failed')),
  resource_version integer NOT NULL DEFAULT 1,
  backup_directory text NOT NULL,
  total_size_bytes bigint,
  payloads_count integer,
  database_schema_version text,
  application_version text,
  verification_status text CHECK (verification_status IN ('Passed', 'Failed')),
  verification_details jsonb,
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL,
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_backups_client_identity ON control_plane.backups (client_identity_id);
CREATE INDEX IF NOT EXISTS idx_backups_created_at ON control_plane.backups (created_at DESC);

CREATE TABLE IF NOT EXISTS artifacts.backup_payload_pins (
  backup_id uuid NOT NULL REFERENCES control_plane.backups(id) ON DELETE CASCADE,
  sha256 char(64) NOT NULL REFERENCES artifacts.payload_objects(sha256),
  pinned_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (backup_id, sha256)
);

CREATE INDEX IF NOT EXISTS idx_backup_payload_pins_sha256_expires
  ON artifacts.backup_payload_pins (sha256, expires_at);

CREATE TABLE IF NOT EXISTS security.encrypted_secrets (
  name text PRIMARY KEY REFERENCES security.secret_references(name),
  ciphertext_envelope text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

-- Scoped updates for active Web identities only.
-- Do not restore revoked identities, revoked grants, or narrowed policies.
UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(channel_actions || ARRAY['CreateBackup', 'GetBackup', 'ListBackups']) AS action
   )
 WHERE channel_kind = 'web'
   AND revoked_at IS NULL;

UPDATE security.authorization_grants grant_record
   SET granted_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(granted_actions || ARRAY['CreateBackup', 'GetBackup', 'ListBackups']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.revoked_at IS NULL
   AND grant_record.revoked_at IS NULL
   AND (grant_record.expires_at IS NULL OR grant_record.expires_at > now())
   AND grant_record.granted_actions @> ARRAY['OpenOwnerSession', 'GetPlatformStatus'];

UPDATE security.authorization_policies policy
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(allowed_actions || ARRAY['CreateBackup', 'GetBackup', 'ListBackups']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.revoked_at IS NULL
   AND policy.revoked_at IS NULL
   AND policy.allowed_actions @> ARRAY['OpenOwnerSession', 'GetPlatformStatus'];
