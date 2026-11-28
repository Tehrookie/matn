-- Stop old producers/Workers first; never replay in-flight selections under new normalization.
DO $$
BEGIN
 IF EXISTS (
   SELECT 1 FROM execution.operation_runs run LEFT JOIN execution.jobs job ON job.operation_run_id=run.id
   WHERE run.capability_id IN ('ExtractDigitalPdf','OcrScannedPdf','CorrectDocumentIr','DeriveMarkdown')
     AND (run.status NOT IN ('Succeeded','Failed','Cancelled') OR job.status IN ('Queued','Leased','Running','Held'))
 ) OR EXISTS (
   SELECT 1 FROM workflows.workflow_runs run
   JOIN workflows.workflow_definition_revisions revision ON revision.id=run.workflow_definition_revision_id
   CROSS JOIN LATERAL jsonb_array_elements(revision.definition->'steps') step
   WHERE run.status NOT IN ('Succeeded','Failed','Cancelled')
     AND (step->>'capability' IN ('ExtractDigitalPdf','OcrScannedPdf','CorrectDocumentIr','DeriveMarkdown')
       OR step->'experiment'->'manifest'->>'evaluationTarget' IN ('ExtractDigitalPdf','OcrScannedPdf','CorrectDocumentIr','DeriveMarkdown'))
 ) OR EXISTS (
   SELECT 1 FROM experiments.experiments WHERE status NOT IN ('Completed','Failed','Cancelled')
     AND manifest->>'evaluationTarget' IN ('ExtractDigitalPdf','OcrScannedPdf','CorrectDocumentIr','DeriveMarkdown')
 ) THEN
   RAISE EXCEPTION 'document_ir_upgrade_requires_drain: finish document operations, workflows and experiments on their pinned runtime before upgrade'
     USING ERRCODE='55000';
 END IF;
END $$;

-- JSON IR history stays immutable. These references belong to Artifacts and commit with adoption.
CREATE TABLE artifacts.document_image_references (
 document_artifact_id uuid NOT NULL REFERENCES artifacts.artifacts(id),
 element_id text NOT NULL CHECK (length(element_id)>0),
 image_artifact_id uuid NOT NULL REFERENCES artifacts.artifacts(id),
 PRIMARY KEY(document_artifact_id,element_id),
 CHECK (document_artifact_id<>image_artifact_id)
);
CREATE INDEX document_image_reference_target ON artifacts.document_image_references(image_artifact_id);
CREATE TRIGGER retention_document_image_lock BEFORE INSERT ON artifacts.document_image_references
 FOR EACH ROW EXECUTE FUNCTION artifacts.retention_lock();

CREATE OR REPLACE FUNCTION artifacts.retention_protection(target uuid, at_time timestamptz) RETURNS text
LANGUAGE sql VOLATILE AS $$
 WITH RECURSIVE edges(child,parent) AS (
   SELECT member_artifact_id,bundle_artifact_id FROM artifacts.artifact_bundles
   UNION SELECT image_artifact_id,document_artifact_id FROM artifacts.document_image_references
 ), family(id) AS (
   SELECT target UNION SELECT edges.parent FROM edges JOIN family f ON edges.child=f.id
 ) SELECT CASE
 WHEN EXISTS(SELECT 1 FROM artifacts.document_image_references r JOIN artifacts.artifacts a ON a.id=r.document_artifact_id
   WHERE r.image_artifact_id=target AND a.disposition<>'Deleted') THEN 'Document image reference'
 WHEN EXISTS(SELECT 1 FROM artifacts.artifacts a JOIN family f ON f.id=a.id WHERE a.owner_pinned) THEN 'Owner pin'
 WHEN EXISTS(SELECT 1 FROM artifacts.artifacts a JOIN family f ON f.id=a.id WHERE a.retention_class IN ('Original','Unclassified')) THEN 'Original or unclassified'
 WHEN EXISTS(SELECT 1 FROM experiments.result_selections s JOIN family f ON f.id=s.artifact_id) THEN 'Selected result'
 WHEN EXISTS(SELECT 1 FROM collections.collection_memberships m JOIN family f ON f.id=m.document_revision_id) THEN 'Collection document reference'
 WHEN EXISTS(SELECT 1 FROM execution.operation_runs o JOIN family f ON f.id=o.input_artifact_id
   WHERE o.status NOT IN ('Succeeded','Failed','Cancelled')) THEN 'Active operation'
 WHEN EXISTS(SELECT 1 FROM workflows.workflow_runs w, family f WHERE w.status NOT IN ('Succeeded','Failed','Cancelled')
   AND (w.inputs::text LIKE '%' || f.id::text || '%' OR EXISTS (
    SELECT 1 FROM workflows.workflow_step_instances i JOIN workflows.workflow_step_generations g ON g.workflow_step_instance_id=i.id
    WHERE i.workflow_run_id=w.id AND (g.inputs::text LIKE '%' || f.id::text || '%' OR g.outputs::text LIKE '%' || f.id::text || '%')))) THEN 'Active workflow'
 WHEN EXISTS(SELECT 1 FROM experiments.experiments e, family f WHERE e.status NOT IN ('Succeeded','Failed','Cancelled','Completed')
   AND e.manifest::text LIKE '%' || f.id::text || '%') THEN 'Active experiment'
 WHEN EXISTS(SELECT 1 FROM artifacts.operation_provenance p JOIN family f ON f.id=p.artifact_id
   JOIN artifacts.artifacts source ON source.id=p.input_artifact_id
   JOIN artifacts.content_descriptors d ON d.id=source.content_descriptor_id
   JOIN artifacts.payload_objects bytes ON bytes.sha256=d.sha256
   WHERE source.disposition <> 'Available' OR bytes.deleted_at IS NOT NULL OR EXISTS (SELECT 1 FROM artifacts.quarantined_artifacts q WHERE q.artifact_id=source.id AND q.repaired_at IS NULL)) THEN 'Reproduction input unavailable'
 WHEN EXISTS(SELECT 1 FROM artifacts.content_descriptors d JOIN artifacts.artifacts a ON a.content_descriptor_id=d.id
   JOIN artifacts.backup_payload_pins p ON p.sha256=d.sha256 JOIN family f ON f.id=a.id WHERE p.expires_at>at_time) THEN 'Backup payload pin'
 ELSE NULL END
$$;
