// Public eligibility is deliberately closed: never copy stored objects or messages.
const states = ["AwaitingApproval", "Queued", "Running", "Succeeded", "Failed", "Cancelled"] as const;
const phases = ["AwaitingApproval", "Queued", "Inspection", "Validation", "Completed"] as const;
const attemptStates = ["Running", "Succeeded", "Failed", "Cancelled", "Abandoned", "Held"] as const;
const replaySafety = ["ReplaySafe", "ReconcileFirst", "Unsafe"] as const;
const reasons = {
  worker_snapshot_invalid: "WaitingForCompatibleCapacity",
  runtime_revision_unavailable: "WaitingForCompatibleCapacity",
  adapter_revision_unavailable: "WaitingForCompatibleCapacity",
  runtime_asset_unavailable: "WaitingForCompatibleCapacity",
  resource_class_unavailable: "WaitingForCompatibleCapacity",
  local_heavy_limit: "WaitingForCompatibleCapacity",
  owner_service_headroom: "WaitingForCompatibleCapacity",
  cpu_capacity: "WaitingForCompatibleCapacity",
  temporary_storage_capacity: "WaitingForCompatibleCapacity",
  owner_requested: "CancellationRequested",
  hold_requested: "HoldRequested",
  checkpoint_saved: "Held",
  resume_queued: "ResumeQueued",
  unstarted_lease_expired: "Recovering",
  worker_lease_expired: "Recovering",
  incomplete_finalization_committed: "Reconciled",
  job_deadline_exceeded: "TimeBudgetExhausted",
  elapsed_retry_budget_exhausted: "TimeBudgetExhausted",
} as const;
const failures = {
  candidate_validation_failed: "ValidationFailed", ocr_output_validation_failed: "ValidationFailed",
  media_validation_failed: "ValidationFailed", encrypted_input_detected: "InputUnavailable",
  input_artifact_unavailable: "InputUnavailable", media_unavailable: "InputUnavailable",
  media_auth_required: "InputUnavailable", sandbox_unavailable: "ExecutionUnavailable",
  lease_expired: "LeaseExpired", processor_timed_out: "Timeout", attempt_execution_timed_out: "Timeout",
  job_deadline_exceeded: "Timeout", elapsed_retry_budget_exhausted: "Timeout", fetch_timed_out: "Timeout",
  fetch_address_blocked: "SourceBlocked", fetch_dns_failed: "SourceUnavailable", fetch_payload_too_large: "InputLimitExceeded",
  pdf_inspection_failed: "ProcessingFailed", pdf_extraction_failed: "ProcessingFailed", ocr_failed: "ProcessingFailed",
  document_correction_failed: "ProcessingFailed", markdown_derivation_failed: "ProcessingFailed",
  media_fetch_failed: "ProcessingFailed", media_normalization_failed: "ProcessingFailed", transcription_failed: "ProcessingFailed",
} as const;
type Missing = "StateUnavailable" | "PhaseUnavailable" | "ReasonUnavailable" | "AttemptUnavailable" | "FailureUnavailable" | "ReplaySafetyUnavailable";
export interface OperationDiagnostics {
  schemaVersion: "operation-diagnostics-v1";
  status: typeof states[number] | "Unknown";
  phase: typeof phases[number] | "Unknown";
  reason: typeof reasons[keyof typeof reasons] | "AwaitingApproval" | "Queued" | "Executing" | "Finished" | "RetryScheduled" | "Unknown";
  lastFailure: typeof failures[keyof typeof failures] | "None" | "Unknown";
  lastAttempt: { number: number; status: typeof attemptStates[number] } | null;
  retry: { safety: typeof replaySafety[number] | "Unknown"; automaticRetryScheduled: boolean };
  missingEvidence: Missing[];
}
/** Only these scalar facts are read; no Raw Evidence, payloads, settings or control tokens. */
export interface DiagnosticFacts {
  status: unknown; phase: unknown; reason_code: unknown; safe_error_code: unknown;
  attempt_number: unknown; attempt_status: unknown; attempt_error_code: unknown;
  replay_safety: unknown; retry_scheduled: boolean;
}
function member<const T extends readonly string[]>(value: unknown, values: T): T[number] | "Unknown" {
  return typeof value === "string" && values.includes(value) ? value : "Unknown";
}
function lookup<T extends Record<string, string>>(values: T, key: unknown): T[keyof T] | undefined {
  return typeof key === "string" && Object.hasOwn(values, key) ? values[key as keyof T] : undefined;
}
export function operationDiagnostics(facts: DiagnosticFacts): OperationDiagnostics {
  const missingEvidence: Missing[] = [];
  const status = member(facts.status, states);
  const phase = member(facts.phase, phases);
  if (status === "Unknown") missingEvidence.push("StateUnavailable");
  if (phase === "Unknown") missingEvidence.push("PhaseUnavailable");
  // A stored reason can describe a previous phase: terminal/current state takes precedence.
  const reason: OperationDiagnostics["reason"] = status === "AwaitingApproval" ? "AwaitingApproval"
    : ["Succeeded", "Failed", "Cancelled"].includes(status) ? "Finished"
    : lookup(reasons, facts.reason_code) ?? (lookup(failures, facts.reason_code) && facts.retry_scheduled ? "RetryScheduled"
      : facts.reason_code != null ? "Unknown" : status === "Queued" ? "Queued" : status === "Running" ? "Executing" : "Unknown");
  if (reason === "Unknown") missingEvidence.push("ReasonUnavailable");
  const attemptStatus = member(facts.attempt_status, attemptStates);
  const lastAttempt = Number.isSafeInteger(facts.attempt_number) && (facts.attempt_number as number) > 0
    && (facts.attempt_number as number) <= 2_147_483_647 && attemptStatus !== "Unknown"
    ? { number: facts.attempt_number as number, status: attemptStatus } : null;
  if (!lastAttempt) missingEvidence.push("AttemptUnavailable");
  const failureCode = facts.safe_error_code ?? facts.attempt_error_code;
  const lastFailure = lookup(failures, failureCode)
    ?? (failureCode != null || status === "Unknown" || status === "Failed" || ["Failed", "Abandoned"].includes(attemptStatus) ? "Unknown" : "None");
  if (lastFailure === "Unknown") missingEvidence.push("FailureUnavailable");
  const safety = member(facts.replay_safety, replaySafety);
  if (safety === "Unknown") missingEvidence.push("ReplaySafetyUnavailable");
  return { schemaVersion: "operation-diagnostics-v1", status, phase, reason, lastFailure, lastAttempt,
    retry: { safety, automaticRetryScheduled: status === "Queued" && facts.retry_scheduled === true }, missingEvidence };
}
