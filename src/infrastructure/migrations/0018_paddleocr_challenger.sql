WITH upgraded_jobs AS (
  UPDATE execution.jobs
     SET resource_requirement = jsonb_set(
       resource_requirement,
       '{runtimeRevision}',
       '"node-22.19.0-python-3.13"'::jsonb
     )
   WHERE status = 'Queued'
     AND resource_requirement->>'runtimeRevision' = 'node-22.19.0-python-3.12'
  RETURNING operation_run_id
)
UPDATE execution.operation_runs
   SET execution_fingerprint = NULL
 WHERE id IN (SELECT operation_run_id FROM upgraded_jobs);

INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES (
  'paddleocr-pp-ocrv5',
  'PaddleOCR PP-OCRv5 Adapter',
  'paddleocr-pp-ocrv5-adapter-v1',
  'PaddlePaddle==3.3.0;PaddleOCR==3.7.0;PP-OCRv5_mobile_det;arabic_PP-OCRv5_mobile_rec'
);

INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES ('01990000-0000-7000-8000-000000000040', 'PaddleOCR PP-OCRv5 Arabic Challenger', 'Enabled', 'Healthy');

INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES (
  '01990000-0000-7000-8000-000000000041',
  '01990000-0000-7000-8000-000000000040',
  'local-paddleocr-3.7.0-pp-ocrv5-arabic-v1',
  'Active',
  '{
    "local": true,
    "selectionRole": "Challenger",
    "package": "paddleocr-pp-ocrv5-runtime",
    "version": "paddlepaddle-3.3.0_paddleocr-3.7.0_pp-ocrv5-mobile-arabic-v1",
    "defaultSettings": {
      "profile": "Balanced",
      "languages": ["ara", "eng"],
      "jobs": 1,
      "detectionModel": "PP-OCRv5_mobile_det",
      "recognitionModel": "arabic_PP-OCRv5_mobile_rec"
    }
  }'::jsonb
);

INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES (
  '01990000-0000-7000-8000-000000000042',
  '01990000-0000-7000-8000-000000000041',
  'OcrScannedPdf',
  'paddleocr-pp-ocrv5',
  'paddleocr-pp-ocrv5-adapter-v1',
  '{"mediaTypes":["application/pdf"],"resourceClass":"standard.cpu"}'::jsonb
);

INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES ('01990000-0000-7000-8000-000000000041', true, true, now());

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
VALUES (
  '01990000-0000-7000-8000-000000000043',
  'catalog-2026-09-13-t14',
  '{
    "capability": {"id":"OcrScannedPdf","contractRevision":"ocr-scanned-pdf-v1"},
    "providers": [
      {
        "id":"01990000-0000-7000-8000-000000000030",
        "revisionId":"01990000-0000-7000-8000-000000000031",
        "revision":"local-tesseract-5.5.0-ocrmypdf-16.4.3-v1",
        "selectionRole":"Provider"
      },
      {
        "id":"01990000-0000-7000-8000-000000000040",
        "revisionId":"01990000-0000-7000-8000-000000000041",
        "revision":"local-paddleocr-3.7.0-pp-ocrv5-arabic-v1",
        "selectionRole":"Challenger",
        "adapter":{"id":"paddleocr-pp-ocrv5","revision":"paddleocr-pp-ocrv5-adapter-v1"},
        "models": {
          "detection":"PP-OCRv5_mobile_det",
          "recognition":"arabic_PP-OCRv5_mobile_rec"
        }
      }
    ]
  }'::jsonb,
  now()
);

UPDATE providers.platform_defaults
   SET catalog_snapshot_id = '01990000-0000-7000-8000-000000000043'
 WHERE capability_id = 'OcrScannedPdf'
   AND provider_revision_id = '01990000-0000-7000-8000-000000000031';
