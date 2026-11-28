INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES (
  'pp-structurev3',
  'PP-StructureV3 Layout Adapter',
  'pp-structurev3-adapter-v1',
  'PaddlePaddle==3.3.0;PaddleOCR==3.7.0;Paddlex==3.7.2;PicoDet-S_layout_17cls;SLANet_plus;PP-OCRv5_mobile_det;arabic_PP-OCRv5_mobile_rec'
);

INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES ('01990000-0000-7000-8000-000000000060', 'PP-StructureV3 Layout Challenger', 'Enabled', 'Healthy');

INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES (
  '01990000-0000-7000-8000-000000000061',
  '01990000-0000-7000-8000-000000000060',
  'local-pp-structurev3-layout-v1',
  'Active',
  '{
    "local": true,
    "selectionRole": "Challenger",
    "package": "pp-structurev3-runtime",
    "version": "paddlepaddle-3.3.0_paddleocr-3.7.0_paddlex-3.7.2_picodet-s_slanet-plus-v1",
    "defaultSettings": {
      "layoutModel": "PicoDet-S_layout_17cls",
      "tableModel": "SLANet_plus",
      "detectionModel": "PP-OCRv5_mobile_det",
      "recognitionModel": "arabic_PP-OCRv5_mobile_rec"
    }
  }'::jsonb
);

INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES (
  '01990000-0000-7000-8000-000000000062',
  '01990000-0000-7000-8000-000000000061',
  'ExtractDigitalPdf',
  'pp-structurev3',
  'pp-structurev3-adapter-v1',
  '{"mediaTypes":["application/pdf"],"resourceClass":"standard.cpu"}'::jsonb
);

INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES ('01990000-0000-7000-8000-000000000061', true, true, now());

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
VALUES (
  '01990000-0000-7000-8000-000000000063',
  'catalog-2026-09-14-t16',
  '{
    "capability": {"id":"ExtractDigitalPdf","contractRevision":"extract-digital-pdf-v1"},
    "providers": [
      {
        "id":"01990000-0000-7000-8000-000000000020",
        "revisionId":"01990000-0000-7000-8000-000000000021",
        "revision":"local-digital-pdf-v1",
        "selectionRole":"Provider"
      },
      {
        "id":"01990000-0000-7000-8000-000000000050",
        "revisionId":"01990000-0000-7000-8000-000000000051",
        "revision":"local-docling-2.126.0-layout-v1",
        "selectionRole":"Challenger",
        "adapter":{"id":"docling-layout","revision":"docling-layout-adapter-v1"},
        "models":{
          "layout":"docling-layout-heron-v1",
          "tableStructure":"tableformer-accurate-v1",
          "artifactTreeSha256":"594924aeedaee087edbe3a0971fc0d968049240391cddcad81f755bc156ce4d2"
        }
      },
      {
        "id":"01990000-0000-7000-8000-000000000060",
        "revisionId":"01990000-0000-7000-8000-000000000061",
        "revision":"local-pp-structurev3-layout-v1",
        "selectionRole":"Challenger",
        "adapter":{"id":"pp-structurev3","revision":"pp-structurev3-adapter-v1"},
        "models": {
          "layout":"PicoDet-S_layout_17cls",
          "table":"SLANet_plus",
          "detection":"PP-OCRv5_mobile_det",
          "recognition":"arabic_PP-OCRv5_mobile_rec"
        }
      }
    ]
  }'::jsonb,
  now()
);

UPDATE providers.platform_defaults
   SET catalog_snapshot_id = '01990000-0000-7000-8000-000000000063'
 WHERE capability_id = 'ExtractDigitalPdf'
   AND provider_revision_id = '01990000-0000-7000-8000-000000000021';
