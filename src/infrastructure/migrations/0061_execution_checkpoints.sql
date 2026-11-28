ALTER TABLE execution.jobs DROP CONSTRAINT jobs_status_check;
ALTER TABLE execution.jobs ADD CONSTRAINT jobs_status_check
  CHECK (status IN ('Queued','Leased','Running','Held','Succeeded','Failed','Cancelled'));
ALTER TABLE execution.job_attempts DROP CONSTRAINT job_attempts_status_check;
ALTER TABLE execution.job_attempts ADD CONSTRAINT job_attempts_status_check
  CHECK (status IN ('Running','Held','Succeeded','Failed','Cancelled','Abandoned'));
ALTER TABLE execution.control_requests DROP CONSTRAINT control_requests_request_type_check;
ALTER TABLE execution.control_requests ADD CONSTRAINT control_requests_request_type_check
  CHECK (request_type IN ('Cancellation','Hold','Resume'));
ALTER TABLE execution.control_requests ADD COLUMN expected_version bigint;
ALTER TABLE execution.jobs
  ADD COLUMN lease_issued_at timestamptz,
  ADD COLUMN checkpoint_protocol jsonb,
  ADD COLUMN resume_checkpoint_id uuid,
  ADD COLUMN lease_start_timeout_ms integer NOT NULL DEFAULT 120000 CHECK (lease_start_timeout_ms > 0 AND lease_start_timeout_ms <= 86400000),
  ADD COLUMN lease_ttl_ms integer NOT NULL DEFAULT 120000 CHECK (lease_ttl_ms > 0 AND lease_ttl_ms <= 86400000),
  ADD COLUMN cancellation_grace_ms integer NOT NULL DEFAULT 5000 CHECK (cancellation_grace_ms = 5000),
  ADD COLUMN elapsed_retry_budget_ms integer NOT NULL DEFAULT 86400000 CHECK (elapsed_retry_budget_ms > 0 AND elapsed_retry_budget_ms <= 86400000);
-- Existing deadlines are preserved; new Jobs still have their original 24-hour bound.
ALTER TABLE execution.job_attempts
  ADD COLUMN execution_deadline_at timestamptz,
  ADD COLUMN resumed_from_checkpoint_id uuid;
CREATE TABLE execution.checkpoints (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES execution.jobs(id),
  attempt_id uuid NOT NULL REFERENCES execution.job_attempts(id),
  lease_generation integer NOT NULL,
  schema_id text NOT NULL,
  schema_version integer NOT NULL CHECK (schema_version > 0),
  storage_key text NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  size_bytes integer NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 16777216),
  compatibility jsonb NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL,
  UNIQUE(job_id, lease_generation)
);
ALTER TABLE execution.jobs ADD FOREIGN KEY (resume_checkpoint_id) REFERENCES execution.checkpoints(id);
ALTER TABLE execution.job_attempts ADD FOREIGN KEY (resumed_from_checkpoint_id) REFERENCES execution.checkpoints(id);
ALTER TABLE execution.client_events DROP CONSTRAINT client_events_event_type_check;
ALTER TABLE execution.client_events ADD CONSTRAINT client_events_event_type_check CHECK (event_type IN (
  'OperationAwaitingApproval','DisclosureApproved','OperationQueued','OperationAdmissionDeferred',
  'OperationStarted','OperationPhaseChanged','OperationProgressed','OperationRetryScheduled',
  'OperationCancellationRequested','OperationReconciled','OperationSucceeded','OperationFailed','OperationCancelled',
  'OperationControlChanged'
));
-- Only exact factory web authority is extended; custom/reduced/expiring grants remain unchanged.
WITH defaults(actions) AS (VALUES(ARRAY['OpenOwnerSession','GetPlatformStatus','GetClientCapabilities','GetSelectionRecommendation','GetOwnerActionRequest','CreateIngestionSession','FetchIngestionSource','UploadIngestionPayload','FinalizeIngestion','GetIngestionRequest','CreateDownloadGrant','DownloadArtifact','GetArtifact','RequestArtifactDeletion','RestoreArtifact','RepairArtifact','StartOperationRun','GetOperationRun','SubscribeOperationRunEvents','RequestOperationCancellation','ApproveDisclosurePlan','CreateEasyModeGrant','ListEasyModeGrants','RevokeEasyModeGrant','GetProviderCatalog','SetOwnerDefault','AttemptPdfRecovery','GetRecoveryAttempt','GetPartialRecoveryReport','PublishWorkflowDefinition','GetWorkflowDefinition','StartWorkflowRun','GetWorkflowRun','CancelWorkflowRun','HoldWorkflowRun','ResumeWorkflowRun','RerunWorkflowStep','RestoreWorkflowStepResult','ApplyResultSelection','CreateCollection','GetCollection','AddDocumentToCollection','RemoveDocumentFromCollection','RebuildCollectionIndex','ReconcileCollectionIndex','SearchCollection','CreateExperiment','GetExperiment','StartExperiment','CancelExperiment','CreateResultSelection','GetResultSelections','CreatePromotionProposal','GetPromotionProposal','ApplyOwnerPromotion','RegisterCorpusCase','GetCorpusRevision','CreateCorpusReport','GetCorpusReport','PublishCorpusReport','RecordCaseAdjudication','CreateBackup','GetBackup','ListBackups','RestoreBackup','GetRestore','ListRestores']::text[])), eligible AS (
 SELECT i.id,g.id AS grant_id,p.id AS policy_id FROM security.client_identities i
 JOIN security.authorization_grants g ON g.client_identity_id=i.id
 JOIN security.authorization_policies p ON p.client_identity_id=i.id CROSS JOIN defaults d
 WHERE i.channel_kind='web' AND i.revoked_at IS NULL AND g.revoked_at IS NULL AND g.expires_at IS NULL AND p.revoked_at IS NULL
 AND i.channel_actions @> d.actions AND i.channel_actions <@ d.actions
 AND g.granted_actions @> d.actions AND g.granted_actions <@ d.actions
 AND p.allowed_actions @> d.actions AND p.allowed_actions <@ d.actions
), identities AS (
 UPDATE security.client_identities SET channel_actions=channel_actions || ARRAY['HoldOperation','ResumeOperation']
 WHERE id IN (SELECT id FROM eligible) RETURNING id
), grants AS (
 UPDATE security.authorization_grants SET granted_actions=granted_actions || ARRAY['HoldOperation','ResumeOperation']
 WHERE id IN (SELECT grant_id FROM eligible) RETURNING id
)
UPDATE security.authorization_policies SET allowed_actions=allowed_actions || ARRAY['HoldOperation','ResumeOperation']
 WHERE id IN (SELECT policy_id FROM eligible);
ALTER TABLE execution.operation_runs DROP CONSTRAINT operation_runs_status_reason_object;
ALTER TABLE execution.operation_runs ADD CONSTRAINT operation_runs_status_reason_object CHECK
 (status_reason IS NULL OR (jsonb_typeof(status_reason)='object' AND status_reason->>'kind' IN
  ('Retry','Cancellation','Reconciliation','Admission','Control')));

ALTER TABLE execution.operation_runs
  DROP CONSTRAINT IF EXISTS operation_runs_safe_error_code_check;
ALTER TABLE execution.operation_runs
  ADD CONSTRAINT operation_runs_safe_error_code_check CHECK (
    safe_error_code IS NULL OR safe_error_code IN (
      'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
      'pdf_inspection_failed', 'encrypted_input_detected', 'pdf_extraction_failed', 'ocr_failed',
      'ocr_output_validation_failed', 'document_correction_failed', 'input_artifact_unavailable',
      'lease_expired', 'job_deadline_exceeded', 'markdown_derivation_failed',
      'media_fetch_failed', 'media_normalization_failed', 'media_unavailable',
      'media_auth_required', 'media_validation_failed', 'fetch_address_blocked',
      'fetch_dns_failed', 'fetch_timed_out', 'fetch_payload_too_large', 'media_corrupt',
      'transcription_failed', 'attempt_execution_timed_out', 'elapsed_retry_budget_exhausted'
    )
  );

ALTER TABLE execution.job_attempts
  DROP CONSTRAINT IF EXISTS job_attempts_safe_error_code_check;
ALTER TABLE execution.job_attempts
  ADD CONSTRAINT job_attempts_safe_error_code_check CHECK (
    safe_error_code IS NULL OR safe_error_code IN (
      'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
      'pdf_inspection_failed', 'encrypted_input_detected', 'pdf_extraction_failed', 'ocr_failed',
      'ocr_output_validation_failed', 'document_correction_failed', 'input_artifact_unavailable',
      'lease_expired', 'job_deadline_exceeded', 'markdown_derivation_failed',
      'media_fetch_failed', 'media_normalization_failed', 'media_unavailable',
      'media_auth_required', 'media_validation_failed', 'fetch_address_blocked',
      'fetch_dns_failed', 'fetch_timed_out', 'fetch_payload_too_large', 'media_corrupt',
      'transcription_failed', 'attempt_execution_timed_out', 'elapsed_retry_budget_exhausted'
    )
  );
