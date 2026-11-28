-- New immutable identities prevent old glyph-per-paragraph results from being reused.
-- Existing bindings/defaults/profiles remain pinned to the original implementation.
INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES ('tesseract-ocrmypdf-lines', 'Tesseract OCR with PDF line layout',
        'tesseract-ocrmypdf-lines-adapter-v1',
        'OCRmyPDF==16.4.3;Tesseract==5.5.0;languages=ara+eng;jobs=1;normalizer=pdf-lines-v1');

INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
SELECT '019a0000-0000-7000-8000-000000000073', provider_id,
       'local-tesseract-5.5.0-ocrmypdf-16.4.3-lines-v2', 'Active', configuration
  FROM providers.provider_revisions
 WHERE id = '01990000-0000-7000-8000-000000000031';

INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
SELECT '019a0000-0000-7000-8000-000000000074', '019a0000-0000-7000-8000-000000000073',
       capability_id, 'tesseract-ocrmypdf-lines', 'tesseract-ocrmypdf-lines-adapter-v1', constraints
  FROM providers.capability_bindings
 WHERE id = '01990000-0000-7000-8000-000000000032';

INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES ('019a0000-0000-7000-8000-000000000073', true, true, now());

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
SELECT '019a0000-0000-7000-8000-000000000075', 'catalog-2026-09-30-ocr-lines',
       snapshot.snapshot || jsonb_build_object('providers', COALESCE(snapshot.snapshot->'providers', '[]'::jsonb) ||
         jsonb_build_array(jsonb_build_object('id', '01990000-0000-7000-8000-000000000030',
           'revisionId', '019a0000-0000-7000-8000-000000000073',
           'revision', 'local-tesseract-5.5.0-ocrmypdf-16.4.3-lines-v2', 'selectionRole', 'Provider',
           'adapter', jsonb_build_object('id', 'tesseract-ocrmypdf-lines',
             'revision', 'tesseract-ocrmypdf-lines-adapter-v1')))), now()
  FROM providers.current_catalog_snapshots pointer
  JOIN providers.catalog_snapshots snapshot ON snapshot.id = pointer.catalog_snapshot_id
 WHERE pointer.capability_id = 'OcrScannedPdf';

UPDATE providers.current_catalog_snapshots
   SET catalog_snapshot_id = '019a0000-0000-7000-8000-000000000075'
 WHERE capability_id = 'OcrScannedPdf';
