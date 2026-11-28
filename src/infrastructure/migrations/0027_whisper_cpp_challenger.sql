-- Register whisper-cpp Adapter
INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES (
  'whisper-cpp',
  'Whisper.cpp Adapter',
  'whisper-cpp-adapter-v1',
  'whisper.cpp==1.7.4;ggml-small-q5_0'
)
ON CONFLICT (id) DO NOTHING;

-- Register Provider
INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES ('01990000-0000-7000-8000-0000000000b0', 'whisper.cpp small Q5_0 Challenger', 'Enabled', 'Healthy')
ON CONFLICT (id) DO NOTHING;

-- Register Provider Revision
INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES (
  '01990000-0000-7000-8000-0000000000b1',
  '01990000-0000-7000-8000-0000000000b0',
  'local-whisper-cpp-small-q5_0-v1',
  'Active',
  '{
    "local": true,
    "selectionRole": "Challenger",
    "package": "whisper-cpp-runtime",
    "version": "whisper.cpp-1.7.4_commit-8a9ad7844d6e2a10cddf4b92de4089d7ac2b14a9",
    "defaultSettings": {
      "profile": "Balanced",
      "model": "small",
      "modelRevision": "hf-a154baf8f2b411c546da4fabd06f6231805a2158_sha256-23ad5215d37677f8eb8cbc41b4d0d4e451229f811be5206ff116dd9337eba748",
      "quantization": "Q5_0",
      "beamSize": 1,
      "vad": false,
      "vadConfig": null,
      "resourceClass": "standard.cpu"
    }
  }'::jsonb
)
ON CONFLICT (id) DO NOTHING;

-- Register Capability Binding
INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES (
  '01990000-0000-7000-8000-0000000000b2',
  '01990000-0000-7000-8000-0000000000b1',
  'Transcribe',
  'whisper-cpp',
  'whisper-cpp-adapter-v1',
  '{"mediaTypes":["audio/wav"],"resourceClass":"standard.cpu"}'::jsonb
)
ON CONFLICT (id) DO NOTHING;

-- Operational Availability
INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES
  ('01990000-0000-7000-8000-0000000000b1', true, true, now())
ON CONFLICT (provider_revision_id) DO UPDATE SET
  capacity_available = true,
  resources_available = true,
  observed_at = now();

-- Catalog Snapshot
INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
VALUES (
  '01990000-0000-7000-8000-0000000000b3',
  'catalog-2026-09-23-t49-whisper-cpp',
  '{
    "capability": {"id":"Transcribe","contractRevision":"transcribe-v1"},
    "providers": [
      {
        "id":"01990000-0000-7000-8000-0000000000a0",
        "revisionId":"01990000-0000-7000-8000-0000000000a1",
        "revision":"local-faster-whisper-v1",
        "selectionRole":"Provider"
      },
      {
        "id":"01990000-0000-7000-8000-0000000000b0",
        "revisionId":"01990000-0000-7000-8000-0000000000b1",
        "revision":"local-whisper-cpp-small-q5_0-v1",
        "selectionRole":"Challenger",
        "adapter":{"id":"whisper-cpp","revision":"whisper-cpp-adapter-v1"},
        "model":"small",
        "quantization":"Q5_0"
      }
    ]
  }'::jsonb,
  now()
)
ON CONFLICT (id) DO NOTHING;

-- Update Platform Default Catalog Snapshot reference
UPDATE providers.platform_defaults
   SET catalog_snapshot_id = '01990000-0000-7000-8000-0000000000b3'
 WHERE capability_id = 'Transcribe'
   AND provider_revision_id = '01990000-0000-7000-8000-0000000000a1';
