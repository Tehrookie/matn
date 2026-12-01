import type { createArtifactService } from "../../src/artifacts/service.js";
import type { createIngestionService } from "../../src/ingestion/service.js";
import type { createExecutionService } from "../../src/execution/service.js";
import type { createProviderService } from "../../src/providers/service.js";
import type { createWorkflowService, DelegatedExperimentInterface } from "../../src/workflows/service.js";
import type { createRetrievalService } from "../../src/retrieval/service.js";
import type { createExperimentService } from "../../src/experiments/service.js";
import type { createBackupService } from "../../src/backup/service.js";
import type { createRestoreService } from "../../src/backup/restore-service.js";

/**
 * The narrow Experiments seam a Workflow uses. Workflow tests that never define an
 * Experiment Step or a Result Selection Gate pass this so any accidental delegation
 * fails loudly instead of silently succeeding.
 */
export function unavailableDelegatedExperiments(): DelegatedExperimentInterface {
  const unavailable = async (): Promise<never> => {
    throw new Error("delegated Experiment interface was not requested");
  };
  return { create: unavailable, get: unavailable, getResultSelection: unavailable };
}

export function unavailableDomainServices(): {
  ingestion: ReturnType<typeof createIngestionService>;
  artifacts: ReturnType<typeof createArtifactService>;
  execution: ReturnType<typeof createExecutionService>;
  providers: ReturnType<typeof createProviderService>;
  workflows: ReturnType<typeof createWorkflowService>;
  retrieval: ReturnType<typeof createRetrievalService>;
  experiments: ReturnType<typeof createExperimentService>;
  backup: ReturnType<typeof createBackupService>;
  restore: ReturnType<typeof createRestoreService>;
} {
  const unavailable = async (): Promise<never> => {
    throw new Error("domain service was not requested");
  };
  return {
    ingestion: {
      createSession: unavailable,
      upload: unavailable,
      fetch: unavailable,
      finalize: unavailable,
      get: unavailable,
      attemptRecovery: unavailable,
      getRecoveryAttempts: unavailable,
      getRecoveryAttemptsPage: unavailable,
      getRecoveryAttempt: unavailable,
      getPartialRecoveryReport: unavailable,
    },
    artifacts: {
      setPin: async () => { throw new Error("unused"); },
      previewRetention: async () => { throw new Error("unused"); },
      reconcileRetention: async () => { throw new Error("unused"); },
      getDisplay: unavailable,
      updateDisplay: unavailable,
      reissueDownloadGrantToken: () => { throw new Error("domain service was not requested"); },
      acceptIngestion: unavailable,
      createDownloadGrant: unavailable,
      download: unavailable,
      requestDeletion: unavailable,
      restore: unavailable,
      repairQuarantined: unavailable,
      purgeNow: unavailable,
      purgeDue: unavailable,
      getDisposition: unavailable,
      getAvailable: unavailable,
      get: unavailable,
      commitFullPdfRecovery: unavailable,
      commitPartialPdfRecovery: unavailable,
      getBundleMembers: unavailable,
      createBundle: unavailable,
    },
    execution: {
      diagnostics: unavailable,
      control: unavailable,
      moduleOperations: async () => [],
      start: unavailable,
      get: unavailable,
      hasValidCachedResult: unavailable,
      events: unavailable,
      cancel: unavailable,
      approveDisclosure: unavailable,
      redispatchPending: unavailable,
    },
    providers: {
      getCatalog: unavailable,
      setOwnerDefault: unavailable,
      applyPromotion: unavailable,
    },
    workflows: {
      startExperimentTrial: unavailable,
      observeExperimentTrial: unavailable,
      publishDefinition: unavailable,
      getDefinition: unavailable,
      start: unavailable,
      get: unavailable,
      reconcile: unavailable,
      cancel: unavailable,
      hold: unavailable,
      resume: unavailable,
      rerunStep: unavailable,
      restorePreviousResult: unavailable,
      applyResultSelection: unavailable,
    },
    retrieval: {
      noteArtifactDeletion: unavailable,
      createCollection: unavailable,
      getCollection: unavailable,
      listCollections: unavailable,
      getCollectionChunk: unavailable,
      addDocumentToCollection: unavailable,
      removeDocumentFromCollection: unavailable,
      rebuildIndex: unavailable,
      reconcile: unavailable,
      search: unavailable,
    },
    experiments: {
      recoverInterrupted: unavailable,
      reconcile: unavailable,
      create: unavailable,
      get: unavailable,
      start: unavailable,
      cancel: unavailable,
      createManualReview: unavailable,
      getManualReview: unavailable,
      getManualJudgmentsPage: unavailable,
      recordManualJudgment: unavailable,
      createResultSelection: unavailable,
      getResultSelections: unavailable,
      getResultSelectionsPage: unavailable,
      getResultSelection: unavailable,
      createPromotionProposal: unavailable,
      getPromotionProposal: unavailable,
      getCorpusRevision: unavailable,
      registerCorpusCase: unavailable,
      createCorpusReport: unavailable,
      getCorpusReport: unavailable,
      publishCorpusReport: unavailable,
      recordCaseAdjudication: unavailable,
      createSelectionRecommendation: unavailable,
      getSelectionRecommendations: unavailable,
      getSelectionRecommendationsPage: unavailable,
      getSelectionRecommendation: unavailable,
    },
    backup: {
      create: unavailable,
      get: unavailable,
      list: unavailable,
      listPage: unavailable,
      verify: unavailable,
    },
    restore: {
      restore: unavailable,
      get: unavailable,
      list: unavailable,
      listPage: unavailable,
      verify: unavailable,
    },
  };
}
