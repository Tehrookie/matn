-- New immutable candidates; historical evidence, Provider revisions and Default521 stay intact.
-- Evaluate table-specific fields only after choosing the trigger's record type.
-- The old combined AND predicates resolve fields absent from other record types.
CREATE OR REPLACE FUNCTION providers.reject_immutable_record_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'published provider catalog records are immutable';
  END IF;
  IF TG_TABLE_NAME = 'provider_revisions' THEN
    IF (OLD.provider_id, OLD.revision, OLD.configuration)
       IS DISTINCT FROM (NEW.provider_id, NEW.revision, NEW.configuration) THEN
      RAISE EXCEPTION 'published Provider Revision content is immutable';
    END IF;
  ELSIF TG_TABLE_NAME = 'profile_revisions' THEN
    IF (OLD.profile_id, OLD.revision, OLD.default_provider_revision_id,
        OLD.settings, OLD.catalog_snapshot_id, OLD.created_at)
       IS DISTINCT FROM (NEW.profile_id, NEW.revision, NEW.default_provider_revision_id,
                         NEW.settings, NEW.catalog_snapshot_id, NEW.created_at) THEN
      RAISE EXCEPTION 'published Profile Revision content is immutable';
    END IF;
  ELSIF TG_TABLE_NAME = 'owner_default_revisions' THEN
    RAISE EXCEPTION 'published Owner Default Revision is immutable';
  END IF;
  RETURN NEW;
END;
$$;
INSERT INTO providers.adapters (id,display_name,revision,implementation) VALUES
 ('surya-paddle-checked','Surya checked with Paddle page risk reader','surya-paddle-checked-adapter-v1','surya-2@6a3a4c30;llama-b11429;craft-paddle-image-v1;paddle-page-risk-v1;strict-PDF-v1;CPU2;tokens4096'),
 ('surya-paddle-source-aware','Surya source-aware with Paddle page risk reader and explicit table cells','surya-paddle-source-aware-adapter-v1','surya-2@6a3a4c30;llama-b11429;craft-paddle-image-v1;paddle-page-risk-v1;document-ir-v2-blank-cells;strict-PDF-v1;CPU2;tokens4096');
INSERT INTO providers.provider_revisions(id,provider_id,revision,state,configuration) VALUES
 ('019c0000-0000-7000-8000-000000000571','019c0000-0000-7000-8000-000000000540','local-surya-paddle-checked-v1','Active',
 '{"local":true,"selectionRole":"Challenger","package":"surya-paddle-checked-runtime","version":"surya-2-6a3a4c30_llama-b11429_craft-1.7.2_paddle-3.7.0_page-risk-v1","defaultSettings":{"profile":"Quality","languages":["ara","eng"],"jobs":1}}'),
 ('019c0000-0000-7000-8000-000000000561','019c0000-0000-7000-8000-000000000550','local-surya-paddle-source-aware-v1','Active',
 '{"local":true,"selectionRole":"Challenger","package":"surya-paddle-source-aware-runtime","version":"surya-2-6a3a4c30_llama-b11429_craft-1.7.2_paddle-3.7.0_page-risk-v1_ir-v2","defaultSettings":{"profile":"Quality","languages":["ara","eng"],"jobs":1}}');
INSERT INTO providers.capability_bindings(id,provider_revision_id,capability_id,adapter_id,adapter_revision,constraints)
SELECT '019c0000-0000-7000-8000-000000000572','019c0000-0000-7000-8000-000000000571',capability_id,'surya-paddle-checked','surya-paddle-checked-adapter-v1',
 constraints || '{"independentReader":"PaddleOCR3.7.0 whole source page; no Tesseract or external transport"}'::jsonb
FROM providers.capability_bindings WHERE id='019c0000-0000-7000-8000-000000000542';
INSERT INTO providers.capability_bindings(id,provider_revision_id,capability_id,adapter_id,adapter_revision,constraints)
SELECT '019c0000-0000-7000-8000-000000000562','019c0000-0000-7000-8000-000000000561',capability_id,'surya-paddle-source-aware','surya-paddle-source-aware-adapter-v1',
 constraints || '{"independentReader":"PaddleOCR3.7.0 whole source page; no Tesseract or external transport","documentIrVersions":["document-ir-v1","document-ir-v2"],"tableScope":"Rectangular cells with explicit Text/Blank states; spanning cells remain rejected"}'::jsonb
FROM providers.capability_bindings WHERE id='019c0000-0000-7000-8000-000000000552';
INSERT INTO providers.provider_operational_availability(provider_revision_id,capacity_available,resources_available,observed_at) VALUES
 ('019c0000-0000-7000-8000-000000000571',true,true,now()),('019c0000-0000-7000-8000-000000000561',true,true,now());
UPDATE providers.provider_revisions SET state='Retired' WHERE state='Active' AND id IN
 ('019c0000-0000-7000-8000-000000000541','019c0000-0000-7000-8000-000000000551');
INSERT INTO providers.catalog_snapshots(id,revision,snapshot,created_at)
SELECT '019c0000-0000-7000-8000-000000000563','catalog-t99-paddle-reader-ir-v2',snapshot.snapshot ||
 jsonb_build_object('providers',COALESCE(snapshot.snapshot->'providers','[]') ||
 '[{"id":"019c0000-0000-7000-8000-000000000540","revisionId":"019c0000-0000-7000-8000-000000000571","revision":"local-surya-paddle-checked-v1","selectionRole":"Challenger","adapter":{"id":"surya-paddle-checked","revision":"surya-paddle-checked-adapter-v1"}},{"id":"019c0000-0000-7000-8000-000000000550","revisionId":"019c0000-0000-7000-8000-000000000561","revision":"local-surya-paddle-source-aware-v1","selectionRole":"Challenger","adapter":{"id":"surya-paddle-source-aware","revision":"surya-paddle-source-aware-adapter-v1"}}]'::jsonb,
 'profiles',COALESCE(snapshot.snapshot->'profiles','[]') ||
 '[{"id":"019c0000-0000-7000-8000-000000000574","revisionId":"019c0000-0000-7000-8000-000000000575","revision":"local-paddle-checked-surya-v1"},{"id":"019c0000-0000-7000-8000-000000000564","revisionId":"019c0000-0000-7000-8000-000000000565","revision":"local-paddle-source-aware-surya-v1"}]'::jsonb),now()
FROM providers.current_catalog_snapshots pointer JOIN providers.catalog_snapshots snapshot ON snapshot.id=pointer.catalog_snapshot_id
WHERE pointer.capability_id='OcrScannedPdf';
UPDATE providers.current_catalog_snapshots SET catalog_snapshot_id='019c0000-0000-7000-8000-000000000563' WHERE capability_id='OcrScannedPdf';
INSERT INTO providers.profiles(id,capability_id,display_name) VALUES
 ('019c0000-0000-7000-8000-000000000574','OcrScannedPdf','Surya checked with Paddle'),
 ('019c0000-0000-7000-8000-000000000564','OcrScannedPdf','Surya source-aware with Paddle and explicit cells');
INSERT INTO providers.profile_revisions(id,profile_id,revision,state,default_provider_revision_id,settings,catalog_snapshot_id,created_at) VALUES
 ('019c0000-0000-7000-8000-000000000575','019c0000-0000-7000-8000-000000000574','local-paddle-checked-surya-v1','Active','019c0000-0000-7000-8000-000000000521','{"profile":"Quality","languages":["ara","eng"],"jobs":1}','019c0000-0000-7000-8000-000000000563',now()),
 ('019c0000-0000-7000-8000-000000000565','019c0000-0000-7000-8000-000000000564','local-paddle-source-aware-surya-v1','Active','019c0000-0000-7000-8000-000000000521','{"profile":"Quality","languages":["ara","eng"],"jobs":1}','019c0000-0000-7000-8000-000000000563',now());
