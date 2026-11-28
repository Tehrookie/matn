ALTER TABLE execution.operation_runs DROP CONSTRAINT IF EXISTS operation_runs_safe_error_code_check;
ALTER TABLE execution.operation_runs ADD CONSTRAINT operation_runs_safe_error_code_check CHECK (
  safe_error_code IS NULL OR safe_error_code IN (
    'candidate_validation_failed', 'sandbox_unavailable', 'processor_timed_out',
    'pdf_inspection_failed', 'pdf_extraction_failed', 'ocr_failed',
    'ocr_output_validation_failed', 'document_correction_failed', 'input_artifact_unavailable',
    'lease_expired', 'job_deadline_exceeded', 'markdown_derivation_failed',
    'media_fetch_failed', 'media_normalization_failed', 'media_unavailable',
    'media_auth_required', 'media_validation_failed', 'fetch_address_blocked',
    'fetch_dns_failed', 'fetch_timed_out', 'fetch_payload_too_large', 'media_corrupt'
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
    'fetch_dns_failed', 'fetch_timed_out', 'fetch_payload_too_large', 'media_corrupt'
  )
);

ALTER TABLE execution.job_attempts DROP CONSTRAINT IF EXISTS job_attempts_sandbox_network_check;
ALTER TABLE execution.job_attempts ADD CONSTRAINT job_attempts_sandbox_network_check CHECK (
  sandbox_network IN ('Denied', 'Brokered')
);

-- Register Capabilities
INSERT INTO providers.capabilities (id, display_name, contract_revision)
VALUES
  ('MediaFetch', 'Fetch media', 'media-fetch-v1'),
  ('MediaNormalize', 'Normalize media', 'media-normalize-v1')
ON CONFLICT (id) DO NOTHING;

-- Register Adapters
INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES
  (
    'media-fetch',
    'Media Fetch Adapter (yt-dlp)',
    'media-fetch-adapter-v1',
    'yt-dlp==2025.04.30-1'
  ),
  (
    'media-normalize',
    'Media Normalize Adapter (FFmpeg)',
    'media-normalize-adapter-v1',
    'ffmpeg==7:7.1.5-0+deb13u1'
  )
ON CONFLICT (id) DO NOTHING;

-- Register Providers
INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES
  ('01990000-0000-7000-8000-000000000090', 'Local Media Fetch', 'Enabled', 'Healthy'),
  ('01990000-0000-7000-8000-000000000094', 'Local Media Normalize', 'Enabled', 'Healthy')
ON CONFLICT (id) DO NOTHING;

-- Register Provider Revisions
INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES
  (
    '01990000-0000-7000-8000-000000000091',
    '01990000-0000-7000-8000-000000000090',
    'local-media-fetch-v1',
    'Active',
    '{"local":true,"package":"media-fetch-runtime","version":"yt-dlp-2025.04.30"}'::jsonb
  ),
  (
    '01990000-0000-7000-8000-000000000095',
    '01990000-0000-7000-8000-000000000094',
    'local-media-normalize-v1',
    'Active',
    '{"local":true,"package":"media-normalize-runtime","version":"ffmpeg-7.1.5"}'::jsonb
  )
ON CONFLICT (id) DO NOTHING;

-- Register Capability Bindings
INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES
  (
    '01990000-0000-7000-8000-000000000092',
    '01990000-0000-7000-8000-000000000091',
    'MediaFetch',
    'media-fetch',
    'media-fetch-adapter-v1',
    '{"mediaTypes":["application/vnd.personal-platform.media-source-url+json","application/json","video/mp4","audio/mpeg","audio/wav","audio/webm","video/webm","audio/ogg","application/octet-stream"],"resourceClass":"io"}'::jsonb
  ),
  (
    '01990000-0000-7000-8000-000000000096',
    '01990000-0000-7000-8000-000000000095',
    'MediaNormalize',
    'media-normalize',
    'media-normalize-adapter-v1',
    '{"mediaTypes":["application/vnd.personal-platform.media","video/mp4","audio/mpeg","audio/wav","audio/webm","video/webm","audio/ogg","application/octet-stream"],"resourceClass":"standard.cpu"}'::jsonb
  )
ON CONFLICT (id) DO NOTHING;

-- Operational Availability
INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES
  ('01990000-0000-7000-8000-000000000091', true, true, now()),
  ('01990000-0000-7000-8000-000000000095', true, true, now())
ON CONFLICT (provider_revision_id) DO UPDATE SET
  capacity_available = true,
  resources_available = true,
  observed_at = now();

-- Catalog Snapshots
INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
VALUES
  (
    '01990000-0000-7000-8000-000000000093',
    'catalog-2026-09-17-t21-fetch',
    '{"capability":{"id":"MediaFetch","contractRevision":"media-fetch-v1"},"adapter":{"id":"media-fetch","revision":"media-fetch-adapter-v1"},"provider":{"id":"01990000-0000-7000-8000-000000000090","revisionId":"01990000-0000-7000-8000-000000000091","revision":"local-media-fetch-v1"}}'::jsonb,
    now()
  ),
  (
    '01990000-0000-7000-8000-000000000097',
    'catalog-2026-09-17-t21-normalize',
    '{"capability":{"id":"MediaNormalize","contractRevision":"media-normalize-v1"},"adapter":{"id":"media-normalize","revision":"media-normalize-adapter-v1"},"provider":{"id":"01990000-0000-7000-8000-000000000094","revisionId":"01990000-0000-7000-8000-000000000095","revision":"local-media-normalize-v1"}}'::jsonb,
    now()
  )
ON CONFLICT (id) DO NOTHING;

-- Platform Defaults
INSERT INTO providers.platform_defaults
  (capability_id, provider_revision_id, catalog_snapshot_id, reason)
VALUES
  (
    'MediaFetch',
    '01990000-0000-7000-8000-000000000091',
    '01990000-0000-7000-8000-000000000093',
    'Platform Default'
  ),
  (
    'MediaNormalize',
    '01990000-0000-7000-8000-000000000095',
    '01990000-0000-7000-8000-000000000097',
    'Platform Default'
  )
ON CONFLICT (capability_id) DO UPDATE SET
  provider_revision_id = EXCLUDED.provider_revision_id,
  catalog_snapshot_id = EXCLUDED.catalog_snapshot_id,
  reason = EXCLUDED.reason;
