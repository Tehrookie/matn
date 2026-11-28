import type { ListWindow } from "../shared/list-pagination.js";
import { buildManualReview, validateManualProtocol, validateManualJudgment, reviewDigest, manualReviewReport, manualReviewPresentation } from "./manual-review.js";
import type { ResultSelectionAuthority } from "./types.js";
import { isDeepStrictEqual } from "node:util";
import { WorkflowError, type createWorkflowService } from "../workflows/service.js";
import type {
  ExperimentView,
  ExperimentManifest,
  ResultSelectionRecord,
  SelectionRecommendationRecord,
  ExperimentTrialView,
  ExperimentOrigin,
} from "./types.js";
import { isTerminalTrialStatus } from "./types.js";
import {
  validateExperimentManifest,
  generateBalancedSchedule,
  ExperimentValidationError,
} from "./manifest.js";
import {
  evaluateExecutionOutcome,
  evaluateMetricsOutcome,
  evaluateEligibilityOutcome,
} from "./evaluator.js";
import {
  computeCoverageReport,
  computeSliceSummaries,
  computeParetoFront,
} from "./aggregation.js";
import type {
  ExperimentRepository,
  ExperimentRecord,
  ExperimentTrialRecord,
} from "./repository.js";
import { ExperimentError } from "./errors.js";
export { ExperimentError } from "./errors.js";
import {
  evaluateCorpusCalibrationEvidence,
  evaluatePromotion,
  validatePromotionPolicy,
  type PromotionPolicy,
  type PromotionProposal,
} from "./promotion.js";
import {
  CorpusError,
  buildCorpusReport,
  type CaseAdjudication,
  type CorpusCaseDeclaration,
  type CorpusCaseMaterialization,
  type CorpusCaseMaterializationStatus,
  type CorpusObservationResolver,
  type CorpusPlatformDefaultRun,
  type CorpusReport,
  type CorpusRevision,
} from "./corpus.js";
import { findCorpusRevision, latestCorpusRevision } from "./corpus-catalog.js";
import { ExecutionError, type createExecutionService, type OperationRunView } from "../execution/service.js";

export interface CorpusRevisionView {
  schemaVersion: "corpus-revision-v1";
  corpusId: string;
  revision: string;
  fingerprint: string;
  previousRevision?: string;
  changeNote: CorpusRevision["changeNote"];
  evaluationTarget: CorpusRevision["evaluationTarget"];
  criticalRisks: CorpusRevision["criticalRisks"];
  sliceDimensions: string[];
  cases: Array<CorpusCaseDeclaration & {
    materialization: CorpusCaseMaterializationStatus;
    inputArtifactId?: string;
    contentSha256?: string;
    availableActions: string[];
  }>;
}

export interface ExperimentServiceDependencies {
  repository: ExperimentRepository;
  executionService: ReturnType<typeof createExecutionService>;
  workflowService?: Pick<ReturnType<typeof createWorkflowService>, "getDefinition" | "startExperimentTrial" | "observeExperimentTrial" | "cancel">;

  clock: () => Date;
  createId: () => string;
  isWorkflowCancelled?: (origin: Extract<ExperimentOrigin, { kind: "WorkflowStep" }>) => Promise<boolean>;
  extractTextFromArtifact?: (artifactId: string) => Promise<string | undefined>;
  /** Reads the verified Content Descriptor digest of an ingested Artifact. */
  readArtifactContent?: (artifactId: string) => Promise<{ sha256: string; mediaType: string } | undefined>;
  /**
   * Resolves the Provider Revision the Capability's Platform Default resolves to, named the
   * way an Operation Run's Selection Decision names it. The Experiment Manifest pins
   * revisions by identity, so this is what lets a Variant name the Platform Default.
   */
  resolvePlatformDefaultRevision?: (capability: string) => Promise<string | undefined>;
  observeDocumentRun?: CorpusObservationResolver;
}

export function createExperimentService(dependencies: ExperimentServiceDependencies) {
  function toTrialView(record: ExperimentTrialRecord): ExperimentTrialView {
    return {
      id: record.id,
      experimentId: record.experimentId,
      caseId: record.caseId,
      variantId: record.variantId,
      repetitionIndex: record.repetitionIndex,
      scheduleSlot: record.scheduleSlot,
      operationRunId: record.operationRunId,
      workflowRunId: record.workflowRunId,
      waitingReason: record.waitingReason,
      status: record.status,
      executionOutcome: record.executionOutcome,
      evaluationOutcome: record.evaluationOutcome,
      eligibilityOutcome: record.eligibilityOutcome,
      createdAt: record.createdAt.toISOString(),
      startedAt: record.startedAt?.toISOString(),
      completedAt: record.completedAt?.toISOString(),
    };
  }

  function assembleExperimentView(
    experiment: ExperimentRecord,
    trials: readonly ExperimentTrialRecord[],
    selections: readonly ResultSelectionRecord[],
  ): ExperimentView {
    const trialViews = trials.map(toTrialView);
    const coverage = computeCoverageReport(experiment.manifest, trialViews);
    const sliceSummaries = computeSliceSummaries(experiment.manifest, trialViews);
    const paretoFront = computeParetoFront(
      sliceSummaries,
      experiment.manifest.selectionPolicy.rankedObjectives ?? [],
    );

    const view: ExperimentView = {
      schemaVersion: "experiment-v1",
      id: experiment.id,
      name: experiment.name,
      description: experiment.description,
      status: experiment.status,
      manifest: experiment.manifest,
      manifestFingerprint: experiment.manifestFingerprint,
      coverage,
      sliceSummaries,
      paretoFront,
      trials: trialViews,
      selections: [...selections],
      createdAt: experiment.createdAt.toISOString(),
      startedAt: experiment.startedAt?.toISOString(),
      completedAt: experiment.completedAt?.toISOString(),
      cancelledAt: experiment.cancelledAt?.toISOString(),
      cancellationReason: experiment.cancellationReason,
    };
    return view;
  }

  function unexecutedOutcomes(manifest: ExperimentManifest, caseId: string, status: "Skipped" | "Cancelled") {
    const inputCase = manifest.inputSet.cases.find((item) => item.caseId === caseId)!;
    const executionOutcome = { status, errorCode: status === "Skipped" ? "budget_exhausted" : "experiment_cancelled" } as const;
    const evaluationOutcome = evaluateMetricsOutcome(executionOutcome, inputCase, manifest.evaluationContract);
    const eligibilityOutcome = evaluateEligibilityOutcome(
      executionOutcome, evaluationOutcome, manifest.evaluationContract.eligibilityGates,
    );
    return { executionOutcome, evaluationOutcome, eligibilityOutcome };
  }

  /**
   * Resolves which of an Experiment's eligible Trials really ran the Capability's Platform
   * Default. A Trial counts when its Operation Run resolved by Platform Default precedence
   * **or** when the Provider Revision it pinned is the Capability's Platform Default. The
   * second form matters because an Experiment Manifest pins revisions by identity, so the only
   * way to name the Platform Default in a Variant is to pin it explicitly; a Trial that pinned
   * some other revision, or resolved through an Owner Default, is never calibration evidence.
   */
  async function resolvePlatformDefaultRuns(
    view: ExperimentView,
    clientIdentityId: string,
  ): Promise<CorpusPlatformDefaultRun[]> {
    const platformDefault = dependencies.resolvePlatformDefaultRevision
      ? await dependencies.resolvePlatformDefaultRevision(view.manifest.evaluationTarget)
      : undefined;
    const runs: CorpusPlatformDefaultRun[] = [];
    for (const trial of view.trials) {
      if (!trial.operationRunId || trial.eligibilityOutcome?.status !== "Eligible") continue;
      // A run that cannot be read is not silently dropped: a Corpus Report that quietly
      // omitted verifiable runs would make `insufficient_platform_default_runs` look like a
      // coverage shortfall instead of an infrastructure failure.
      const operationRun = await dependencies.executionService.get({
        clientIdentityId, operationRunId: trial.operationRunId,
      });
      const ranPlatformDefault = operationRun.selectionDecision.reason === "Platform Default"
        || (operationRun.selectionDecision.reason === "Run Override"
          && platformDefault !== undefined
          && operationRun.selectionDecision.providerRevision === platformDefault);
      if (!ranPlatformDefault) continue;
      runs.push({
        operationRunId: trial.operationRunId,
        variantId: trial.variantId,
        caseId: trial.caseId,
        repetitionIndex: trial.repetitionIndex,
        providerRevision: operationRun.selectionDecision.providerRevision,
        catalogSnapshot: operationRun.catalogSnapshot.revision,
        ...(operationRun.selectionDecision.profileRevision
          ? { profileRevision: operationRun.selectionDecision.profileRevision } : {}),
        eligible: true,
        recordedAt: trial.completedAt ?? trial.startedAt ?? trial.createdAt,
      });
    }
    return runs;
  }

  return {
    async createPromotionProposal(input: {
      id: string;
      selectionId: string;
      policy: PromotionPolicy;
      authority: ResultSelectionRecord["authority"];
    }): Promise<PromotionProposal> {
      const policy = validatePromotionPolicy(input.policy);
      const selection = await dependencies.repository.getResultSelection(input.selectionId);
      if (!selection) throw new ExperimentError("result_selection_not_found", "Result Selection was not found.");
      const view = await this.get({ experimentId: selection.experimentId });
      const selectedTrial = view.trials.find((trial) => trial.id === selection.trialId
        && trial.variantId === selection.variantId
        && trial.eligibilityOutcome?.status === "Eligible"
        && trial.executionOutcome?.outputArtifacts?.some((output) => output.artifactId === selection.artifactId));
      if (!selectedTrial) {
        throw new ExperimentError("promotion_comparison_unavailable", "Result Selection must point to an eligible Trial output.");
      }
      const variant = view.manifest.variants.find((item) => item.variantId === selection.variantId);
      if (!variant || variant.kind === "Workflow" || variant.capability !== view.manifest.evaluationTarget) {
        throw new ExperimentError("promotion_comparison_unavailable", "Selected Variant must match the Evaluation Target.");
      }
      const calibration = await evaluateCorpusCalibrationEvidence(
        view, variant.capability, policy,
        (reportId) => dependencies.repository.getCorpusReport(reportId),
      );
      const gates = evaluatePromotion(view, selection, policy, calibration);
      const proposal: PromotionProposal = {
        schemaVersion: "promotion-proposal-v1",
        id: input.id,
        experimentId: view.id,
        selectionId: selection.id,
        capability: variant.capability,
        providerRevisionId: variant.providerRevisionId,
        catalogSnapshotId: view.manifest.catalogSnapshotId,
        manifestFingerprint: view.manifestFingerprint,
        policy,
        gates,
        eligible: gates.every((gate) => gate.passed),
        authority: input.authority,
        createdAt: dependencies.clock().toISOString(),
      };
      await dependencies.repository.createPromotionProposal(proposal);
      return proposal;
    },

    async getPromotionProposal(input: { id: string }): Promise<PromotionProposal> {
      const proposal = await dependencies.repository.getPromotionProposal(input.id);
      if (!proposal) throw new ExperimentError("promotion_proposal_not_found", "Promotion Proposal was not found.");
      return proposal;
    },
    async recoverInterrupted(): Promise<number> {
      // A process loss does not revoke committed outcomes or abandon the schedule.
      // Startup/Restore must not wait for Workers. Normal reconciliation resumes
      // these durable intents once the Execution topology is available.
      return (await dependencies.repository.getRunningExperiments()).length;
    },

    async create(input: {
      clientIdentityId: string;
      manifest: unknown;
      id?: string;
      origin?: ExperimentOrigin;
    }): Promise<ExperimentView> {
      const validatedManifest = validateExperimentManifest(input.manifest);
      for (const variant of validatedManifest.variants) {
        if (variant.kind === "Workflow") {
          if (!dependencies.workflowService) throw new ExperimentValidationError("Workflow Trial execution is unavailable.");
          const pinned = variant.workflow;
          const published = await dependencies.workflowService.getDefinition({ definitionId: pinned.definitionId, revision: pinned.revision });
          if (published.revisionId !== pinned.revisionId || !isDeepStrictEqual(published.definition, pinned.definition)) {
            throw new ExperimentValidationError("Workflow Variant must pin the exact published Definition revision.");
          }
          for (const step of pinned.definition.steps) {
            if (!await dependencies.repository.hasPinnedCatalogSnapshot(pinned.catalogSnapshotIds[step.id]!, step.capability!, [step.runOverride!.providerRevisionId])) {
              throw new ExperimentValidationError("The pinned Catalog Snapshot must contain every Workflow step Provider binding.");
            }
          }
        } else if (!await dependencies.repository.hasPinnedCatalogSnapshot(
          validatedManifest.catalogSnapshotId, variant.capability, [variant.providerRevisionId],
        )) throw new ExperimentValidationError("The pinned Catalog Snapshot must contain every Variant Provider Revision.");
      }
      const experimentId = input.id ?? dependencies.createId();
      if (input.id) {
        const existing = await dependencies.repository.getExperiment(input.id);
        if (existing) {
          const expectedOrigin = input.origin ?? { kind: "Owner" };
          const sameOrigin = existing.origin.kind === expectedOrigin.kind
            && (existing.origin.kind === "Owner" || (
              expectedOrigin.kind === "WorkflowStep"
              && existing.origin.workflowRunId === expectedOrigin.workflowRunId
              && existing.origin.stepId === expectedOrigin.stepId
              && existing.origin.stepGenerationId === expectedOrigin.stepGenerationId
            ));
          if (existing.manifestFingerprint !== validatedManifest.manifestFingerprint
            || existing.clientIdentityId !== input.clientIdentityId
            || !sameOrigin) {
            throw new ExperimentError("experiment_identity_conflict", "Experiment identity is already bound to a different comparison.");
          }
          return this.get({ experimentId: input.id });
        }
      }
      const now = dependencies.clock();

      const experimentRecord: ExperimentRecord = {
        id: experimentId,
        name: validatedManifest.name,
        description: validatedManifest.description,
        status: "Planned",
        origin: input.origin ?? { kind: "Owner" },
        clientIdentityId: input.clientIdentityId,
        manifest: validatedManifest,
        manifestFingerprint: validatedManifest.manifestFingerprint!,
        createdAt: now,
      };

      const scheduledSlots = generateBalancedSchedule(
        validatedManifest.inputSet.cases,
        validatedManifest.variants,
        validatedManifest.repetitionCount,
        validatedManifest.seed,
      );

      const trialRecords: ExperimentTrialRecord[] = scheduledSlots.map((slot) => ({
        id: dependencies.createId(),
        experimentId,
        caseId: slot.caseId,
        variantId: slot.variantId,
        repetitionIndex: slot.repetitionIndex,
        scheduleSlot: slot.scheduleSlot,
        status: "Pending",
        createdAt: now,
      }));

      try {
        await dependencies.repository.createExperimentWithTrials(experimentRecord, trialRecords);
      } catch (error) {
        // Two reconcilers may race to create the same reserved identity. The losing
        // transaction observes the committed row and runs the same identity checks.
        if (input.id && (error as { code?: unknown })?.code === "23505"
          && await dependencies.repository.getExperiment(input.id)) {
          return this.create(input);
        }
        throw error;
      }

      return assembleExperimentView(experimentRecord, trialRecords, []);
    },

    async get(input: { experimentId: string; includeSelections?: boolean }): Promise<ExperimentView> {
      const experiment = await dependencies.repository.getExperiment(input.experimentId);
      if (!experiment) {
        throw new ExperimentError("experiment_not_found", `Experiment '${input.experimentId}' was not found.`);
      }

      const trials = await dependencies.repository.getTrials(input.experimentId);
      const selections = input.includeSelections === false ? [] : await dependencies.repository.getResultSelections(input.experimentId);

      return assembleExperimentView(experiment, trials, selections);
    },

    async start(input: {
      clientIdentityId: string;
      experimentId: string;
      causeChain?: string[];
    }): Promise<ExperimentView> {
      const releaseRunner = await dependencies.repository.acquireRunner();
      if (!releaseRunner) throw new ExperimentError("experiment_busy", "A local experiment driver is already active.");
      try {
        const experiment = await dependencies.repository.getExperiment(input.experimentId);
        if (!experiment) {
          throw new ExperimentError("experiment_not_found", `Experiment '${input.experimentId}' was not found.`);
        }
        if (experiment.status === "Completed") return this.get({ experimentId: experiment.id });
        if (experiment.origin.kind === "WorkflowStep" && await dependencies.isWorkflowCancelled?.(experiment.origin)) {
          return this.cancel({ clientIdentityId: input.clientIdentityId, experimentId: experiment.id, reason: "Delegating Workflow was cancelled." });
        }
        // `AwaitingApproval` is a resumable state: an external Variant parked on a
        // matching Disclosure Approval continues once the Owner approves it.
        if (experiment.status !== "Planned" && experiment.status !== "AwaitingApproval" && experiment.status !== "Held" && experiment.status !== "Running") {
          throw new ExperimentError("invalid_experiment_state", `Experiment is in '${experiment.status}' state and cannot be started.`);
        }

        // `maxWallMilliseconds` bounds executed wall time, not time the Experiment spent
        // parked on an Owner decision. A resumed pass therefore measures its budget from
        // the moment it resumed; otherwise waiting for a Disclosure Approval would consume
        // the whole budget and cancel the Trial the Owner just released.
        const startTime = dependencies.clock();
        if (!await dependencies.repository.claimExperiment(input.experimentId, startTime, experiment.status === "Running")) {
          throw new ExperimentError("experiment_busy", "A local experiment is already running.");
        }
        const budgetOrigin = (experiment.status === "AwaitingApproval" || experiment.status === "Held")
          ? startTime
          : new Date(experiment.startedAt ?? startTime);

        const trials = await dependencies.repository.getTrials(input.experimentId);
        const manifest = experiment.manifest;
        const budget = manifest.budget;

        // A durable start reserves one Trial slot, even while parked. This also
        // bounds mixed Operation/Workflow comparisons across retries and resume.
        let consumedTrialCount = trials.filter((trial) => trial.startedAt).length;

        // Sequential execution strictly respecting scheduleSlot to enforce concurrencyLimit=1
        // and prevent concurrent local CPU / memory performance measurement collisions.
        for (const trial of trials) {
          // A Trial with a terminal outcome is never re-executed, so resuming an
          // experiment that is waiting for approval does not repeat completed work.
          if (isTerminalTrialStatus(trial.status)) continue;

          // Re-check current experiment status for external cancellation
          const currentExp = await dependencies.repository.getExperiment(input.experimentId);
          if (currentExp?.status === "Cancelled") {
            await dependencies.repository.updateTrial(trial.id, {
              status: "Cancelled", ...unexecutedOutcomes(manifest, trial.caseId, "Cancelled"),
            });
            continue;
          }

          const inputCase = manifest.inputSet.cases.find((c) => c.caseId === trial.caseId);
          const variant = manifest.variants.find((v) => v.variantId === trial.variantId);
          if (!inputCase || !variant) {
            await dependencies.repository.updateTrial(trial.id, {
              status: "Failed",
              executionOutcome: {
                status: "Failed",
                errorCode: "case_or_variant_not_found",
                errorMessage: `Missing case '${trial.caseId}' or variant '${trial.variantId}'.`,
              },
            });
            continue;
          }

          if (variant.kind === "Workflow") {
            const workflows = dependencies.workflowService!;
            const runId = trial.workflowRunId ?? trial.id;
            if (trial.status === "Pending" && ((budget.maxTrials !== undefined && consumedTrialCount >= budget.maxTrials)
              || (budget.maxWallMilliseconds !== undefined && dependencies.clock().getTime() - budgetOrigin.getTime() >= budget.maxWallMilliseconds))) {
              await dependencies.repository.updateTrial(trial.id, { status: "Skipped", ...unexecutedOutcomes(manifest, trial.caseId, "Skipped") });
              continue;
            }
            await dependencies.repository.updateTrial(trial.id, { workflowRunId: runId, status: "Running", startedAt: trial.startedAt ?? dependencies.clock() });
            if (!trial.startedAt) consumedTrialCount++;
            let outcome: import("./types.js").ExecutionOutcome | undefined;
            try {
              await workflows.startExperimentTrial({ workflowRunId: runId, clientIdentityId: input.clientIdentityId,
                experimentId: experiment.id, variant, inputArtifactId: inputCase.inputArtifactId });
              let budgetCancelled = false;
              for (;;) {
                const current = await dependencies.repository.getExperiment(experiment.id);
                if (current?.status === "Cancelled" || (!budgetCancelled && budget.maxWallMilliseconds !== undefined
                  && dependencies.clock().getTime() - budgetOrigin.getTime() >= budget.maxWallMilliseconds)) {
                  await workflows.cancel({ workflowRunId: runId, clientIdentityId: input.clientIdentityId,
                    commandId: trial.id, correlationId: experiment.id, reason: current?.status === "Cancelled" ? "Experiment cancelled by Owner." : "Experiment wall time budget exhausted." });
                  budgetCancelled = true;
                }
                const observed = await workflows.observeExperimentTrial({ workflowRunId: runId, clientIdentityId: input.clientIdentityId });
                if (observed.executionOutcome) { outcome = observed.executionOutcome; break; }
                if (observed.status === "AwaitingApproval" || observed.status === "Held") {
                  await dependencies.repository.updateTrial(trial.id, { status: observed.status,
                    waitingReason: observed.reason ?? { code: observed.status === "Held" ? "workflow_held" : "disclosure_approval_pending", message: "Workflow waits for an Owner decision." } });
                  break;
                }
                await new Promise(resolve => setTimeout(resolve, 100));
              }
            } catch (error) {
              if (!(error instanceof WorkflowError)) throw error;
              outcome = { status: "Failed", workflowRunId: runId, errorCode: error.code, errorMessage: error.message };
            }
            if (!outcome) continue;
            let text: string | undefined;
            if (outcome.status === "Succeeded") {
              const artifactId = outcome.outputArtifacts?.find(output => output.port === variant.workflow.evaluationOutput)?.artifactId;
              if (artifactId) {
                try { text = await dependencies.extractTextFromArtifact?.(artifactId); } catch { /* Missing metrics remain explicit. */ }
              }
            }
            const evaluationOutcome = evaluateMetricsOutcome(outcome, inputCase, manifest.evaluationContract, text);
            const eligibilityOutcome = evaluateEligibilityOutcome(outcome, evaluationOutcome, manifest.evaluationContract.eligibilityGates);
            await dependencies.repository.updateTrial(trial.id, {
              status: outcome.status === "Succeeded" ? "Succeeded" : outcome.status === "Cancelled" ? "Cancelled" : "Failed",
              executionOutcome: outcome, evaluationOutcome, eligibilityOutcome, completedAt: dependencies.clock(),
            });
            continue;
          }

          // A Trial already parked on a matching Disclosure Approval never re-requests
          // the Operation Run. It is only observed until the Owner approves or cancels.
          const isResumingDeferredTrial = trial.status === "AwaitingApproval" && trial.operationRunId !== undefined;

          if (!isResumingDeferredTrial && trial.status === "Pending") {
            // Check budget limits
            if (
              (budget.maxTrials !== undefined && consumedTrialCount >= budget.maxTrials) ||
              (budget.maxWallMilliseconds !== undefined && dependencies.clock().getTime() - budgetOrigin.getTime() >= budget.maxWallMilliseconds)
            ) {
              await dependencies.repository.updateTrial(trial.id, {
                status: "Skipped",
                ...unexecutedOutcomes(manifest, trial.caseId, "Skipped"),
              });
              continue;
            }
          }

          const trialStart = dependencies.clock();
          if (!isResumingDeferredTrial) {
            await dependencies.repository.updateTrial(trial.id, {
              status: "Running",
              startedAt: trial.startedAt ?? trialStart,
            });
            if (!trial.startedAt) consumedTrialCount++;
          }

          let opRun: OperationRunView | null = null;
          let executionError: { code?: string; message?: string } | undefined;
          let trialDuration = 0;
          let deferredForApproval = false;

          try {
            // The committed Trial is the durable intent. Never generate an identity
            // after sending the request: a crash may occur before linking its result.
            const runId = trial.operationRunId ?? trial.id;
            if (!isResumingDeferredTrial) {
              let startResult: OperationRunView | undefined;
              if (trial.status === "Running" || trial.operationRunId) {
                try {
                  startResult = await dependencies.executionService.get({ clientIdentityId: input.clientIdentityId, operationRunId: runId });
                } catch (error) {
                  if (!(error instanceof ExecutionError) || error.code !== "operation_run_not_found") throw error;
                }
              }
              startResult ??= await dependencies.executionService.start({
                clientIdentityId: input.clientIdentityId,
                operationRunId: runId,
                commandId: trial.id,
                causality: {
                  correlationId: input.causeChain?.[0] ?? input.experimentId,
                  causationId: input.causeChain?.at(-1) ?? trial.id,
                },
                capability: variant.capability as any,
                artifactId: inputCase.inputArtifactId,
                priority: "Normal",
                forceExecution: !manifest.reusePolicy.allowResultCacheReuse,
                experimentId: input.experimentId,
                catalogSnapshotId: manifest.catalogSnapshotId,
                ...(variant.profileRevisionId ? { profileRevisionId: variant.profileRevisionId } : {}),
                runOverride: {
                  providerRevisionId: variant.providerRevisionId,
                  settings: variant.settings ?? {},
                },
              });

              await dependencies.repository.updateTrial(trial.id, {
                operationRunId: runId,
              });

              if ((await dependencies.repository.getExperiment(input.experimentId))?.status === "Cancelled"
                && (startResult.status === "Queued" || startResult.status === "Running")) {
                await dependencies.executionService.cancel({
                  clientIdentityId: input.clientIdentityId,
                  operationRunId: runId,
                  reason: "Experiment cancelled by Owner.",
                });
              }

              opRun = startResult;
            } else {
              opRun = await dependencies.executionService.get({
                clientIdentityId: input.clientIdentityId,
                operationRunId: trial.operationRunId!,
              });
            }

            // An external Variant is never started before a matching Disclosure
            // Approval. The Trial is parked with its Operation Run and the schedule
            // continues, so local Variants can still complete their comparison.
            if (opRun && opRun.status === "AwaitingApproval") {
              deferredForApproval = true;
            }

            // If operation run is still in-flight, await completion
            // Note: technical retries (Job Attempts) happen internally inside executionService without creating a new trial.
            let budgetCancellationRequested = false;
            while (opRun && !deferredForApproval && (opRun.status === "Queued" || opRun.status === "Running")) {
              if (!budgetCancellationRequested && budget.maxWallMilliseconds !== undefined
                && dependencies.clock().getTime() - budgetOrigin.getTime() >= budget.maxWallMilliseconds) {
                await dependencies.executionService.cancel({
                  clientIdentityId: input.clientIdentityId,
                  operationRunId: trial.operationRunId ?? runId,
                  reason: "Experiment wall time budget exhausted.",
                });
                budgetCancellationRequested = true;
              }
              await new Promise((resolve) => setTimeout(resolve, 100));
              opRun = await dependencies.executionService.get({
                clientIdentityId: input.clientIdentityId,
                operationRunId: trial.operationRunId ?? runId,
              });
            }
          } catch (err: any) {
            // Transport/database failures leave the durable intent available to the
            // next driver. Only a domain rejection is a terminal Trial outcome.
            if (!(err instanceof ExecutionError)) throw err;
            executionError = {
              code: err?.code ?? "execution_exception",
              message: err?.message ?? String(err),
            };
          }

          if (deferredForApproval) {
            await dependencies.repository.updateTrial(trial.id, { status: "AwaitingApproval" });
            continue;
          }

          const trialEnd = dependencies.clock();
          trialDuration = trialEnd.getTime() - (trial.status === "Running" ? trial.startedAt ?? trialStart : trialStart).getTime();
          // Extract text and provider-neutral ASR observations if available for evaluation.
          let extractedText: string | undefined;
          let transcription: Parameters<typeof evaluateMetricsOutcome>[4];
          if (opRun?.status === "Succeeded") {
            const res = opRun.result as Record<string, unknown> | undefined;
            const documentIrArtifactId = typeof res?.documentIrArtifactId === "string"
              ? res.documentIrArtifactId
              : opRun.outputManifest?.outputs.documentIr?.[0];
            if (documentIrArtifactId && dependencies.extractTextFromArtifact) {
              try {
                extractedText = await dependencies.extractTextFromArtifact(documentIrArtifactId);
              } catch {
                // Ignore extraction failures, will be reflected in null metrics
              }
            } else if (typeof res?.transcript === "string") {
              extractedText = res.transcript;
              if (typeof res.normalizedScoringView === "string"
                && typeof res.durationSeconds === "number"
                && Array.isArray(res.segments)) {
                const segments = res.segments.flatMap((segment) => {
                  if (!segment || typeof segment !== "object") return [];
                  const value = segment as Record<string, unknown>;
                  if (typeof value.start !== "number" || !Number.isFinite(value.start)
                    || typeof value.end !== "number" || !Number.isFinite(value.end)
                    || typeof value.text !== "string") return [];
                  return [{ start: value.start, end: value.end, text: value.text }];
                });
                if (segments.length === res.segments.length) {
                  transcription = {
                    timingAvailable: (res.cloud as {timing?:unknown}|undefined)?.timing !== "Unavailable",
                    strictTranscript: res.transcript,
                    normalizedScoringView: res.normalizedScoringView,
                    durationSeconds: res.durationSeconds,
                    segments,
                  };
                }
              }
            } else if (typeof res?.extractedText === "string") {
              extractedText = res.extractedText;
            }
          }

          const executionOutcome = evaluateExecutionOutcome({
            operationRun: opRun,
            extractedText,
            error: executionError,
            durationMilliseconds: trialDuration,
          });

          const evaluationOutcome = evaluateMetricsOutcome(
            executionOutcome,
            inputCase,
            manifest.evaluationContract,
            extractedText,
            transcription,
          );

          const eligibilityOutcome = evaluateEligibilityOutcome(
            executionOutcome,
            evaluationOutcome,
            manifest.evaluationContract.eligibilityGates,
          );

          const trialStatus = executionOutcome.status === "Cancelled"
            ? "Cancelled" : executionOutcome.status === "Succeeded" ? "Succeeded" : "Failed";

          await dependencies.repository.updateTrial(trial.id, {
            status: trialStatus,
            executionOutcome,
            evaluationOutcome,
            eligibilityOutcome,
            completedAt: trialEnd,
          });
        }

        const finalExp = await dependencies.repository.getExperiment(input.experimentId);
        const isCancelled = finalExp?.status === "Cancelled";
        // A Trial still parked on a matching Disclosure Approval keeps the Experiment in
        // `AwaitingApproval`; it is neither complete nor failed.
        const completedTrials = await dependencies.repository.getTrials(input.experimentId);
        const isAwaitingApproval = completedTrials.some((candidate) => candidate.status === "AwaitingApproval");
        const isHeld = completedTrials.some(candidate => candidate.status === "Held");
        const finalStatus = isCancelled
          ? "Cancelled"
          : isAwaitingApproval ? "AwaitingApproval" : isHeld ? "Held" : "Completed";

        if (!isCancelled) {
          await dependencies.repository.updateExperimentStatus(input.experimentId, finalStatus, {
            ...((isAwaitingApproval || isHeld) ? {} : { completedAt: dependencies.clock() }),
          });
        }

        const updatedExp = (await dependencies.repository.getExperiment(input.experimentId))!;
        const selections = await dependencies.repository.getResultSelections(input.experimentId);

        return assembleExperimentView(updatedExp, completedTrials, selections);
      } finally { await releaseRunner(); }
    },

    /**
     * Drives Experiment Step delegated comparisons. Experiments owns its Trials and
     * Operation Runs, so a delegating Workflow only observes the resulting state and
     * never advances the comparison itself.
     */
    async reconcile(limit = 100): Promise<number> {
      const operations = await dependencies.executionService.moduleOperations?.() ?? [];
      const candidates = await dependencies.repository.getDrivableExperiments(operations.flatMap(op => op.experimentId ? [op.experimentId] : []));
      let reconciled = 0;
      for (const experiment of candidates.slice(0, limit)) {
        if (!["Planned", "AwaitingApproval", "Held", "Running", "Cancelled"].includes(experiment.status)) continue;
        if (!experiment.clientIdentityId) continue;
        try {
          if (experiment.status === "Cancelled") await this.cancel({ clientIdentityId: experiment.clientIdentityId, experimentId: experiment.id });
          else await this.start({ clientIdentityId: experiment.clientIdentityId, experimentId: experiment.id });
          reconciled++;
        } catch (error) {
          if (error instanceof ExperimentError
            && (error.code === "experiment_busy" || error.code === "invalid_experiment_state")) {
            continue;
          }
          console.error(`Experiment reconciliation failed for experiment ${experiment.id}:`, error);
        }
      }
      return reconciled;
    },

    async cancel(input: {
      clientIdentityId: string;
      experimentId: string;
      reason?: string;
    }): Promise<ExperimentView> {
      const experiment = await dependencies.repository.getExperiment(input.experimentId);
      if (!experiment) {
        throw new ExperimentError("experiment_not_found", `Experiment '${input.experimentId}' was not found.`);
      }

      if (experiment.status === "Completed" || experiment.status === "Failed") {
        throw new ExperimentError("invalid_experiment_state", `Experiment is in '${experiment.status}' state and cannot be cancelled.`);
      }


      const now = dependencies.clock();
      if (experiment.status !== "Cancelled") await dependencies.repository.updateExperimentStatus(input.experimentId, "Cancelled", {
        cancelledAt: now,
        cancellationReason: input.reason ?? "Cancelled by Owner.",
      });

      // Execution owns this query. It also finds an Operation saved before the
      // Trial link, or created late by a consumer that observed pre-cancel state.
      for (const op of await dependencies.executionService.moduleOperations?.() ?? []) {
        if (op.experimentId !== input.experimentId || op.clientIdentityId !== input.clientIdentityId) continue;
        try { await dependencies.executionService.cancel({ clientIdentityId: input.clientIdentityId, operationRunId: op.operationRunId,
          reason: experiment.cancellationReason ?? input.reason ?? "Experiment cancelled by Owner." }); }
        catch (error) { if (!(error instanceof ExecutionError) || error.code !== "operation_run_terminal") throw error; }
      }
      const trials = await dependencies.repository.getTrials(input.experimentId);
      for (const t of trials) {
        if (t.status === "AwaitingApproval" || t.status === "Held" || t.status === "Pending" || t.status === "Running") {
          // A Trial parked on a Disclosure Approval still owns an Operation Run, so
          // cancelling the Experiment closes it without ever creating a Job.
          if (t.workflowRunId && dependencies.workflowService) {
            try {
              await dependencies.workflowService.cancel({ workflowRunId: t.workflowRunId, clientIdentityId: input.clientIdentityId,
                commandId: t.id, correlationId: input.experimentId, reason: input.reason ?? "Experiment cancelled by Owner." });
            } catch (error) { if (!(error instanceof WorkflowError) || error.code !== "workflow_run_not_found") throw error; }
          }
          if (t.operationRunId) {
            try {
              await dependencies.executionService.cancel({
                clientIdentityId: input.clientIdentityId,
                operationRunId: t.operationRunId,
                reason: input.reason ?? "Experiment cancelled by Owner.",
              });
            } catch (error) {
              if ((error as { code?: string })?.code !== "operation_run_terminal") throw error;
            }
          }
          await dependencies.repository.updateTrial(t.id, {
            status: "Cancelled",
            ...unexecutedOutcomes(experiment.manifest, t.caseId, "Cancelled"),
            completedAt: now,
          });
        }
      }

      const updatedExp = (await dependencies.repository.getExperiment(input.experimentId))!;
      const updatedTrials = await dependencies.repository.getTrials(input.experimentId);
      const selections = await dependencies.repository.getResultSelections(input.experimentId);

      return assembleExperimentView(updatedExp, updatedTrials, selections);
    },

    async createManualReview(input: { reviewId: string; experimentId: string; protocol: unknown; authority: ResultSelectionAuthority }) {
      const protocol = validateManualProtocol(input.protocol);
      const prior = await dependencies.repository.getManualReview(input.reviewId);
      if (prior) {
        if (prior.experimentId !== input.experimentId || prior.protocolFingerprint !== reviewDigest(protocol)
          || !isDeepStrictEqual(prior.authority, input.authority)) throw new ExperimentError("experiment_identity_conflict", "Review identity is already bound.");
        return prior;
      }
      const experiment = await dependencies.repository.getExperiment(input.experimentId);
      if (!experiment) throw new ExperimentError("experiment_not_found", "Experiment not found.");
      const record = await buildManualReview({ id: input.reviewId, experiment, protocol, authority: input.authority,
        trials: await dependencies.repository.getTrials(experiment.id), createdAt: dependencies.clock().toISOString(),
        readContent: async id => dependencies.readArtifactContent?.(id) });
      await dependencies.repository.createManualReview(record);
      const saved = (await dependencies.repository.getManualReview(record.id))!;
      if (saved.protocolFingerprint !== record.protocolFingerprint || saved.experimentId !== record.experimentId
        || !isDeepStrictEqual(saved.authority, record.authority)) throw new ExperimentError("experiment_identity_conflict", "Review identity conflict.");
      return saved;
    },
    async getManualJudgmentsPage(reviewId: string, window: ListWindow) {
      if (!await dependencies.repository.getManualReview(reviewId)) throw new ExperimentError("experiment_not_found", "Manual review not found.");
      if (!dependencies.repository.getManualJudgmentsPage) throw new Error("judgment_pagination_unavailable");
      return dependencies.repository.getManualJudgmentsPage(reviewId, window);
    },
    async getManualReview(input: { reviewId: string; itemId?: string }) {
      const review = await dependencies.repository.getManualReview(input.reviewId);
      if (!review) throw new ExperimentError("experiment_not_found", "Manual review not found.");
      if (input.itemId !== undefined) return manualReviewPresentation(review, input.itemId);
      const judgments = await dependencies.repository.getManualJudgments(review.id);
      return { ...review, judgments, report: manualReviewReport(review, judgments) };
    },
    async recordManualJudgment(input: { judgmentId: string; reviewId: string; judgment: unknown; authority: ResultSelectionAuthority }) {
      const review = await dependencies.repository.getManualReview(input.reviewId);
      if (!review) throw new ExperimentError("experiment_not_found", "Manual review not found.");
      const fields = validateManualJudgment(review, input.judgment);
      const prior = (await dependencies.repository.getManualJudgments(review.id)).find(j => j.id === input.judgmentId);
      if (prior) {
        if (!isDeepStrictEqual(fields, { itemId: prior.itemId, supersedes: prior.supersedes, decision: prior.decision, ratings: prior.ratings, reason: prior.reason })
          || !isDeepStrictEqual(prior.authority, input.authority)) throw new ExperimentError("experiment_identity_conflict", "Judgment identity conflict.");
        return prior;
      }
      const record = { ...fields, id: input.judgmentId, reviewId: review.id, authority: input.authority, createdAt: dependencies.clock().toISOString() };
      if (!await dependencies.repository.appendManualJudgment(record)) throw new ExperimentError("manual_judgment_conflict", "Judgment has changed; reload its current revision.");
      const saved = (await dependencies.repository.getManualJudgments(review.id)).find(j => j.id === record.id);
      if (!saved || !isDeepStrictEqual({ ...saved, createdAt: record.createdAt }, record)) {
        throw new ExperimentError("experiment_identity_conflict", "Judgment identity is already bound to another decision.");
      }
      return saved;
    },

    async createResultSelection(input: {
      selectionId?: string;
      clientIdentityId: string;
      authority: { clientIdentityId: string; clientDisplayName?: string; authorizationGrantId?: string };
      experimentId: string;
      trialId?: string;
      variantId: string;
      caseId?: string;
      artifactId: string;
      workflowOutputName?: string;
      targetPurpose: string;
      reason: string;
      notes?: string;
    }): Promise<ResultSelectionRecord> {
      const experiment = await dependencies.repository.getExperiment(input.experimentId);
      if (!experiment) {
        throw new ExperimentError("experiment_not_found", `Experiment '${input.experimentId}' was not found.`);
      }

      if (!input.reason || typeof input.reason !== "string" || !input.reason.trim()) {
        throw new ExperimentError(
          "result_selection_reason_required",
          "A Result Selection requires an explicit non-empty reason.",
        );
      }

      if (!input.targetPurpose || typeof input.targetPurpose !== "string" || !input.targetPurpose.trim()) {
        throw new ExperimentError(
          "result_selection_purpose_required",
          "A Result Selection requires an explicit targetPurpose.",
        );
      }

      if (!input.variantId || !experiment.manifest.variants.some((v) => v.variantId === input.variantId)) {
        throw new ExperimentError(
          "invalid_variant",
          `Variant '${input.variantId}' is not part of experiment '${input.experimentId}'.`,
        );
      }

      if (!input.artifactId || typeof input.artifactId !== "string" || !input.artifactId.trim()) {
        throw new ExperimentError(
          "invalid_artifact",
          "A valid artifactId must be specified for Result Selection.",
        );
      }

      const trials = await dependencies.repository.getTrials(input.experimentId);
      const matchingTrials = trials.filter((trial) =>
        trial.status === "Succeeded"
        && trial.variantId === input.variantId
        && (input.trialId === undefined || trial.id === input.trialId)
        && (input.caseId === undefined || trial.caseId === input.caseId)
        && trial.executionOutcome?.outputArtifacts?.some((output) => output.artifactId === input.artifactId
          && (input.workflowOutputName === undefined || (trial.workflowRunId !== undefined && output.port === input.workflowOutputName)))
      );
      if (matchingTrials.length === 0) {
        throw new ExperimentError(
          "invalid_artifact",
          `Artifact '${input.artifactId}' is not a successful output of the selected variant and trial.`,
        );
      }

      // Prefer eligible trials; reject with trial_not_eligible if only ineligible ones match
      const eligibleTrial = matchingTrials.find((t) => t.eligibilityOutcome?.status === "Eligible");
      if (!eligibleTrial) {
        throw new ExperimentError(
          "trial_not_eligible",
          `Trial '${matchingTrials[0]!.id}' did not pass eligibility gates and cannot be selected.`,
        );
      }
      const matchingTrial = eligibleTrial;
      const selectedOutputs = matchingTrial.executionOutcome!.outputArtifacts!.filter(output => output.artifactId === input.artifactId
        && (input.workflowOutputName === undefined || output.port === input.workflowOutputName));
      if (matchingTrial.workflowRunId && selectedOutputs.length !== 1) {
        throw new ExperimentError("invalid_artifact", "Select one explicit Workflow outputName for this Artifact.");
      }

      const selectionRecord: ResultSelectionRecord = {
        id: input.selectionId ?? dependencies.createId(),
        experimentId: input.experimentId,
        trialId: matchingTrial.id,
        variantId: input.variantId,
        caseId: matchingTrial.caseId,
        artifactId: input.artifactId,
        ...(matchingTrial.workflowRunId ? { workflowOutput: { workflowRunId: matchingTrial.workflowRunId,
          outputName: selectedOutputs[0]!.port } } : {}),
        targetPurpose: input.targetPurpose.trim(),
        selectedBy: input.clientIdentityId,
        authority: {
          clientIdentityId: input.authority.clientIdentityId,
          clientDisplayName: input.authority.clientDisplayName,
          authorizationGrantId: input.authority.authorizationGrantId,
        },
        reason: input.reason.trim(),
        notes: input.notes?.trim() ?? undefined,
        createdAt: dependencies.clock().toISOString(),
      };

      await dependencies.repository.createResultSelection(selectionRecord);
      const saved = (await dependencies.repository.getResultSelection(selectionRecord.id))!;
      if (saved.experimentId !== selectionRecord.experimentId || saved.trialId !== selectionRecord.trialId
        || saved.artifactId !== selectionRecord.artifactId || saved.selectedBy !== selectionRecord.selectedBy
        || saved.targetPurpose !== selectionRecord.targetPurpose || saved.reason !== selectionRecord.reason
        || saved.notes !== selectionRecord.notes || !isDeepStrictEqual(saved.workflowOutput, selectionRecord.workflowOutput)) {
        throw new ExperimentError("experiment_identity_conflict", "Result Selection identity is already bound to another decision.");
      }
      return saved;
    },

    async getResultSelectionsPage(experimentId: string, window: ListWindow) {
      if (!await dependencies.repository.getExperiment(experimentId)) throw new ExperimentError("experiment_not_found", "Experiment not found.");
      if (!dependencies.repository.getResultSelectionsPage) throw new Error("selection_pagination_unavailable");
      return dependencies.repository.getResultSelectionsPage(experimentId, window);
    },

    async getSelectionRecommendationsPage(experimentId: string, window: ListWindow) {
      if (!await dependencies.repository.getExperiment(experimentId)) throw new ExperimentError("experiment_not_found", "Experiment not found.");
      if (!dependencies.repository.getSelectionRecommendationsPage) throw new Error("recommendation_pagination_unavailable");
      return dependencies.repository.getSelectionRecommendationsPage(experimentId, window);
    },

    async getResultSelections(input: {
      experimentId: string;
    }): Promise<ResultSelectionRecord[]> {
      return dependencies.repository.getResultSelections(input.experimentId);
    },

    /**
     * Reads one immutable Result Selection by its identity. A Result Selection Gate
     * resolves a pinned selection through this query and never follows the most
     * recent selection of the Experiment implicitly.
     */
    async getResultSelection(input: {
      selectionId: string;
    }): Promise<ResultSelectionRecord> {
      const selection = await dependencies.repository.getResultSelection(input.selectionId);
      if (!selection) {
        throw new ExperimentError("result_selection_not_found", "Result Selection was not found.");
      }
      return selection;
    },

    async createSelectionRecommendation(input: {
      recommendationId?: string;
      clientIdentityId: string;
      authority: { clientIdentityId: string; clientDisplayName?: string; authorizationGrantId?: string };
      experimentId: string;
      trialId?: string;
      variantId: string;
      caseId?: string;
      artifactId: string;
      targetPurpose: string;
      reason: string;
      metrics?: Record<string, number>;
      confidence?: number;
      notes?: string;
    }): Promise<SelectionRecommendationRecord> {
      const experiment = await dependencies.repository.getExperiment(input.experimentId);
      if (!experiment) {
        throw new ExperimentError("experiment_not_found", `Experiment '${input.experimentId}' was not found.`);
      }

      if (!input.reason || typeof input.reason !== "string" || !input.reason.trim()) {
        throw new ExperimentError(
          "selection_recommendation_reason_required",
          "A Selection Recommendation requires an explicit non-empty reason.",
        );
      }

      if (!input.targetPurpose || typeof input.targetPurpose !== "string" || !input.targetPurpose.trim()) {
        throw new ExperimentError(
          "selection_recommendation_purpose_required",
          "A Selection Recommendation requires an explicit targetPurpose.",
        );
      }

      if (!input.variantId || !experiment.manifest.variants.some((v) => v.variantId === input.variantId)) {
        throw new ExperimentError(
          "invalid_variant",
          `Variant '${input.variantId}' is not part of experiment '${input.experimentId}'.`,
        );
      }

      if (!input.artifactId || typeof input.artifactId !== "string" || !input.artifactId.trim()) {
        throw new ExperimentError(
          "invalid_artifact",
          "A valid artifactId must be specified for Selection Recommendation.",
        );
      }

      const trials = await dependencies.repository.getTrials(input.experimentId);
      const matchingTrials = trials.filter((trial) =>
        trial.status === "Succeeded"
        && trial.variantId === input.variantId
        && (input.trialId === undefined || trial.id === input.trialId)
        && (input.caseId === undefined || trial.caseId === input.caseId)
        && trial.executionOutcome?.outputArtifacts?.some((output) => output.artifactId === input.artifactId)
      );
      if (matchingTrials.length === 0) {
        throw new ExperimentError(
          "invalid_artifact",
          `Artifact '${input.artifactId}' is not a successful output of the selected variant and trial.`,
        );
      }

      const matchingTrial = matchingTrials.find((t) => t.eligibilityOutcome?.status === "Eligible") ?? matchingTrials[0]!;

      if (input.recommendationId) {
        const existing = await dependencies.repository.getSelectionRecommendation(input.recommendationId);
        if (existing) return existing;
      }
      const recommendationRecord: SelectionRecommendationRecord = {
        id: input.recommendationId ?? dependencies.createId(),
        experimentId: input.experimentId,
        trialId: matchingTrial.id,
        variantId: input.variantId,
        caseId: matchingTrial.caseId,
        artifactId: input.artifactId,
        ...(matchingTrial.workflowRunId ? { workflowOutput: { workflowRunId: matchingTrial.workflowRunId,
          outputName: matchingTrial.executionOutcome!.outputArtifacts!.find(output => output.artifactId === input.artifactId)!.port } } : {}),
        targetPurpose: input.targetPurpose.trim(),
        recommendedBy: input.clientIdentityId,
        authority: {
          clientIdentityId: input.authority.clientIdentityId,
          ...(input.authority.clientDisplayName ? { clientDisplayName: input.authority.clientDisplayName } : {}),
          ...(input.authority.authorizationGrantId ? { authorizationGrantId: input.authority.authorizationGrantId } : {}),
        },
        reason: input.reason.trim(),
        ...(input.metrics ? { metrics: input.metrics } : {}),
        ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
        ...(input.notes ? { notes: input.notes.trim() } : {}),
        status: "Recommended",
        createdAt: dependencies.clock().toISOString(),
      };

      await dependencies.repository.createSelectionRecommendation(recommendationRecord);
      return await dependencies.repository.getSelectionRecommendation(recommendationRecord.id) ?? recommendationRecord;
    },

    async getSelectionRecommendations(input: {
      experimentId: string;
    }): Promise<SelectionRecommendationRecord[]> {
      return dependencies.repository.getSelectionRecommendations(input.experimentId);
    },

    async getSelectionRecommendation(input: {
      recommendationId: string;
    }): Promise<SelectionRecommendationRecord> {
      const rec = await dependencies.repository.getSelectionRecommendation(input.recommendationId);
      if (!rec) {
        throw new ExperimentError("selection_recommendation_not_found", "Selection Recommendation was not found.");
      }
      return rec;
    },

    /**
     * Reads an exported Corpus Revision together with what this installation has actually
     * materialized for it. A case without a materialized document is reported as awaiting
     * the Owner rather than being hidden.
     */
    async getCorpusRevision(input: { corpusId: string; revision?: string }): Promise<CorpusRevisionView> {
      const revision = input.revision
        ? findCorpusRevision(input.corpusId, input.revision)
        : latestCorpusRevision(input.corpusId);
      if (!revision) {
        throw new CorpusError("corpus_revision_not_found",
          `Corpus revision '${input.revision ?? "latest"}' of '${input.corpusId}' was not found.`);
      }
      const materializations = await dependencies.repository.getCorpusCaseMaterializations(revision.corpusId);
      return {
        schemaVersion: "corpus-revision-v1",
        corpusId: revision.corpusId,
        revision: revision.revision,
        fingerprint: revision.fingerprint,
        ...(revision.previousRevision ? { previousRevision: revision.previousRevision } : {}),
        changeNote: revision.changeNote,
        evaluationTarget: revision.evaluationTarget,
        criticalRisks: revision.criticalRisks,
        sliceDimensions: revision.sliceDimensions,
        cases: revision.cases.map((declaration) => {
          const materialization = materializations.find((item) => item.caseId === declaration.caseId
            && item.caseRevision === declaration.caseRevision);
          return {
            ...declaration,
            materialization: materialization ? "Materialized" as const : "AwaitingOwnerSource" as const,
            ...(materialization
              ? { inputArtifactId: materialization.inputArtifactId, contentSha256: materialization.contentSha256 }
              : {}),
            availableActions: materialization ? [] : ["RegisterCorpusCase"],
          };
        }),
      };
    },

    /**
     * Binds a declared Corpus case to an ingested document. The digest is read back from the
     * Artifact's own Content Descriptor instead of being taken from the request, so a case is
     * never measured against bytes the Owner did not ingest.
     */
    async registerCorpusCase(input: {
      corpusId: string;
      revision: string;
      caseId: string;
      inputArtifactId: string;
      authority: ResultSelectionRecord["authority"];
    }): Promise<CorpusCaseMaterialization> {
      const revision = findCorpusRevision(input.corpusId, input.revision);
      if (!revision) {
        throw new CorpusError("corpus_revision_not_found",
          `Corpus revision '${input.revision}' of '${input.corpusId}' was not found.`);
      }
      const declaration = revision.cases.find((item) => item.caseId === input.caseId);
      if (!declaration) {
        throw new CorpusError("corpus_case_not_declared",
          `Case '${input.caseId}' is not declared in Corpus revision '${revision.revision}'.`);
      }
      if (!dependencies.readArtifactContent) {
        throw new CorpusError("corpus_materialization_unavailable",
          "This installation cannot verify Artifact content descriptors.");
      }
      const content = await dependencies.readArtifactContent(input.inputArtifactId);
      if (!content) {
        throw new CorpusError("corpus_case_artifact_unavailable",
          `Artifact '${input.inputArtifactId}' is not an available accepted Artifact.`);
      }
      const materialization: CorpusCaseMaterialization = {
        corpusId: revision.corpusId,
        caseId: declaration.caseId,
        caseRevision: declaration.caseRevision,
        inputArtifactId: input.inputArtifactId,
        contentSha256: content.sha256,
        mediaType: content.mediaType,
        authority: input.authority,
        recordedAt: dependencies.clock().toISOString(),
      };
      await dependencies.repository.createCorpusCaseMaterialization(materialization);
      return materialization;
    },

    /**
     * Measures the pinned Corpus Revision from a completed Experiment. The report records the
     * Platform Default runs the Experiment actually produced, so two eligible runs on it can
     * later be named as calibration evidence by a Promotion Proposal.
     */
    async createCorpusReport(input: {
      id: string;
      clientIdentityId: string;
      corpusId: string;
      revision: string;
      experimentId: string;
      adjudicationSourceReportId?: string;
      authority: ResultSelectionRecord["authority"];
    }): Promise<CorpusReport> {
      const revision = findCorpusRevision(input.corpusId, input.revision);
      if (!revision) {
        throw new CorpusError("corpus_revision_not_found",
          `Corpus revision '${input.revision}' of '${input.corpusId}' was not found.`);
      }
      const view = await this.get({ experimentId: input.experimentId });
      const materializations = await dependencies.repository.getCorpusCaseMaterializations(revision.corpusId);
      const platformDefaultRuns = await resolvePlatformDefaultRuns(view, input.clientIdentityId);
      let adjudications: CaseAdjudication[] = [];
      if (input.adjudicationSourceReportId) {
        const source = await dependencies.repository.getCorpusReport(input.adjudicationSourceReportId);
        if (!source || source.corpusId !== revision.corpusId || source.corpusRevision !== revision.revision
          || source.experimentId !== view.id || source.corpusFingerprint !== revision.fingerprint
          || source.experimentManifestFingerprint !== view.manifestFingerprint) {
          throw new CorpusError("corpus_adjudication_source_mismatch",
            "The adjudication source must measure this same Corpus Revision and Experiment.");
        }
        adjudications = await dependencies.repository.getCaseAdjudications(source.id);
      }
      const report = await buildCorpusReport({
        reportId: input.id,
        revision,
        experiment: view,
        materializations,
        platformDefaultRuns,
        authority: input.authority,
        ...(dependencies.observeDocumentRun ? { observeRun: dependencies.observeDocumentRun } : {}),
        adjudications,
        ...(input.adjudicationSourceReportId
          ? { adjudicationSourceReportId: input.adjudicationSourceReportId } : {}),
        clock: dependencies.clock,
      });
      await dependencies.repository.createCorpusReport(report);
      return report;
    },

    async getCorpusReport(input: { reportId: string }): Promise<CorpusReport> {
      const report = await dependencies.repository.getCorpusReport(input.reportId);
      if (!report) throw new CorpusError("corpus_report_not_found", `Corpus Report '${input.reportId}' was not found.`);
      return report;
    },

    /**
     * Publishing freezes the measured report. It is a separate, explicit act because a
     * published report is the only evidence a Promotion Proposal will accept as calibration.
     */
    async publishCorpusReport(input: {
      reportId: string;
      authority: ResultSelectionRecord["authority"];
      reviewRationale: string;
    }): Promise<CorpusReport> {
      const report = await dependencies.repository.getCorpusReport(input.reportId);
      if (!report) {
        throw new CorpusError("corpus_report_not_found", `Corpus Report '${input.reportId}' was not found.`);
      }
      if (typeof input.reviewRationale !== "string" || !input.reviewRationale.trim()) {
        throw new CorpusError("corpus_review_required", "Publishing requires a documented Owner review rationale.");
      }
      const publishedAt = dependencies.clock();
      const published = await dependencies.repository.publishCorpusReport(
        input.reportId, publishedAt, {
          authority: input.authority,
          rationale: input.reviewRationale.trim(),
          reviewedAt: publishedAt.toISOString(),
          corpusFingerprint: report.corpusFingerprint,
          experimentManifestFingerprint: report.experimentManifestFingerprint,
          verdict: report.verdict,
        },
      );
      if (!published) {
        throw new CorpusError("corpus_report_already_published",
          `Corpus Report '${input.reportId}' is already published and its measurements are frozen.`);
      }
      return this.getCorpusReport({ reportId: input.reportId });
    },

    /**
     * Records the Owner's decision about one anomaly. A correction, withdrawal or regression
     * must name a different Corpus Revision, because adjudicating an anomaly may never rewrite
     * the revision it was observed on.
     */
    async recordCaseAdjudication(input: {
      id: string;
      reportId: string;
      anomalyId: string;
      decision: CaseAdjudication["decision"];
      rationale: string;
      resultingCorpusRevision?: string;
      supersedesAdjudicationId?: string;
      authority: ResultSelectionRecord["authority"];
    }): Promise<CaseAdjudication> {
      const report = await dependencies.repository.getCorpusReport(input.reportId);
      if (!report) {
        throw new CorpusError("corpus_report_not_found", `Corpus Report '${input.reportId}' was not found.`);
      }
      const anomaly = report.anomalies.find((item) => item.anomalyId === input.anomalyId);
      if (!anomaly) {
        throw new CorpusError("corpus_anomaly_not_found",
          `Anomaly '${input.anomalyId}' is not recorded on Corpus Report '${input.reportId}'.`);
      }
      if (typeof input.rationale !== "string" || input.rationale.trim() === "") {
        throw new CorpusError("case_adjudication_rationale_required",
          "A Case Adjudication requires a non-empty rationale.");
      }
      const changesTheCase = input.decision === "CaseCorrectionProposed"
        || input.decision === "CaseWithdrawn"
        || input.decision === "CaseRegressionAdded";
      if (changesTheCase && (!input.resultingCorpusRevision
        || input.resultingCorpusRevision === report.corpusRevision)) {
        throw new CorpusError("case_adjudication_requires_new_revision",
          `Decision '${input.decision}' must name a different Corpus Revision than '${report.corpusRevision}'.`);
      }
      if (!changesTheCase && input.resultingCorpusRevision !== undefined) {
        throw new CorpusError("case_adjudication_unexpected_revision",
          `Decision '${input.decision}' does not change a case and may not name a Corpus Revision.`);
      }
      const prior = await dependencies.repository.getCaseAdjudications(input.reportId);
      const effectivePrior = prior.filter((item) => item.anomalyId === input.anomalyId
        && !prior.some((later) => later.supersedesAdjudicationId === item.id));
      if (input.supersedesAdjudicationId) {
        if (!effectivePrior.some((item) => item.id === input.supersedesAdjudicationId)) {
          throw new CorpusError("case_adjudication_supersede_unknown",
            `Adjudication '${input.supersedesAdjudicationId}' is not the current decision for this anomaly.`);
        }
      } else if (effectivePrior.length > 0) {
        throw new CorpusError("case_adjudication_supersede_required",
          "A later decision for this anomaly must supersede its current Case Adjudication.");
      }
      const adjudication: CaseAdjudication = {
        schemaVersion: "case-adjudication-v1",
        id: input.id,
        reportId: input.reportId,
        corpusId: report.corpusId,
        corpusRevision: report.corpusRevision,
        caseId: anomaly.caseId,
        caseRevision: anomaly.caseRevision,
        anomalyId: anomaly.anomalyId,
        anomalyCode: anomaly.code,
        finding: anomaly.finding,
        evidence: anomaly.evidence,
        decision: input.decision,
        rationale: input.rationale.trim(),
        ...(input.resultingCorpusRevision ? { resultingCorpusRevision: input.resultingCorpusRevision } : {}),
        ...(input.supersedesAdjudicationId ? { supersedesAdjudicationId: input.supersedesAdjudicationId } : {}),
        authority: input.authority,
        createdAt: dependencies.clock().toISOString(),
      };
      await dependencies.repository.createCaseAdjudication(adjudication);
      return adjudication;
    },
  };
}
