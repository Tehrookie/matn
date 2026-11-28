-- Explicit comparison candidate: original adapters, Providers, profiles and defaults stay pinned.
INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES ('tesseract-ocrmypdf-blocks', 'Tesseract OCR with explicit PDF character words',
        'tesseract-ocrmypdf-blocks-adapter-v1',
        'OCRmyPDF==16.4.3;Tesseract==5.5.0;languages=ara+eng;jobs=1;psm=6;dpi=300;normalizer=pdf-char-lines-v1');

INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES ('019b0000-0000-7000-8000-000000000098', 'Tesseract block layout Challenger', 'Enabled', 'Healthy');

INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES ('019b0000-0000-7000-8000-000000000099', '019b0000-0000-7000-8000-000000000098',
        'local-tesseract-5.5.0-ocrmypdf-16.4.3-blocks-v1', 'Active',
        '{"local":true,"selectionRole":"Challenger","package":"ocr-runtime",
          "version":"ocrmypdf-16.4.3_tesseract-5.5.0_ara+eng",
          "defaultSettings":{"profile":"Quality","languages":["ara","eng"],"jobs":1,
            "rotatePages":false,"deskew":false,"oversampleDpi":300,"optimize":0,"pageSegmentationMode":6}}'::jsonb);

INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES ('019b0000-0000-7000-8000-000000000100', '019b0000-0000-7000-8000-000000000099',
        'OcrScannedPdf', 'tesseract-ocrmypdf-blocks', 'tesseract-ocrmypdf-blocks-adapter-v1',
        '{"mediaTypes":["application/pdf"],"resourceClass":"standard.cpu"}'::jsonb);

INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES ('019b0000-0000-7000-8000-000000000099', true, true, now());

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
SELECT '019b0000-0000-7000-8000-000000000101', 'catalog-2026-10-08-t99-ocr-blocks',
       snapshot.snapshot || jsonb_build_object('providers', COALESCE(snapshot.snapshot->'providers', '[]'::jsonb) ||
         jsonb_build_array(jsonb_build_object('id', '019b0000-0000-7000-8000-000000000098',
           'revisionId', '019b0000-0000-7000-8000-000000000099',
           'revision', 'local-tesseract-5.5.0-ocrmypdf-16.4.3-blocks-v1', 'selectionRole', 'Challenger',
           'adapter', jsonb_build_object('id', 'tesseract-ocrmypdf-blocks',
             'revision', 'tesseract-ocrmypdf-blocks-adapter-v1')))), now()
  FROM providers.current_catalog_snapshots pointer
  JOIN providers.catalog_snapshots snapshot ON snapshot.id = pointer.catalog_snapshot_id
 WHERE pointer.capability_id = 'OcrScannedPdf';

UPDATE providers.current_catalog_snapshots
   SET catalog_snapshot_id = '019b0000-0000-7000-8000-000000000101'
 WHERE capability_id = 'OcrScannedPdf';
