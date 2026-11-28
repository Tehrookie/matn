-- Existing records are deliberately not classified by age or historical inference.
ALTER TABLE artifacts.artifacts
 ADD COLUMN retention_policy_revision text NOT NULL DEFAULT 'retention-v1' CHECK (retention_policy_revision='retention-v1'),
 ADD COLUMN retention_class text NOT NULL DEFAULT 'Unclassified' CHECK (retention_class IN ('Unclassified','Original','Reproducible','UnselectedResult')),
 ADD COLUMN retention_since timestamptz,
 ADD COLUMN owner_pinned boolean NOT NULL DEFAULT false,
 ADD COLUMN deletion_origin text CHECK (deletion_origin IN ('Owner','Policy'));
UPDATE artifacts.artifacts SET deletion_origin='Owner' WHERE disposition <> 'Available';
CREATE TABLE artifacts.retention_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 artifact_id uuid NOT NULL REFERENCES artifacts.artifacts(id),
 client_identity_id uuid REFERENCES security.client_identities(id),
 policy_revision text NOT NULL CHECK (policy_revision='retention-v1'),
 transition text NOT NULL CHECK (transition IN ('Classified','Pinned','Unpinned','Requested','Cancelled','Purged')),
 reason text NOT NULL,
 created_at timestamptz NOT NULL
);
CREATE TABLE artifacts.pin_command_results (
 client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
 idempotency_key text NOT NULL,
 request_digest text NOT NULL,
 result jsonb NOT NULL,
 PRIMARY KEY(client_identity_id,idempotency_key)
);
-- All protection writers serialize with the policy under this transaction lock.
-- A lock alone is insufficient: readers recheck in a subsequent statement.
CREATE FUNCTION artifacts.retention_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(126,1);
 RETURN NEW;
END $$;
CREATE TRIGGER retention_start_lock BEFORE INSERT OR UPDATE ON execution.operation_runs
 FOR EACH ROW EXECUTE FUNCTION artifacts.retention_lock();
CREATE TRIGGER retention_workflow_lock BEFORE INSERT OR UPDATE ON workflows.workflow_runs
 FOR EACH ROW EXECUTE FUNCTION artifacts.retention_lock();
CREATE TRIGGER retention_step_lock BEFORE INSERT OR UPDATE ON workflows.workflow_step_generations
 FOR EACH ROW EXECUTE FUNCTION artifacts.retention_lock();
CREATE TRIGGER retention_experiment_lock BEFORE INSERT OR UPDATE ON experiments.experiments
 FOR EACH ROW EXECUTE FUNCTION artifacts.retention_lock();
CREATE TRIGGER retention_bundle_lock BEFORE INSERT ON artifacts.artifact_bundles
 FOR EACH ROW EXECUTE FUNCTION artifacts.retention_lock();
CREATE FUNCTION artifacts.classify_retention() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE class text;
BEGIN
 IF TG_TABLE_NAME='ingestion_provenance' THEN
   class := 'Original';
 ELSE
 class := CASE WHEN EXISTS (SELECT 1 FROM execution.operation_runs WHERE id=NEW.operation_run_id AND capability_id='MediaFetch') THEN 'Original'
   WHEN EXISTS (SELECT 1 FROM execution.operation_runs op JOIN execution.jobs j ON j.operation_run_id=op.id
     WHERE op.id=NEW.operation_run_id AND j.replay_safety='ReplaySafe' AND EXISTS (SELECT 1 FROM providers.provider_revisions r WHERE r.id=op.provider_revision_id AND r.configuration->>'local'='true'))
   THEN CASE WHEN EXISTS (SELECT 1 FROM execution.operation_runs WHERE id=NEW.operation_run_id AND capability_id='MediaNormalize')
     THEN 'Reproducible' ELSE 'UnselectedResult' END ELSE 'Unclassified' END;
 END IF;
 UPDATE artifacts.artifacts SET retention_class=class,retention_since=NEW.created_at
   WHERE id=NEW.artifact_id AND retention_class='Unclassified';
 INSERT INTO artifacts.retention_events(artifact_id,policy_revision,transition,reason,created_at)
 VALUES(NEW.artifact_id,'retention-v1','Classified','New admission provenance: ' || class,NEW.created_at);
 RETURN NEW;
END $$;
CREATE TRIGGER retention_ingestion AFTER INSERT ON artifacts.ingestion_provenance
 FOR EACH ROW EXECUTE FUNCTION artifacts.classify_retention();
CREATE TRIGGER retention_output AFTER INSERT ON artifacts.operation_provenance
 FOR EACH ROW EXECUTE FUNCTION artifacts.classify_retention();
-- Protection includes bundle ancestors and durable references needed by active work.
CREATE FUNCTION artifacts.retention_protection(target uuid, at_time timestamptz) RETURNS text
LANGUAGE sql VOLATILE AS $$
 WITH RECURSIVE family(id) AS (
   SELECT target UNION SELECT b.bundle_artifact_id FROM artifacts.artifact_bundles b JOIN family f ON b.member_artifact_id=f.id
 ) SELECT CASE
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
CREATE FUNCTION artifacts.protect_retention_reference() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid; current artifacts.artifacts%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(126,1);
 IF TG_TABLE_NAME='result_selections' THEN target := NEW.artifact_id;
 ELSIF TG_TABLE_NAME='collection_memberships' THEN target := NEW.document_revision_id;
 ELSE target := NEW.input_artifact_id; END IF;
 SELECT * INTO current FROM artifacts.artifacts WHERE id=target FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'artifact_not_available'; END IF;
 IF current.disposition='Deletion Requested' AND current.deletion_origin='Policy' THEN
   UPDATE artifacts.artifacts SET disposition='Available',deletion_origin=NULL,deletion_requested_at=NULL,
     purge_eligible_at=NULL,resource_version=resource_version+1 WHERE id=target;
   INSERT INTO artifacts.retention_events(artifact_id,policy_revision,transition,reason,created_at)
   VALUES(target,'retention-v1','Cancelled','New selection or operation reference',clock_timestamp());
 ELSIF current.disposition <> 'Available' THEN RAISE EXCEPTION 'artifact_not_available'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER retention_selection BEFORE INSERT ON experiments.result_selections
 FOR EACH ROW EXECUTE FUNCTION artifacts.protect_retention_reference();
CREATE TRIGGER retention_input BEFORE INSERT ON execution.operation_runs
 FOR EACH ROW EXECUTE FUNCTION artifacts.protect_retention_reference();
CREATE TRIGGER retention_collection BEFORE INSERT ON collections.collection_memberships
 FOR EACH ROW EXECUTE FUNCTION artifacts.protect_retention_reference();
CREATE INDEX retention_candidates ON artifacts.artifacts(retention_since,id)
 WHERE retention_class IN ('Reproducible','UnselectedResult') AND disposition='Available';
WITH defaults(actions) AS (VALUES(ARRAY['OpenOwnerSession','GetPlatformStatus','GetClientCapabilities','GetSelectionRecommendation','GetOwnerActionRequest','CreateIngestionSession','FetchIngestionSource','UploadIngestionPayload','FinalizeIngestion','GetIngestionRequest','CreateDownloadGrant','DownloadArtifact','GetArtifact','RequestArtifactDeletion','RestoreArtifact','RepairArtifact','StartOperationRun','GetOperationRun','SubscribeOperationRunEvents','RequestOperationCancellation','ApproveDisclosurePlan','CreateEasyModeGrant','ListEasyModeGrants','RevokeEasyModeGrant','GetProviderCatalog','SetOwnerDefault','AttemptPdfRecovery','GetRecoveryAttempt','GetPartialRecoveryReport','PublishWorkflowDefinition','GetWorkflowDefinition','StartWorkflowRun','GetWorkflowRun','CancelWorkflowRun','HoldWorkflowRun','ResumeWorkflowRun','RerunWorkflowStep','RestoreWorkflowStepResult','ApplyResultSelection','CreateCollection','GetCollection','AddDocumentToCollection','RemoveDocumentFromCollection','RebuildCollectionIndex','ReconcileCollectionIndex','SearchCollection','CreateExperiment','GetExperiment','StartExperiment','CancelExperiment','CreateResultSelection','GetResultSelections','CreatePromotionProposal','GetPromotionProposal','ApplyOwnerPromotion','RegisterCorpusCase','GetCorpusRevision','CreateCorpusReport','GetCorpusReport','PublishCorpusReport','RecordCaseAdjudication','CreateBackup','GetBackup','ListBackups','RestoreBackup','GetRestore','ListRestores','HoldOperation','ResumeOperation','GetArtifactDisplay','UpdateArtifactDisplay']::text[])), eligible AS (
 SELECT i.id,g.id AS grant_id,p.id AS policy_id FROM security.client_identities i
 JOIN security.authorization_grants g ON g.client_identity_id=i.id
 JOIN security.authorization_policies p ON p.client_identity_id=i.id CROSS JOIN defaults d
 WHERE i.channel_kind='web' AND i.revoked_at IS NULL AND g.revoked_at IS NULL AND g.expires_at IS NULL AND p.revoked_at IS NULL
 AND i.channel_actions @> d.actions AND i.channel_actions <@ d.actions
 AND g.granted_actions @> d.actions AND g.granted_actions <@ d.actions
 AND p.allowed_actions @> d.actions AND p.allowed_actions <@ d.actions
), identities AS (
 UPDATE security.client_identities SET channel_actions=channel_actions || ARRAY['PinArtifact','UnpinArtifact']
 WHERE id IN (SELECT id FROM eligible) RETURNING id
), grants AS (
 UPDATE security.authorization_grants SET granted_actions=granted_actions || ARRAY['PinArtifact','UnpinArtifact']
 WHERE id IN (SELECT grant_id FROM eligible) RETURNING id
)
UPDATE security.authorization_policies SET allowed_actions=allowed_actions || ARRAY['PinArtifact','UnpinArtifact']
 WHERE id IN (SELECT policy_id FROM eligible);

-- Only explicitly registered Worker scratch directories, never a /tmp sweep.
CREATE TABLE execution.temporary_directories (
 path text PRIMARY KEY,
 scope text NOT NULL,
 attempt_id uuid NOT NULL REFERENCES execution.job_attempts(id),
 owner_pid integer NOT NULL,
 owner_started text NOT NULL,
 staging_keys text[] NOT NULL DEFAULT '{}',
 created_at timestamptz NOT NULL,
 checked_at timestamptz,
 cleaned_at timestamptz,
 cleanup_reason text
);
