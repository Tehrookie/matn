-- Upgrade installations that applied the original 0041 schema. Never touch Hermes grants.
ALTER TABLE experiments.selection_recommendations ADD COLUMN IF NOT EXISTS case_id text;

-- Only exact, active, unexpired factory-default Owner channel grants are eligible.
-- Any custom/narrowed policy, grant, or channel ceiling remains untouched.
WITH defaults(channel_kind, actions) AS (VALUES
('web', ARRAY['OpenOwnerSession','GetPlatformStatus','GetClientCapabilities','CreateIngestionSession','FetchIngestionSource','UploadIngestionPayload','FinalizeIngestion','GetIngestionRequest','CreateDownloadGrant','DownloadArtifact','GetArtifact','RequestArtifactDeletion','RestoreArtifact','StartOperationRun','GetOperationRun','SubscribeOperationRunEvents','RequestOperationCancellation','ApproveDisclosurePlan','CreateEasyModeGrant','ListEasyModeGrants','RevokeEasyModeGrant','GetProviderCatalog','SetOwnerDefault','AttemptPdfRecovery','GetRecoveryAttempt','GetPartialRecoveryReport','PublishWorkflowDefinition','GetWorkflowDefinition','StartWorkflowRun','GetWorkflowRun','CancelWorkflowRun','HoldWorkflowRun','ResumeWorkflowRun','RerunWorkflowStep','RestoreWorkflowStepResult','ApplyResultSelection','CreateCollection','GetCollection','AddDocumentToCollection','RemoveDocumentFromCollection','RebuildCollectionIndex','ReconcileCollectionIndex','SearchCollection','CreateExperiment','GetExperiment','StartExperiment','CancelExperiment','CreateResultSelection','GetResultSelections','CreatePromotionProposal','GetPromotionProposal','ApplyOwnerPromotion','RegisterCorpusCase','GetCorpusRevision','CreateCorpusReport','GetCorpusReport','PublishCorpusReport','RecordCaseAdjudication']::text[]),
('telegram', ARRAY['OpenOwnerSession','GetPlatformStatus','GetClientCapabilities','CreateIngestionSession','UploadIngestionPayload','FinalizeIngestion','GetIngestionRequest','CreateDownloadGrant','DownloadArtifact','GetArtifact','StartOperationRun','GetOperationRun','RequestOperationCancellation','SubscribeOperationRunEvents','PublishWorkflowDefinition','GetWorkflowDefinition','StartWorkflowRun','GetWorkflowRun','CancelWorkflowRun','HoldWorkflowRun','ResumeWorkflowRun','RerunWorkflowStep','ApproveDisclosurePlan']::text[])
), eligible AS (
  SELECT identity.id, grant_record.id AS grant_id, policy.id AS policy_id
  FROM security.client_identities identity
  JOIN defaults ON defaults.channel_kind = identity.channel_kind
  JOIN security.authorization_grants grant_record ON grant_record.client_identity_id = identity.id
  JOIN security.authorization_policies policy ON policy.client_identity_id = identity.id
  WHERE identity.revoked_at IS NULL AND grant_record.revoked_at IS NULL
    AND grant_record.expires_at IS NULL AND policy.revoked_at IS NULL
    AND identity.channel_actions @> defaults.actions AND identity.channel_actions <@ defaults.actions
    AND grant_record.granted_actions @> defaults.actions AND grant_record.granted_actions <@ defaults.actions
    AND policy.allowed_actions @> defaults.actions AND policy.allowed_actions <@ defaults.actions
), identities AS (
  UPDATE security.client_identities SET channel_actions = array_cat(channel_actions,
    ARRAY['GetSelectionRecommendation', 'GetOwnerActionRequest']::text[])
  WHERE id IN (SELECT id FROM eligible) RETURNING id
), grants AS (
  UPDATE security.authorization_grants SET granted_actions = array_cat(granted_actions,
    ARRAY['GetSelectionRecommendation', 'GetOwnerActionRequest']::text[])
  WHERE id IN (SELECT grant_id FROM eligible) RETURNING id
), policies AS (
  UPDATE security.authorization_policies SET allowed_actions = array_cat(allowed_actions,
    ARRAY['GetSelectionRecommendation', 'GetOwnerActionRequest']::text[])
  WHERE id IN (SELECT policy_id FROM eligible) RETURNING id
)
INSERT INTO control_plane.audit_events
  (id, occurred_at, client_identity_id, authorization_grant_id, cause_chain, action, outcome)
SELECT gen_random_uuid(), now(), id, grant_id,
  ARRAY['migration:0042_hermes_review_repairs'], 'GetOwnerActionRequest', 'allowed'
FROM eligible;
