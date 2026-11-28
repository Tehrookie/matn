ALTER TABLE ingestion.requests DROP CONSTRAINT IF EXISTS requests_status_check;
ALTER TABLE ingestion.requests ADD CONSTRAINT requests_status_check
  CHECK (status IN ('AwaitingUpload', 'AwaitingFetch', 'Fetching', 'Uploaded', 'Accepted', 'Rejected', 'Quarantined'));

CREATE TABLE IF NOT EXISTS artifacts.artifact_bundles (
  bundle_artifact_id uuid NOT NULL REFERENCES artifacts.artifacts(id) ON DELETE CASCADE,
  member_artifact_id uuid NOT NULL REFERENCES artifacts.artifacts(id),
  position integer NOT NULL CHECK (position >= 1),
  kind text NOT NULL DEFAULT 'RecoveredPage',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (bundle_artifact_id, position)
);

CREATE TABLE IF NOT EXISTS ingestion.recovery_attempts (
  id uuid PRIMARY KEY,
  ingestion_request_id uuid NOT NULL REFERENCES ingestion.requests(id),
  tool text NOT NULL,
  tool_version text NOT NULL,
  budget jsonb NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('FullRecovery', 'PartialRecovery', 'RecoveryFailed', 'ValidationIncomplete')),
  redacted_evidence jsonb NOT NULL,
  recovered_artifact_id uuid REFERENCES artifacts.artifacts(id),
  recovered_bundle_id uuid REFERENCES artifacts.artifacts(id),
  partial_recovery_report_id uuid,
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS ingestion.partial_recovery_reports (
  id uuid PRIMARY KEY,
  recovery_attempt_id uuid NOT NULL UNIQUE REFERENCES ingestion.recovery_attempts(id)
    DEFERRABLE INITIALLY DEFERRED,
  ingestion_request_id uuid NOT NULL REFERENCES ingestion.requests(id),
  recovered_pages jsonb NOT NULL,
  missing_pages jsonb NOT NULL,
  total_pages integer,
  created_at timestamptz NOT NULL
);

ALTER TABLE ingestion.recovery_attempts
  ADD CONSTRAINT recovery_attempts_report_fk
  FOREIGN KEY (partial_recovery_report_id) REFERENCES ingestion.partial_recovery_reports(id)
  DEFERRABLE INITIALLY DEFERRED;

COMMENT ON TABLE ingestion.recovery_attempts IS
  'Durable record of limited local recovery attempts on quarantined payloads.';
COMMENT ON TABLE ingestion.partial_recovery_reports IS
  'Explicit record of recovered and missing pages from partial PDF recovery.';
COMMENT ON TABLE artifacts.artifact_bundles IS
  'Ordered members of an Artifact Bundle such as a Recovered Page Bundle.';

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(channel_actions || ARRAY[
       'AttemptPdfRecovery', 'GetRecoveryAttempt', 'GetPartialRecoveryReport'
     ]) AS action
   )
 WHERE channel_kind = 'web' AND revoked_at IS NULL;

UPDATE security.authorization_grants
   SET granted_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(granted_actions || ARRAY[
       'AttemptPdfRecovery', 'GetRecoveryAttempt', 'GetPartialRecoveryReport'
     ]) AS action
   )
 WHERE revoked_at IS NULL;

UPDATE security.authorization_policies
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action FROM unnest(allowed_actions || ARRAY[
       'AttemptPdfRecovery', 'GetRecoveryAttempt', 'GetPartialRecoveryReport'
     ]) AS action
   )
 WHERE revoked_at IS NULL;
