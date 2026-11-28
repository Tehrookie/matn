-- One typed sidecar per logical Artifact; absent historical rows read as empty.
CREATE TABLE artifacts.display_records (
  artifact_id uuid PRIMARY KEY REFERENCES artifacts.artifacts(id),
  display_name text NOT NULL DEFAULT '' CHECK (char_length(display_name) <= 200),
  tags text[] NOT NULL DEFAULT '{}' CHECK (cardinality(tags) <= 32),
  notes text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 8000),
  classifications text[] NOT NULL DEFAULT '{}' CHECK (cardinality(classifications) <= 32),
  updated_at timestamptz NOT NULL
);
-- Private command receipts, not authorization audit. Committed with the mutation,
-- so process loss before Control Plane completion cannot execute the edit twice.
CREATE TABLE artifacts.display_command_results (
  client_identity_id uuid NOT NULL REFERENCES security.client_identities(id),
  idempotency_key text NOT NULL,
  artifact_id uuid NOT NULL REFERENCES artifacts.artifacts(id),
  request_digest char(64) NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (client_identity_id, idempotency_key)
);
-- Extend only exact factory Web authority. Reduced/custom/expiring grants and
-- every non-Web channel (including Hermes) retain their existing authority.
WITH defaults(actions) AS (VALUES(ARRAY['OpenOwnerSession','GetPlatformStatus','GetClientCapabilities','GetSelectionRecommendation','GetOwnerActionRequest','CreateIngestionSession','FetchIngestionSource','UploadIngestionPayload','FinalizeIngestion','GetIngestionRequest','CreateDownloadGrant','DownloadArtifact','GetArtifact','RequestArtifactDeletion','RestoreArtifact','RepairArtifact','StartOperationRun','GetOperationRun','SubscribeOperationRunEvents','RequestOperationCancellation','ApproveDisclosurePlan','CreateEasyModeGrant','ListEasyModeGrants','RevokeEasyModeGrant','GetProviderCatalog','SetOwnerDefault','AttemptPdfRecovery','GetRecoveryAttempt','GetPartialRecoveryReport','PublishWorkflowDefinition','GetWorkflowDefinition','StartWorkflowRun','GetWorkflowRun','CancelWorkflowRun','HoldWorkflowRun','ResumeWorkflowRun','RerunWorkflowStep','RestoreWorkflowStepResult','ApplyResultSelection','CreateCollection','GetCollection','AddDocumentToCollection','RemoveDocumentFromCollection','RebuildCollectionIndex','ReconcileCollectionIndex','SearchCollection','CreateExperiment','GetExperiment','StartExperiment','CancelExperiment','CreateResultSelection','GetResultSelections','CreatePromotionProposal','GetPromotionProposal','ApplyOwnerPromotion','RegisterCorpusCase','GetCorpusRevision','CreateCorpusReport','GetCorpusReport','PublishCorpusReport','RecordCaseAdjudication','CreateBackup','GetBackup','ListBackups','RestoreBackup','GetRestore','ListRestores','HoldOperation','ResumeOperation']::text[])), eligible AS (
 SELECT i.id,g.id AS grant_id,p.id AS policy_id FROM security.client_identities i
 JOIN security.authorization_grants g ON g.client_identity_id=i.id
 JOIN security.authorization_policies p ON p.client_identity_id=i.id CROSS JOIN defaults d
 WHERE i.channel_kind='web' AND i.revoked_at IS NULL AND g.revoked_at IS NULL AND g.expires_at IS NULL AND p.revoked_at IS NULL
 AND i.channel_actions @> d.actions AND i.channel_actions <@ d.actions
 AND g.granted_actions @> d.actions AND g.granted_actions <@ d.actions
 AND p.allowed_actions @> d.actions AND p.allowed_actions <@ d.actions
), identities AS (
 UPDATE security.client_identities SET channel_actions=channel_actions || ARRAY['GetArtifactDisplay','UpdateArtifactDisplay']
 WHERE id IN (SELECT id FROM eligible) RETURNING id
), grants AS (
 UPDATE security.authorization_grants SET granted_actions=granted_actions || ARRAY['GetArtifactDisplay','UpdateArtifactDisplay']
 WHERE id IN (SELECT grant_id FROM eligible) RETURNING id
)
UPDATE security.authorization_policies SET allowed_actions=allowed_actions || ARRAY['GetArtifactDisplay','UpdateArtifactDisplay']
 WHERE id IN (SELECT policy_id FROM eligible);
