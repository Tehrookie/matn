INSERT INTO providers.adapters (id, display_name, revision, implementation)
VALUES (
  'docling-layout',
  'Docling Layout Adapter',
  'docling-layout-adapter-v1',
  'docling==2.126.0;torch==2.9.1+cpu;torchvision==0.24.1+cpu;docling-layout-heron-v1;tableformer-accurate-v1'
);

INSERT INTO providers.providers (id, display_name, administrative_state, health)
VALUES ('01990000-0000-7000-8000-000000000050', 'Docling Layout and Tables Challenger', 'Enabled', 'Healthy');

INSERT INTO providers.provider_revisions (id, provider_id, revision, state, configuration)
VALUES (
  '01990000-0000-7000-8000-000000000051',
  '01990000-0000-7000-8000-000000000050',
  'local-docling-2.126.0-layout-v1',
  'Active',
  '{
    "local": true,
    "selectionRole": "Challenger",
    "package": "docling-layout-runtime",
    "version": "docling-2.126.0_torch-2.9.1+cpu_torchvision-0.24.1+cpu_layout-heron-v1_tableformer-accurate-v1_sha256-594924aeedaee087edbe3a0971fc0d968049240391cddcad81f755bc156ce4d2",
    "defaultSettings": {
      "layoutModel": "docling-layout-heron-v1",
      "tableStructureModel": "tableformer-accurate-v1",
      "ocr": false,
      "cpuThreads": 2
    }
  }'::jsonb
);

INSERT INTO providers.capability_bindings
  (id, provider_revision_id, capability_id, adapter_id, adapter_revision, constraints)
VALUES (
  '01990000-0000-7000-8000-000000000052',
  '01990000-0000-7000-8000-000000000051',
  'ExtractDigitalPdf',
  'docling-layout',
  'docling-layout-adapter-v1',
  '{"mediaTypes":["application/pdf"],"resourceClass":"standard.cpu"}'::jsonb
);

INSERT INTO providers.provider_operational_availability
  (provider_revision_id, capacity_available, resources_available, observed_at)
VALUES ('01990000-0000-7000-8000-000000000051', true, true, now());

INSERT INTO providers.catalog_snapshots (id, revision, snapshot, created_at)
VALUES (
  '01990000-0000-7000-8000-000000000053',
  'catalog-2026-09-13-t15',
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
      }
    ]
  }'::jsonb,
  now()
);

UPDATE providers.platform_defaults
   SET catalog_snapshot_id = '01990000-0000-7000-8000-000000000053'
 WHERE capability_id = 'ExtractDigitalPdf'
   AND provider_revision_id = '01990000-0000-7000-8000-000000000021';
