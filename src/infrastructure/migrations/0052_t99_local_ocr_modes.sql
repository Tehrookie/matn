-- New revisions only. Historical Providers, profiles, policies and defaults remain
-- reproducible. Default activation follows real sandbox/Worker verification.
INSERT INTO providers.adapters (id, display_name, revision, implementation) VALUES
 ('surya-2-gguf', 'Surya local quality OCR', 'surya-2-gguf-adapter-v1',
  'surya-2@6a3a4c30;llama-b11429;CPU2;high_accuracy_bbox;Unix-only;strict-PDF-v1'),
 ('paddleocr-local-fast', 'Paddle local fast OCR with quality warning', 'paddleocr-local-fast-adapter-v1',
  'paddleocr-pp-ocrv5-layout-adapter-v1;explicit-important-content-warning-v1');
INSERT INTO providers.providers (id, display_name, administrative_state, health) VALUES
 ('019c0000-0000-7000-8000-000000000520', 'Surya — local quality', 'Enabled', 'Healthy'),
 ('019c0000-0000-7000-8000-000000000530', 'Paddle — local fast (review important content)', 'Enabled', 'Healthy');
INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration) VALUES
 ('019c0000-0000-7000-8000-000000000521', '019c0000-0000-7000-8000-000000000520',
  'local-surya-2-quality-v1', 'Active',
  '{"local":true,"selectionRole":"Provider","package":"surya-runtime","version":"surya-2-6a3a4c30_llama-b11429-v1","defaultSettings":{"profile":"Quality","languages":["ara","eng"],"jobs":1}}'),
 ('019c0000-0000-7000-8000-000000000531', '019c0000-0000-7000-8000-000000000530',
  'local-paddle-fast-reviewed-v1', 'Active',
  '{"local":true,"selectionRole":"Provider","package":"paddleocr-pp-ocrv5-runtime","version":"paddlepaddle-3.3.0_paddleocr-3.7.0_pp-ocrv5-mobile-arabic-v1","defaultSettings":{"profile":"Fast","languages":["ara","eng"],"jobs":1}}');
INSERT INTO providers.capability_bindings
 (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints) VALUES
 ('019c0000-0000-7000-8000-000000000522', '019c0000-0000-7000-8000-000000000521',
  'OcrScannedPdf', 'surya-2-gguf', 'surya-2-gguf-adapter-v1',
  '{"mediaTypes":["application/pdf"],"resourceClass":"heavy.cpu","maximumPages":20,"qualityWarning":"Review important numbers and meaning; recognition is not guaranteed"}'),
 ('019c0000-0000-7000-8000-000000000532', '019c0000-0000-7000-8000-000000000531',
  'OcrScannedPdf', 'paddleocr-local-fast', 'paddleocr-local-fast-adapter-v1',
  '{"mediaTypes":["application/pdf"],"resourceClass":"standard.cpu","qualityWarning":"Known important-number and prose losses; use only when speed is preferred"}');
INSERT INTO providers.provider_operational_availability
 (provider_revision_id, capacity_available, resources_available, observed_at) VALUES
 ('019c0000-0000-7000-8000-000000000521', true, true, now()),
 ('019c0000-0000-7000-8000-000000000531', true, true, now());
INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
SELECT '019c0000-0000-7000-8000-000000000523', 'catalog-t99-local-modes-v1',
 snapshot.snapshot || jsonb_build_object('providers', COALESCE(snapshot.snapshot->'providers','[]') ||
 '[{"id":"019c0000-0000-7000-8000-000000000520","revisionId":"019c0000-0000-7000-8000-000000000521","revision":"local-surya-2-quality-v1","selectionRole":"Provider","adapter":{"id":"surya-2-gguf","revision":"surya-2-gguf-adapter-v1"}},{"id":"019c0000-0000-7000-8000-000000000530","revisionId":"019c0000-0000-7000-8000-000000000531","revision":"local-paddle-fast-reviewed-v1","selectionRole":"Provider","adapter":{"id":"paddleocr-local-fast","revision":"paddleocr-local-fast-adapter-v1"}}]'::jsonb,
 'profiles', COALESCE(snapshot.snapshot->'profiles','[]') ||
 '[{"id":"019c0000-0000-7000-8000-000000000524","revisionId":"019c0000-0000-7000-8000-000000000525","revision":"local-quality-surya-v1"},{"id":"019c0000-0000-7000-8000-000000000534","revisionId":"019c0000-0000-7000-8000-000000000535","revision":"local-fast-paddle-v1"}]'::jsonb), now()
FROM providers.current_catalog_snapshots pointer JOIN providers.catalog_snapshots snapshot ON snapshot.id=pointer.catalog_snapshot_id
WHERE pointer.capability_id='OcrScannedPdf';
UPDATE providers.current_catalog_snapshots SET catalog_snapshot_id='019c0000-0000-7000-8000-000000000523' WHERE capability_id='OcrScannedPdf';
INSERT INTO providers.profiles (id, capability_id, display_name) VALUES
 ('019c0000-0000-7000-8000-000000000524','OcrScannedPdf','Local Quality — Surya'),
 ('019c0000-0000-7000-8000-000000000534','OcrScannedPdf','Local Fast — Paddle');
INSERT INTO providers.profile_revisions
 (id,profile_id,revision,state,default_provider_revision_id,settings,catalog_snapshot_id,created_at) VALUES
 ('019c0000-0000-7000-8000-000000000525','019c0000-0000-7000-8000-000000000524',
  'local-quality-surya-v1','Active','019c0000-0000-7000-8000-000000000521',
  '{"profile":"Quality","languages":["ara","eng"],"jobs":1}', '019c0000-0000-7000-8000-000000000523',now()),
 ('019c0000-0000-7000-8000-000000000535','019c0000-0000-7000-8000-000000000534',
  'local-fast-paddle-v1','Active','019c0000-0000-7000-8000-000000000531',
  '{"profile":"Fast","languages":["ara","eng"],"jobs":1}', '019c0000-0000-7000-8000-000000000523',now());
