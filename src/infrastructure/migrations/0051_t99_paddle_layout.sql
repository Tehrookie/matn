-- Explicit comparison candidate: original adapters, Providers, profiles and defaults stay pinned.
INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES ('paddleocr-pp-ocrv5-layout', 'PaddleOCR pixel layout and bounded PDF overlay',
        'paddleocr-pp-ocrv5-layout-adapter-v1',
        'PaddlePaddle==3.3.0;PaddleOCR==3.7.0;PP-OCRv5_mobile_det;arabic_PP-OCRv5_mobile_rec;pixel-regions-v1;bounded-baseline-v1');

INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES ('019b0000-0000-7000-8000-000000000110', 'PaddleOCR layout Challenger', 'Enabled', 'Healthy');

INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES ('019b0000-0000-7000-8000-000000000111', '019b0000-0000-7000-8000-000000000110',
        'local-paddleocr-3.7.0-pp-ocrv5-layout-v1', 'Active',
        '{"local":true,"selectionRole":"Challenger","package":"paddleocr-pp-ocrv5-runtime",
          "version":"paddlepaddle-3.3.0_paddleocr-3.7.0_pp-ocrv5-mobile-arabic-v1",
          "defaultSettings":{"profile":"Quality","languages":["ara","eng"],"jobs":1,
            "detectionModel":"PP-OCRv5_mobile_det","recognitionModel":"arabic_PP-OCRv5_mobile_rec"}}'::jsonb);

INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES ('019b0000-0000-7000-8000-000000000112', '019b0000-0000-7000-8000-000000000111',
        'OcrScannedPdf', 'paddleocr-pp-ocrv5-layout', 'paddleocr-pp-ocrv5-layout-adapter-v1',
        '{"mediaTypes":["application/pdf"],"resourceClass":"standard.cpu"}'::jsonb);

INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES ('019b0000-0000-7000-8000-000000000111', true, true, now());

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
SELECT '019b0000-0000-7000-8000-000000000113', 'catalog-2026-10-09-t99-paddle-layout',
       snapshot.snapshot || jsonb_build_object('providers', COALESCE(snapshot.snapshot->'providers', '[]'::jsonb) ||
         jsonb_build_array(jsonb_build_object('id', '019b0000-0000-7000-8000-000000000110',
           'revisionId', '019b0000-0000-7000-8000-000000000111',
           'revision', 'local-paddleocr-3.7.0-pp-ocrv5-layout-v1', 'selectionRole', 'Challenger',
           'adapter', jsonb_build_object('id', 'paddleocr-pp-ocrv5-layout',
             'revision', 'paddleocr-pp-ocrv5-layout-adapter-v1')))), now()
  FROM providers.current_catalog_snapshots pointer
  JOIN providers.catalog_snapshots snapshot ON snapshot.id = pointer.catalog_snapshot_id
 WHERE pointer.capability_id = 'OcrScannedPdf';

UPDATE providers.current_catalog_snapshots
   SET catalog_snapshot_id = '019b0000-0000-7000-8000-000000000113'
 WHERE capability_id = 'OcrScannedPdf';
