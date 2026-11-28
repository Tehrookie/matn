export type PlatformAction =
  | "OpenOwnerSession"
  | "GetPlatformStatus"
  | "GetClientCapabilities"
  | "CreateIngestionSession"
  | "FetchIngestionSource"
  | "UploadIngestionPayload"
  | "FinalizeIngestion"
  | "GetIngestionRequest"
  | "CreateDownloadGrant"
  | "DownloadArtifact"
  | "GetArtifact"
  | "GetArtifactDisplay"
  | "UpdateArtifactDisplay"
  | "PinArtifact"
  | "UnpinArtifact"
  | "RequestArtifactDeletion"
  | "RestoreArtifact"
  | "RepairArtifact"
  | "StartOperationRun"
  | "GetOperationRunDiagnostics"
  | "GetOperationRun"
  | "SubscribeOperationRunEvents"
  | "RequestOperationCancellation"
  | "HoldOperation"
  | "ResumeOperation"
  | "ApproveDisclosurePlan"
  | "CreateEasyModeGrant"
  | "ListEasyModeGrants"
  | "RevokeEasyModeGrant"
  | "GetProviderCatalog"
  | "SetOwnerDefault"
  | "PurgeArtifactNow"
  | "AttemptPdfRecovery"
  | "GetRecoveryAttempt"
  | "GetPartialRecoveryReport"
  | "PublishWorkflowDefinition"
  | "GetWorkflowDefinition"
  | "StartWorkflowRun"
  | "GetWorkflowRun"
  | "CancelWorkflowRun"
  | "HoldWorkflowRun"
  | "ResumeWorkflowRun"
  | "RerunWorkflowStep"
  | "RestoreWorkflowStepResult"
  | "ApplyResultSelection"
  | "CreateCollection"
  | "GetCollection"
  | "AddDocumentToCollection"
  | "RemoveDocumentFromCollection"
  | "RebuildCollectionIndex"
  | "ReconcileCollectionIndex"
  | "SearchCollection"
  | "CreateExperiment"
  | "GetExperiment"
  | "StartExperiment"
  | "CancelExperiment"
  | "CreateManualReview"
  | "GetManualReview"
  | "RecordManualJudgment"
  | "CreateResultSelection"
  | "GetResultSelections"
  | "CreateSelectionRecommendation"
  | "GetSelectionRecommendation"
  | "CreateOwnerActionRequest"
  | "GetOwnerActionRequest"
  | "CreatePromotionProposal"
  | "GetPromotionProposal"
  | "ApplyOwnerPromotion"
  | "ApplyPlatformPromotion"
  | "RegisterCorpusCase"
  | "GetCorpusRevision"
  | "CreateCorpusReport"
  | "GetCorpusReport"
  | "PublishCorpusReport"
  | "RecordCaseAdjudication"
  | "CreateBackup"
  | "GetBackup"
  | "ListBackups"
  | "RestoreBackup"
  | "GetRestore"
  | "ListRestores";

export const hermesActions: readonly PlatformAction[] = [
  "OpenOwnerSession",
  "GetPlatformStatus",
  "GetClientCapabilities",
  "CreateIngestionSession",
  "UploadIngestionPayload",
  "FinalizeIngestion",
  "GetIngestionRequest",
  "CreateDownloadGrant",
  "DownloadArtifact",
  "GetArtifact",
  "StartOperationRun",
  "GetOperationRun",
  "RequestOperationCancellation",
  "SubscribeOperationRunEvents",
  "GetWorkflowDefinition",
  "StartWorkflowRun",
  "GetWorkflowRun",
  "CancelWorkflowRun",
  "HoldWorkflowRun",
  "ResumeWorkflowRun",
  "RerunWorkflowStep",
  "GetProviderCatalog",
  "GetExperiment",
  "GetResultSelections",
  "CreateSelectionRecommendation",
  "GetSelectionRecommendation",
  "CreateOwnerActionRequest",
  "GetOwnerActionRequest",
];

export interface AuthorizedClient {
  channelKind?: string;
  clientIdentityId: string;
  displayName?: string;
  authorizationGrantId: string;
  authorizationPolicyId?: string;
  causeChain: string[];
  availableActions: PlatformAction[];
}

export interface AuthorizedClientCredential extends AuthorizedClient {
  displayName: string;
}

export interface OwnerSessionReceipt {
  sessionToken: string;
  expiresAt: string;
  clientIdentity: {
    id: string;
    displayName: string;
  };
}

export interface ClientCapabilities {
  clientIdentityId: string;
  capabilities: PlatformAction[];
}

export interface PlatformAccess {
  authorizeClientCredential(input: {
    clientCredential: string;
    action: "OpenOwnerSession";
    causeChain: string[];
  }): Promise<AuthorizedClientCredential>;
  createOwnerSession(input: {
    client: AuthorizedClientCredential;
    clientCredential: string;
    idempotencyKey: string;
    sessionId: string;
    expiresAt: Date;
  }): Promise<OwnerSessionReceipt>;
  authorize(input: {
    sessionToken: string;
    action: PlatformAction;
    causeChain: string[];
  }): Promise<AuthorizedClient>;
  getClientCapabilities(client: AuthorizedClient): Promise<ClientCapabilities>;
}

export class AccessDeniedError extends Error {
  constructor(
    readonly code: "invalid_client_credential" | "invalid_owner_session" | "action_not_authorized",
  ) {
    super(code);
    this.name = "AccessDeniedError";
  }
}
