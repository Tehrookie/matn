INSERT INTO providers.capabilities (id, display_name, contract_revision)
VALUES ('ExtractDigitalPdf', 'Extract digital PDF', 'extract-digital-pdf-v1');

INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES (
  'digital-pdf',
  'Digital PDF Adapter',
  'digital-pdf-adapter-v1',
  'pypdf==5.9.0;pdfplumber==0.11.7;pypdfium2==4.30.0'
);

INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES ('01990000-0000-7000-8000-000000000020', 'Local digital PDF', 'Enabled', 'Healthy');

INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES (
  '01990000-0000-7000-8000-000000000021',
  '01990000-0000-7000-8000-000000000020',
  'local-digital-pdf-v1',
  'Active',
  '{"local":true,"package":"digital-pdf-runtime","version":"pypdf-5.9.0_pdfplumber-0.11.7_pypdfium2-4.30.0"}'::jsonb
);

INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES (
  '01990000-0000-7000-8000-000000000022',
  '01990000-0000-7000-8000-000000000021',
  'ExtractDigitalPdf',
  'digital-pdf',
  'digital-pdf-adapter-v1',
  '{"mediaTypes":["application/pdf"],"resourceClass":"light.cpu"}'::jsonb
);

INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES ('01990000-0000-7000-8000-000000000021', true, true, now());

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
VALUES (
  '01990000-0000-7000-8000-000000000023',
  'catalog-2026-09-10-t12',
  '{"capability":{"id":"ExtractDigitalPdf","contractRevision":"extract-digital-pdf-v1"},"adapter":{"id":"digital-pdf","revision":"digital-pdf-adapter-v1"},"provider":{"id":"01990000-0000-7000-8000-000000000020","revisionId":"01990000-0000-7000-8000-000000000021","revision":"local-digital-pdf-v1"}}'::jsonb,
  now()
);

INSERT INTO providers.platform_defaults
  (capability_id, provider_revision_id, catalog_snapshot_id, reason)
VALUES (
  'ExtractDigitalPdf',
  '01990000-0000-7000-8000-000000000021',
  '01990000-0000-7000-8000-000000000023',
  'Platform Default'
);

ALTER TABLE execution.operation_runs DROP CONSTRAINT operation_runs_safe_error_code_check;
ALTER TABLE execution.operation_runs ADD CONSTRAINT operation_runs_safe_error_code_check CHECK (
  safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'pdf_extraction_failed', 'input_artifact_unavailable',
    'lease_expired', 'job_deadline_exceeded'
  )
);

ALTER TABLE execution.job_attempts DROP CONSTRAINT job_attempts_safe_error_code_check;
ALTER TABLE execution.job_attempts ADD CONSTRAINT job_attempts_safe_error_code_check CHECK (
  safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'pdf_extraction_failed', 'input_artifact_unavailable',
    'lease_expired', 'job_deadline_exceeded'
  )
);
