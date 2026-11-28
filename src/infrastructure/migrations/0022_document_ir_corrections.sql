ALTER TABLE execution.operation_runs ADD COLUMN IF NOT EXISTS corrections jsonb;

ALTER TABLE execution.operation_runs DROP CONSTRAINT operation_runs_safe_error_code_check;
ALTER TABLE execution.operation_runs ADD CONSTRAINT operation_runs_safe_error_code_check CHECK (
  safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'pdf_extraction_failed', 'ocr_failed',
    'ocr_output_validation_failed', 'document_correction_failed', 'input_artifact_unavailable',
    'lease_expired', 'job_deadline_exceeded'
  )
);

ALTER TABLE execution.job_attempts DROP CONSTRAINT job_attempts_safe_error_code_check;
ALTER TABLE execution.job_attempts ADD CONSTRAINT job_attempts_safe_error_code_check CHECK (
  safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'pdf_extraction_failed', 'ocr_failed',
    'ocr_output_validation_failed', 'document_correction_failed', 'input_artifact_unavailable',
    'lease_expired', 'job_deadline_exceeded'
  )
);

INSERT INTO providers.capabilities (id, display_name, contract_revision)
VALUES ('CorrectDocumentIr', 'Correct document IR', 'correct-document-ir-v1');

INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES (
  'document-correction',
  'Document IR Correction Adapter',
  'document-correction-adapter-v1',
  'internal-builtin-corrector'
);

INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES ('01990000-0000-7000-8000-000000000070', 'Local Document IR Corrector', 'Enabled', 'Healthy');

INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES (
  '01990000-0000-7000-8000-000000000071',
  '01990000-0000-7000-8000-000000000070',
  'local-document-correction-v1',
  'Active',
  '{"local":true,"builtin":true}'::jsonb
);

INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES (
  '01990000-0000-7000-8000-000000000072',
  '01990000-0000-7000-8000-000000000071',
  'CorrectDocumentIr',
  'document-correction',
  'document-correction-adapter-v1',
  '{"mediaTypes":["application/vnd.personal-platform.document-ir+json"],"resourceClass":"light.cpu"}'::jsonb
);

INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES ('01990000-0000-7000-8000-000000000071', true, true, now());

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
VALUES (
  '01990000-0000-7000-8000-000000000073',
  'catalog-2026-09-15-t18',
  '{
    "capability": {"id":"CorrectDocumentIr","contractRevision":"correct-document-ir-v1"},
    "adapter": {"id":"document-correction","revision":"document-correction-adapter-v1"},
    "provider": {
      "id":"01990000-0000-7000-8000-000000000070",
      "revisionId":"01990000-0000-7000-8000-000000000071",
      "revision":"local-document-correction-v1"
    }
  }'::jsonb,
  now()
);

INSERT INTO providers.platform_defaults
  (capability_id, provider_revision_id, catalog_snapshot_id, reason)
VALUES (
  'CorrectDocumentIr',
  '01990000-0000-7000-8000-000000000071',
  '01990000-0000-7000-8000-000000000073',
  'Platform Default'
);
