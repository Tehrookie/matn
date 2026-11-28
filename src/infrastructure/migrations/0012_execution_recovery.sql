ALTER TABLE execution.operation_runs
  ADD COLUMN status_reason jsonb,
  ADD COLUMN last_progress jsonb;

ALTER TABLE execution.operation_runs
  DROP CONSTRAINT operation_runs_safe_error_code_check;
ALTER TABLE execution.operation_runs
  ADD CONSTRAINT operation_runs_safe_error_code_check CHECK (safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'input_artifact_unavailable', 'lease_expired',
    'job_deadline_exceeded'
  ));

ALTER TABLE execution.operation_runs
  ADD CONSTRAINT operation_runs_status_reason_object
    CHECK (status_reason IS NULL OR jsonb_typeof(status_reason) = 'object'),
  ADD CONSTRAINT operation_runs_last_progress_object
    CHECK (last_progress IS NULL OR jsonb_typeof(last_progress) = 'object');

ALTER TABLE execution.jobs
  ADD COLUMN retry_available_at timestamptz,
  ADD COLUMN cancellation_requested_at timestamptz,
  ADD COLUMN deadline_at timestamptz,
  ADD COLUMN max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
  ADD COLUMN replay_safety text NOT NULL DEFAULT 'ReplaySafe'
    CHECK (replay_safety IN ('ReplaySafe', 'ReconcileFirst', 'Unsafe'));

UPDATE execution.jobs
   SET deadline_at = created_at + interval '24 hours'
 WHERE deadline_at IS NULL;

ALTER TABLE execution.jobs ALTER COLUMN deadline_at SET NOT NULL;

ALTER TABLE execution.job_attempts
  DROP CONSTRAINT job_attempts_status_check;
ALTER TABLE execution.job_attempts
  ADD CONSTRAINT job_attempts_status_check
    CHECK (status IN ('Running', 'Succeeded', 'Failed', 'Cancelled', 'Abandoned'));

ALTER TABLE execution.job_attempts
  DROP CONSTRAINT job_attempts_safe_error_code_check;
ALTER TABLE execution.job_attempts
  ADD CONSTRAINT job_attempts_safe_error_code_check CHECK (safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'input_artifact_unavailable', 'lease_expired',
    'job_deadline_exceeded'
  ));

ALTER TABLE execution.client_events
  DROP CONSTRAINT client_events_event_type_check;
ALTER TABLE execution.client_events
  ADD CONSTRAINT client_events_event_type_check CHECK (event_type IN (
    'OperationQueued', 'OperationStarted', 'OperationPhaseChanged',
    'OperationProgressed', 'OperationRetryScheduled', 'OperationCancellationRequested', 'OperationReconciled',
    'OperationSucceeded', 'OperationFailed', 'OperationCancelled'
  ));

CREATE TABLE execution.control_requests (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES execution.jobs(id),
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  request_type text NOT NULL CHECK (request_type = 'Cancellation'),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  status text NOT NULL CHECK (status IN ('Pending', 'Applied', 'Superseded')),
  requested_at timestamptz NOT NULL,
  applied_at timestamptz
);

CREATE UNIQUE INDEX one_pending_execution_control_request
  ON execution.control_requests (job_id, request_type)
  WHERE status = 'Pending';

UPDATE security.client_identities
   SET channel_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(channel_actions || ARRAY['RequestOperationCancellation']) AS action
   )
 WHERE channel_kind = 'web' AND revoked_at IS NULL;

UPDATE security.authorization_grants grant_record
   SET granted_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(granted_actions || ARRAY['RequestOperationCancellation']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = grant_record.client_identity_id
   AND identity.channel_kind = 'web' AND grant_record.revoked_at IS NULL;

UPDATE security.authorization_policies policy
   SET allowed_actions = ARRAY(
     SELECT DISTINCT action
       FROM unnest(allowed_actions || ARRAY['RequestOperationCancellation']) AS action
   )
  FROM security.client_identities identity
 WHERE identity.id = policy.client_identity_id
   AND identity.channel_kind = 'web' AND policy.revoked_at IS NULL;
