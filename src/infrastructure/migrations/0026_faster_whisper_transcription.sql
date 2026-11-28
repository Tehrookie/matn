ALTER TABLE execution.operation_runs DROP CONSTRAINT IF EXISTS operation_runs_safe_error_code_check;
ALTER TABLE execution.operation_runs ADD CONSTRAINT operation_runs_safe_error_code_check CHECK (
  safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'pdf_extraction_failed', 'ocr_failed',
    'ocr_output_validation_failed', 'document_correction_failed', 'input_artifact_unavailable',
    'lease_expired', 'job_deadline_exceeded', 'markdown_derivation_failed',
    'media_fetch_failed', 'media_normalization_failed', 'media_unavailable',
    'media_auth_required', 'media_validation_failed', 'fetch_address_blocked',
    'fetch_dns_failed', 'fetch_timed_out', 'fetch_payload_too_large', 'media_corrupt',
    'transcription_failed'
  )
);

ALTER TABLE execution.job_attempts DROP CONSTRAINT IF EXISTS job_attempts_safe_error_code_check;
ALTER TABLE execution.job_attempts ADD CONSTRAINT job_attempts_safe_error_code_check CHECK (
  safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'pdf_extraction_failed', 'ocr_failed',
    'ocr_output_validation_failed', 'document_correction_failed', 'input_artifact_unavailable',
    'lease_expired', 'job_deadline_exceeded', 'markdown_derivation_failed',
    'media_fetch_failed', 'media_normalization_failed', 'media_unavailable',
    'media_auth_required', 'media_validation_failed', 'fetch_address_blocked',
    'fetch_dns_failed', 'fetch_timed_out', 'fetch_payload_too_large', 'media_corrupt',
    'transcription_failed'
  )
);

ALTER TABLE artifacts.payload_objects DROP CONSTRAINT IF EXISTS payload_objects_size_bytes_check;
ALTER TABLE artifacts.payload_objects ADD CONSTRAINT payload_objects_size_bytes_check CHECK (size_bytes >= 0);

ALTER TABLE artifacts.content_descriptors DROP CONSTRAINT IF EXISTS content_descriptors_size_bytes_check;
ALTER TABLE artifacts.content_descriptors ADD CONSTRAINT content_descriptors_size_bytes_check CHECK (size_bytes >= 0);

-- Register Capability
INSERT INTO providers.capabilities (id, display_name, contract_revision)
VALUES ('Transcribe', 'Transcribe audio', 'transcribe-v1')
ON CONFLICT (id) DO NOTHING;

-- Register Adapter
INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES (
  'faster-whisper',
  'Faster Whisper Adapter',
  'faster-whisper-adapter-v1',
  'faster-whisper==1.2.1'
)
ON CONFLICT (id) DO NOTHING;

-- Register Provider
INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES ('01990000-0000-7000-8000-0000000000a0', 'Local faster-whisper', 'Enabled', 'Healthy')
ON CONFLICT (id) DO NOTHING;

-- Register Provider Revision
INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES (
  '01990000-0000-7000-8000-0000000000a1',
  '01990000-0000-7000-8000-0000000000a0',
  'local-faster-whisper-v1',
  'Active',
  '{"local":true,"package":"faster-whisper-runtime","version":"faster-whisper-1.2.1_ctranslate2-4.8.2_onnxruntime-1.30.0","defaultSettings":{"profile":"Balanced","model":"small","modelRevision":"536b0662742c02347bc0e980a01041f333bce120","computeType":"int8","beamSize":3,"vad":true,"vadConfig":"silero-vad-v6","resourceClass":"standard.cpu"}}'::jsonb
)
ON CONFLICT (id) DO NOTHING;

-- Register Capability Binding
INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES (
  '01990000-0000-7000-8000-0000000000a2',
  '01990000-0000-7000-8000-0000000000a1',
  'Transcribe',
  'faster-whisper',
  'faster-whisper-adapter-v1',
  '{"mediaTypes":["audio/wav"],"resourceClass":"standard.cpu"}'::jsonb
)
ON CONFLICT (id) DO NOTHING;

-- Operational Availability
INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES
  ('01990000-0000-7000-8000-0000000000a1', true, true, now())
ON CONFLICT (provider_revision_id) DO UPDATE SET
  capacity_available = true,
  resources_available = true,
  observed_at = now();

-- Catalog Snapshot
INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
VALUES (
  '01990000-0000-7000-8000-0000000000a3',
  'catalog-2026-09-22-t22-transcribe',
  '{"capability":{"id":"Transcribe","contractRevision":"transcribe-v1"},"adapter":{"id":"faster-whisper","revision":"faster-whisper-adapter-v1"},"provider":{"id":"01990000-0000-7000-8000-0000000000a0","revisionId":"01990000-0000-7000-8000-0000000000a1","revision":"local-faster-whisper-v1"}}'::jsonb,
  now()
)
ON CONFLICT (id) DO NOTHING;

-- Platform Default
INSERT INTO providers.platform_defaults
  (capability_id, provider_revision_id, catalog_snapshot_id, reason)
VALUES (
  'Transcribe',
  '01990000-0000-7000-8000-0000000000a1',
  '01990000-0000-7000-8000-0000000000a3',
  'Platform Default (Balanced)'
)
ON CONFLICT (capability_id) DO UPDATE SET
  provider_revision_id = EXCLUDED.provider_revision_id,
  catalog_snapshot_id = EXCLUDED.catalog_snapshot_id,
  reason = EXCLUDED.reason;

-- Profiles: Fast, Balanced, Quality
INSERT INTO providers.profiles (id, capability_id, display_name)
VALUES
  ('01990000-0000-7000-8000-0000000000a4', 'Transcribe', 'Fast'),
  ('01990000-0000-7000-8000-0000000000a6', 'Transcribe', 'Balanced'),
  ('01990000-0000-7000-8000-0000000000a8', 'Transcribe', 'Quality')
ON CONFLICT (id) DO NOTHING;

-- Profile Revisions
INSERT INTO providers.profile_revisions
  (id, profile_id, revision, state, default_provider_revision_id, settings, catalog_snapshot_id, created_at)
VALUES
  (
    '01990000-0000-7000-8000-0000000000a5',
    '01990000-0000-7000-8000-0000000000a4',
    'transcribe-fast-v1',
    'Active',
    '01990000-0000-7000-8000-0000000000a1',
    '{"profile":"Fast","model":"base","modelRevision":"ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66","computeType":"int8","beamSize":1,"vad":false,"vadConfig":null,"resourceClass":"standard.cpu"}'::jsonb,
    '01990000-0000-7000-8000-0000000000a3',
    now()
  ),
  (
    '01990000-0000-7000-8000-0000000000a7',
    '01990000-0000-7000-8000-0000000000a6',
    'transcribe-balanced-v1',
    'Active',
    '01990000-0000-7000-8000-0000000000a1',
    '{"profile":"Balanced","model":"small","modelRevision":"536b0662742c02347bc0e980a01041f333bce120","computeType":"int8","beamSize":3,"vad":true,"vadConfig":"silero-vad-v6","resourceClass":"standard.cpu"}'::jsonb,
    '01990000-0000-7000-8000-0000000000a3',
    now()
  ),
  (
    '01990000-0000-7000-8000-0000000000a9',
    '01990000-0000-7000-8000-0000000000a8',
    'transcribe-quality-v1',
    'Active',
    '01990000-0000-7000-8000-0000000000a1',
    '{"profile":"Quality","model":"medium","modelRevision":"08e178d48790749d25932bbc082711ddcfdfbc4f","computeType":"int8","beamSize":5,"vad":true,"vadConfig":"silero-vad-v6","resourceClass":"heavy.cpu"}'::jsonb,
    '01990000-0000-7000-8000-0000000000a3',
    now()
  )
ON CONFLICT (id) DO NOTHING;
