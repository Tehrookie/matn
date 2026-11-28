ALTER TABLE ingestion.requests
  ADD COLUMN source_url_sha256 char(64),
  DROP CONSTRAINT requests_status_check,
  DROP CONSTRAINT requests_expected_size_bytes_check,
  ALTER COLUMN expected_size_bytes DROP NOT NULL,
  ALTER COLUMN expected_sha256 DROP NOT NULL,
  ADD CONSTRAINT requests_status_check
    CHECK (status IN ('AwaitingUpload', 'AwaitingFetch', 'Fetching', 'Uploaded', 'Accepted', 'Rejected')),
  ADD CONSTRAINT requests_expected_size_bytes_check
    CHECK (expected_size_bytes IS NULL OR expected_size_bytes > 0),
  ADD CONSTRAINT fetch_request_expectations_check
    CHECK (source_url_sha256 IS NOT NULL OR (expected_size_bytes IS NOT NULL AND expected_sha256 IS NOT NULL)),
  ADD CONSTRAINT fetch_request_source_check
    CHECK (status NOT IN ('AwaitingFetch', 'Fetching') OR source_url_sha256 IS NOT NULL);

COMMENT ON COLUMN ingestion.requests.source_url_sha256 IS
  'Digest used for FetchIngestionSource idempotency; the potentially sensitive source URL is not persisted.';

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(channel_actions || ARRAY['FetchIngestionSource']) AS action
   )
 WHERE channel_kind = 'web' AND revoked_at IS NULL;

UPDATE security.authorization_grants grant_record
   SET granted_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(granted_actions || ARRAY['FetchIngestionSource']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.revoked_at IS NULL
   AND grant_record.revoked_at IS NULL;

UPDATE security.authorization_policies policy
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(allowed_actions || ARRAY['FetchIngestionSource']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web'
   AND identity.revoked_at IS NULL
   AND policy.revoked_at IS NULL;
