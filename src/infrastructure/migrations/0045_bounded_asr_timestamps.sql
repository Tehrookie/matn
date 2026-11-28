-- Preserve the v1 executable, bindings, defaults, profiles and historical fingerprints.
-- The correction is measured only with explicit selection of the new revision.
INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES ('faster-whisper-bounded', 'Faster Whisper with bounded token timestamps',
        'faster-whisper-bounded-adapter-v2',
        'faster-whisper==1.2.1;ctranslate2==4.8.2;onnxruntime==1.30.0;timing=bounded-token-timestamps-v1');

INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
SELECT '019a0000-0000-7000-8000-000000000093', provider_id,
       'local-faster-whisper-bounded-v2', 'Active', configuration
  FROM providers.provider_revisions
 WHERE id = '01990000-0000-7000-8000-0000000000a1';

INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
SELECT '019a0000-0000-7000-8000-000000000094', '019a0000-0000-7000-8000-000000000093',
       capability_id, 'faster-whisper-bounded', 'faster-whisper-bounded-adapter-v2', constraints
  FROM providers.capability_bindings
 WHERE id = '01990000-0000-7000-8000-0000000000a2';

INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES ('019a0000-0000-7000-8000-000000000093', true, true, now());

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
SELECT '019a0000-0000-7000-8000-000000000095', 'catalog-2026-10-03-bounded-asr',
       snapshot.snapshot || jsonb_build_object('providers', COALESCE(snapshot.snapshot->'providers', '[]'::jsonb) ||
         jsonb_build_array(jsonb_build_object('id', '01990000-0000-7000-8000-0000000000a0',
           'revisionId', '019a0000-0000-7000-8000-000000000093',
           'revision', 'local-faster-whisper-bounded-v2', 'selectionRole', 'Provider',
           'adapter', jsonb_build_object('id', 'faster-whisper-bounded',
             'revision', 'faster-whisper-bounded-adapter-v2')))), now()
  FROM providers.current_catalog_snapshots pointer
  JOIN providers.catalog_snapshots snapshot ON snapshot.id = pointer.catalog_snapshot_id
 WHERE pointer.capability_id = 'Transcribe';

UPDATE providers.current_catalog_snapshots
   SET catalog_snapshot_id = '019a0000-0000-7000-8000-000000000095'
 WHERE capability_id = 'Transcribe';
