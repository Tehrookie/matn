-- Cut over only after old producers/reconcilers are stopped and OCR work drained.
-- Existing operations/runs keep immutable selections; never silently repin live work.
DO $$
BEGIN
 IF EXISTS (
   SELECT 1 FROM execution.operation_runs run
   LEFT JOIN execution.jobs job ON job.operation_run_id=run.id
   WHERE run.capability_id='OcrScannedPdf'
     AND (run.status NOT IN ('Succeeded','Failed','Cancelled') OR job.status IN ('Queued','Leased','Running'))
 ) OR EXISTS (
   SELECT 1 FROM workflows.workflow_runs run
   JOIN workflows.workflow_definition_revisions revision ON revision.id=run.workflow_definition_revision_id
   CROSS JOIN LATERAL jsonb_array_elements(revision.definition->'steps') step
   WHERE run.status NOT IN ('Succeeded','Failed','Cancelled')
     AND (step->>'capability'='OcrScannedPdf'
       OR step->'experiment'->'manifest'->>'evaluationTarget'='OcrScannedPdf')
 ) OR EXISTS (
   SELECT 1 FROM experiments.experiments experiment
   WHERE experiment.status NOT IN ('Completed','Failed','Cancelled')
     AND experiment.manifest->>'evaluationTarget'='OcrScannedPdf'
 ) THEN
   RAISE EXCEPTION 'ocr_upgrade_requires_drain: finish or explicitly resolve OCR operations, workflows and experiments on the old runtime before upgrade'
     USING ERRCODE='55000';
 END IF;
END $$;

CREATE TEMP TABLE retired_ocr_comparison_revisions ON COMMIT DROP AS
SELECT DISTINCT provider_revision_id AS id FROM providers.capability_bindings
WHERE capability_id='OcrScannedPdf'
 AND adapter_id IN ('paddleocr-pp-ocrv5','paddleocr-pp-ocrv5-layout',
 'surya-2-gguf-checked','surya-2-gguf-checked-v2','surya-paddle-checked','surya-paddle-source-aware');
CREATE TEMP TABLE retired_ocr_comparison_profiles ON COMMIT DROP AS
SELECT id FROM providers.profile_revisions
WHERE default_provider_revision_id IN (SELECT id FROM retired_ocr_comparison_revisions)
 OR id IN ('019c0000-0000-7000-8000-000000000545','019c0000-0000-7000-8000-000000000555',
 '019c0000-0000-7000-8000-000000000575','019c0000-0000-7000-8000-000000000565');

-- Revoked is final. Retire only active revisions; preserve every old payload.
UPDATE providers.provider_revisions SET state='Retired'
WHERE state='Active' AND id IN (SELECT id FROM retired_ocr_comparison_revisions);
UPDATE providers.provider_operational_availability
SET capacity_available=false,resources_available=false,observed_at=now()
WHERE provider_revision_id IN (SELECT id FROM retired_ocr_comparison_revisions);
UPDATE providers.profile_revisions SET state='Retired'
WHERE state='Active' AND id IN (SELECT id FROM retired_ocr_comparison_profiles);

INSERT INTO providers.catalog_snapshots(id,revision,snapshot,created_at)
SELECT '019e0000-0000-7000-8000-000000000702','catalog-approved-ocr-only-v1',
 (snapshot.snapshot - 'provider' - 'adapter') || jsonb_build_object(
 'retirement',jsonb_build_object('engines',jsonb_build_array('OCR comparison candidates'),
 'replacementProviderRevisionId','019c0000-0000-7000-8000-000000000521',
 'reason','Owner retains Surya Quality, Paddle Fast and Azure Layout; comparison candidates retired'),
 'providers',COALESCE((SELECT jsonb_agg(entry) FROM jsonb_array_elements(snapshot.snapshot->'providers') entry
   WHERE NOT EXISTS (SELECT 1 FROM retired_ocr_comparison_revisions retired WHERE retired.id::text=entry->>'revisionId')),'[]'::jsonb),
 'profiles',COALESCE((SELECT jsonb_agg(entry) FROM jsonb_array_elements(snapshot.snapshot->'profiles') entry
   WHERE NOT EXISTS (SELECT 1 FROM providers.profile_revisions profile WHERE
     profile.id::text=entry->>'revisionId' AND profile.id IN (SELECT id FROM retired_ocr_comparison_profiles))),'[]'::jsonb)),now()
FROM providers.current_catalog_snapshots pointer JOIN providers.catalog_snapshots snapshot
 ON snapshot.id=pointer.catalog_snapshot_id WHERE pointer.capability_id='OcrScannedPdf';
UPDATE providers.current_catalog_snapshots SET catalog_snapshot_id='019e0000-0000-7000-8000-000000000702'
 WHERE capability_id='OcrScannedPdf';

INSERT INTO providers.platform_default_revisions(id,capability_id,revision,provider_revision_id,reason,catalog_snapshot_id,created_at)
SELECT '019e0000-0000-7000-8000-000000000703',current.capability_id,
 COALESCE((SELECT MAX(revision) FROM providers.platform_default_revisions WHERE capability_id=current.capability_id),0)+1,
 '019c0000-0000-7000-8000-000000000521','Owner selected approved OCR options; retire comparison candidates',
 '019e0000-0000-7000-8000-000000000702',now()
FROM providers.platform_defaults current WHERE current.provider_revision_id IN (SELECT id FROM retired_ocr_comparison_revisions);
UPDATE providers.platform_defaults current SET provider_revision_id=revision.provider_revision_id,
 catalog_snapshot_id=revision.catalog_snapshot_id, reason=revision.reason
FROM providers.platform_default_revisions revision WHERE revision.id='019e0000-0000-7000-8000-000000000703'
 AND current.capability_id=revision.capability_id;

INSERT INTO providers.owner_default_revisions(id,capability_id,revision,provider_revision_id,reason,catalog_snapshot_id,created_at)
SELECT '019e0000-0000-7000-8000-000000000704',revision.capability_id,(SELECT MAX(history.revision)+1 FROM providers.owner_default_revisions history WHERE history.capability_id=revision.capability_id),
 '019c0000-0000-7000-8000-000000000521','Owner selected approved OCR options; retire comparison candidates',
 '019e0000-0000-7000-8000-000000000702',now()
FROM providers.owner_defaults current JOIN providers.owner_default_revisions revision
 ON revision.id=current.owner_default_revision_id WHERE revision.provider_revision_id IN (SELECT id FROM retired_ocr_comparison_revisions);
UPDATE providers.owner_defaults current SET owner_default_revision_id=revision.id
FROM providers.owner_default_revisions revision WHERE revision.id='019e0000-0000-7000-8000-000000000704'
 AND current.capability_id=revision.capability_id;

-- Append inside each saved workflow identity, using MAX across all history.
WITH latest AS (
 SELECT DISTINCT ON (workflow_definition_id) *
 FROM workflows.workflow_definition_revisions WHERE state='Active'
 ORDER BY workflow_definition_id,revision DESC
), rewritten AS (
 SELECT latest.*,jsonb_set(definition,'{steps}',(
   SELECT jsonb_agg(
     CASE WHEN step->>'capability'='OcrScannedPdf' THEN
       (CASE WHEN EXISTS (SELECT 1 FROM retired_ocr_comparison_profiles retired WHERE retired.id::text=step->>'profile')
         THEN jsonb_set(step,'{profile}','"019c0000-0000-7000-8000-000000000525"') ELSE step END)
       || (CASE WHEN EXISTS (SELECT 1 FROM retired_ocr_comparison_revisions retired
         WHERE retired.id::text=step->'runOverride'->>'providerRevisionId')
         THEN jsonb_build_object('runOverride',jsonb_build_object(
           'providerRevisionId','019c0000-0000-7000-8000-000000000521','settings','{}'::jsonb))
         ELSE '{}'::jsonb END)
     ELSE step END ORDER BY ordinal)
   FROM jsonb_array_elements(definition->'steps') WITH ORDINALITY AS steps(step,ordinal)
 )) AS updated_definition FROM latest
)
INSERT INTO workflows.workflow_definition_revisions
 (id,workflow_definition_id,command_id,revision,state,definition,created_at)
SELECT gen_random_uuid(),workflow_definition_id,gen_random_uuid(),
 (SELECT MAX(history.revision)+1 FROM workflows.workflow_definition_revisions history
  WHERE history.workflow_definition_id=rewritten.workflow_definition_id),
 'Active',updated_definition,now()
FROM rewritten WHERE updated_definition IS DISTINCT FROM definition;
