-- Explicit candidate only: existing Surya Owner Default/profile/binding stay frozen.
INSERT INTO providers.adapters (id, display_name, revision, implementation) VALUES
 ('surya-2-gguf-checked-v2', 'Surya source-aware v2 with declared local image reader',
  'surya-2-gguf-checked-adapter-v2',
  'surya-2@6a3a4c30;llama-b11429;CPU2;Unix-only;strict-PDF-v1;minwidth1792;rectangular-tables-v2;primary-region-coverage-v2;craft-paddle-image-v1;tokens4096;dense-overlay-v1;tesseract-loss-risk-v1');
INSERT INTO providers.providers (id, display_name, administrative_state, health) VALUES
 ('019c0000-0000-7000-8000-000000000550', 'Surya source-aware v2 — explicit candidate', 'Enabled', 'Healthy');
INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration) VALUES
 ('019c0000-0000-7000-8000-000000000551', '019c0000-0000-7000-8000-000000000550',
  'local-surya-2-source-aware-v2', 'Active',
  '{"local":true,"selectionRole":"Challenger","package":"surya-checked-v2-runtime","version":"surya-2-6a3a4c30_llama-b11429_craft-1.7.2_paddle-3.7.0_tesseract-5.5.0_source-aware-v2","defaultSettings":{"profile":"Quality","languages":["ara","eng"],"jobs":1}}');
INSERT INTO providers.capability_bindings
 (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints) VALUES
 ('019c0000-0000-7000-8000-000000000552', '019c0000-0000-7000-8000-000000000551',
  'OcrScannedPdf', 'surya-2-gguf-checked-v2', 'surya-2-gguf-checked-adapter-v2',
  '{"mediaTypes":["application/pdf"],"resourceClass":"heavy.cpu","maximumPages":20,"maximumImageBlockCalls":8,"requestTimeoutSeconds":1800,"maximumGenerationTokens":4096,"minimumRenderedWidthTarget":1792,"maximumPreparedPixels":6291456,"tableScope":"Flat rectangular tables; spanning cells remain unsupported","secondaryReaderPolicy":"Uncovered source regions only; approximate geometry is not proof of fidelity","qualityWarning":"Independent-reader disagreement is selective risk detection, not proof of fidelity"}');
INSERT INTO providers.provider_operational_availability
 (provider_revision_id, capacity_available, resources_available, observed_at) VALUES
 ('019c0000-0000-7000-8000-000000000551', true, true, now());
INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
SELECT '019c0000-0000-7000-8000-000000000553', 'catalog-t99-checked-surya-v2',
 snapshot.snapshot || jsonb_build_object('providers', COALESCE(snapshot.snapshot->'providers','[]') ||
 '[{"id":"019c0000-0000-7000-8000-000000000550","revisionId":"019c0000-0000-7000-8000-000000000551","revision":"local-surya-2-source-aware-v2","selectionRole":"Challenger","adapter":{"id":"surya-2-gguf-checked-v2","revision":"surya-2-gguf-checked-adapter-v2"}}]'::jsonb,
 'profiles', COALESCE(snapshot.snapshot->'profiles','[]') ||
 '[{"id":"019c0000-0000-7000-8000-000000000554","revisionId":"019c0000-0000-7000-8000-000000000555","revision":"local-checked-surya-v2"}]'::jsonb), now()
FROM providers.current_catalog_snapshots pointer JOIN providers.catalog_snapshots snapshot ON snapshot.id=pointer.catalog_snapshot_id
WHERE pointer.capability_id='OcrScannedPdf';
UPDATE providers.current_catalog_snapshots SET catalog_snapshot_id='019c0000-0000-7000-8000-000000000553' WHERE capability_id='OcrScannedPdf';
INSERT INTO providers.profiles (id, capability_id, display_name) VALUES
 ('019c0000-0000-7000-8000-000000000554','OcrScannedPdf','Surya checked candidate v2');
-- Profiles require a Provider default. Keep the existing approved Surya Provider;
-- the checked Challenger is available only through an explicit Run Override.
INSERT INTO providers.profile_revisions
 (id,profile_id,revision,state,default_provider_revision_id,settings,catalog_snapshot_id,created_at) VALUES
 ('019c0000-0000-7000-8000-000000000555','019c0000-0000-7000-8000-000000000554',
  'local-checked-surya-v2','Active','019c0000-0000-7000-8000-000000000521',
  '{"profile":"Quality","languages":["ara","eng"],"jobs":1}', '019c0000-0000-7000-8000-000000000553',now());
