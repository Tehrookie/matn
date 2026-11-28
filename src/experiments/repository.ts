import type { ListWindow, ListWindowResult } from "../shared/list-pagination.js";
import type { ManualReviewRecord, ManualJudgment } from "./manual-review.js";
import type {
  ExperimentStatus,
  TrialStatus,
  ExperimentManifest,
  ExperimentOrigin,
  ExecutionOutcome,
  EvaluationOutcome,
  EligibilityOutcome,
  ResultSelectionRecord,
  SelectionRecommendationRecord,
} from "./types.js";
import type { PromotionProposal } from "./promotion.js";
import type { CaseAdjudication, CorpusCaseMaterialization, CorpusReport } from "./corpus.js";

export interface ExperimentRecord {
  id: string;
  name: string;
  description?: string | undefined;
  status: ExperimentStatus;
  origin: ExperimentOrigin;
  clientIdentityId?: string | undefined;
  manifest: ExperimentManifest;
  manifestFingerprint: string;
  createdAt: Date;
  startedAt?: Date | undefined;
  completedAt?: Date | undefined;
  cancelledAt?: Date | undefined;
  cancellationReason?: string | undefined;
}

export interface ExperimentTrialRecord {
  id: string;
  experimentId: string;
  caseId: string;
  variantId: string;
  repetitionIndex: number;
  scheduleSlot: number;
  operationRunId?: string | undefined;
  workflowRunId?: string | undefined;
  waitingReason?: { code: string; message: string } | undefined;
  status: TrialStatus;
  executionOutcome?: ExecutionOutcome | undefined;
  evaluationOutcome?: EvaluationOutcome | undefined;
  eligibilityOutcome?: EligibilityOutcome | undefined;
  createdAt: Date;
  startedAt?: Date | undefined;
  completedAt?: Date | undefined;
}

export interface ExperimentRepository {
  createManualReview(record: ManualReviewRecord): Promise<void>;
  getManualReview(id: string): Promise<ManualReviewRecord | null>;
  appendManualJudgment(record: ManualJudgment): Promise<boolean>;
  getManualJudgmentsPage?(reviewId: string, window: ListWindow): Promise<ListWindowResult<ManualJudgment>>;
  getManualJudgments(reviewId: string): Promise<ManualJudgment[]>;
  createExperiment(record: ExperimentRecord): Promise<void>;
  /** Persist the comparison and its complete schedule as one unit. */
  createExperimentWithTrials(record: ExperimentRecord, trials: readonly ExperimentTrialRecord[]): Promise<void>;
  getExperiment(id: string): Promise<ExperimentRecord | null>;
  getRunningExperiments(): Promise<ExperimentRecord[]>;
  /**
   * Experiments that a Workflow Experiment Step delegated and that Experiments
   * reconciliation is allowed to drive. Unstarted Owner experiments are excluded. A Running Owner experiment has
   * already accepted StartExperiment and must recover after process loss.
   */
  getDrivableExperiments(cancelledIds?: readonly string[]): Promise<ExperimentRecord[]>;
  hasPinnedCatalogSnapshot(id: string, capability: string, providerRevisionIds: readonly string[]): Promise<boolean>;
  /** Single comparison driver; PostgreSQL releases its session lock on process loss. */
  acquireRunner(): Promise<(() => Promise<void>) | null>;
  claimExperiment(id: string, startedAt: Date, resumeRunning?: boolean): Promise<boolean>;
  updateExperimentStatus(
    id: string,
    status: ExperimentStatus,
    update: {
      startedAt?: Date | undefined;
      completedAt?: Date | undefined;
      cancelledAt?: Date | undefined;
      cancellationReason?: string | undefined;
    },
  ): Promise<void>;
  createTrials(trials: readonly ExperimentTrialRecord[]): Promise<void>;
  getTrials(experimentId: string): Promise<ExperimentTrialRecord[]>;
  getTrial(trialId: string): Promise<ExperimentTrialRecord | null>;
  updateTrial(trialId: string, update: Partial<ExperimentTrialRecord>): Promise<void>;
  createResultSelection(selection: ResultSelectionRecord): Promise<void>;
  getResultSelectionsPage?(experimentId: string, window: ListWindow): Promise<ListWindowResult<ResultSelectionRecord>>;
  getResultSelections(experimentId: string): Promise<ResultSelectionRecord[]>;
  getResultSelection(id: string): Promise<ResultSelectionRecord | null>;
  createSelectionRecommendation(recommendation: SelectionRecommendationRecord): Promise<void>;
  getSelectionRecommendationsPage?(experimentId: string, window: ListWindow): Promise<ListWindowResult<SelectionRecommendationRecord>>;
  getSelectionRecommendations(experimentId: string): Promise<SelectionRecommendationRecord[]>;
  getSelectionRecommendation(id: string): Promise<SelectionRecommendationRecord | null>;
  createPromotionProposal(proposal: PromotionProposal): Promise<void>;
  getPromotionProposal(id: string): Promise<PromotionProposal | null>;
  createCorpusCaseMaterialization(materialization: CorpusCaseMaterialization): Promise<void>;
  getCorpusCaseMaterializations(corpusId: string): Promise<CorpusCaseMaterialization[]>;
  createCorpusReport(report: CorpusReport): Promise<void>;
  getCorpusReport(id: string): Promise<CorpusReport | null>;
  publishCorpusReport(id: string, publishedAt: Date, review: NonNullable<CorpusReport["review"]>): Promise<boolean>;
  createCaseAdjudication(adjudication: CaseAdjudication): Promise<void>;
  getCaseAdjudications(reportId: string): Promise<CaseAdjudication[]>;
}
