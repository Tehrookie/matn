-- Cut over only after old producers/reconcilers are stopped and transcription work drained.
-- Existing operations/runs keep immutable selections; never silently repin live work.
DO $$
BEGIN
 IF EXISTS (
   SELECT 1 FROM execution.operation_runs run
   LEFT JOIN execution.jobs job ON job.operation_run_id=run.id
   WHERE run.capability_id='Transcribe'
     AND (run.status NOT IN ('Succeeded','Failed','Cancelled') OR job.status IN ('Queued','Leased','Running'))
 ) OR EXISTS (
   SELECT 1 FROM workflows.workflow_runs run
   JOIN workflows.workflow_definition_revisions revision ON revision.id=run.workflow_definition_revision_id
   CROSS JOIN LATERAL jsonb_array_elements(revision.definition->'steps') step
   WHERE run.status NOT IN ('Succeeded','Failed','Cancelled')
     AND (step->>'capability'='Transcribe'
       OR step->'experiment'->'manifest'->>'evaluationTarget'='Transcribe')
 ) OR EXISTS (
   SELECT 1 FROM experiments.experiments experiment
   WHERE experiment.status NOT IN ('Completed','Failed','Cancelled')
     AND experiment.manifest->>'evaluationTarget'='Transcribe'
 ) THEN
   RAISE EXCEPTION 'transcription_upgrade_requires_drain: finish or explicitly resolve transcription operations, workflows and experiments on the old runtime before upgrade'
     USING ERRCODE='55000';
 END IF;
END $$;

CREATE TEMP TABLE retired_transcription_revisions ON COMMIT DROP AS
SELECT DISTINCT provider_revision_id AS id FROM providers.capability_bindings
WHERE adapter_id IN ('faster-whisper','faster-whisper-bounded','whisper-cpp');
CREATE TEMP TABLE retired_transcription_profiles ON COMMIT DROP AS
SELECT id FROM providers.profile_revisions
WHERE default_provider_revision_id IN (SELECT id FROM retired_transcription_revisions);

-- The approved local model is the sole local option. Cloud choices remain explicit.
INSERT INTO providers.adapters(id,display_name,revision,implementation) VALUES
 ('faster-whisper-large-v3','Whisper large-v3','faster-whisper-large-v3-adapter-v1','Pinned large-v3 int8_float32; beam10; Silero VAD; bounded timestamps; offline CPU');
INSERT INTO providers.providers(id,display_name,administrative_state,health) VALUES
 ('019d0000-0000-7000-8000-000000000200','Local Whisper large-v3','Enabled','Healthy');
INSERT INTO providers.provider_revisions(id,provider_id,revision,state,configuration) VALUES
 ('019d0000-0000-7000-8000-000000000201','019d0000-0000-7000-8000-000000000200','local-whisper-large-v3-v1','Active',
 '{"local":true,"selectionRole":"Provider","package":"faster-whisper-runtime","version":"faster-whisper-1.2.1_ctranslate2-4.8.2_onnxruntime-1.30.0","defaultSettings":{"profile":"Quality","model":"large-v3","modelRevision":"06f233fe06e710322aca913c1bc4249a0d71fce1","computeType":"int8_float32","beamSize":10,"vad":true,"vadConfig":"silero-vad-v6","resourceClass":"heavy.cpu"}}'::jsonb);
INSERT INTO providers.capability_bindings(id,provider_revision_id,capability_id,adapter_id,adapter_revision,constraints) VALUES
 ('019d0000-0000-7000-8000-000000000202','019d0000-0000-7000-8000-000000000201','Transcribe','faster-whisper-large-v3','faster-whisper-large-v3-adapter-v1','{"mediaTypes":["audio/wav"],"resourceClass":"heavy.cpu"}'::jsonb);
INSERT INTO providers.provider_operational_availability(provider_revision_id,capacity_available,resources_available,observed_at) VALUES
 ('019d0000-0000-7000-8000-000000000201',true,true,now());
-- Revoked is final. Retire only active revisions; preserve every old payload.
UPDATE providers.provider_revisions SET state='Retired'
WHERE state='Active' AND id IN (SELECT id FROM retired_transcription_revisions);
UPDATE providers.provider_operational_availability
SET capacity_available=false,resources_available=false,observed_at=now()
WHERE provider_revision_id IN (SELECT id FROM retired_transcription_revisions);
UPDATE providers.profile_revisions SET state='Retired'
WHERE state='Active' AND id IN (SELECT id FROM retired_transcription_profiles);

INSERT INTO providers.catalog_snapshots(id,revision,snapshot,created_at)
SELECT '019d0000-0000-7000-8000-000000000203','catalog-approved-transcription-v1',
 (snapshot.snapshot - 'provider' - 'adapter') || jsonb_build_object(
 'retirement',jsonb_build_object('engines',jsonb_build_array('base','small','medium','whisper.cpp'),
 'replacementProviderRevisionId','019d0000-0000-7000-8000-000000000201',
 'reason','Owner selected large-v3; legacy local transcription retired'),
 'providers',COALESCE((SELECT jsonb_agg(entry) FROM jsonb_array_elements(snapshot.snapshot->'providers') entry
   WHERE NOT EXISTS (SELECT 1 FROM retired_transcription_revisions retired WHERE retired.id::text=entry->>'revisionId')),'[]'::jsonb) || '[{"id":"019d0000-0000-7000-8000-000000000200","revisionId":"019d0000-0000-7000-8000-000000000201","revision":"local-whisper-large-v3-v1","selectionRole":"Provider","adapter":{"id":"faster-whisper-large-v3","revision":"faster-whisper-large-v3-adapter-v1"}}]'::jsonb,
 'profiles',COALESCE((SELECT jsonb_agg(entry) FROM jsonb_array_elements(snapshot.snapshot->'profiles') entry
   WHERE NOT EXISTS (SELECT 1 FROM providers.profile_revisions profile WHERE
     profile.id::text=entry->>'revisionId' AND profile.state='Retired')),'[]'::jsonb) || '[{"id":"01990000-0000-7000-8000-0000000000a8","revisionId":"019d0000-0000-7000-8000-000000000207","revision":"transcribe-large-v3-v1"}]'::jsonb),now()
FROM providers.current_catalog_snapshots pointer JOIN providers.catalog_snapshots snapshot
 ON snapshot.id=pointer.catalog_snapshot_id WHERE pointer.capability_id='Transcribe';
UPDATE providers.current_catalog_snapshots SET catalog_snapshot_id='019d0000-0000-7000-8000-000000000203'
 WHERE capability_id='Transcribe';

INSERT INTO providers.platform_default_revisions(id,capability_id,revision,provider_revision_id,reason,catalog_snapshot_id,created_at)
SELECT '019d0000-0000-7000-8000-000000000204',current.capability_id,
 COALESCE((SELECT MAX(revision) FROM providers.platform_default_revisions WHERE capability_id=current.capability_id),0)+1,
 '019d0000-0000-7000-8000-000000000201','Owner selected large-v3; retire legacy local transcription',
 '019d0000-0000-7000-8000-000000000203',now()
FROM providers.platform_defaults current WHERE current.provider_revision_id IN (SELECT id FROM retired_transcription_revisions);
UPDATE providers.platform_defaults current SET provider_revision_id=revision.provider_revision_id,
 catalog_snapshot_id=revision.catalog_snapshot_id, reason=revision.reason
FROM providers.platform_default_revisions revision WHERE revision.id='019d0000-0000-7000-8000-000000000204'
 AND current.capability_id=revision.capability_id;

INSERT INTO providers.owner_default_revisions(id,capability_id,revision,provider_revision_id,reason,catalog_snapshot_id,created_at)
SELECT '019d0000-0000-7000-8000-000000000205',revision.capability_id,(SELECT MAX(history.revision)+1 FROM providers.owner_default_revisions history WHERE history.capability_id=revision.capability_id),
 '019d0000-0000-7000-8000-000000000201','Owner selected large-v3; retire legacy local transcription',
 '019d0000-0000-7000-8000-000000000203',now()
FROM providers.owner_defaults current JOIN providers.owner_default_revisions revision
 ON revision.id=current.owner_default_revision_id WHERE revision.provider_revision_id IN (SELECT id FROM retired_transcription_revisions);
UPDATE providers.owner_defaults current SET owner_default_revision_id=revision.id
FROM providers.owner_default_revisions revision WHERE revision.id='019d0000-0000-7000-8000-000000000205'
 AND current.capability_id=revision.capability_id;

INSERT INTO providers.profile_revisions(id,profile_id,revision,state,default_provider_revision_id,settings,catalog_snapshot_id,created_at)
 SELECT '019d0000-0000-7000-8000-000000000207','01990000-0000-7000-8000-0000000000a8','transcribe-large-v3-v1','Active',id,
 configuration->'defaultSettings','019d0000-0000-7000-8000-000000000203',now()
 FROM providers.provider_revisions WHERE id='019d0000-0000-7000-8000-000000000201';

-- Append inside each saved workflow identity, using MAX across all history.
WITH latest AS (
 SELECT DISTINCT ON (workflow_definition_id) *
 FROM workflows.workflow_definition_revisions WHERE state='Active'
 ORDER BY workflow_definition_id,revision DESC
), rewritten AS (
 SELECT latest.*,jsonb_set(definition,'{steps}',(
   SELECT jsonb_agg(
     CASE WHEN step->>'capability'='Transcribe' THEN
       (CASE WHEN EXISTS (SELECT 1 FROM retired_transcription_profiles retired WHERE retired.id::text=step->>'profile')
         THEN jsonb_set(step,'{profile}','"019d0000-0000-7000-8000-000000000207"') ELSE step END)
       || (CASE WHEN EXISTS (SELECT 1 FROM retired_transcription_revisions retired
         WHERE retired.id::text=step->'runOverride'->>'providerRevisionId')
         THEN jsonb_build_object('runOverride',jsonb_build_object(
           'providerRevisionId','019d0000-0000-7000-8000-000000000201','settings','{}'::jsonb))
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
