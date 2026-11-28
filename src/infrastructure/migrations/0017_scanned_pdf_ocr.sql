INSERT INTO providers.capabilities (id, display_name, contract_revision)
VALUES ('OcrScannedPdf', 'OCR scanned PDF', 'ocr-scanned-pdf-v1');

INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES (
  'tesseract-ocrmypdf',
  'Tesseract OCRmyPDF Adapter',
  'tesseract-ocrmypdf-adapter-v1',
  'OCRmyPDF==16.4.3;Tesseract==5.5.0;languages=ara+eng;jobs=1'
);

INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES ('01990000-0000-7000-8000-000000000030', 'Local Tesseract OCR', 'Enabled', 'Healthy');

INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES (
  '01990000-0000-7000-8000-000000000031',
  '01990000-0000-7000-8000-000000000030',
  'local-tesseract-5.5.0-ocrmypdf-16.4.3-v1',
  'Active',
  '{
    "local": true,
    "package": "ocr-runtime",
    "version": "ocrmypdf-16.4.3_tesseract-5.5.0_ara+eng",
    "defaultSettings": {
      "profile": "Balanced",
      "languages": ["ara", "eng"],
      "jobs": 1,
      "rotatePages": true,
      "deskew": true,
      "oversampleDpi": 0,
      "optimize": 0
    }
  }'::jsonb
);

INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES (
  '01990000-0000-7000-8000-000000000032',
  '01990000-0000-7000-8000-000000000031',
  'OcrScannedPdf',
  'tesseract-ocrmypdf',
  'tesseract-ocrmypdf-adapter-v1',
  '{"mediaTypes":["application/pdf"],"resourceClass":"standard.cpu"}'::jsonb
);

INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES ('01990000-0000-7000-8000-000000000031', true, true, now());

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
VALUES (
  '01990000-0000-7000-8000-000000000033',
  'catalog-2026-09-10-t13',
  '{
    "capability": {"id":"OcrScannedPdf","contractRevision":"ocr-scanned-pdf-v1"},
    "adapter": {"id":"tesseract-ocrmypdf","revision":"tesseract-ocrmypdf-adapter-v1"},
    "provider": {
      "id":"01990000-0000-7000-8000-000000000030",
      "revisionId":"01990000-0000-7000-8000-000000000031",
      "revision":"local-tesseract-5.5.0-ocrmypdf-16.4.3-v1"
    },
    "profiles": [
      {"id":"01990000-0000-7000-8000-000000000034","revisionId":"01990000-0000-7000-8000-000000000035","revision":"ocr-scanned-pdf-fast-v1"},
      {"id":"01990000-0000-7000-8000-000000000036","revisionId":"01990000-0000-7000-8000-000000000037","revision":"ocr-scanned-pdf-balanced-v1"},
      {"id":"01990000-0000-7000-8000-000000000038","revisionId":"01990000-0000-7000-8000-000000000039","revision":"ocr-scanned-pdf-quality-v1"}
    ]
  }'::jsonb,
  now()
);

INSERT INTO providers.platform_defaults
  (capability_id, provider_revision_id, catalog_snapshot_id, reason)
VALUES (
  'OcrScannedPdf',
  '01990000-0000-7000-8000-000000000031',
  '01990000-0000-7000-8000-000000000033',
  'Platform Default'
);

INSERT INTO providers.profiles (id, capability_id, display_name)
VALUES
  ('01990000-0000-7000-8000-000000000034', 'OcrScannedPdf', 'Fast'),
  ('01990000-0000-7000-8000-000000000036', 'OcrScannedPdf', 'Balanced'),
  ('01990000-0000-7000-8000-000000000038', 'OcrScannedPdf', 'Quality');

INSERT INTO providers.profile_revisions
  (id, profile_id, revision, state, default_provider_revision_id, settings,
   catalog_snapshot_id, created_at)
VALUES
  (
    '01990000-0000-7000-8000-000000000035',
    '01990000-0000-7000-8000-000000000034',
    'ocr-scanned-pdf-fast-v1', 'Active',
    '01990000-0000-7000-8000-000000000031',
    '{"profile":"Fast","languages":["ara","eng"],"jobs":1,"rotatePages":false,"deskew":false,"oversampleDpi":0,"optimize":0}'::jsonb,
    '01990000-0000-7000-8000-000000000033', now()
  ),
  (
    '01990000-0000-7000-8000-000000000037',
    '01990000-0000-7000-8000-000000000036',
    'ocr-scanned-pdf-balanced-v1', 'Active',
    '01990000-0000-7000-8000-000000000031',
    '{"profile":"Balanced","languages":["ara","eng"],"jobs":1,"rotatePages":true,"deskew":true,"oversampleDpi":0,"optimize":0}'::jsonb,
    '01990000-0000-7000-8000-000000000033', now()
  ),
  (
    '01990000-0000-7000-8000-000000000039',
    '01990000-0000-7000-8000-000000000038',
    'ocr-scanned-pdf-quality-v1', 'Active',
    '01990000-0000-7000-8000-000000000031',
    '{"profile":"Quality","languages":["ara","eng"],"jobs":1,"rotatePages":true,"deskew":true,"oversampleDpi":300,"optimize":1}'::jsonb,
    '01990000-0000-7000-8000-000000000033', now()
  );

ALTER TABLE execution.operation_runs DROP CONSTRAINT operation_runs_safe_error_code_check;
ALTER TABLE execution.operation_runs ADD CONSTRAINT operation_runs_safe_error_code_check CHECK (
  safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'pdf_extraction_failed', 'ocr_failed',
    'ocr_output_validation_failed', 'input_artifact_unavailable',
    'lease_expired', 'job_deadline_exceeded'
  )
);

ALTER TABLE execution.job_attempts DROP CONSTRAINT job_attempts_safe_error_code_check;
ALTER TABLE execution.job_attempts ADD CONSTRAINT job_attempts_safe_error_code_check CHECK (
  safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'pdf_extraction_failed', 'ocr_failed',
    'ocr_output_validation_failed', 'input_artifact_unavailable',
    'lease_expired', 'job_deadline_exceeded'
  )
);
