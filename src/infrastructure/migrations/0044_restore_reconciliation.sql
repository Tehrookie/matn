-- Migration 0044: Platform Restore, Execution Reconciliation, and Projection Rebuilding

CREATE TABLE IF NOT EXISTS control_plane.restores (
  id uuid PRIMARY KEY,
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  backup_id uuid,
  source_backup_directory text NOT NULL,
  status text NOT NULL CHECK (status IN ('Pending', 'InProgress', 'Completed', 'Failed')),
  phase text NOT NULL CHECK (phase IN ('Pending', 'VerifyingBackup', 'RestoringDatabase', 'RestoringPayloads', 'RestoringSecrets', 'ReconcilingExecution', 'RebuildingProjections', 'Completed', 'Failed')),
  progress_percent integer NOT NULL DEFAULT 0 CHECK (progress_percent >= 0 AND progress_percent <= 100),
  resource_version integer NOT NULL DEFAULT 1,
  manifest_summary jsonb,
  reconciliation_summary jsonb,
  rebuild_summary jsonb,
  quarantined_artifacts_count integer NOT NULL DEFAULT 0,
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL,
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_restores_client_identity ON control_plane.restores (client_identity_id);
CREATE INDEX IF NOT EXISTS idx_restores_created_at ON control_plane.restores (created_at DESC);

CREATE TABLE IF NOT EXISTS artifacts.quarantined_artifacts (
  artifact_id uuid PRIMARY KEY REFERENCES artifacts.artifacts(id) ON DELETE CASCADE,
  sha256 char(64) NOT NULL,
  storage_key text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('missing_payload_file', 'payload_checksum_mismatch', 'unreadable_payload', 'manifest_payload_corrupted')),
  quarantined_at timestamptz NOT NULL,
  repair_path text NOT NULL,
  repaired_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_quarantined_artifacts_sha256
  ON artifacts.quarantined_artifacts (sha256);

-- Scoped updates for active Web identities only.
-- Do not restore revoked identities, revoked grants, or narrowed policies.
UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(channel_actions || ARRAY['RestoreBackup', 'GetRestore', 'ListRestores', 'RepairArtifact']) AS action
   )
 WHERE channel_kind = 'web'
   AND revoked_at IS NULL;

UPDATE security.authorization_grants grant_record
   SET granted_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(granted_actions || ARRAY['RestoreBackup', 'GetRestore', 'ListRestores', 'RepairArtifact']) AS action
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
     SELECT DISTINCT action FROM unnest(allowed_actions || ARRAY['RestoreBackup', 'GetRestore', 'ListRestores', 'RepairArtifact']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.revoked_at IS NULL
   AND policy.revoked_at IS NULL
   AND policy.allowed_actions @> ARRAY['OpenOwnerSession', 'GetPlatformStatus'];
