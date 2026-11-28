CREATE SCHEMA IF NOT EXISTS ingestion;
CREATE SCHEMA IF NOT EXISTS artifacts;

CREATE TABLE ingestion.requests (
  id uuid PRIMARY KEY,
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  status text NOT NULL CHECK (status IN ('AwaitingUpload', 'Uploaded', 'Accepted', 'Rejected')),
  original_name text NOT NULL,
  declared_media_type text NOT NULL,
  expected_size_bytes bigint NOT NULL CHECK (expected_size_bytes > 0),
  expected_sha256 char(64) NOT NULL,
  quarantine_key text NOT NULL UNIQUE,
  actual_size_bytes bigint,
  actual_sha256 char(64),
  detected_media_type text,
  rejection_code text,
  artifact_id uuid,
  content_descriptor_id uuid,
  created_at timestamptz NOT NULL,
  uploaded_at timestamptz,
  finalized_at timestamptz,
  CHECK (status <> 'Accepted' OR (artifact_id IS NOT NULL AND content_descriptor_id IS NOT NULL)),
  CHECK (status <> 'Rejected' OR rejection_code IS NOT NULL)
);

CREATE TABLE artifacts.payload_objects (
  sha256 char(64) PRIMARY KEY,
  storage_key text NOT NULL UNIQUE,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  created_at timestamptz NOT NULL
);

CREATE TABLE artifacts.content_descriptors (
  id uuid PRIMARY KEY,
  media_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  sha256 char(64) NOT NULL REFERENCES artifacts.payload_objects(sha256),
  created_at timestamptz NOT NULL
);

CREATE TABLE artifacts.artifacts (
  id uuid PRIMARY KEY,
  content_descriptor_id uuid NOT NULL REFERENCES artifacts.content_descriptors(id),
  disposition text NOT NULL CHECK (disposition IN ('Available', 'Deletion Requested', 'Deleted')),
  created_at timestamptz NOT NULL
);

CREATE TABLE artifacts.ingestion_provenance (
  artifact_id uuid PRIMARY KEY REFERENCES artifacts.artifacts(id),
  ingestion_request_id uuid NOT NULL UNIQUE REFERENCES ingestion.requests(id),
  created_at timestamptz NOT NULL
);

ALTER TABLE ingestion.requests
  ADD CONSTRAINT accepted_artifact_fk
  FOREIGN KEY (artifact_id) REFERENCES artifacts.artifacts(id);

CREATE TABLE artifacts.download_grants (
  id uuid PRIMARY KEY,
  artifact_id uuid NOT NULL REFERENCES artifacts.artifacts(id),
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  representation text NOT NULL CHECK (representation = 'original'),
  token_digest char(64) NOT NULL,
  maximum_uses integer NOT NULL CHECK (maximum_uses > 0),
  uses integer NOT NULL DEFAULT 0 CHECK (uses >= 0 AND uses <= maximum_uses),
  maximum_bytes bigint NOT NULL CHECK (maximum_bytes > 0),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL
);

COMMENT ON COLUMN ingestion.requests.quarantine_key IS
  'Internal storage locator; never returned through the Platform Interface.';
COMMENT ON COLUMN artifacts.payload_objects.storage_key IS
  'Internal content-addressed storage locator; never returned through the Platform Interface.';
COMMENT ON COLUMN artifacts.download_grants.token_digest IS
  'SHA-256 digest; the plaintext Download Grant token is returned once and never persisted.';

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(channel_actions || ARRAY[
       'CreateIngestionSession', 'UploadIngestionPayload', 'FinalizeIngestion',
       'GetIngestionRequest', 'CreateDownloadGrant', 'DownloadArtifact'
     ]) AS action
   )
 WHERE channel_kind = 'web' AND revoked_at IS NULL
   AND channel_actions @> ARRAY['OpenOwnerSession', 'GetPlatformStatus', 'GetClientCapabilities']
   AND cardinality(channel_actions) = 3;

UPDATE security.authorization_grants grant_record
   SET granted_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(granted_actions || ARRAY[
       'CreateIngestionSession', 'UploadIngestionPayload', 'FinalizeIngestion',
       'GetIngestionRequest', 'CreateDownloadGrant', 'DownloadArtifact'
     ]) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.revoked_at IS NULL
   AND grant_record.revoked_at IS NULL
   AND grant_record.granted_actions @> ARRAY['OpenOwnerSession', 'GetPlatformStatus', 'GetClientCapabilities']
   AND cardinality(grant_record.granted_actions) = 3;

UPDATE security.authorization_policies policy
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(allowed_actions || ARRAY[
       'CreateIngestionSession', 'UploadIngestionPayload', 'FinalizeIngestion',
       'GetIngestionRequest', 'CreateDownloadGrant', 'DownloadArtifact'
     ]) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.revoked_at IS NULL
   AND policy.revoked_at IS NULL
   AND policy.allowed_actions @> ARRAY['OpenOwnerSession', 'GetPlatformStatus', 'GetClientCapabilities']
   AND cardinality(policy.allowed_actions) = 3;
