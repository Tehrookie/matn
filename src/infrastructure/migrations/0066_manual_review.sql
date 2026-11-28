-- Immutable review protocol and append-only judgment revisions, separate from Selection/Promotion.
CREATE TABLE experiments.manual_reviews (
  id uuid PRIMARY KEY,
  experiment_id uuid NOT NULL REFERENCES experiments.experiments(id),
  record jsonb NOT NULL
);
CREATE TABLE experiments.manual_judgments (
  sequence bigserial UNIQUE,
  id uuid PRIMARY KEY,
  review_id uuid NOT NULL REFERENCES experiments.manual_reviews(id),
  item_id text NOT NULL,
  supersedes uuid UNIQUE REFERENCES experiments.manual_judgments(id),
  record jsonb NOT NULL
);
CREATE UNIQUE INDEX manual_judgment_first ON experiments.manual_judgments(review_id,item_id) WHERE supersedes IS NULL;
-- Only exact, active, non-expiring factory Web authority is upgraded; custom reductions remain intact.
WITH defaults(actions) AS (VALUES(ARRAY['OpenOwnerSession','GetPlatformStatus','GetClientCapabilities','GetSelectionRecommendation','GetOwnerActionRequest','CreateIngestionSession','FetchIngestionSource','UploadIngestionPayload','FinalizeIngestion','GetIngestionRequest','CreateDownloadGrant','DownloadArtifact','GetArtifact','GetArtifactDisplay','UpdateArtifactDisplay','PinArtifact','UnpinArtifact','RequestArtifactDeletion','RestoreArtifact','RepairArtifact','StartOperationRun','GetOperationRun','SubscribeOperationRunEvents','RequestOperationCancellation','HoldOperation','ResumeOperation','ApproveDisclosurePlan','CreateEasyModeGrant','ListEasyModeGrants','RevokeEasyModeGrant','GetProviderCatalog','SetOwnerDefault','AttemptPdfRecovery','GetRecoveryAttempt','GetPartialRecoveryReport','PublishWorkflowDefinition','GetWorkflowDefinition','StartWorkflowRun','GetWorkflowRun','CancelWorkflowRun','HoldWorkflowRun','ResumeWorkflowRun','RerunWorkflowStep','RestoreWorkflowStepResult','ApplyResultSelection','CreateCollection','GetCollection','AddDocumentToCollection','RemoveDocumentFromCollection','RebuildCollectionIndex','ReconcileCollectionIndex','SearchCollection','CreateExperiment','GetExperiment','StartExperiment','CancelExperiment','CreateResultSelection','GetResultSelections','CreatePromotionProposal','GetPromotionProposal','ApplyOwnerPromotion','RegisterCorpusCase','GetCorpusRevision','CreateCorpusReport','GetCorpusReport','PublishCorpusReport','RecordCaseAdjudication','CreateBackup','GetBackup','ListBackups','RestoreBackup','GetRestore','ListRestores']::text[])), eligible AS (
 SELECT i.id,g.id AS grant_id,p.id AS policy_id FROM security.client_identities i
 JOIN security.authorization_grants g ON g.client_identity_id=i.id
 JOIN security.authorization_policies p ON p.client_identity_id=i.id CROSS JOIN defaults d
 WHERE i.channel_kind='web' AND i.revoked_at IS NULL AND g.revoked_at IS NULL AND g.expires_at IS NULL AND p.revoked_at IS NULL
 AND i.channel_actions @> d.actions AND i.channel_actions <@ d.actions
 AND g.granted_actions @> d.actions AND g.granted_actions <@ d.actions
 AND p.allowed_actions @> d.actions AND p.allowed_actions <@ d.actions
), identities AS (
 UPDATE security.client_identities SET channel_actions=channel_actions || ARRAY['CreateManualReview','GetManualReview','RecordManualJudgment']
 WHERE id IN (SELECT id FROM eligible) RETURNING id
), grants AS (
 UPDATE security.authorization_grants SET granted_actions=granted_actions || ARRAY['CreateManualReview','GetManualReview','RecordManualJudgment']
 WHERE id IN (SELECT grant_id FROM eligible) RETURNING id
)
UPDATE security.authorization_policies SET allowed_actions=allowed_actions || ARRAY['CreateManualReview','GetManualReview','RecordManualJudgment']
 WHERE id IN (SELECT policy_id FROM eligible);
