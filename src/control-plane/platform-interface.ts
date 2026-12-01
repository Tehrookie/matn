import { createListPagination, mapListWindow, PaginationError, type Page, type PageRequest } from "../shared/list-pagination.js";
import type { ListWindow, ListWindowResult } from "../shared/list-pagination.js";
import type { ManualReviewRecord, ManualJudgment } from "../experiments/manual-review.js";
import { transcriptionOverride } from "../execution/cloud-transcribe-models.js";
import { createHash } from "node:crypto";

import type { PlatformStatus, PlatformStatusQuery } from "./status.js";
import {
  AccessDeniedError,
  type AuthorizedClient,
  type ClientCapabilities,
  type OwnerSessionReceipt,
  type PlatformAccess,
  type PlatformAction,
} from "../security/access.js";
import { ArtifactError, type ArtifactDisplay, type createArtifactService } from "../artifacts/service.js";
import { IngestionError, IngestionFetchError, type createIngestionService } from "../ingestion/service.js";
import { ExecutionError, type CommandReceipt, type createExecutionService } from "../execution/service.js";
import { ProviderError, type createProviderService } from "../providers/service.js";
import { WorkflowError, type createWorkflowService, type WorkflowRunView, type ApplyResultSelectionReceipt } from "../workflows/service.js";
import { WorkflowValidationError } from "../workflows/workflow.js";
import { RetrievalError, type createRetrievalService } from "../retrieval/service.js";
import { EmbeddingSpaceMismatchError } from "../retrieval/embedding-space.js";
import { LexicalSpaceMismatchError, type LexicalSpace } from "../retrieval/lexical-space.js";
import type { RetrievalProfileName, SearchMode } from "../retrieval/profile.js";
import type {
  CollectionView,
  CollectionSummary,
  CollectionMembershipRecord,
  EmbeddingSpace,
  IndexGenerationRecord,
  ReconcileResult,
  RetrievalSearchResult,
} from "../retrieval/types.js";
import { ExperimentError, type createExperimentService } from "../experiments/service.js";
import { ExperimentValidationError } from "../experiments/manifest.js";
import type { ExperimentView, ResultSelectionRecord, SelectionRecommendationRecord } from "../experiments/types.js";
import type { PromotionPolicy, PromotionProposal } from "../experiments/promotion.js";
import {
  CorpusError,
  type CaseAdjudication,
  type CorpusAdjudicationDecision,
  type CorpusCaseMaterialization,
  type CorpusReport,
} from "../experiments/corpus.js";
import type { CorpusRevisionView } from "../experiments/service.js";
import { EasyModeError, type EasyModeGrant, type EasyModeRepository } from "../security/easy-mode.js";
import { BackupError, type BackupRecord, type createBackupService } from "../backup/service.js";
import { RestoreError, type createRestoreService } from "../backup/restore-service.js";
import type { RestoreRecord } from "../infrastructure/restore.js";

export interface RequestContext {
  causeChain: string[];
}

export interface OwnerActionRequestRecord {
  id: string;
  actionType: string;
  targetResource: string;
  proposedChange: Record<string, unknown>;
  reason: string;
  metadata?: Record<string, unknown> | undefined;
  requestedBy: string;
  authority: {
    clientIdentityId: string;
    clientDisplayName?: string | undefined;
    authorizationGrantId?: string | undefined;
  };
  status: "PendingOwnerReview" | "Approved" | "Rejected";
  createdAt: string;
  decidedAt?: string | undefined;
  decision?: "Approved" | "Rejected" | undefined;
  decisionReason?: string | undefined;
}

function authorizeCollectionView(view: CollectionView, actions: readonly PlatformAction[]): CollectionView {
  return { ...view, allowedActions: view.allowedActions.filter((action) => actions.includes(action as PlatformAction)) };
}

export type PublicRestoreRecord = Omit<RestoreRecord, "sourceBackupDirectory">;

function publicRestoreRecord(record: RestoreRecord): PublicRestoreRecord {
  const { sourceBackupDirectory: _path, ...view } = record;
  return view;
}

export interface PlatformInterface {
  openOwnerSession(input: {
    clientCredential: string;
    idempotencyKey: string;
    context: RequestContext;
  }): Promise<OwnerSessionReceipt>;
  getClientCapabilities(input: {
    sessionToken: string;
    context: RequestContext;
  }): Promise<ClientCapabilities>;
  getPlatformStatus(input: {
    sessionToken: string;
    context: RequestContext;
  }): Promise<PlatformStatus>;
  createIngestionSession(input: {
    sessionToken: string;
    idempotencyKey: string;
    originalName: string;
    declaredMediaType: string;
    expectedSizeBytes: number;
    expectedSha256: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createIngestionService>["createSession"]>;
  fetchIngestionSource(input: {
    sessionToken: string;
    idempotencyKey: string;
    sourceUrl: string;
    originalName: string;
    declaredMediaType: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createIngestionService>["fetch"]>;
  uploadIngestionPayload(input: {
    sessionToken: string;
    idempotencyKey: string;
    ingestionRequestId: string;
    content: AsyncIterable<Uint8Array>;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createIngestionService>["upload"]>;
  finalizeIngestion(input: {
    sessionToken: string;
    idempotencyKey: string;
    ingestionRequestId: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createIngestionService>["finalize"]>;
  attemptPdfRecovery(input: {
    sessionToken: string;
    idempotencyKey: string;
    ingestionRequestId: string;
    tool?: "pikepdf" | "qpdf";
    budget?: {
      timeoutMilliseconds?: number;
      maxMemoryBytes?: number;
      maxPages?: number;
    };
    context: RequestContext;
  }): Promise<Awaited<ReturnType<ReturnType<typeof createIngestionService>["attemptRecovery"]>> & { commandReceipt: CommandReceipt }>;
  getRecoveryAttempts(input: PageRequest & {
    sessionToken: string;
    ingestionRequestId: string;
    context: RequestContext;
  }): Promise<Page<import("../ingestion/service.js").RecoveryAttemptView>>;
  getRecoveryAttempt(input: {
    sessionToken: string;
    ingestionRequestId: string;
    recoveryAttemptId: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createIngestionService>["getRecoveryAttempt"]>;
  getPartialRecoveryReport(input: {
    sessionToken: string;
    ingestionRequestId: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createIngestionService>["getPartialRecoveryReport"]>;
  getIngestionRequest(input: {
    sessionToken: string;
    ingestionRequestId: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createIngestionService>["get"]>;
  createDownloadGrant(input: {
    sessionToken: string;
    idempotencyKey: string;
    artifactId: string;
    representation: "original";
    maximumBytes: number;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createArtifactService>["createDownloadGrant"]>;
  downloadArtifact(input: {
    sessionToken: string;
    downloadGrantId: string;
    downloadToken: string;
    range?: { start: number; endInclusive: number };
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createArtifactService>["download"]>;
  getArtifact(input: {
    sessionToken: string;
    artifactId: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createArtifactService>["get"]>;
  getArtifactDisplay(input: {
    sessionToken: string; artifactId: string; context: RequestContext;
  }): ReturnType<ReturnType<typeof createArtifactService>["getDisplay"]>;
  setArtifactPin(input: {
    sessionToken: string; idempotencyKey: string; artifactId: string; expectedVersion: number;
    pinned: boolean; context: RequestContext;
  }): ReturnType<ReturnType<typeof createArtifactService>["setPin"]>;
  previewArtifactRetention(input: { sessionToken: string; limit: number; context: RequestContext }): ReturnType<ReturnType<typeof createArtifactService>["previewRetention"]>;
  updateArtifactDisplay(input: {
    sessionToken: string; idempotencyKey: string; artifactId: string;
    expectedVersion: number; display: ArtifactDisplay; context: RequestContext;
  }): ReturnType<ReturnType<typeof createArtifactService>["updateDisplay"]>;
  requestArtifactDeletion(input: {
    sessionToken: string;
    idempotencyKey: string;
    artifactId: string;
    expectedVersion: number;
    reason: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createArtifactService>["requestDeletion"]>;
  restoreArtifact(input: {
    sessionToken: string;
    idempotencyKey: string;
    artifactId: string;
    expectedVersion: number;
    reason: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createArtifactService>["restore"]>;
  repairArtifact?(input: {
    sessionToken: string; idempotencyKey: string; artifactId: string;
    expectedVersion: number; payload: Buffer; context: RequestContext;
  }): ReturnType<ReturnType<typeof createArtifactService>["repairQuarantined"]>;
  purgeArtifactNow(input: {
    sessionToken: string;
    idempotencyKey: string;
    artifactId: string;
    expectedVersion: number;
    reason: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createArtifactService>["purgeNow"]>;
  startOperationRun(input: {
    sessionToken: string;
    idempotencyKey: string;
    capability: string;
    artifactId: string;
    transcription?: { mode: "local" | "cloud"; modelId?: string };
    priority?: import("../execution/admission-control.js").JobPriority;
    forceExecution?: boolean;
    profileRevisionId?: string;
    acceptPartial?: boolean;
    corrections?: import("../documents/document-ir.js").DocumentIrCorrection[];
    runOverride?: {
      providerRevisionId: string;
      settings: Record<string, unknown>;
    };
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createExecutionService>["start"]>;
  getOperationRun(input: {
    sessionToken: string;
    operationRunId: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createExecutionService>["get"]>;
  getOperationRunDiagnostics(input: {
    sessionToken: string; operationRunId: string; context: RequestContext;
  }): ReturnType<ReturnType<typeof createExecutionService>["diagnostics"]>;
  getOperationRunEvents(input: {
    sessionToken: string;
    operationRunId: string;
    afterSequence: number;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createExecutionService>["events"]>;
  controlOperation?(input: {
    sessionToken: string; idempotencyKey: string; operationRunId: string;
    type: "Hold" | "Resume"; expectedVersion: number; reason: string; context: RequestContext;
  }): Promise<import("../execution/service.js").OperationRunView & { commandReceipt: CommandReceipt }>;
  requestOperationCancellation(input: {
    disclosureDecision?: { nonce: string; expectedVersion: number } | undefined;
    sessionToken: string;
    idempotencyKey: string;
    operationRunId: string;
    reason: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createExecutionService>["cancel"]>;
  approveDisclosurePlan?(input: {
    sessionToken: string;
    idempotencyKey: string;
    operationRunId: string;
    nonce: string;
    expectedVersion: number;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createExecutionService>["approveDisclosure"]>;
  createEasyModeGrant?(input: {
    sessionToken: string; idempotencyKey: string; providerRevisionId: string;
    capability: "ExtractDigitalPdf"; dataCategory: "application/pdf";
    destination?: string; region?: string; expiresAt: string | null;
    context: RequestContext;
  }): Promise<EasyModeGrant & { commandReceipt: CommandReceipt }>;
  listEasyModeGrants?(input: PageRequest & { sessionToken: string; context: RequestContext }): Promise<Page<EasyModeGrant>>;
  getEasyModeGrant?(input: { sessionToken: string; grantId: string;
    context: RequestContext }): Promise<EasyModeGrant>;
  revokeEasyModeGrant?(input: { sessionToken: string; idempotencyKey: string;
    grantId: string; context: RequestContext }): Promise<EasyModeGrant & { commandReceipt: CommandReceipt }>;
  getProviderCatalog(input: {
    sessionToken: string;
    capability: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createProviderService>["getCatalog"]>;
  setOwnerDefault(input: {
    sessionToken: string;
    idempotencyKey: string;
    capability: string;
    providerRevisionId: string;
    expectedRevision: number;
    reason: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createProviderService>["setOwnerDefault"]>;
  publishWorkflowDefinition(input: {
    sessionToken: string;
    idempotencyKey: string;
    definitionId?: string;
    displayName: string;
    description?: string;
    definition: import("../workflows/workflow.js").WorkflowDefinitionPayload;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createWorkflowService>["publishDefinition"]>;
  getWorkflowDefinition(input: {
    sessionToken: string;
    definitionId: string;
    revision?: number;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createWorkflowService>["getDefinition"]>;
  startWorkflowRun(input: {
    sessionToken: string;
    idempotencyKey: string;
    workflowDefinitionId: string;
    revision?: number;
    inputs: Record<string, string>;
    policies?: Record<string, unknown>;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createWorkflowService>["start"]>;
  getWorkflowRun(input: {
    sessionToken: string;
    workflowRunId: string;
    context: RequestContext;
  }): ReturnType<ReturnType<typeof createWorkflowService>["get"]>;
  cancelWorkflowRun(input: {
    sessionToken: string;
    idempotencyKey: string;
    workflowRunId: string;
    reason?: string;
    context: RequestContext;
  }): Promise<WorkflowRunView & { commandReceipt: CommandReceipt }>;
  holdWorkflowRun(input: {
    sessionToken: string;
    idempotencyKey: string;
    workflowRunId: string;
    atStepId?: string;
    reason?: string;
    context: RequestContext;
  }): Promise<WorkflowRunView & { commandReceipt: CommandReceipt }>;
  resumeWorkflowRun(input: {
    sessionToken: string;
    idempotencyKey: string;
    workflowRunId: string;
    context: RequestContext;
  }): Promise<WorkflowRunView & { commandReceipt: CommandReceipt }>;
  rerunWorkflowStep(input: {
    sessionToken: string;
    idempotencyKey: string;
    workflowRunId: string;
    stepId: string;
    context: RequestContext;
  }): Promise<WorkflowRunView & { commandReceipt: CommandReceipt }>;
  restoreWorkflowStepResult(input: {
    sessionToken: string;
    idempotencyKey: string;
    workflowRunId: string;
    stepId: string;
    targetGeneration?: number;
    context: RequestContext;
  }): Promise<WorkflowRunView & { commandReceipt: CommandReceipt }>;
  applyResultSelection(input: {
    sessionToken: string;
    idempotencyKey: string;
    workflowRunId: string;
    stepId: string;
    selectionId: string;
    reason: string;
    context: RequestContext;
  }): Promise<ApplyResultSelectionReceipt>;
  createCollection(input: {
    sessionToken: string;
    idempotencyKey: string;
    name: string;
    description?: string;
    context: RequestContext;
  }): Promise<CollectionView & { commandReceipt: CommandReceipt }>;
  getCollection(input: {
    sessionToken: string;
    collectionId: string;
    context: RequestContext;
  }): Promise<CollectionView>;
  listCollections(input: {
    sessionToken: string;
    context: RequestContext;
  }): Promise<{ collections: CollectionSummary[] }>;
  addDocumentToCollection(input: {
    sessionToken: string;
    idempotencyKey: string;
    collectionId: string;
    documentRevisionId: string;
    expectedRevision?: number;
    embeddingSpace?: EmbeddingSpace;
    lexicalSpace?: LexicalSpace;
    context: RequestContext;
  }): Promise<{ collection: CollectionView; membership: CollectionMembershipRecord; commandReceipt: CommandReceipt }>;
  rebuildCollectionIndex(input: {
    sessionToken: string;
    idempotencyKey: string;
    collectionId: string;
    expectedRevision?: number;
    embeddingSpace?: EmbeddingSpace;
    lexicalSpace?: LexicalSpace;
    context: RequestContext;
  }): Promise<{ indexGeneration: IndexGenerationRecord; commandReceipt: CommandReceipt }>;
  removeDocumentFromCollection(input: {
    sessionToken: string;
    idempotencyKey: string;
    collectionId: string;
    membershipId: string;
    expectedRevision?: number;
    context: RequestContext;
  }): Promise<{ collection: CollectionView; membership: CollectionMembershipRecord; commandReceipt: CommandReceipt }>;
  reconcileCollectionIndex(input: {
    sessionToken: string;
    idempotencyKey: string;
    collectionId: string;
    context: RequestContext;
  }): Promise<{ reconciliation: ReconcileResult; commandReceipt: CommandReceipt }>;
  searchCollection(input: {
    signal?: AbortSignal;
    sessionToken: string;
    collectionId: string;
    query: string;
    limit?: number;
    profile?: RetrievalProfileName;
    mode?: SearchMode;
    enableRerank?: boolean;
    minimumVectorScore?: number;
    embeddingSpace?: EmbeddingSpace;
    lexicalSpace?: LexicalSpace;
    requireCurrent?: boolean;
    context: RequestContext;
  }): Promise<RetrievalSearchResult>;
  createExperiment(input: {
    sessionToken: string;
    idempotencyKey: string;
    manifest: unknown;
    context: RequestContext;
  }): Promise<ExperimentView & { commandReceipt: CommandReceipt }>;
  getExperiment(input: PageRequest & {
    sessionToken: string;
    experimentId: string;
    context: RequestContext;
  }): Promise<ExperimentView>;
  startExperiment(input: {
    sessionToken: string;
    idempotencyKey: string;
    experimentId: string;
    context: RequestContext;
  }): Promise<ExperimentView & { commandReceipt: CommandReceipt }>;
  cancelExperiment(input: {
    sessionToken: string;
    idempotencyKey: string;
    experimentId: string;
    reason?: string;
    context: RequestContext;
  }): Promise<ExperimentView & { commandReceipt: CommandReceipt }>;
  createManualReview(input: { sessionToken: string; idempotencyKey: string; experimentId: string; protocol: unknown; context: RequestContext }): Promise<ManualReviewRecord & { commandReceipt: CommandReceipt }>;
  getManualReview(input: PageRequest & { sessionToken: string; reviewId: string; itemId?: string; context: RequestContext }): Promise<Awaited<ReturnType<ReturnType<typeof createExperimentService>["getManualReview"]>> & { nextCursor?: string | null }>;
  recordManualJudgment(input: { sessionToken: string; idempotencyKey: string; reviewId: string; judgment: unknown; context: RequestContext }): Promise<ManualJudgment & { commandReceipt: CommandReceipt }>;
  createResultSelection(input: {
    sessionToken: string;
    idempotencyKey: string;
    experimentId: string;
    trialId?: string;
    variantId: string;
    caseId?: string;
    artifactId: string;
    workflowOutputName?: string;
    targetPurpose: string;
    reason: string;
    notes?: string;
    context: RequestContext;
  }): Promise<ResultSelectionRecord & { commandReceipt: CommandReceipt }>;
  getResultSelections(input: PageRequest & {
    sessionToken: string;
    experimentId: string;
    context: RequestContext;
  }): Promise<Page<ResultSelectionRecord>>;
  createSelectionRecommendation?(input: {
    sessionToken: string;
    idempotencyKey: string;
    experimentId: string;
    variantId: string;
    trialId?: string;
    caseId?: string;
    artifactId: string;
    targetPurpose: string;
    reason: string;
    metrics?: Record<string, number>;
    confidence?: number;
    notes?: string;
    context: RequestContext;
  }): Promise<SelectionRecommendationRecord & { commandReceipt: CommandReceipt }>;
  getSelectionRecommendation?(input: {
    sessionToken: string;
    experimentId: string;
    recommendationId: string;
    context: RequestContext;
  }): Promise<SelectionRecommendationRecord>;
  getSelectionRecommendations?(input: PageRequest & {
    sessionToken: string;
    experimentId: string;
    context: RequestContext;
  }): Promise<Page<SelectionRecommendationRecord>>;
  createOwnerActionRequest?(input: {
    sessionToken: string;
    idempotencyKey: string;
    actionType: string;
    targetResource: string;
    proposedChange: Record<string, unknown>;
    reason: string;
    metadata?: Record<string, unknown>;
    context: RequestContext;
  }): Promise<OwnerActionRequestRecord & { commandReceipt: CommandReceipt }>;
  getOwnerActionRequest?(input: {
    sessionToken: string;
    requestId: string;
    context: RequestContext;
  }): Promise<OwnerActionRequestRecord>;
  listOwnerActionRequests?(input: PageRequest & {
    sessionToken: string;
    status?: string;
    context: RequestContext;
  }): Promise<Page<OwnerActionRequestRecord>>;
  createPromotionProposal(input: {
    sessionToken: string; idempotencyKey: string; selectionId: string;
    policy: PromotionPolicy; context: RequestContext;
  }): Promise<PromotionProposal & { commandReceipt: CommandReceipt }>;
  getPromotionProposal(input: {
    sessionToken: string; proposalId: string; context: RequestContext;
  }): Promise<PromotionProposal>;
  applyPromotion(input: {
    sessionToken: string; idempotencyKey: string; proposalId: string;
    scope: "Owner" | "Platform"; expectedRevision: number;
    reason: string; confirmed: boolean; overrideReason?: string; context: RequestContext;
  }): Promise<Awaited<ReturnType<ReturnType<typeof createProviderService>["applyPromotion"]>> & { commandReceipt: CommandReceipt }>;
  getCorpusRevision(input: {
    sessionToken: string; corpusId: string; revision?: string; context: RequestContext;
  }): Promise<CorpusRevisionView>;
  registerCorpusCase(input: {
    sessionToken: string; idempotencyKey: string; corpusId: string; revision: string;
    caseId: string; inputArtifactId: string; context: RequestContext;
  }): Promise<CorpusCaseMaterialization & { commandReceipt: CommandReceipt }>;
  createCorpusReport(input: {
    sessionToken: string; idempotencyKey: string; corpusId: string; revision: string;
    experimentId: string; adjudicationSourceReportId?: string; context: RequestContext;
  }): Promise<CorpusReport & { commandReceipt: CommandReceipt }>;
  getCorpusReport(input: {
    sessionToken: string; reportId: string; context: RequestContext;
  }): Promise<CorpusReport>;
  publishCorpusReport(input: {
    sessionToken: string; idempotencyKey: string; reportId: string; reviewRationale: string; context: RequestContext;
  }): Promise<CorpusReport & { commandReceipt: CommandReceipt }>;
  recordCaseAdjudication(input: {
    sessionToken: string; idempotencyKey: string; reportId: string; anomalyId: string;
    decision: CorpusAdjudicationDecision; rationale: string;
    resultingCorpusRevision?: string; supersedesAdjudicationId?: string; context: RequestContext;
  }): Promise<CaseAdjudication & { commandReceipt: CommandReceipt }>;
  createBackup?(input: {
    sessionToken: string;
    idempotencyKey: string;
    backupDirectory?: string | undefined;
    recoveryKey?: string | undefined;
    context: RequestContext;
  }): Promise<{ backup: BackupRecord; commandReceipt: CommandReceipt }>;
  getBackup?(input: {
    sessionToken: string;
    backupId: string;
    context: RequestContext;
  }): Promise<BackupRecord>;
  listBackups?(input: PageRequest & {
    sessionToken: string;
    limit?: number | undefined;
    context: RequestContext;
  }): Promise<Page<BackupRecord>>;
  restoreBackup?(input: {
    sessionToken: string;
    idempotencyKey: string;
    backupId?: string | undefined;
    backupDirectory?: string | undefined;
    recoveryKey?: string | undefined;
    targetDatabasePool?: import("pg").Pool | undefined;
    targetPayloadStorageRoot?: string | undefined;
    context: RequestContext;
  }): Promise<{ restore: PublicRestoreRecord; commandReceipt: CommandReceipt }>;
  getRestore?(input: {
    sessionToken: string;
    restoreId: string;
    context: RequestContext;
  }): Promise<PublicRestoreRecord>;
  listRestores?(input: PageRequest & {
    sessionToken: string;
    limit?: number | undefined;
    context: RequestContext;
  }): Promise<Page<PublicRestoreRecord>>;
}

export interface CommandReceiptRecord {
  resourceId: string;
  expiresAt: Date;
  commandId?: string;
  correlationId?: string;
  requestDigest?: string;
  result?: unknown;
}

export type CommandType =
  | "OpenOwnerSession"
  | "CreateIngestionSession"
  | "FetchIngestionSource"
  | "UploadIngestionPayload"
  | "FinalizeIngestion"
  | "CreateDownloadGrant"
  | "RequestArtifactDeletion"
  | "RestoreArtifact"
  | "RepairArtifact"
  | "UpdateArtifactDisplay"
  | "PinArtifact"
  | "UnpinArtifact"
  | "StartOperationRun"
  | "HoldOperation"
  | "ResumeOperation"
  | "RequestOperationCancellation"
  | "ApproveDisclosurePlan"
  | "CreateEasyModeGrant"
  | "RevokeEasyModeGrant"
  | "SetOwnerDefault"
  | "PurgeArtifactNow"
  | "AttemptPdfRecovery"
  | "PublishWorkflowDefinition"
  | "StartWorkflowRun"
  | "CancelWorkflowRun"
  | "HoldWorkflowRun"
  | "ResumeWorkflowRun"
  | "RerunWorkflowStep"
  | "RestoreWorkflowStepResult"
  | "ApplyResultSelection"
  | "CreateCollection"
  | "AddDocumentToCollection"
  | "RemoveDocumentFromCollection"
  | "RebuildCollectionIndex"
  | "ReconcileCollectionIndex"
  | "CreateExperiment"
  | "StartExperiment"
  | "CancelExperiment"
  | "CreateManualReview"
  | "RecordManualJudgment"
  | "CreateResultSelection"
  | "CreateSelectionRecommendation"
  | "CreateOwnerActionRequest"
  | "CreatePromotionProposal"
  | "ApplyOwnerPromotion"
  | "ApplyPlatformPromotion"
  | "RegisterCorpusCase"
  | "GetCorpusRevision"
  | "CreateCorpusReport"
  | "GetCorpusReport"
  | "PublishCorpusReport"
  | "RecordCaseAdjudication"
  | "CreateBackup"
  | "RestoreBackup";

export class IdempotencyKeyConflictError extends Error {
  readonly code = "idempotency_key_conflict";
}

export interface CommandProblem {
  code: string;
  message: string;
  ingestionRequestId?: string;
  current?: unknown;
}

export interface CommandRejection {
  rejected: true;
  commandReceipt: CommandReceipt;
  problem: CommandProblem;
}

export class RejectedCommandError extends Error {
  constructor(readonly rejection: CommandRejection) {
    super(rejection.problem.code);
  }
}

export interface ControlPlaneRepository {
  resolveCommand(input: {
    clientIdentityId: string;
    commandType: CommandType;
    idempotencyKey: string;
    resourceId: string;
    expiresAt: Date;
    createdAt: Date;
    commandId?: string;
    correlationId?: string;
    requestDigest?: string;
  }): Promise<CommandReceiptRecord>;
  completeCommand(input: {
    clientIdentityId: string;
    commandType: CommandType;
    idempotencyKey: string;
    resourceId: string;
    result: unknown;
  }): Promise<unknown>;
  createOwnerActionRequest?(request: OwnerActionRequestRecord): Promise<void>;
  getOwnerActionRequest?(id: string): Promise<OwnerActionRequestRecord | null>;
  listOwnerActionRequestsPage?(status: string | undefined, window: ListWindow): Promise<ListWindowResult<OwnerActionRequestRecord>>;
  listOwnerActionRequests?(status?: string): Promise<OwnerActionRequestRecord[]>;
}

export function createRequestContext(
  parentCauseId: string | undefined,
  createId: () => string,
): RequestContext {
  const validParent = parentCauseId
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parentCauseId)
    ? parentCauseId
    : undefined;
  return {
    causeChain: validParent ? [validParent, createId()] : [createId()],
  };
}

function commandDigest(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function acceptedCommandReceipt(input: {
  commandId: string;
  correlationId: string;
  resourceType: string;
  resourceId: string;
  queryHref: string;
}): CommandReceipt {
  return {
    schemaVersion: "command-receipt-v1",
    commandId: input.commandId,
    correlationId: input.correlationId,
    status: "Accepted",
    resource: {
      type: input.resourceType,
      id: input.resourceId,
      queryHref: input.queryHref,
    },
  };
}

function safeCommandProblem(error: unknown): CommandProblem | null {
  if (error instanceof EasyModeError) return {
    code: error.code, message: "The Easy Mode grant could not be changed.",
  };
  if (error instanceof IngestionFetchError) return {
    code: error.code,
    message: "The remote source could not be fetched safely.",
    ingestionRequestId: error.ingestionRequestId,
  };
  if (error instanceof IngestionError && error.code !== "fetch_in_progress") return {
    code: error.code,
    message: "The Ingestion Request could not be processed.",
    ...(error.ingestionRequestId ? { ingestionRequestId: error.ingestionRequestId } : {}),
  };
  if (error instanceof ArtifactError) return {
    code: error.code,
    message: "The Artifact action could not be processed.",
    ...(error.current === undefined ? {} : { current: error.current }),
  };
  if (error instanceof ExecutionError) return {
    code: error.code,
    message: error.code === "artifact_not_available"
      ? "An available PDF Artifact is required."
      : error.code === "partial_output_not_accepted"
      ? "Partial output is not accepted for this operation without acceptPartial: true."
      : "The Operation Run could not be processed.",
  };
  if (error instanceof ProviderError) return {
    code: error.code,
    message: "The Provider configuration action could not be processed.",
    ...(error.current === undefined ? {} : { current: error.current }),
  };
  if (error instanceof WorkflowValidationError) return {
    code: error.code,
    message: "The Workflow Definition is invalid.",
  };
  if (error instanceof WorkflowError) return {
    code: error.code,
    message: "The Workflow action could not be processed.",
  };
  if (error instanceof EmbeddingSpaceMismatchError) return {
    code: error.code,
    message: error.message,
  };
  if (error instanceof RetrievalError) return {
    code: error.code,
    message: error.message,
  };
  if (error instanceof ExperimentValidationError) return {
    code: error.code,
    message: error.message,
  };
  if (error instanceof ExperimentError) return {
    code: error.code,
    message: error.message,
  };
  if (error instanceof CorpusError) return {
    code: error.code,
    message: error.message,
  };
  if (error instanceof BackupError) return {
    code: error.code,
    message: error.message,
    ...(error.details ? { details: error.details } : {}),
  };
  if (error instanceof RestoreError) return {
    code: error.code,
    message: error.message,
    ...(error.details ? { details: error.details } : {}),
  };
  return null;
}

export function createPlatformInterface(dependencies: {
  access: PlatformAccess;
  queryStatus: PlatformStatusQuery;
  repository: ControlPlaneRepository;
  clock: () => Date;
  createId: () => string;
  ingestion: ReturnType<typeof createIngestionService>;
  artifacts: ReturnType<typeof createArtifactService>;
  execution: ReturnType<typeof createExecutionService>;
  providers: ReturnType<typeof createProviderService>;
  workflows: ReturnType<typeof createWorkflowService>;
  retrieval: ReturnType<typeof createRetrievalService>;
  experiments: ReturnType<typeof createExperimentService>;
  backup: ReturnType<typeof createBackupService>;
  restore?: ReturnType<typeof createRestoreService>;
  easyMode?: EasyModeRepository;
  paginationKey?: Buffer;
  ownerSessionLifetimeMilliseconds?: number;
}): PlatformInterface {
  const paginate = createListPagination(dependencies.paginationKey, dependencies.clock);
  const ownerSessionLifetimeMilliseconds = dependencies.ownerSessionLifetimeMilliseconds
    ?? 15 * 60 * 1_000;

  /**
   * The authority recorded on a decision is always derived from the authorized Client
   * Identity acting within the Owner Session, never from anything the client sent.
   */
  function decisionAuthority(client: AuthorizedClient) {
    return {
      clientIdentityId: client.clientIdentityId,
      ...(client.displayName ? { clientDisplayName: client.displayName } : {}),
      authorizationGrantId: client.authorizationGrantId,
    };
  }

  async function completeCommandResult<T extends object>(input: {
    clientIdentityId: string;
    commandType: CommandType;
    idempotencyKey: string;
    command: CommandReceiptRecord;
    correlationId: string;
    resourceType: string;
    queryHref: string;
    result: T;
    persist?: (result: T & { commandReceipt: CommandReceipt }) => unknown;
    restore?: (stored: unknown) => Promise<T & { commandReceipt: CommandReceipt }>;
  }): Promise<T & { commandReceipt: CommandReceipt }> {
    const result = {
      ...input.result,
      commandReceipt: acceptedCommandReceipt({
        commandId: input.command.commandId ?? input.command.resourceId,
        correlationId: input.command.correlationId ?? input.correlationId,
        resourceType: input.resourceType,
        resourceId: input.command.resourceId,
        queryHref: input.queryHref,
      }),
    };
    const stored = await dependencies.repository.completeCommand({
      clientIdentityId: input.clientIdentityId,
      commandType: input.commandType,
      idempotencyKey: input.idempotencyKey,
      resourceId: input.command.resourceId,
      result: input.persist ? input.persist(result) : result,
    });
    const winningResult = replayedCommandResult<typeof result>(stored);
    return input.restore ? input.restore(winningResult) : winningResult;
  }

  function replayedCommandResult<T>(result: unknown): T {
    if (
      typeof result === "object" && result !== null
      && "rejected" in result && result.rejected === true
      && "commandReceipt" in result && "problem" in result
    ) throw new RejectedCommandError(result as CommandRejection);
    return result as T;
  }

  async function executeAcceptedCommand<T extends object>(input: {
    clientIdentityId: string;
    commandType: CommandType;
    idempotencyKey: string;
    command: CommandReceiptRecord;
    correlationId: string;
    resourceType: string;
    queryHref: string;
    execute: () => Promise<T>;
    persist?: (result: T & { commandReceipt: CommandReceipt }) => unknown;
    restore?: (stored: unknown) => Promise<T & { commandReceipt: CommandReceipt }>;
  }): Promise<T & { commandReceipt: CommandReceipt }> {
    if (input.command.result !== undefined) {
      const replayed = replayedCommandResult<T & { commandReceipt: CommandReceipt }>(input.command.result);
      return input.restore ? input.restore(replayed) : replayed;
    }
    try {
      return await completeCommandResult({ ...input, result: await input.execute() });
    } catch (error) {
      const problem = safeCommandProblem(error);
      if (!problem) throw error;
      const rejection: CommandRejection = {
        rejected: true,
        commandReceipt: {
          ...acceptedCommandReceipt({
            commandId: input.command.commandId ?? input.command.resourceId,
            correlationId: input.command.correlationId ?? input.correlationId,
            resourceType: input.resourceType,
            resourceId: input.command.resourceId,
            queryHref: input.queryHref,
          }),
          status: "Rejected",
        },
        problem,
      };
      const stored = await dependencies.repository.completeCommand({
        clientIdentityId: input.clientIdentityId,
        commandType: input.commandType,
        idempotencyKey: input.idempotencyKey,
        resourceId: input.command.resourceId,
        result: rejection,
      });
      return replayedCommandResult<T & { commandReceipt: CommandReceipt }>(stored);
    }
  }

  async function executeArtifactCommand<T extends object>(input: {
    sessionToken: string;
    action: Extract<PlatformAction, "RequestArtifactDeletion" | "RestoreArtifact" | "RepairArtifact" | "PurgeArtifactNow" | "UpdateArtifactDisplay" | "PinArtifact" | "UnpinArtifact">;
    commandType: Extract<CommandType, "RequestArtifactDeletion" | "RestoreArtifact" | "RepairArtifact" | "PurgeArtifactNow" | "UpdateArtifactDisplay" | "PinArtifact" | "UnpinArtifact">;
    idempotencyKey: string;
    artifactId: string;
    expectedVersion: number;
    requestPayload: unknown;
    context: RequestContext;
    execute: (clientIdentityId: string, artifactId: string, availableActions: PlatformAction[]) => Promise<T>;
  }): Promise<T> {
    const client = await dependencies.access.authorize({
      sessionToken: input.sessionToken,
      action: input.action,
      causeChain: input.context.causeChain,
    });
    const now = dependencies.clock();
    const correlationId = input.context.causeChain[0] ?? dependencies.createId();
    const command = await dependencies.repository.resolveCommand({
      clientIdentityId: client.clientIdentityId,
      commandType: input.commandType,
      idempotencyKey: input.idempotencyKey,
      resourceId: input.artifactId,
      commandId: dependencies.createId(),
      correlationId,
      requestDigest: commandDigest(input.requestPayload),
      expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
      createdAt: now,
    });
    return executeAcceptedCommand({
      clientIdentityId: client.clientIdentityId,
      commandType: input.commandType,
      idempotencyKey: input.idempotencyKey,
      command,
      correlationId,
      resourceType: "Artifact",
      queryHref: "/artifacts/" + command.resourceId,
      execute: () => input.execute(client.clientIdentityId, command.resourceId, client.availableActions),
    }) as Promise<T>;
  }

  return {
    async openOwnerSession({ clientCredential, idempotencyKey, context }) {
      const client = await dependencies.access.authorizeClientCredential({
        clientCredential,
        action: "OpenOwnerSession",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "OpenOwnerSession",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest({}),
        expiresAt: new Date(now.getTime() + ownerSessionLifetimeMilliseconds),
        createdAt: now,
      });
      const session = await dependencies.access.createOwnerSession({
        client,
        clientCredential,
        idempotencyKey,
        sessionId: command.resourceId,
        expiresAt: command.expiresAt,
      });
      return {
        ...session,
        commandReceipt: acceptedCommandReceipt({
          commandId: command.commandId ?? command.resourceId,
          correlationId: command.correlationId ?? correlationId,
          resourceType: "OwnerSession",
          resourceId: command.resourceId,
          queryHref: "/client/capabilities",
        }),
      };
    },

    async getClientCapabilities({ sessionToken, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "GetClientCapabilities",
        causeChain: context.causeChain,
      });
      return dependencies.access.getClientCapabilities(client);
    },

    async getPlatformStatus({ sessionToken, context }) {
      await dependencies.access.authorize({
        sessionToken,
        action: "GetPlatformStatus",
        causeChain: context.causeChain,
      });
      return dependencies.queryStatus();
    },

    async getProviderCatalog({ sessionToken, capability, context }) {
      await dependencies.access.authorize({
        sessionToken,
        action: "GetProviderCatalog",
        causeChain: context.causeChain,
      });
      return dependencies.providers.getCatalog({ capability });
    },

    async setOwnerDefault({
      sessionToken,
      idempotencyKey,
      capability,
      providerRevisionId,
      expectedRevision,
      reason,
      context,
    }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "SetOwnerDefault",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const request = { capability, providerRevisionId, expectedRevision, reason };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "SetOwnerDefault",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(request),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "SetOwnerDefault",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "OwnerDefault",
        queryHref: "/provider-catalog?capability=" + encodeURIComponent(capability),
        execute: () => dependencies.providers.setOwnerDefault({
          id: command.resourceId,
          ...request,
        }),
      });
    },

    async startOperationRun({
      sessionToken,
      idempotencyKey,
      capability,
      artifactId,
      priority,
      forceExecution,
      profileRevisionId,
      corrections,
      runOverride,
      transcription,
      acceptPartial,
      context,
    }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "StartOperationRun",
        causeChain: context.causeChain,
      });
      runOverride = transcriptionOverride({ capability,
        ...(transcription ? { transcription } : {}), ...(profileRevisionId ? { profileRevisionId } : {}),
        ...(runOverride ? { runOverride } : {}) });
      const now = dependencies.clock();
      const requestDigest = createHash("sha256")
        .update(JSON.stringify({
          artifactId,
          capability,
          priority: priority ?? "Normal",
          forceExecution: forceExecution ?? false,
          profileRevisionId,
          corrections,
          runOverride,
          transcription,
          acceptPartial,
        }))
        .digest("hex");
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const causationId = context.causeChain.at(-1) ?? correlationId;
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "StartOperationRun",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest,
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "StartOperationRun",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "OperationRun",
        queryHref: "/operation-runs/" + command.resourceId,
        execute: () => dependencies.execution.start({
          clientIdentityId: client.clientIdentityId,
          operationRunId: command.resourceId,
          capability,
          artifactId,
          priority: priority ?? "Normal",
          forceExecution: forceExecution ?? false,
          ...(profileRevisionId ? { profileRevisionId } : {}),
          ...(acceptPartial !== undefined ? { acceptPartial } : {}),
          ...(corrections ? { corrections } : {}),
          ...(runOverride ? { runOverride } : {}),
          commandId: command.commandId ?? dependencies.createId(),
          causality: {
            correlationId: command.correlationId ?? correlationId,
            causationId,
          },
          availableActions: client.availableActions,
        }),
      });
    },

    async getOperationRun({ sessionToken, operationRunId, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "GetOperationRun",
        causeChain: context.causeChain,
      });
      return dependencies.execution.get({
        ownerObservation: client.channelKind === "web",
        clientIdentityId: client.clientIdentityId,
        operationRunId,
        availableActions: client.availableActions,
      });
    },

    async getOperationRunDiagnostics({ sessionToken, operationRunId, context }) {
      const client = await dependencies.access.authorize({ sessionToken,
        action: "GetOperationRunDiagnostics", causeChain: context.causeChain });
      return dependencies.execution.diagnostics({ clientIdentityId: client.clientIdentityId, operationRunId });
    },

    async getOperationRunEvents({ sessionToken, operationRunId, afterSequence, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "SubscribeOperationRunEvents",
        causeChain: context.causeChain,
      });
      return dependencies.execution.events({
        clientIdentityId: client.clientIdentityId,
        operationRunId,
        afterSequence,
      });
    },

    async controlOperation({ sessionToken, idempotencyKey, operationRunId, type, expectedVersion, reason, context }) {
      const action = type === "Hold" ? "HoldOperation" : "ResumeOperation";
      const client = await dependencies.access.authorize({ sessionToken, action, causeChain: context.causeChain });
      const now = dependencies.clock(), correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({ clientIdentityId: client.clientIdentityId,
        commandType: action, idempotencyKey, resourceId: operationRunId, commandId: dependencies.createId(), correlationId,
        requestDigest: commandDigest({ operationRunId, type, expectedVersion, reason }),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60_000), createdAt: now });
      return executeAcceptedCommand({ clientIdentityId: client.clientIdentityId, commandType: action, idempotencyKey,
        command, correlationId, resourceType: "OperationRun", queryHref: "/operation-runs/" + operationRunId,
        execute: () => dependencies.execution.control({ operationRunId, type, expectedVersion, reason,
          controlRequestId: command.commandId!, clientIdentityId: client.clientIdentityId, availableActions: client.availableActions }) });
    },

    async requestOperationCancellation({
      disclosureDecision,
      sessionToken,
      idempotencyKey,
      operationRunId,
      reason,
      context,
    }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "RequestOperationCancellation",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "RequestOperationCancellation",
        idempotencyKey,
        resourceId: operationRunId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest({ operationRunId, reason, ...(disclosureDecision ? { disclosureDecision } : {}) }),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "RequestOperationCancellation",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "OperationRun",
        queryHref: "/operation-runs/" + operationRunId,
        execute: () => dependencies.execution.cancel({
          disclosureDecision,
          clientIdentityId: client.clientIdentityId,
          operationRunId,
          reason,
        }),
      });
    },

    async approveDisclosurePlan({ sessionToken, idempotencyKey, operationRunId,
      nonce, expectedVersion, context }) {
      const client = await dependencies.access.authorize({
        sessionToken, action: "ApproveDisclosurePlan", causeChain: context.causeChain,
      });
      if (client.channelKind === "hermes") {
        throw new AccessDeniedError("action_not_authorized");
      }
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "ApproveDisclosurePlan",
        idempotencyKey,
        resourceId: operationRunId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest({ operationRunId, nonce, expectedVersion }),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "ApproveDisclosurePlan",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "OperationRun",
        queryHref: "/operation-runs/" + operationRunId,
        execute: () => dependencies.execution.approveDisclosure({
          clientIdentityId: client.clientIdentityId,
          operationRunId, nonce, expectedVersion,
          availableActions: client.availableActions,
        }),
      });
    },

    async createEasyModeGrant({ sessionToken, idempotencyKey, context, ...request }) {
      const client = await dependencies.access.authorize({ sessionToken,
        action: "CreateEasyModeGrant", causeChain: context.causeChain });
      if (!dependencies.easyMode) throw new Error("easy_mode_unavailable");
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId, commandType: "CreateEasyModeGrant",
        idempotencyKey, resourceId: dependencies.createId(), commandId: dependencies.createId(),
        correlationId, requestDigest: commandDigest(request),
        expiresAt: new Date(now.getTime() + 86_400_000), createdAt: now,
      });
      return executeAcceptedCommand({ clientIdentityId: client.clientIdentityId,
        commandType: "CreateEasyModeGrant", idempotencyKey, command, correlationId,
        resourceType: "EasyModeGrant", queryHref: `/easy-mode-grants/${command.resourceId}`,
        execute: () => dependencies.easyMode!.create({ id: command.resourceId,
          clientIdentityId: client.clientIdentityId, now, providerRevisionId: request.providerRevisionId,
          capability: request.capability, dataCategory: request.dataCategory,
          ...(request.destination ? { destination: request.destination } : {}),
          ...(request.region ? { region: request.region } : {}),
          expiresAt: request.expiresAt ? new Date(request.expiresAt) : null }),
      });
    },

    async listEasyModeGrants({ sessionToken, limit, cursor, context }) {
      const client = await dependencies.access.authorize({ sessionToken,
        action: "ListEasyModeGrants", causeChain: context.causeChain });
      if (!dependencies.easyMode) throw new Error("easy_mode_unavailable");
      if (!dependencies.easyMode.listPage) throw new Error("easy_mode_pagination_unavailable");
      return paginate({ limit, cursor }, { resource: "easy-mode-grants", identity: client.clientIdentityId },
        window => dependencies.easyMode!.listPage!(window));
    },

    async getEasyModeGrant({ sessionToken, grantId, context }) {
      await dependencies.access.authorize({ sessionToken,
        action: "ListEasyModeGrants", causeChain: context.causeChain });
      if (!dependencies.easyMode) throw new Error("easy_mode_unavailable");
      const grant = await dependencies.easyMode.get(grantId);
      if (!grant) throw new EasyModeError("easy_mode_grant_not_found");
      return grant;
    },

    async revokeEasyModeGrant({ sessionToken, idempotencyKey, grantId, context }) {
      const client = await dependencies.access.authorize({ sessionToken,
        action: "RevokeEasyModeGrant", causeChain: context.causeChain });
      if (!dependencies.easyMode) throw new Error("easy_mode_unavailable");
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId, commandType: "RevokeEasyModeGrant",
        idempotencyKey, resourceId: grantId, commandId: dependencies.createId(),
        correlationId, requestDigest: commandDigest({ grantId }),
        expiresAt: new Date(now.getTime() + 86_400_000), createdAt: now,
      });
      return executeAcceptedCommand({ clientIdentityId: client.clientIdentityId,
        commandType: "RevokeEasyModeGrant", idempotencyKey, command, correlationId,
        resourceType: "EasyModeGrant", queryHref: `/easy-mode-grants/${grantId}`,
        execute: async () => {
          const revoked = await dependencies.easyMode!.revoke(grantId, now);
          if (!revoked) throw new EasyModeError("easy_mode_grant_not_found");
          return revoked;
        },
      });
    },

    async createIngestionSession({ sessionToken, idempotencyKey, context, ...request }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "CreateIngestionSession",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateIngestionSession",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(request),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateIngestionSession",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "IngestionRequest",
        queryHref: "/ingestion-requests/" + command.resourceId,
        execute: () => dependencies.ingestion.createSession({
          id: command.resourceId,
          clientIdentityId: client.clientIdentityId,
          availableActions: client.availableActions,
          ...request,
        }),
      });
    },

    async uploadIngestionPayload({ sessionToken, idempotencyKey, ingestionRequestId, content, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "UploadIngestionPayload",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "UploadIngestionPayload",
        idempotencyKey,
        resourceId: ingestionRequestId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest({ ingestionRequestId }),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "UploadIngestionPayload",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "IngestionRequest",
        queryHref: "/ingestion-requests/" + command.resourceId,
        execute: () => dependencies.ingestion.upload({
          ingestionRequestId,
          clientIdentityId: client.clientIdentityId,
          availableActions: client.availableActions,
          content,
        }),
      });
    },

    async fetchIngestionSource({ sessionToken, idempotencyKey, context, ...request }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "FetchIngestionSource",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "FetchIngestionSource",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(request),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "FetchIngestionSource",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "IngestionRequest",
        queryHref: "/ingestion-requests/" + command.resourceId,
        execute: () => dependencies.ingestion.fetch({
          id: command.resourceId,
          clientIdentityId: client.clientIdentityId,
          availableActions: client.availableActions,
          ...request,
        }),
      });
    },

    async finalizeIngestion({ sessionToken, idempotencyKey, ingestionRequestId, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "FinalizeIngestion",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "FinalizeIngestion",
        idempotencyKey,
        resourceId: ingestionRequestId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest({ ingestionRequestId }),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      if (command.resourceId !== ingestionRequestId) throw new IngestionError("idempotency_conflict");
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "FinalizeIngestion",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "IngestionRequest",
        queryHref: "/ingestion-requests/" + command.resourceId,
        execute: () => dependencies.ingestion.finalize({
          ingestionRequestId,
          clientIdentityId: client.clientIdentityId,
          availableActions: client.availableActions,
        }),
      });
    },

    async getIngestionRequest({ sessionToken, ingestionRequestId, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "GetIngestionRequest",
        causeChain: context.causeChain,
      });
      return dependencies.ingestion.get({
        ingestionRequestId,
        clientIdentityId: client.clientIdentityId,
        availableActions: client.availableActions,
      });
    },

    async attemptPdfRecovery({
      sessionToken,
      idempotencyKey,
      ingestionRequestId,
      tool,
      budget,
      context,
    }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "AttemptPdfRecovery",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "AttemptPdfRecovery",
        idempotencyKey,
        resourceId: ingestionRequestId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest({ ingestionRequestId, tool, budget }),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "AttemptPdfRecovery",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "RecoveryAttempt",
        queryHref: `/ingestion-requests/${ingestionRequestId}/recovery-attempts`,
        execute: () => dependencies.ingestion.attemptRecovery({
          ingestionRequestId,
          clientIdentityId: client.clientIdentityId,
          ...(tool ? { tool } : {}),
          ...(budget ? { budget } : {}),
        }),
      });
    },

    async getRecoveryAttempts({ sessionToken, ingestionRequestId, limit, cursor, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "GetRecoveryAttempt",
        causeChain: context.causeChain,
      });
      return paginate({ limit, cursor }, { resource: `recovery-attempts:${ingestionRequestId}`, identity: client.clientIdentityId },
        window => dependencies.ingestion.getRecoveryAttemptsPage({
          ingestionRequestId, clientIdentityId: client.clientIdentityId,
        }, window));
    },

    async getRecoveryAttempt({ sessionToken, ingestionRequestId, recoveryAttemptId, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "GetRecoveryAttempt",
        causeChain: context.causeChain,
      });
      return dependencies.ingestion.getRecoveryAttempt({
        ingestionRequestId,
        recoveryAttemptId,
        clientIdentityId: client.clientIdentityId,
      });
    },

    async getPartialRecoveryReport({ sessionToken, ingestionRequestId, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "GetPartialRecoveryReport",
        causeChain: context.causeChain,
      });
      return dependencies.ingestion.getPartialRecoveryReport({
        ingestionRequestId,
        clientIdentityId: client.clientIdentityId,
      });
    },

    async createDownloadGrant({ sessionToken, idempotencyKey, context, ...request }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "CreateDownloadGrant",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateDownloadGrant",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(request),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateDownloadGrant",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "DownloadGrant",
        queryHref: "/downloads/" + command.resourceId,
        execute: () => dependencies.artifacts.createDownloadGrant({
          id: command.resourceId,
          clientIdentityId: client.clientIdentityId,
          ...request,
        }),
        persist: ({ token: _token, ...safeResult }) => safeResult,
        restore: async (stored) => ({
          ...(stored as Awaited<ReturnType<ReturnType<typeof createArtifactService>["createDownloadGrant"]>>
            & { commandReceipt: CommandReceipt }),
          token: dependencies.artifacts.reissueDownloadGrantToken(command.resourceId),
        }),
      });
    },

    async downloadArtifact({ sessionToken, downloadGrantId, downloadToken, range, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "DownloadArtifact",
        causeChain: context.causeChain,
      });
      return dependencies.artifacts.download({
        id: downloadGrantId,
        token: downloadToken,
        clientIdentityId: client.clientIdentityId,
        ...(range === undefined ? {} : { range }),
      });
    },

    async getArtifact({ sessionToken, artifactId, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "GetArtifact",
        causeChain: context.causeChain,
      });
      return dependencies.artifacts.get(artifactId, client.availableActions);
    },

    async getArtifactDisplay({ sessionToken, artifactId, context }) {
      const client = await dependencies.access.authorize({ sessionToken, action: "GetArtifactDisplay",
        causeChain: [...context.causeChain, artifactId] });
      return dependencies.artifacts.getDisplay(artifactId, client.availableActions);
    },

    async previewArtifactRetention({ sessionToken, limit, context }) {
      await dependencies.access.authorize({ sessionToken, action: "GetArtifact", causeChain: context.causeChain });
      return dependencies.artifacts.previewRetention(limit);
    },
    async setArtifactPin({ sessionToken, idempotencyKey, artifactId, expectedVersion, pinned, context }) {
      const action = pinned ? "PinArtifact" : "UnpinArtifact";
      return executeArtifactCommand({ sessionToken, action, commandType: action,
        idempotencyKey, artifactId, expectedVersion, requestPayload: { artifactId, expectedVersion, pinned },
        context: { ...context, causeChain: [...context.causeChain,artifactId] },
        execute: (clientIdentityId,id) => dependencies.artifacts.setPin({ artifactId:id,clientIdentityId,idempotencyKey,expectedVersion,pinned }),
      });
    },
    async updateArtifactDisplay({ sessionToken, idempotencyKey, artifactId, expectedVersion, display, context }) {
      return executeArtifactCommand({ sessionToken, action: "UpdateArtifactDisplay", commandType: "UpdateArtifactDisplay",
        idempotencyKey, artifactId, expectedVersion, requestPayload: { artifactId, expectedVersion, display },
        context: { ...context, causeChain: [...context.causeChain, artifactId] },
        execute: (clientIdentityId, id, availableActions) => dependencies.artifacts.updateDisplay({
          artifactId: id, clientIdentityId, idempotencyKey, expectedVersion, display, availableActions,
        }),
      });
    },

    async requestArtifactDeletion({ sessionToken, idempotencyKey, artifactId, expectedVersion, reason, context }) {
      return executeArtifactCommand({
        sessionToken,
        action: "RequestArtifactDeletion",
        commandType: "RequestArtifactDeletion",
        idempotencyKey,
        artifactId,
        expectedVersion,
        requestPayload: { artifactId, expectedVersion, reason },
        context,
        execute: async (clientIdentityId, resolvedArtifactId, availableActions) => {
          const result = await dependencies.artifacts.requestDeletion({
            artifactId: resolvedArtifactId,
            clientIdentityId,
            idempotencyKey,
            expectedVersion,
            reason,
            availableActions,
          });
          await dependencies.retrieval.noteArtifactDeletion(resolvedArtifactId);
          return result;
        },
      });
    },

    async restoreArtifact({ sessionToken, idempotencyKey, artifactId, expectedVersion, reason, context }) {
      return executeArtifactCommand({
        sessionToken,
        action: "RestoreArtifact",
        commandType: "RestoreArtifact",
        idempotencyKey,
        artifactId,
        expectedVersion,
        requestPayload: { artifactId, expectedVersion, reason },
        context,
        execute: (clientIdentityId, resolvedArtifactId, availableActions) => dependencies.artifacts.restore({
          artifactId: resolvedArtifactId,
          clientIdentityId,
          idempotencyKey,
          expectedVersion,
          reason,
          availableActions,
        }),
      });
    },

    async repairArtifact({ sessionToken, idempotencyKey, artifactId, expectedVersion, payload, context }) {
      return executeArtifactCommand({
        sessionToken, action: "RepairArtifact", commandType: "RepairArtifact", idempotencyKey,
        artifactId, expectedVersion, context,
        requestPayload: { artifactId, expectedVersion, sha256: createHash("sha256").update(payload).digest("hex") },
        execute: (_client, id, availableActions) => dependencies.artifacts.repairQuarantined({ artifactId: id, expectedVersion, payload, availableActions }),
      });
    },

    async purgeArtifactNow({ sessionToken, idempotencyKey, artifactId, expectedVersion, reason, context }) {
      return executeArtifactCommand({
        sessionToken,
        action: "PurgeArtifactNow",
        commandType: "PurgeArtifactNow",
        idempotencyKey,
        artifactId,
        expectedVersion,
        requestPayload: { artifactId, expectedVersion, reason },
        context,
        execute: (clientIdentityId, resolvedArtifactId, availableActions) => dependencies.artifacts.purgeNow({
          artifactId: resolvedArtifactId,
          clientIdentityId,
          expectedVersion,
          reason,
          availableActions,
        }),
      });
    },

    async publishWorkflowDefinition({
      sessionToken,
      idempotencyKey,
      definitionId,
      displayName,
      description,
      definition,
      context,
    }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "PublishWorkflowDefinition",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = { definitionId, displayName, description, definition };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "PublishWorkflowDefinition",
        idempotencyKey,
        resourceId: definitionId ?? dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "PublishWorkflowDefinition",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "WorkflowDefinition",
        queryHref: "/workflow-definitions/" + command.resourceId,
        execute: () => dependencies.workflows.publishDefinition({
          commandId: command.commandId ?? dependencies.createId(),
          correlationId: command.correlationId ?? correlationId,
          definition: {
            ...definition,
            id: command.resourceId,
            name: displayName,
            ...(description !== undefined ? { description } : {}),
          },
        }),
      });
    },

    async getWorkflowDefinition({ sessionToken, definitionId, revision, context }) {
      await dependencies.access.authorize({
        sessionToken,
        action: "GetWorkflowDefinition",
        causeChain: context.causeChain,
      });
      return dependencies.workflows.getDefinition({
        definitionId,
        ...(revision !== undefined ? { revision } : {}),
      });
    },

    async startWorkflowRun({
      sessionToken,
      idempotencyKey,
      workflowDefinitionId,
      revision,
      inputs,
      policies,
      context,
    }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "StartWorkflowRun",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const causationId = context.causeChain.at(-1) ?? correlationId;
      const requestPayload = {
        workflowDefinitionId,
        revision,
        inputs,
        policies,
      };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "StartWorkflowRun",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "StartWorkflowRun",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "WorkflowRun",
        queryHref: "/workflow-runs/" + command.resourceId,
        execute: () => dependencies.workflows.start({
          workflowRunId: command.resourceId,
          commandId: command.commandId ?? dependencies.createId(),
          correlationId: command.correlationId ?? correlationId,
          causationId,
          clientIdentityId: client.clientIdentityId,
          authorizationGrantId: client.authorizationGrantId,
          ...(client.authorizationPolicyId ? { authorizationPolicyId: client.authorizationPolicyId } : {}),
          effectiveAllowedActions: client.availableActions,
          workflowDefinitionId,
          ...(revision !== undefined ? { revision } : {}),
          inputs,
          ...(policies !== undefined ? { policies } : {}),
        }),
      });
    },

    async getWorkflowRun({ sessionToken, workflowRunId, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "GetWorkflowRun",
        causeChain: context.causeChain,
      });
      return dependencies.workflows.get({
        clientIdentityId: client.clientIdentityId,
        workflowRunId,
      });
    },

    async cancelWorkflowRun({ sessionToken, idempotencyKey, workflowRunId, reason, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "CancelWorkflowRun",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = { workflowRunId, ...(reason !== undefined ? { reason } : {}) };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CancelWorkflowRun",
        idempotencyKey,
        resourceId: workflowRunId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CancelWorkflowRun",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "WorkflowRun",
        queryHref: "/workflow-runs/" + command.resourceId,
        execute: () => dependencies.workflows.cancel({
          commandId: command.commandId ?? dependencies.createId(),
          correlationId: command.correlationId ?? correlationId,
          clientIdentityId: client.clientIdentityId,
          workflowRunId: command.resourceId,
          ...(reason !== undefined ? { reason } : {}),
        }),
      });
    },

    async holdWorkflowRun({ sessionToken, idempotencyKey, workflowRunId, atStepId, reason, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "HoldWorkflowRun",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = {
        workflowRunId,
        ...(atStepId !== undefined ? { atStepId } : {}),
        ...(reason !== undefined ? { reason } : {}),
      };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "HoldWorkflowRun",
        idempotencyKey,
        resourceId: workflowRunId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "HoldWorkflowRun",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "WorkflowRun",
        queryHref: "/workflow-runs/" + command.resourceId,
        execute: () => dependencies.workflows.hold({
          commandId: command.commandId ?? dependencies.createId(),
          correlationId: command.correlationId ?? correlationId,
          clientIdentityId: client.clientIdentityId,
          workflowRunId: command.resourceId,
          ...(atStepId !== undefined ? { atStepId } : {}),
          ...(reason !== undefined ? { reason } : {}),
        }),
      });
    },

    async resumeWorkflowRun({ sessionToken, idempotencyKey, workflowRunId, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "ResumeWorkflowRun",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = { workflowRunId };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "ResumeWorkflowRun",
        idempotencyKey,
        resourceId: workflowRunId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "ResumeWorkflowRun",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "WorkflowRun",
        queryHref: "/workflow-runs/" + command.resourceId,
        execute: () => dependencies.workflows.resume({
          commandId: command.commandId ?? dependencies.createId(),
          correlationId: command.correlationId ?? correlationId,
          clientIdentityId: client.clientIdentityId,
          workflowRunId: command.resourceId,
        }),
      });
    },

    async rerunWorkflowStep({ sessionToken, idempotencyKey, workflowRunId, stepId, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "RerunWorkflowStep",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = { workflowRunId, stepId };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "RerunWorkflowStep",
        idempotencyKey,
        resourceId: workflowRunId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "RerunWorkflowStep",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "WorkflowRun",
        queryHref: "/workflow-runs/" + command.resourceId,
        execute: () => dependencies.workflows.rerunStep({
          commandId: command.commandId ?? dependencies.createId(),
          correlationId: command.correlationId ?? correlationId,
          clientIdentityId: client.clientIdentityId,
          workflowRunId: command.resourceId,
          stepId,
        }),
      });
    },

    async restoreWorkflowStepResult({ sessionToken, idempotencyKey, workflowRunId, stepId, targetGeneration, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "RestoreWorkflowStepResult",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = {
        workflowRunId,
        stepId,
        ...(targetGeneration !== undefined ? { targetGeneration } : {}),
      };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "RestoreWorkflowStepResult",
        idempotencyKey,
        resourceId: workflowRunId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "RestoreWorkflowStepResult",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "WorkflowRun",
        queryHref: "/workflow-runs/" + command.resourceId,
        execute: () => dependencies.workflows.restorePreviousResult({
          commandId: command.commandId ?? dependencies.createId(),
          correlationId: command.correlationId ?? correlationId,
          clientIdentityId: client.clientIdentityId,
          workflowRunId: command.resourceId,
          stepId,
          ...(targetGeneration !== undefined ? { targetGeneration } : {}),
        }),
      });
    },

    async applyResultSelection({ sessionToken, idempotencyKey, workflowRunId, stepId, selectionId, reason, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "ApplyResultSelection",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = { workflowRunId, stepId, selectionId, reason };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "ApplyResultSelection",
        idempotencyKey,
        resourceId: workflowRunId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand<Omit<ApplyResultSelectionReceipt, "commandReceipt">>({
        clientIdentityId: client.clientIdentityId,
        commandType: "ApplyResultSelection",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "WorkflowRun",
        queryHref: "/workflow-runs/" + command.resourceId,
        execute: () => dependencies.workflows.applyResultSelection({
          commandId: command.commandId ?? dependencies.createId(),
          correlationId: command.correlationId ?? correlationId,
          clientIdentityId: client.clientIdentityId,
          workflowRunId: command.resourceId,
          stepId,
          selectionId,
          reason,
        }),
      });
    },

    async createCollection({ sessionToken, idempotencyKey, name, description, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "CreateCollection",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = { name, ...(description !== undefined ? { description } : {}) };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateCollection",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateCollection",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "Collection",
        queryHref: "/collections/" + command.resourceId,
        execute: async () => {
          const view = await dependencies.retrieval.createCollection({
            id: command.resourceId,
            name,
            ...(description !== undefined ? { description } : {}),
          });
          return authorizeCollectionView(view, client.availableActions);
        },
      });
    },

    async getCollection({ sessionToken, collectionId, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "GetCollection",
        causeChain: context.causeChain,
      });
      return authorizeCollectionView(await dependencies.retrieval.getCollection(collectionId), client.availableActions);
    },

    async listCollections({ sessionToken, context }) {
      await dependencies.access.authorize({
        sessionToken,
        action: "GetCollection",
        causeChain: context.causeChain,
      });
      return { collections: await dependencies.retrieval.listCollections() };
    },

    async addDocumentToCollection({
      sessionToken,
      idempotencyKey,
      collectionId,
      documentRevisionId,
      expectedRevision,
      embeddingSpace,
      lexicalSpace,
      context,
    }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "AddDocumentToCollection",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = {
        collectionId,
        documentRevisionId,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        ...(embeddingSpace !== undefined ? { embeddingSpace } : {}),
        ...(lexicalSpace !== undefined ? { lexicalSpace } : {}),
      };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "AddDocumentToCollection",
        idempotencyKey,
        resourceId: collectionId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "AddDocumentToCollection",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "CollectionMembership",
        queryHref: "/collections/" + collectionId,
        execute: async () => {
          const result = await dependencies.retrieval.addDocumentToCollection({
            collectionId,
            documentRevisionId,
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            ...(embeddingSpace !== undefined ? { embeddingSpace } : {}),
            ...(lexicalSpace !== undefined ? { lexicalSpace } : {}),
          });
          return { ...result, collection: authorizeCollectionView(result.collection, client.availableActions) };
        },
      });
    },

    async rebuildCollectionIndex({
      sessionToken,
      idempotencyKey,
      collectionId,
      expectedRevision,
      embeddingSpace,
      lexicalSpace,
      context,
    }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "RebuildCollectionIndex",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = {
        collectionId,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        ...(embeddingSpace !== undefined ? { embeddingSpace } : {}),
        ...(lexicalSpace !== undefined ? { lexicalSpace } : {}),
      };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "RebuildCollectionIndex",
        idempotencyKey,
        resourceId: collectionId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "RebuildCollectionIndex",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "IndexGeneration",
        queryHref: "/collections/" + collectionId,
        execute: async () => {
          const indexGen = await dependencies.retrieval.rebuildIndex({
            collectionId,
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            ...(embeddingSpace !== undefined ? { embeddingSpace } : {}),
            ...(lexicalSpace !== undefined ? { lexicalSpace } : {}),
          });
          return { indexGeneration: indexGen };
        },
      });
    },

    async removeDocumentFromCollection({
      sessionToken,
      idempotencyKey,
      collectionId,
      membershipId,
      expectedRevision,
      context,
    }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "RemoveDocumentFromCollection",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = {
        collectionId,
        membershipId,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "RemoveDocumentFromCollection",
        idempotencyKey,
        resourceId: collectionId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "RemoveDocumentFromCollection",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "CollectionMembership",
        queryHref: "/collections/" + collectionId,
        execute: async () => {
          const result = await dependencies.retrieval.removeDocumentFromCollection({
            collectionId,
            membershipId,
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          });
          return { ...result, collection: authorizeCollectionView(result.collection, client.availableActions) };
        },
      });
    },

    async reconcileCollectionIndex({
      sessionToken,
      idempotencyKey,
      collectionId,
      context,
    }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "ReconcileCollectionIndex",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = { collectionId };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "ReconcileCollectionIndex",
        idempotencyKey,
        resourceId: collectionId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "ReconcileCollectionIndex",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "CollectionReconciliation",
        queryHref: "/collections/" + collectionId,
        execute: async () => {
          const result = await dependencies.retrieval.reconcile({ collectionId });
          return { reconciliation: result };
        },
      });
    },

    async searchCollection({
      signal,
      sessionToken,
      collectionId,
      query,
      limit,
      profile,
      mode,
      enableRerank,
      minimumVectorScore,
      embeddingSpace,
      lexicalSpace,
      requireCurrent,
      context,
    }) {
      await dependencies.access.authorize({
        sessionToken,
        action: "SearchCollection",
        causeChain: context.causeChain,
      });
      return dependencies.retrieval.search({
        ...(signal ? { signal } : {}),
        collectionId,
        query,
        ...(limit !== undefined ? { limit } : {}),
        ...(profile !== undefined ? { profile } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(enableRerank !== undefined ? { enableRerank } : {}),
        ...(minimumVectorScore !== undefined ? { minimumVectorScore } : {}),
        ...(embeddingSpace !== undefined ? { embeddingSpace } : {}),
        ...(lexicalSpace !== undefined ? { lexicalSpace } : {}),
        ...(requireCurrent !== undefined ? { requireCurrent } : {}),
      });
    },

    async createExperiment({
      sessionToken,
      idempotencyKey,
      manifest,
      context,
    }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "CreateExperiment",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = { manifest };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateExperiment",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateExperiment",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "Experiment",
        queryHref: "/experiments/" + command.resourceId,
        execute: async () => {
          return dependencies.experiments.create({
            id: command.resourceId,
            clientIdentityId: client.clientIdentityId,
            manifest,
          });
        },
      });
    },

    async getExperiment({ sessionToken, experimentId, limit, cursor, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "GetExperiment",
        causeChain: context.causeChain,
      });
      const selections = await paginate({ limit, cursor }, { resource: `experiment-view-selections:${experimentId}`, identity: client.clientIdentityId },
        window => dependencies.experiments.getResultSelectionsPage(experimentId, window));
      return { ...await dependencies.experiments.get({ experimentId, includeSelections: false }),
        selections: selections.items, nextCursor: selections.nextCursor };
    },

    async startExperiment({ sessionToken, idempotencyKey, experimentId, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "StartExperiment",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = { experimentId };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "StartExperiment",
        idempotencyKey,
        resourceId: experimentId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "StartExperiment",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "Experiment",
        queryHref: "/experiments/" + experimentId,
        execute: async () => {
          return dependencies.experiments.start({
            clientIdentityId: client.clientIdentityId,
            experimentId,
            causeChain: context.causeChain,
          });
        },
      });
    },

    async cancelExperiment({ sessionToken, idempotencyKey, experimentId, reason, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "CancelExperiment",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = { experimentId, ...(reason ? { reason } : {}) };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CancelExperiment",
        idempotencyKey,
        resourceId: experimentId,
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CancelExperiment",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "Experiment",
        queryHref: "/experiments/" + experimentId,
        execute: async () => {
          return dependencies.experiments.cancel({
            clientIdentityId: client.clientIdentityId,
            experimentId,
            ...(reason !== undefined ? { reason } : {}),
          });
        },
      });
    },

    async createManualReview({ sessionToken, idempotencyKey, experimentId, protocol, context }) {
      const client = await dependencies.access.authorize({ sessionToken, action: "CreateManualReview", causeChain: context.causeChain });
      if (client.channelKind === "hermes") throw new AccessDeniedError("action_not_authorized");
      const now = dependencies.clock(), correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({ clientIdentityId: client.clientIdentityId,
        commandType: "CreateManualReview", idempotencyKey, resourceId: dependencies.createId(), commandId: dependencies.createId(),
        correlationId, requestDigest: commandDigest({ experimentId, protocol }), expiresAt: new Date(now.getTime() + 86400000), createdAt: now });
      return executeAcceptedCommand({ clientIdentityId: client.clientIdentityId, commandType: "CreateManualReview", idempotencyKey, command,
        correlationId, resourceType: "ManualReview", queryHref: "/manual-reviews/" + command.resourceId,
        execute: () => dependencies.experiments.createManualReview({ reviewId: command.resourceId, experimentId, protocol, authority: decisionAuthority(client) }) });
    },
    async getManualReview({ sessionToken, reviewId, itemId, limit, cursor, context }) {
      const client = await dependencies.access.authorize({ sessionToken, action: "GetManualReview", causeChain: context.causeChain });
      const view = await dependencies.experiments.getManualReview({ reviewId, ...(itemId !== undefined ? { itemId } : {}) });
      if (!("judgments" in view)) return view;
      const judgments = await paginate({ limit, cursor }, { resource: `manual-judgments:${reviewId}`, identity: client.clientIdentityId },
        window => dependencies.experiments.getManualJudgmentsPage(reviewId, window));
      return { ...view, judgments: judgments.items, nextCursor: judgments.nextCursor };
    },
    async recordManualJudgment({ sessionToken, idempotencyKey, reviewId, judgment, context }) {
      const client = await dependencies.access.authorize({ sessionToken, action: "RecordManualJudgment", causeChain: context.causeChain });
      if (client.channelKind === "hermes") throw new AccessDeniedError("action_not_authorized");
      const now = dependencies.clock(), correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({ clientIdentityId: client.clientIdentityId,
        commandType: "RecordManualJudgment", idempotencyKey, resourceId: dependencies.createId(), commandId: dependencies.createId(),
        correlationId, requestDigest: commandDigest({ reviewId, judgment }), expiresAt: new Date(now.getTime() + 86400000), createdAt: now });
      return executeAcceptedCommand({ clientIdentityId: client.clientIdentityId, commandType: "RecordManualJudgment", idempotencyKey, command,
        correlationId, resourceType: "ManualJudgment", queryHref: "/manual-reviews/" + reviewId,
        execute: () => dependencies.experiments.recordManualJudgment({ judgmentId: command.resourceId, reviewId, judgment, authority: decisionAuthority(client) }) });
    },

    async createResultSelection({
      sessionToken,
      idempotencyKey,
      experimentId,
      trialId,
      variantId,
      caseId,
      artifactId,
      workflowOutputName,
      targetPurpose,
      reason,
      notes,
      context,
    }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "CreateResultSelection",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = {
        experimentId,
        trialId,
        variantId,
        caseId,
        artifactId,
        workflowOutputName,
        targetPurpose,
        reason,
        notes,
      };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateResultSelection",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateResultSelection",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "ResultSelection",
        queryHref: "/experiments/" + experimentId + "/selections",
        execute: async () => {
          return dependencies.experiments.createResultSelection({
            selectionId: command.resourceId,
            clientIdentityId: client.clientIdentityId,
authority: decisionAuthority(client),
            experimentId,
            ...(trialId !== undefined ? { trialId } : {}),
            variantId,
            ...(caseId !== undefined ? { caseId } : {}),
            artifactId,
            ...(workflowOutputName !== undefined ? { workflowOutputName } : {}),
            targetPurpose,
            reason,
            ...(notes !== undefined ? { notes } : {}),
          });
        },
      });
    },

    async getResultSelections({ sessionToken, experimentId, limit, cursor, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "GetResultSelections",
        causeChain: context.causeChain,
      });
      return paginate({ limit, cursor }, { resource: `selections:${experimentId}`, identity: client.clientIdentityId },
        window => dependencies.experiments.getResultSelectionsPage(experimentId, window));
    },

    async createSelectionRecommendation({ sessionToken, idempotencyKey, experimentId, variantId, trialId, caseId,
      artifactId, targetPurpose, reason, metrics, confidence, notes, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "CreateSelectionRecommendation",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = { experimentId, variantId, trialId, caseId, artifactId, targetPurpose, reason, metrics, confidence, notes };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateSelectionRecommendation",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateSelectionRecommendation",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "SelectionRecommendation",
        queryHref: `/experiments/${experimentId}/recommendations/${command.resourceId}`,
        execute: async () => {
          return dependencies.experiments.createSelectionRecommendation({
            recommendationId: command.resourceId,
            clientIdentityId: client.clientIdentityId,
            authority: decisionAuthority(client),
            experimentId,
            ...(trialId !== undefined ? { trialId } : {}),
            ...(caseId !== undefined ? { caseId } : {}),
            variantId,
            artifactId,
            targetPurpose,
            reason,
            ...(metrics !== undefined ? { metrics } : {}),
            ...(confidence !== undefined ? { confidence } : {}),
            ...(notes !== undefined ? { notes } : {}),
          });
        },
      });
    },

    async getSelectionRecommendation({ sessionToken, experimentId, recommendationId, context }) {
      await dependencies.access.authorize({
        sessionToken,
        action: "GetSelectionRecommendation",
        causeChain: context.causeChain,
      });
      const rec = await dependencies.experiments.getSelectionRecommendation({ recommendationId });
      if (rec.experimentId !== experimentId) {
        throw new ExperimentError("selection_recommendation_not_found", "Selection Recommendation not found for this experiment.");
      }
      return rec;
    },

    async getSelectionRecommendations({ sessionToken, experimentId, limit, cursor, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "GetSelectionRecommendation",
        causeChain: context.causeChain,
      });
      return paginate({ limit, cursor }, { resource: `recommendations:${experimentId}`, identity: client.clientIdentityId },
        window => dependencies.experiments.getSelectionRecommendationsPage(experimentId, window));
    },

    async createOwnerActionRequest({ sessionToken, idempotencyKey, actionType, targetResource, proposedChange, reason, metadata, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "CreateOwnerActionRequest",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const requestPayload = { actionType, targetResource, proposedChange, reason, metadata };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateOwnerActionRequest",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(requestPayload),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateOwnerActionRequest",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "OwnerActionRequest",
        queryHref: `/owner-action-requests/${command.resourceId}`,
        execute: async () => {
          if (!dependencies.repository.createOwnerActionRequest || !dependencies.repository.getOwnerActionRequest) {
            throw new Error("owner_action_requests_not_supported");
          }
          if (!reason.trim() || !actionType.trim() || !targetResource.trim()) {
            throw new ExperimentError("invalid_owner_action_request", "Action, target resource, and a non-empty reason are required.");
          }
          const existing = await dependencies.repository.getOwnerActionRequest(command.resourceId);
          if (existing) return existing;
          const record: OwnerActionRequestRecord = {
            id: command.resourceId,
            actionType,
            targetResource,
            proposedChange,
            reason,
            ...(metadata !== undefined ? { metadata } : {}),
            requestedBy: client.clientIdentityId,
            authority: decisionAuthority(client),
            status: "PendingOwnerReview",
            createdAt: now.toISOString(),
          };
          if (dependencies.repository.createOwnerActionRequest) {
            await dependencies.repository.createOwnerActionRequest(record);
          }
          return await dependencies.repository.getOwnerActionRequest(command.resourceId) ?? record;
        },
      });
    },

    async getOwnerActionRequest({ sessionToken, requestId, context }) {
      await dependencies.access.authorize({
        sessionToken,
        action: "GetOwnerActionRequest",
        causeChain: context.causeChain,
      });
      if (!dependencies.repository.getOwnerActionRequest) {
        throw new Error("owner_action_requests_not_supported");
      }
      const record = await dependencies.repository.getOwnerActionRequest(requestId);
      if (!record) {
        throw new Error("owner_action_request_not_found");
      }
      return record;
    },

    async listOwnerActionRequests({ sessionToken, status, limit, cursor, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "GetOwnerActionRequest",
        causeChain: context.causeChain,
      });
      if (!dependencies.repository.listOwnerActionRequestsPage) {
        throw new Error("owner_action_requests_not_supported");
      }
      if (status !== undefined && !["PendingOwnerReview", "Approved", "Rejected"].includes(status)) throw new PaginationError();
      return paginate({ limit, cursor }, { resource: "owner-action-requests", identity: client.clientIdentityId, filter: status ?? "" },
        window => dependencies.repository.listOwnerActionRequestsPage!(status, window));
    },

    async createPromotionProposal({ sessionToken, idempotencyKey, selectionId, policy, context }) {
      const client = await dependencies.access.authorize({ sessionToken, action: "CreatePromotionProposal", causeChain: context.causeChain });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId, commandType: "CreatePromotionProposal", idempotencyKey,
        resourceId: dependencies.createId(), commandId: dependencies.createId(), correlationId,
        requestDigest: commandDigest({ selectionId, policy }), expiresAt: new Date(now.getTime() + 86_400_000), createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId, commandType: "CreatePromotionProposal", idempotencyKey,
        command, correlationId, resourceType: "PromotionProposal", queryHref: `/promotion-proposals/${command.resourceId}`,
        execute: () => dependencies.experiments.createPromotionProposal({
          id: command.resourceId, selectionId, policy, authority: decisionAuthority(client),
        }),
      });
    },

    async getPromotionProposal({ sessionToken, proposalId, context }) {
      await dependencies.access.authorize({ sessionToken, action: "GetPromotionProposal", causeChain: context.causeChain });
      return dependencies.experiments.getPromotionProposal({ id: proposalId });
    },

    async applyPromotion({ sessionToken, idempotencyKey, proposalId, scope, expectedRevision, reason, confirmed, overrideReason, context }) {
      const action = scope === "Owner" ? "ApplyOwnerPromotion" : "ApplyPlatformPromotion";
      const client = await dependencies.access.authorize({ sessionToken, action, causeChain: context.causeChain });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const commandType = action;
      const request = { proposalId, scope, expectedRevision, reason, confirmed, overrideReason };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId, commandType, idempotencyKey,
        resourceId: dependencies.createId(), commandId: dependencies.createId(), correlationId,
        requestDigest: commandDigest(request), expiresAt: new Date(now.getTime() + 86_400_000), createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId, commandType, idempotencyKey,
        command, correlationId, resourceType: `${scope}Default`, queryHref: `/promotion-proposals/${proposalId}`,
        execute: () => dependencies.providers.applyPromotion({
          id: command.resourceId, proposalId, scope, expectedRevision, reason, confirmed,
          ...(overrideReason !== undefined ? { overrideReason } : {}),
          actor: { clientIdentityId: client.clientIdentityId, authorizationGrantId: client.authorizationGrantId },
        }),
      });
    },

    async getCorpusRevision({ sessionToken, corpusId, revision, context }) {
      await dependencies.access.authorize({ sessionToken, action: "GetCorpusRevision", causeChain: context.causeChain });
      return dependencies.experiments.getCorpusRevision({
        corpusId,
        ...(revision !== undefined ? { revision } : {}),
      });
    },

    async registerCorpusCase({ sessionToken, idempotencyKey, corpusId, revision, caseId, inputArtifactId, context }) {
      const client = await dependencies.access.authorize({ sessionToken, action: "RegisterCorpusCase", causeChain: context.causeChain });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const request = { corpusId, revision, caseId, inputArtifactId };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId, commandType: "RegisterCorpusCase", idempotencyKey,
        resourceId: dependencies.createId(), commandId: dependencies.createId(), correlationId,
        requestDigest: commandDigest(request), expiresAt: new Date(now.getTime() + 86_400_000), createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId, commandType: "RegisterCorpusCase", idempotencyKey, command, correlationId,
        resourceType: "CorpusCase",
        queryHref: `/corpora/${corpusId}/revisions/${revision}/cases/${caseId}`,
        execute: () => dependencies.experiments.registerCorpusCase({
          corpusId, revision, caseId, inputArtifactId,
authority: decisionAuthority(client),
        }),
      });
    },

    async createCorpusReport({ sessionToken, idempotencyKey, corpusId, revision, experimentId,
      adjudicationSourceReportId, context }) {
      const client = await dependencies.access.authorize({ sessionToken, action: "CreateCorpusReport", causeChain: context.causeChain });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const request = { corpusId, revision, experimentId, adjudicationSourceReportId };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId, commandType: "CreateCorpusReport", idempotencyKey,
        resourceId: dependencies.createId(), commandId: dependencies.createId(), correlationId,
        requestDigest: commandDigest(request), expiresAt: new Date(now.getTime() + 86_400_000), createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId, commandType: "CreateCorpusReport", idempotencyKey, command, correlationId,
        resourceType: "CorpusReport",
        queryHref: `/corpus-reports/${command.resourceId}`,
        execute: () => dependencies.experiments.createCorpusReport({
          id: command.resourceId, clientIdentityId: client.clientIdentityId, corpusId, revision, experimentId,
          ...(adjudicationSourceReportId ? { adjudicationSourceReportId } : {}),
          authority: decisionAuthority(client),
        }),
      });
    },

    async getCorpusReport({ sessionToken, reportId, context }) {
      await dependencies.access.authorize({ sessionToken, action: "GetCorpusReport", causeChain: context.causeChain });
      return dependencies.experiments.getCorpusReport({ reportId });
    },

    async publishCorpusReport({ sessionToken, idempotencyKey, reportId, reviewRationale, context }) {
      const client = await dependencies.access.authorize({ sessionToken, action: "PublishCorpusReport", causeChain: context.causeChain });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId, commandType: "PublishCorpusReport", idempotencyKey,
        resourceId: reportId, commandId: dependencies.createId(), correlationId,
        requestDigest: commandDigest({ reportId, reviewRationale }), expiresAt: new Date(now.getTime() + 86_400_000), createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId, commandType: "PublishCorpusReport", idempotencyKey, command, correlationId,
        resourceType: "CorpusReport",
        queryHref: `/corpus-reports/${reportId}`,
        execute: () => dependencies.experiments.publishCorpusReport({
          reportId,
          authority: decisionAuthority(client), reviewRationale,
        }),
      });
    },

    async recordCaseAdjudication({ sessionToken, idempotencyKey, reportId, anomalyId, decision, rationale, resultingCorpusRevision, supersedesAdjudicationId, context }) {
      const client = await dependencies.access.authorize({ sessionToken, action: "RecordCaseAdjudication", causeChain: context.causeChain });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      const request = { reportId, anomalyId, decision, rationale, resultingCorpusRevision, supersedesAdjudicationId };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId, commandType: "RecordCaseAdjudication", idempotencyKey,
        resourceId: dependencies.createId(), commandId: dependencies.createId(), correlationId,
        requestDigest: commandDigest(request), expiresAt: new Date(now.getTime() + 86_400_000), createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId, commandType: "RecordCaseAdjudication", idempotencyKey, command, correlationId,
        resourceType: "CaseAdjudication",
        queryHref: `/corpus-reports/${reportId}`,
        execute: () => dependencies.experiments.recordCaseAdjudication({
          id: command.resourceId, reportId, anomalyId, decision, rationale,
          ...(resultingCorpusRevision !== undefined ? { resultingCorpusRevision } : {}),
          ...(supersedesAdjudicationId !== undefined ? { supersedesAdjudicationId } : {}),
          authority: decisionAuthority(client),
        }),
      });
    },

    async createBackup({ sessionToken, idempotencyKey, backupDirectory, recoveryKey, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "CreateBackup",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      if (backupDirectory !== undefined) throw new BackupError("invalid_backup_state", "Backup destinations are managed by the platform.");
      if (recoveryKey !== undefined && (typeof recoveryKey !== "string" || !/^[a-f0-9]{64}$/i.test(recoveryKey))) {
        throw new BackupError("invalid_recovery_key", "Recovery key must be 64 hexadecimal characters.");
      }
      const request = { recoveryKeyFingerprint: recoveryKey === undefined ? undefined
        : createHash("sha256").update(recoveryKey.toLowerCase(), "utf8").digest("hex") };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateBackup",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(request),
        expiresAt: new Date(now.getTime() + 86_400_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "CreateBackup",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "Backup",
        queryHref: `/backups/${command.resourceId}`,
        execute: async () => {
          const backup = await dependencies.backup.create({
            id: command.resourceId,
            clientIdentityId: client.clientIdentityId,
            ...(backupDirectory !== undefined ? { backupDirectory } : {}),
            ...(recoveryKey !== undefined ? { recoveryKey } : {}),
          });
          return { backup };
        },
      });
    },

    async getBackup({ sessionToken, backupId, context }) {
      await dependencies.access.authorize({
        sessionToken,
        action: "GetBackup",
        causeChain: context.causeChain,
      });
      const backup = await dependencies.backup.get(backupId);
      if (!backup) {
        throw new BackupError("backup_not_found", "The requested backup was not found.");
      }
      return backup;
    },

    async listBackups({ sessionToken, limit, cursor, context }) {
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "ListBackups",
        causeChain: context.causeChain,
      });

      return paginate({ limit, cursor }, { resource: "backups", identity: client.clientIdentityId },
        window => dependencies.backup.listPage(window));
    },

    async restoreBackup({ sessionToken, idempotencyKey, backupId, backupDirectory, recoveryKey, targetDatabasePool, targetPayloadStorageRoot, context }) {
      if (!dependencies.restore) throw new RestoreError("restore_failed", "Restore service unavailable.");
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "RestoreBackup",
        causeChain: context.causeChain,
      });
      const now = dependencies.clock();
      const correlationId = context.causeChain[0] ?? dependencies.createId();
      if (recoveryKey !== undefined && (typeof recoveryKey !== "string" || !/^[a-f0-9]{64}$/i.test(recoveryKey))) {
        throw new RestoreError("invalid_recovery_key", "Recovery key must be 64 hexadecimal characters.");
      }
      const request = {
        backupId,
        backupDirectory,
        recoveryKeyFingerprint: recoveryKey === undefined ? undefined
          : createHash("sha256").update(recoveryKey.toLowerCase(), "utf8").digest("hex"),
      };
      const command = await dependencies.repository.resolveCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "RestoreBackup",
        idempotencyKey,
        resourceId: dependencies.createId(),
        commandId: dependencies.createId(),
        correlationId,
        requestDigest: commandDigest(request),
        expiresAt: new Date(now.getTime() + 86_400_000),
        createdAt: now,
      });
      return executeAcceptedCommand({
        clientIdentityId: client.clientIdentityId,
        commandType: "RestoreBackup",
        idempotencyKey,
        command,
        correlationId,
        resourceType: "Restore",
        queryHref: `/restores/${command.resourceId}`,
        execute: async () => {
          const restore = await dependencies.restore!.restore({
            id: command.resourceId,
            clientIdentityId: client.clientIdentityId,
            ...(backupId !== undefined ? { backupId } : {}),
            ...(backupDirectory !== undefined ? { backupDirectory } : {}),
            ...(recoveryKey !== undefined ? { recoveryKey } : {}),
            ...(targetDatabasePool !== undefined ? { targetDatabasePool } : {}),
            ...(targetPayloadStorageRoot !== undefined ? { targetPayloadStorageRoot } : {}),
          });
          return { restore: publicRestoreRecord(restore) };
        },
      });
    },

    async getRestore({ sessionToken, restoreId, context }) {
      if (!dependencies.restore) throw new RestoreError("restore_failed", "Restore service unavailable.");
      await dependencies.access.authorize({
        sessionToken,
        action: "GetRestore",
        causeChain: context.causeChain,
      });
      const restore = await dependencies.restore.get(restoreId);
      if (!restore) {
        throw new RestoreError("restore_not_found", "The requested restore record was not found.");
      }
      return publicRestoreRecord(restore);
    },

    async listRestores({ sessionToken, limit, cursor, context }) {
      if (!dependencies.restore) throw new RestoreError("restore_failed", "Restore service unavailable.");
      const client = await dependencies.access.authorize({
        sessionToken,
        action: "ListRestores",
        causeChain: context.causeChain,
      });

      return paginate({ limit, cursor }, { resource: "restores", identity: client.clientIdentityId },
        async window => mapListWindow(await dependencies.restore!.listPage(window), publicRestoreRecord));
    },

  };
}
