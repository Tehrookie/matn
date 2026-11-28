import type { WorkerAuthorization } from "../security/worker.js";
import type { PdfInspectionResult } from "../documents/contracts.js";
export type { PdfInspectionResult } from "../documents/contracts.js";

export type ExecutionCapability =
  | "InspectPdf"
  | "ExtractDigitalPdf"
  | "OcrScannedPdf"
  | "CorrectDocumentIr"
  | "DeriveMarkdown"
  | "MediaFetch"
  | "MediaNormalize"
  | "Transcribe";
export type ExecutionResult =
  | PdfInspectionResult
  | import("../documents/document-ir.js").DocumentIr
  | import("../media/contracts.js").MediaFetchResult
  | import("../media/contracts.js").MediaNormalizeResult
  | import("../media/transcribe.js").TranscribeResult;
export interface ExecutionOutputs {
  inspection?: string[];
  documentIr?: string[];
  images?: string[];
  markdown?: string[];
  searchablePdf?: string[];
  ragProjection?: string[];
  media?: string[];
  audio?: string[];
  transcript?: string[];
  scoringView?: string[];
}

export type OperationRunPhase = "AwaitingApproval" | "Queued" | "Inspection" | "Validation" | "Completed";
export interface AzureDisclosurePlan {
  schemaVersion: "disclosure-plan-v1";
  operationRunId: string;
  nonce: string;
  purpose: "Document extraction";
  providerRevision: string;
  destination: string;
  region: string;
  payload: { mediaType: "application/pdf"; sha256: string; sizeBytes: number };
  metadata: { modelId: "prebuilt-read" | "prebuilt-layout"; apiVersion: "2024-11-30";
    contentType: "application/pdf"; additionalFields: [] };
  estimatedMaximumCost: { currency: "USD"; amount: number; costModelRevision: string; maximumPages: 2 | 2000 };
}
export interface CloudTranscribeDisclosurePlan {
  schemaVersion: "disclosure-plan-v1";
  operationRunId: string;
  nonce: string;
  purpose: "Audio transcription";
  providerRevision: string;
  destination: string;
  region: "provider-managed" | "us";
  payload: { mediaType: "audio/wav"; sha256: string; sizeBytes: number };
  metadata: { modelId: string; apiVersion: string; contentType: "audio/wav"; additionalFields: [] };
  estimatedMaximumCost: { currency: "USD"; amount: number; costModelRevision: string; maximumAudioBytes: number };
}
export type DisclosurePlan = AzureDisclosurePlan | CloudTranscribeDisclosurePlan;

export interface OperationProgress {
  phase: Exclude<OperationRunPhase, "Queued" | "Completed">;
  completed?: number;
  total?: number;
  unit?: string;
}

export interface OperationStatusReason {
  kind: "Retry" | "Cancellation" | "Reconciliation" | "Admission" | "Control";
  code: string;
  message: string;
}
export type ExecutionFailureCode =
  | "candidate_validation_failed"
  | "sandbox_unavailable"
  | "processor_timed_out"
  | "attempt_execution_timed_out"
  | "elapsed_retry_budget_exhausted"
  | "pdf_inspection_failed"
  | "encrypted_input_detected"
  | "pdf_extraction_failed"
  | "ocr_failed"
  | "ocr_output_validation_failed"
  | "document_correction_failed"
  | "input_artifact_unavailable"
  | "lease_expired"
  | "job_deadline_exceeded"
  | "markdown_derivation_failed"
  | "media_fetch_failed"
  | "media_normalization_failed"
  | "media_unavailable"
  | "media_auth_required"
  | "media_validation_failed"
  | "fetch_address_blocked"
  | "fetch_dns_failed"
  | "fetch_timed_out"
  | "fetch_payload_too_large"
  | "transcription_failed";

export interface OperationRunView {
  schemaVersion: "operation-run-v1";
  id: string;
  inputArtifactId?: string;
  resourceVersion: number;
  allowedActions: Array<"RequestOperationCancellation" | "ApproveDisclosurePlan" | "HoldOperation" | "ResumeOperation">;
  executionControl?: { state: "Active" | "HoldRequested" | "Held" | "ResumeQueued"; pauseSupport: "Checkpoint" | "PauseUnsupported" };
  estimate?: { status: "EstimateUnavailable" };
  capability: ExecutionCapability;
  status: "AwaitingApproval" | "Queued" | "Running" | "Succeeded" | "Failed" | "Cancelled";
  phase: OperationRunPhase;
  warnings: string[];
  statusReason?: OperationStatusReason;
  progress?: OperationProgress & { updatedAt: string };
  selectionDecision: {
    reason: import("../providers/selection.js").ProviderSelectionReason;
    provider: string;
    providerRevision: string;
    adapter: string;
    adapterRevision: string;
    exclusions: import("../providers/selection.js").ProviderExclusion[];
    effectiveSettings: Record<string, unknown>;
    profileRevision?: string;
  };
  disclosurePlan?: DisclosurePlan;
  catalogSnapshot: { revision: string };
  executionFingerprint?: string;
  corrections?: import("../documents/document-ir.js").DocumentIrCorrection[];
  resultSource: { kind: "Execution" } | { kind: "ResultCache"; operationRunId: string };
  result?: ExecutionResult;
  outputManifest?: { outputs: ExecutionOutputs };
  actualResourceUsage?: ResourceUsage;
  attemptCount?: number;
  error?: { code: ExecutionFailureCode; message: string };
}

export interface CommandReceipt {
  schemaVersion: "command-receipt-v1";
  commandId: string;
  correlationId: string;
  status: "Accepted" | "Rejected" | "Completed";
  resource: {
    type: string;
    id: string;
    queryHref: string;
  };
}

export interface StartOperationRunReceipt extends OperationRunView {
  commandReceipt: CommandReceipt;
}

export interface ClientEventPayloads {
  OperationControlChanged: { status: "Running" | "Queued"; phase: OperationRunPhase; reason: OperationStatusReason };
  OperationAwaitingApproval: { status: "AwaitingApproval"; phase: "AwaitingApproval"; disclosurePlan: DisclosurePlan };
  DisclosureApproved: { status: "Queued"; phase: "Queued"; approvedAt: string };
  OperationQueued: { status: "Queued"; phase: "Queued"; queryHref: string };
  OperationAdmissionDeferred: {
    status: "Queued";
    phase: "Queued";
    reason: OperationStatusReason;
  };
  OperationStarted: { status: "Running"; phase: "Inspection" };
  OperationPhaseChanged: { status: "Running"; phase: "Validation" };
  OperationProgressed: {
    status: "Running";
    phase: "Inspection" | "Validation";
    progress: OperationProgress & { updatedAt: string };
  };
  OperationRetryScheduled: {
    status: "Queued";
    phase: "Queued";
    reason: OperationStatusReason;
    attempt: number;
  };
  OperationCancellationRequested: {
    status: "Queued" | "Running";
    phase: OperationRunPhase;
    reason: OperationStatusReason;
  };
  OperationReconciled: {
    status: "Queued" | "Running" | "Succeeded" | "Failed" | "Cancelled";
    phase: OperationRunPhase;
    reason: OperationStatusReason;
  };
  OperationSucceeded: {
    status: "Succeeded";
    phase: "Completed";
    warnings: string[];
    outputManifest: { outputs: ExecutionOutputs };
  };
  OperationFailed: {
    status: "Failed";
    phase: "Inspection" | "Validation";
    warnings?: string[];
    error: { code: ExecutionFailureCode };
  };
  OperationCancelled: { status: "Cancelled"; phase: OperationRunPhase };
}

export interface ClientEvent {
  schemaVersion: "client-event-v1";
  eventId: string;
  eventType:
    | "OperationControlChanged"
    | "OperationAwaitingApproval"
    | "DisclosureApproved"
    | "OperationQueued"
    | "OperationAdmissionDeferred"
    | "OperationStarted"
    | "OperationPhaseChanged"
    | "OperationProgressed"
    | "OperationRetryScheduled"
    | "OperationCancellationRequested"
    | "OperationReconciled"
    | "OperationSucceeded"
    | "OperationFailed"
    | "OperationCancelled";
  eventVersion: 1;
  occurredAt: string;
  resource: { type: "OperationRun"; id: string; queryHref: string };
  sequence: number;
  resourceVersion: number;
  correlationId: string;
  causationId: string;
  payload: ClientEventPayloads[keyof ClientEventPayloads];
}

export interface EventCausality {
  correlationId: string;
  causationId: string;
}

export interface DispatchMessage {
  operationRunId: string;
  jobId: string;
}

/** Internal repository claim; Worker consumers receive WorkerClaim instead. */
export interface ExecutionClaim {
  workerAuthorization?: WorkerAuthorization;
  operationRunId: string;
  jobId: string;
  attemptId: string;
  leaseToken: string;
  leaseGeneration: number;
  leasedUntil: Date;
  attemptExecutionDeadline?: Date;
  checkpointProtocol?: import("./checkpoint.js").CheckpointProtocol;
  resumeCheckpointId?: string;
  inputArtifactId?: string;
  inputSha256?: string;
  inputStorageKey: string;
  inputSizeBytes: number;
  inputBundleMembers?: Array<{ storageKey: string; sizeBytes: number; sha256?: string }>;
  resourceRequirement: import("./admission-control.js").ResourceRequirement;
  resourceAllocation: import("./admission-control.js").ResourceAllocation;
  capability?: ExecutionCapability;
  adapterId?: string;
  adapterRevision?: string;
  effectiveSettings?: Record<string, unknown>;
  corrections?: import("../documents/document-ir.js").DocumentIrCorrection[];
}

export interface ResourceUsage {
  measurement?: { revision: string; cpuScope: string; peakScope: string; temporaryScope: string;
    workerPeakRssBytes: number; sandboxPeakRssBytes: number; sampledChildPeakRssBytes: number; childRssReadable: boolean; cgroupMemoryBytes: number | null };
  cpuMilliseconds: number;
  peakMemoryBytes: number;
  temporaryStorageBytes: number;
  wallMilliseconds: number;
}

export interface ModuleOperationReference {
  operationRunId: string;
  clientIdentityId: string;
  causationId: string;
  experimentId: string | null;
}

export interface ExecutionRepository {
  requestControl?(input: OperationControlInput): Promise<OperationRunView>;
  saveCheckpoint?(input: { claim: ExecutionClaim; checkpoint: import("./checkpoint.js").CheckpointInput; now: Date }): Promise<string>;
  restoreCheckpoint?(input: { claim: ExecutionClaim; now: Date }): Promise<Uint8Array | null>;
  /** Internal owner query for durable module cancellation reconciliation. */
  moduleOperations?(): Promise<ModuleOperationReference[]>;
  createOperationRun(input: {
    operationRunId: string;
    jobId: string;
    dispatchIntentId: string;
    selectionDecisionId: string;
    resultCache:
      | { mode: "Use"; outputManifestId: string }
      | { mode: "Bypass" };
    clientIdentityId: string;
    capability: ExecutionCapability;
    inputArtifactId: string;
    corrections?: import("../documents/document-ir.js").DocumentIrCorrection[];
    causality: EventCausality;
    queuedEventId: string;
    disclosureNonce?: string;
    now: Date;
    priority?: import("./admission-control.js").JobPriority;
    profileRevisionId?: string;
    acceptPartial?: boolean;
    runOverride?: {
      providerRevisionId: string;
      settings: Record<string, unknown>;
    };
    experimentId?: string;
    catalogSnapshotId?: string;
  }): Promise<{ view: OperationRunView; message: DispatchMessage }>;
  approveDisclosure?(input: {
    operationRunId: string;
    clientIdentityId: string;
    nonce: string;
    expectedVersion: number;
    jobId: string;
    dispatchIntentId: string;
    eventId: string;
    now: Date;
  }): Promise<{ view: OperationRunView; message: DispatchMessage }>;
  getOperationRunDiagnostics?(input: { operationRunId: string; clientIdentityId: string }): Promise<import("./diagnostics.js").OperationDiagnostics | null>;
  getOperationRun(input: { operationRunId: string; clientIdentityId: string; ownerObservation?: boolean }): Promise<OperationRunView | null>;
  findReusableCachedResult(input: {
    operationRunId: string;
    clientIdentityId: string;
  }): Promise<{ outputs: ExecutionOutputs; storageKeys: string[] } | null>;
  getClientEvents(input: {
    operationRunId: string;
    clientIdentityId: string;
    afterSequence: number;
    limit: number;
  }): Promise<{ events: ClientEvent[]; terminal: boolean; resourceVersion: number } | null>;
  pendingDispatches(limit: number): Promise<DispatchMessage[]>;
  markDispatched(jobId: string, dispatchedAt: Date): Promise<void>;
  requestCancellation(input: {
    operationRunId: string;
    clientIdentityId: string;
    controlRequestId: string;
    disclosureDecision?: { nonce: string; expectedVersion: number } | undefined;
    reason: string;
    requestedAt: Date;
  }): Promise<OperationRunView>;
  heartbeat(input: {
    claim: ExecutionClaim;
    observedAt: Date;
    leasedUntil: Date;
    progress?: OperationProgress;
    resourceUsage?: ResourceUsage;
  }): Promise<"Continue" | "Cancel" | "Hold">;
  reconcile(input: { now: Date; limit: number }): Promise<{
    dispatches: DispatchMessage[];
    retried: number;
    cancelled: number;
    finalized: number;
    failed: number;
  }>;
  claim(input: {
    message: DispatchMessage;
    attemptId: string;
    leaseToken: string;
    workerInstanceId: string;
    now: Date;
    leasedUntil: Date;
    argv: string[];
    workerCapabilitySnapshotId: string;
    workerCapabilitySnapshot: import("./admission-control.js").WorkerCapabilitySnapshot;
    scheduleEligibleJobs?: boolean;
    workerAuthorization?: WorkerAuthorization;
  }): Promise<ExecutionClaim | null>;
  beginValidation(input: { claim: ExecutionClaim; startedAt: Date }): Promise<void>;
  rejectCandidate(input: {
    claim: ExecutionClaim;
    candidateId: string;
    rawEvidenceId: string;
    normalizedResult: unknown;
    rawEvidence: unknown;
    warnings: string[];
    errorCode: ExecutionFailureCode;
    completedAt: Date;
    resourceUsage?: ResourceUsage;
  }): Promise<void>;
  failAttempt(input: {
    claim: ExecutionClaim;
    /** Private diagnostic response; no Candidate Result or Artifact on failure. */
    failureEvidence?: { id: string; evidence: unknown };
    errorCode: ExecutionFailureCode;
    completedAt: Date;
    resourceUsage?: ResourceUsage;
  }): Promise<void>;
  finalizeSuccess(input: {
    claim: ExecutionClaim;
    candidateId: string;
    rawEvidenceId: string;
    outputManifestId: string;
    outputArtifactId: string;
    contentDescriptorId: string;
    primaryMediaType?: string;
    normalizedResult: ExecutionResult;
    rawEvidence: unknown;
    outputStorageKey: string;
    outputSha256: string;
    outputSizeBytes: number;
    additionalOutputs?: Array<{
      artifactId: string;
      contentDescriptorId: string;
      outputPort: "markdown" | "searchablePdf" | "ragProjection" | "scoringView" | "images";
      mediaType:
        | "text/markdown; charset=utf-8"
        | "application/pdf"
        | "image/png"
        | "application/vnd.personal-platform.rag-projection+json"
        | "text/plain; charset=utf-8";
      storageKey: string;
      sha256: string;
      sizeBytes: number;
    }>;
    warnings: string[];
    completedAt: Date;
    resourceUsage?: ResourceUsage;
  }): Promise<void>;
}

export interface ExecutionDispatcher {
  dispatch(message: DispatchMessage): Promise<void>;
  receive(timeoutSeconds: number): Promise<DispatchMessage | null>;
}

export class ExecutionError extends Error {
  constructor(readonly code:
    | "PauseUnsupported"
    | "operation_control_conflict"
    | "checkpoint_invalid"
    | "execution_budget_exhausted"
    | "artifact_not_available"
    | "unsupported_capability"
    | "operation_run_not_found"
    | "cursor_expired"
    | "invalid_cancellation_reason"
    | "operation_run_terminal"
    | "partial_output_not_accepted"
    | "disclosure_approval_conflict"
    | "azure_configuration_unavailable") {
    super(code);
  }
}

export interface OperationControlInput {
  operationRunId: string;
  clientIdentityId: string;
  controlRequestId: string;
  expectedVersion: number;
  type: "Hold" | "Resume";
  reason: string;
  now: Date;
}

export function createExecutionService(dependencies: {
  repository: ExecutionRepository;
  dispatcher: ExecutionDispatcher;
  clock: () => Date;
  createId: () => string;
}) {
  function visibleOperationRun(
    view: OperationRunView,
    availableActions: readonly string[] | undefined,
  ): OperationRunView {
    return {
      ...view,
      allowedActions: view.allowedActions.filter((action) => availableActions?.includes(action)),
    };
  }

  async function dispatch(message: DispatchMessage): Promise<void> {
    await dependencies.dispatcher.dispatch(message);
    await dependencies.repository.markDispatched(message.jobId, dependencies.clock());
  }

  return {
    async control(input: Omit<OperationControlInput, "now"> & { availableActions?: readonly string[] }) {
      if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1
        || !input.reason.trim() || input.reason.length > 500) throw new ExecutionError("operation_control_conflict");
      if (!dependencies.repository.requestControl) throw new ExecutionError("PauseUnsupported");
      const view = await dependencies.repository.requestControl({ ...input, now: dependencies.clock() });
      // Durable dispatch intent is enough: redispatch recovers an interrupted queue notification.
      if (input.type === "Resume") await dependencies.repository.pendingDispatches(100)
        .then(messages => Promise.all(messages.filter(message => message.operationRunId === input.operationRunId).map(dispatch)));
      return visibleOperationRun(view, input.availableActions);
    },

    async moduleOperations(): Promise<ModuleOperationReference[]> {
      return dependencies.repository.moduleOperations?.() ?? [];
    },

    async start(input: {
      clientIdentityId: string;
      operationRunId: string;
      capability: string;
      artifactId: string;
      commandId: string;
      causality: EventCausality;
      priority?: import("./admission-control.js").JobPriority;
      profileRevisionId?: string;
      acceptPartial?: boolean;
      corrections?: import("../documents/document-ir.js").DocumentIrCorrection[];
      runOverride?: {
        providerRevisionId: string;
        settings: Record<string, unknown>;
      };
      forceExecution?: boolean;
      experimentId?: string;
      catalogSnapshotId?: string;
      availableActions?: readonly string[];
    }) {
      if (!(["InspectPdf", "ExtractDigitalPdf", "OcrScannedPdf", "CorrectDocumentIr", "DeriveMarkdown", "MediaFetch", "MediaNormalize", "Transcribe"] as const).includes(input.capability as ExecutionCapability)) {
        throw new ExecutionError("unsupported_capability");
      }
      const capability = input.capability as ExecutionCapability;
      const created = await dependencies.repository.createOperationRun({
        operationRunId: input.operationRunId,
        jobId: dependencies.createId(),
        dispatchIntentId: dependencies.createId(),
        selectionDecisionId: dependencies.createId(),
        resultCache: input.forceExecution
          ? { mode: "Bypass" }
          : { mode: "Use", outputManifestId: dependencies.createId() },
        clientIdentityId: input.clientIdentityId,
        capability,
        inputArtifactId: input.artifactId,
        causality: input.causality,
        queuedEventId: dependencies.createId(),
        disclosureNonce: dependencies.createId(),
        now: dependencies.clock(),
        priority: input.priority ?? "Normal",
        ...(input.profileRevisionId ? { profileRevisionId: input.profileRevisionId } : {}),
        ...(input.acceptPartial !== undefined ? { acceptPartial: input.acceptPartial } : {}),
        ...(input.corrections ? { corrections: input.corrections } : {}),
        ...(input.runOverride ? { runOverride: input.runOverride } : {}),
        ...(input.experimentId ? { experimentId: input.experimentId } : {}),
        ...(input.catalogSnapshotId ? { catalogSnapshotId: input.catalogSnapshotId } : {}),
      });
      if (created.view.status === "Queued") {
        await dispatch(created.message);
      }
      return {
        ...visibleOperationRun(created.view, input.availableActions),
        commandReceipt: {
          schemaVersion: "command-receipt-v1",
          commandId: input.commandId,
          correlationId: input.causality.correlationId,
          status: "Accepted",
          resource: {
            type: "OperationRun",
            id: created.view.id,
            queryHref: "/operation-runs/" + created.view.id,
          },
        },
      } satisfies StartOperationRunReceipt;
    },

    async get(input: {
      ownerObservation?: boolean;
      clientIdentityId: string;
      operationRunId: string;
      availableActions?: readonly string[];
    }) {
      const operationRun = await dependencies.repository.getOperationRun(input);
      if (!operationRun) throw new ExecutionError("operation_run_not_found");
      return visibleOperationRun(operationRun, input.availableActions);
    },

    async diagnostics(input: { clientIdentityId: string; operationRunId: string }) {
      const result = await dependencies.repository.getOperationRunDiagnostics?.(input);
      if (!result) throw new ExecutionError("operation_run_not_found");
      return result;
    },

    async hasValidCachedResult(input: {
      clientIdentityId: string;
      operationRunId: string;
      expectedOutputs: Record<string, string>;
    }): Promise<boolean> {
      const cached = await dependencies.repository.findReusableCachedResult(input);
      if (!cached) return false;
      return Object.entries(input.expectedOutputs).every(([port, artifactId]) =>
        cached.outputs[port as keyof ExecutionOutputs]?.includes(artifactId),
      );
    },

    async events(input: {
      clientIdentityId: string;
      operationRunId: string;
      afterSequence: number;
      limit?: number;
    }) {
      const result = await dependencies.repository.getClientEvents({
        ...input,
        limit: input.limit ?? 100,
      });
      if (!result) throw new ExecutionError("operation_run_not_found");
      if (input.afterSequence > result.resourceVersion) throw new ExecutionError("cursor_expired");
      const first = result.events[0];
      if (first && first.sequence > input.afterSequence + 1) throw new ExecutionError("cursor_expired");
      return result;
    },

    async cancel(input: {
      disclosureDecision?: { nonce: string; expectedVersion: number } | undefined;
      clientIdentityId: string;
      operationRunId: string;
      reason: string;
    }) {
      const reason = input.reason.trim();
      if (reason.length < 1 || reason.length > 500) {
        throw new ExecutionError("invalid_cancellation_reason");
      }
      return dependencies.repository.requestCancellation({
        ...input,
        reason,
        controlRequestId: dependencies.createId(),
        requestedAt: dependencies.clock(),
      });
    },

    async approveDisclosure(input: {
      clientIdentityId: string;
      operationRunId: string;
      nonce: string;
      expectedVersion: number;
      availableActions?: readonly string[];
    }) {
      if (!dependencies.repository.approveDisclosure) throw new ExecutionError("disclosure_approval_conflict");
      const approved = await dependencies.repository.approveDisclosure({
        clientIdentityId: input.clientIdentityId,
        operationRunId: input.operationRunId,
        nonce: input.nonce,
        expectedVersion: input.expectedVersion,
        jobId: dependencies.createId(),
        dispatchIntentId: dependencies.createId(),
        eventId: dependencies.createId(),
        now: dependencies.clock(),
      });
      if (approved.view.status === "Queued") {
        try { await dispatch(approved.message); } catch {
          // The durable dispatch intent is reconciled by the API loop.
        }
      }
      return visibleOperationRun(approved.view, input.availableActions);
    },

    async redispatchPending(limit = 100) {
      await dependencies.repository.reconcile({ now: dependencies.clock(), limit });
      const pending = await dependencies.repository.pendingDispatches(limit);
      for (const message of pending) await dispatch(message);
      return pending.length;
    },
  };
}
