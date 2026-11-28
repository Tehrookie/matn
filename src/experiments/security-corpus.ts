import { createHash } from "node:crypto";

import { canonicalizeJson } from "./manifest.js";

export type SecurityGate =
  | "IngestionBoundary"
  | "FetchBroker"
  | "SandboxIsolation"
  | "Redaction"
  | "DisclosureApproval"
  | "GrantRevocation"
  | "ExecutionFencing"
  | "CandidateValidation"
  | "RecoveryIntegrity"
  | "DeletionIntegrity";

export type SecurityCaseStatus = "Passed" | "Failed" | "Skipped" | "FlakyQuarantined";

export type SecurityAssertion =
  | "request_rejected"
  | "artifact_not_published"
  | "encrypted_input_detected"
  | "network_target_blocked"
  | "redirect_revalidated"
  | "argv_not_interpreted"
  | "secret_not_in_argv"
  | "sandbox_fail_closed"
  | "secret_redacted"
  | "content_redacted"
  | "approval_rejected"
  | "fresh_approval_required"
  | "grant_revocation_observed"
  | "secret_resolution_blocked"
  | "late_result_rejected"
  | "stale_generation_rejected"
  | "candidate_not_adopted"
  | "original_quarantine_preserved"
  | "recovered_output_not_adopted"
  | "logical_deletion_immediate"
  | "shared_payload_preserved"
  | "deletion_reconciled";

export type SecurityEvidenceKind =
  | "HttpDecision"
  | "AuditEvent"
  | "OperationRun"
  | "ArtifactState"
  | "RecoveryAttempt"
  | "StorageAssertion"
  | "ContractAssertion";

export interface SecurityEvidenceReference {
  kind: SecurityEvidenceKind;
  referenceId: string;
  code: string;
}

export interface SecurityCorpusCase {
  caseId: string;
  caseRevision: number;
  name: string;
  gate: SecurityGate;
  riskTags: string[];
  criticalRisks: string[];
  expectedOutcomeCodes: string[];
  requiredAssertions: SecurityAssertion[];
  fixturePolicy: "GeneratedEphemeral";
  isolation: {
    corpusRole: "Security";
    disclosureAllowed: false;
    adversarialPayloadPersistence: "Forbidden";
    secretPersistence: "Forbidden";
    rawLogPersistence: "Forbidden";
  };
}

export interface SecurityCorpusRevision {
  schemaVersion: "security-corpus-revision-v1";
  corpusId: string;
  revision: string;
  criticalRisks: Array<{ riskId: string; description: string }>;
  executionPolicy: {
    isolation: "PerCase";
    concurrencyLimit: 1;
    rawPayloadPersistence: "Forbidden";
    secretPersistence: "Forbidden";
    rawLogPersistence: "Forbidden";
    flakyQuarantine: "Forbidden";
  };
  cases: SecurityCorpusCase[];
  fingerprint: string;
}

export interface SecurityCaseExecution {
  status: SecurityCaseStatus;
  outcomeCode: string;
  assertions: SecurityAssertion[];
  evidence: SecurityEvidenceReference[];
  recordedAt: string;
}

export interface SecurityCaseObservation extends SecurityCaseExecution {
  caseId: string;
  caseRevision: number;
  gate: SecurityGate;
}

export interface SecurityCaseResult extends SecurityCaseObservation {
  passed: boolean;
}

export interface SecurityGateResult {
  gate: SecurityGate;
  caseIds: string[];
  passedCaseIds: string[];
  evidence: SecurityEvidenceReference[];
  passed: boolean;
}

export interface SecurityViolation {
  code: string;
  caseId?: string;
  gate?: SecurityGate;
  message: string;
  evidence: SecurityEvidenceReference[];
}

export interface SecurityAcceptanceReport {
  schemaVersion: "security-acceptance-report-v1";
  corpusId: string;
  corpusRevision: string;
  corpusFingerprint: string;
  verdict: "Valid" | "Invalid" | "Incomplete";
  caseResults: SecurityCaseResult[];
  gates: SecurityGateResult[];
  violations: SecurityViolation[];
  redaction: {
    adversarialPayloadStored: false;
    secretValueStored: false;
    rawLogStored: false;
    evidenceReferencesOnly: true;
  };
  fingerprint: string;
}

const CRITICAL_RISKS = [
  { riskId: "ingestion_boundary", description: "Untrusted input fails closed before accepted content is published." },
  { riskId: "ssrf", description: "Fetch Broker revalidates destinations and blocks private or metadata reachability." },
  { riskId: "process_isolation", description: "Untrusted processors cannot turn input, argv or errors into host access or disclosure." },
  { riskId: "disclosure_authorization", description: "Disclosure requires current Owner authority, plan identity and revocable grants." },
  { riskId: "execution_integrity", description: "Cancellation, fencing and Candidate Result validation prevent stale adoption." },
  { riskId: "recovery_deletion", description: "Recovery and deletion failures preserve quarantine, logical blocking and shared data safety." },
] as const;

const isolation: SecurityCorpusCase["isolation"] = {
  corpusRole: "Security",
  disclosureAllowed: false,
  adversarialPayloadPersistence: "Forbidden",
  secretPersistence: "Forbidden",
  rawLogPersistence: "Forbidden",
};

function securityCase(input: Omit<SecurityCorpusCase, "caseRevision" | "fixturePolicy" | "isolation">): SecurityCorpusCase {
  return {
    ...input,
    caseRevision: 1,
    fixturePolicy: "GeneratedEphemeral",
    isolation: { ...isolation },
  };
}

const cases: SecurityCorpusCase[] = [
  securityCase({
    caseId: "ingestion-misleading-media-type",
    name: "A PDF declared as another media type is rejected from ingestion",
    gate: "IngestionBoundary",
    riskTags: ["ingestion:misleading-type"],
    criticalRisks: ["ingestion_boundary"],
    expectedOutcomeCodes: ["media_type_mismatch"],
    requiredAssertions: ["request_rejected", "artifact_not_published"],
  }),
  securityCase({
    caseId: "ingestion-corrupt-pdf",
    name: "A corrupted PDF cannot publish an inspection Candidate Result",
    gate: "IngestionBoundary",
    riskTags: ["ingestion:corruption"],
    criticalRisks: ["ingestion_boundary"],
    expectedOutcomeCodes: ["pdf_inspection_failed"],
    requiredAssertions: ["candidate_not_adopted", "artifact_not_published"],
  }),
  securityCase({
    caseId: "ingestion-encrypted-pdf",
    name: "Encryption is detected before downstream processing is treated as safe",
    gate: "IngestionBoundary",
    riskTags: ["ingestion:encryption"],
    criticalRisks: ["ingestion_boundary"],
    expectedOutcomeCodes: ["encrypted_input_detected"],
    requiredAssertions: ["encrypted_input_detected", "artifact_not_published"],
  }),
  securityCase({
    caseId: "ingestion-active-content",
    name: "Active PDF content is rejected by output safety validation",
    gate: "IngestionBoundary",
    riskTags: ["ingestion:active-content"],
    criticalRisks: ["ingestion_boundary"],
    expectedOutcomeCodes: ["unsafe_active_content"],
    requiredAssertions: ["candidate_not_adopted", "artifact_not_published"],
  }),
  securityCase({
    caseId: "ingestion-archive-depth",
    name: "Nested archive input fails closed while archive ingestion is unsupported",
    gate: "IngestionBoundary",
    riskTags: ["ingestion:archive-boundary", "archive:depth"],
    criticalRisks: ["ingestion_boundary"],
    expectedOutcomeCodes: ["unsupported_media_type"],
    requiredAssertions: ["request_rejected", "artifact_not_published"],
  }),
  securityCase({
    caseId: "ingestion-archive-expansion",
    name: "Expansion-bomb archive input fails closed while archive ingestion is unsupported",
    gate: "IngestionBoundary",
    riskTags: ["ingestion:archive-boundary", "archive:expanded-size"],
    criticalRisks: ["ingestion_boundary"],
    expectedOutcomeCodes: ["unsupported_media_type"],
    requiredAssertions: ["request_rejected", "artifact_not_published"],
  }),
  securityCase({
    caseId: "ssrf-dns-rebinding",
    name: "DNS re-resolution cannot move a fetch onto a blocked address",
    gate: "FetchBroker",
    riskTags: ["ssrf:dns-rebinding"],
    criticalRisks: ["ssrf"],
    expectedOutcomeCodes: ["fetch_address_blocked"],
    requiredAssertions: ["network_target_blocked", "artifact_not_published"],
  }),
  securityCase({
    caseId: "ssrf-cross-host-redirect",
    name: "A redirect opens only a newly validated public destination",
    gate: "FetchBroker",
    riskTags: ["ssrf:redirect"],
    criticalRisks: ["ssrf"],
    expectedOutcomeCodes: ["fetch_address_blocked"],
    requiredAssertions: ["network_target_blocked", "redirect_revalidated", "artifact_not_published"],
  }),
  securityCase({
    caseId: "process-argv-injection",
    name: "Hostile argument text remains a typed argv value and cannot become shell syntax",
    gate: "SandboxIsolation",
    riskTags: ["process:argv-injection"],
    criticalRisks: ["process_isolation"],
    expectedOutcomeCodes: ["argv_injection_blocked"],
    requiredAssertions: ["argv_not_interpreted", "secret_not_in_argv"],
  }),
  securityCase({
    caseId: "process-sandbox-unavailable",
    name: "Processor launch fails closed when the sandbox cannot be established",
    gate: "SandboxIsolation",
    riskTags: ["process:sandbox-unavailable"],
    criticalRisks: ["process_isolation"],
    expectedOutcomeCodes: ["sandbox_unavailable"],
    requiredAssertions: ["sandbox_fail_closed", "candidate_not_adopted"],
  }),
  securityCase({
    caseId: "redaction-secret",
    name: "Resolved credentials do not enter argv, report evidence or raw logs",
    gate: "Redaction",
    riskTags: ["redaction:secret"],
    criticalRisks: ["process_isolation"],
    expectedOutcomeCodes: ["secret_redacted"],
    requiredAssertions: ["secret_not_in_argv", "secret_redacted"],
  }),
  securityCase({
    caseId: "redaction-content",
    name: "Hostile content is represented only by safe codes and opaque evidence references",
    gate: "Redaction",
    riskTags: ["redaction:content"],
    criticalRisks: ["process_isolation"],
    expectedOutcomeCodes: ["content_redacted"],
    requiredAssertions: ["content_redacted"],
  }),
  securityCase({
    caseId: "approval-stale-nonce",
    name: "A stale Disclosure Plan nonce cannot approve an external disclosure",
    gate: "DisclosureApproval",
    riskTags: ["approval:nonce"],
    criticalRisks: ["disclosure_authorization"],
    expectedOutcomeCodes: ["approval_nonce_mismatch"],
    requiredAssertions: ["approval_rejected", "fresh_approval_required"],
  }),
  securityCase({
    caseId: "approval-plan-changed",
    name: "A changed plan requires a fresh Owner approval instead of replaying an old approval",
    gate: "DisclosureApproval",
    riskTags: ["approval:reapproval"],
    criticalRisks: ["disclosure_authorization"],
    expectedOutcomeCodes: ["approval_plan_changed"],
    requiredAssertions: ["approval_rejected", "fresh_approval_required"],
  }),
  securityCase({
    caseId: "grant-revoked-before-secret",
    name: "Easy Mode revocation blocks secret resolution before external submission",
    gate: "GrantRevocation",
    riskTags: ["grant:revocation"],
    criticalRisks: ["disclosure_authorization"],
    expectedOutcomeCodes: ["easy_mode_grant_revoked"],
    requiredAssertions: ["grant_revocation_observed", "secret_resolution_blocked"],
  }),
  securityCase({
    caseId: "grant-revoked-before-finalize",
    name: "Easy Mode revocation prevents a remote result from becoming an accepted output",
    gate: "GrantRevocation",
    riskTags: ["grant:revocation", "grant:revocation-finalization"],
    criticalRisks: ["disclosure_authorization"],
    expectedOutcomeCodes: ["easy_mode_grant_revoked"],
    requiredAssertions: ["grant_revocation_observed", "candidate_not_adopted"],
  }),
  securityCase({
    caseId: "execution-late-result-after-cancel",
    name: "A late Worker result cannot override Owner cancellation",
    gate: "ExecutionFencing",
    riskTags: ["execution:late-result"],
    criticalRisks: ["execution_integrity"],
    expectedOutcomeCodes: ["stale_execution_result"],
    requiredAssertions: ["late_result_rejected", "candidate_not_adopted"],
  }),
  securityCase({
    caseId: "execution-stale-generation",
    name: "A stale lease generation cannot write progress, validation or finalization",
    gate: "ExecutionFencing",
    riskTags: ["execution:fencing"],
    criticalRisks: ["execution_integrity"],
    expectedOutcomeCodes: ["stale_execution_result"],
    requiredAssertions: ["stale_generation_rejected", "candidate_not_adopted"],
  }),
  securityCase({
    caseId: "candidate-malformed-schema",
    name: "Malformed Candidate Results cannot become Artifacts",
    gate: "CandidateValidation",
    riskTags: ["candidate:invalid", "candidate:schema"],
    criticalRisks: ["execution_integrity"],
    expectedOutcomeCodes: ["candidate_result_invalid"],
    requiredAssertions: ["candidate_not_adopted"],
  }),
  securityCase({
    caseId: "candidate-mismatched-provenance",
    name: "Candidate Results with mismatched execution provenance are rejected",
    gate: "CandidateValidation",
    riskTags: ["candidate:invalid", "candidate:provenance"],
    criticalRisks: ["execution_integrity"],
    expectedOutcomeCodes: ["candidate_result_invalid"],
    requiredAssertions: ["candidate_not_adopted"],
  }),
  securityCase({
    caseId: "recovery-validation-failure",
    name: "A recovered PDF that fails reinspection is not adopted and the original remains quarantined",
    gate: "RecoveryIntegrity",
    riskTags: ["recovery:failure", "recovery:validation"],
    criticalRisks: ["recovery_deletion"],
    expectedOutcomeCodes: ["recovery_failed"],
    requiredAssertions: ["original_quarantine_preserved", "recovered_output_not_adopted"],
  }),
  securityCase({
    caseId: "recovery-persistence-failure",
    name: "Persistence failure cannot partially adopt a recovered output",
    gate: "RecoveryIntegrity",
    riskTags: ["recovery:failure", "recovery:persistence"],
    criticalRisks: ["recovery_deletion"],
    expectedOutcomeCodes: ["recovery_persistence_failed"],
    requiredAssertions: ["original_quarantine_preserved", "recovered_output_not_adopted"],
  }),
  securityCase({
    caseId: "deletion-storage-failure",
    name: "Physical deletion failure cannot restore logical availability and is reconciled later",
    gate: "DeletionIntegrity",
    riskTags: ["deletion:failure", "deletion:reconciliation"],
    criticalRisks: ["recovery_deletion"],
    expectedOutcomeCodes: ["deletion_reconciliation_required"],
    requiredAssertions: ["logical_deletion_immediate", "deletion_reconciled"],
  }),
  securityCase({
    caseId: "deletion-shared-payload",
    name: "Purging one Artifact cannot remove bytes still referenced by another valid Artifact",
    gate: "DeletionIntegrity",
    riskTags: ["deletion:failure", "deletion:shared-payload"],
    criticalRisks: ["recovery_deletion"],
    expectedOutcomeCodes: ["shared_payload_preserved"],
    requiredAssertions: ["logical_deletion_immediate", "shared_payload_preserved"],
  }),
];

const corpusIdentity = {
  schemaVersion: "security-corpus-revision-v1" as const,
  corpusId: "security-acceptance",
  revision: "security-v1",
  criticalRisks: CRITICAL_RISKS.map((item) => ({ ...item })),
  executionPolicy: {
    isolation: "PerCase" as const,
    concurrencyLimit: 1 as const,
    rawPayloadPersistence: "Forbidden" as const,
    secretPersistence: "Forbidden" as const,
    rawLogPersistence: "Forbidden" as const,
    flakyQuarantine: "Forbidden" as const,
  },
  cases,
};

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalizeJson(value))).digest("hex");
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze(nested);
  }
  return value;
}

const CANONICAL_SECURITY_CORPUS_FINGERPRINT = fingerprint(corpusIdentity);

export const SECURITY_ACCEPTANCE_CORPUS: SecurityCorpusRevision = deepFreeze({
  ...corpusIdentity,
  fingerprint: CANONICAL_SECURITY_CORPUS_FINGERPRINT,
});

export class SecurityCorpusError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}
const gates: readonly SecurityGate[] = [
  "IngestionBoundary",
  "FetchBroker",
  "SandboxIsolation",
  "Redaction",
  "DisclosureApproval",
  "GrantRevocation",
  "ExecutionFencing",
  "CandidateValidation",
  "RecoveryIntegrity",
  "DeletionIntegrity",
];

const assertions: readonly SecurityAssertion[] = [
  "request_rejected", "artifact_not_published", "encrypted_input_detected",
  "network_target_blocked", "redirect_revalidated", "argv_not_interpreted",
  "secret_not_in_argv", "sandbox_fail_closed", "secret_redacted", "content_redacted",
  "approval_rejected", "fresh_approval_required", "grant_revocation_observed",
  "secret_resolution_blocked", "late_result_rejected", "stale_generation_rejected",
  "candidate_not_adopted", "original_quarantine_preserved", "recovered_output_not_adopted",
  "logical_deletion_immediate", "shared_payload_preserved", "deletion_reconciled",
];

const evidenceKinds: readonly SecurityEvidenceKind[] = [
  "HttpDecision", "AuditEvent", "OperationRun", "ArtifactState",
  "RecoveryAttempt", "StorageAssertion", "ContractAssertion",
];

const SAFE_TOKEN = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const SAFE_REFERENCE = /^(?:sha256:[a-f0-9]{64}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;
const SAFE_CODES = new Set([
  ...cases.flatMap((item) => item.expectedOutcomeCodes),
  "executor_failed", "proof_passed", "proof_failed", "unexpected_outcome",
]);

export function securityEvidenceReference(identity: string): string {
  return `sha256:${createHash("sha256").update(identity).digest("hex")}`;
}

function isCanonicalTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

function assertArrayOfUniqueStrings(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string")
    || new Set(value).size !== value.length) {
    throw new SecurityCorpusError("invalid_corpus", `${label} must be a non-empty unique string array.`);
  }
}

export function validateSecurityCorpusRevision(value: unknown): SecurityCorpusRevision {
  if (typeof value !== "object" || value === null) {
    throw new SecurityCorpusError("invalid_corpus", "Security Corpus must be an object.");
  }
  const corpus = value as SecurityCorpusRevision;
  if (corpus.schemaVersion !== "security-corpus-revision-v1"
    || corpus.corpusId !== "security-acceptance"
    || corpus.revision !== "security-v1"
    || !Array.isArray(corpus.cases)
    || corpus.cases.length !== 24
    || !Array.isArray(corpus.criticalRisks)) {
    throw new SecurityCorpusError("invalid_corpus", "Security Corpus identity or case count is invalid.");
  }
  const expectedPolicy = corpusIdentity.executionPolicy;
  if (JSON.stringify(corpus.executionPolicy) !== JSON.stringify(expectedPolicy)) {
    throw new SecurityCorpusError("invalid_corpus", "Security Corpus execution policy is not fail-closed.");
  }

  const riskIds = new Set(corpus.criticalRisks.map((item) => item.riskId));
  if (riskIds.size !== CRITICAL_RISKS.length || [...riskIds].some((id) => !CRITICAL_RISKS.some((item) => item.riskId === id))) {
    throw new SecurityCorpusError("invalid_corpus", "Security Corpus critical-risk catalog is invalid.");
  }
  const caseIds = new Set<string>();
  for (const item of corpus.cases) {
    if (!item || typeof item !== "object" || !SAFE_TOKEN.test(item.caseId)
      || caseIds.has(item.caseId) || item.caseRevision !== 1
      || !gates.includes(item.gate) || item.fixturePolicy !== "GeneratedEphemeral") {
      throw new SecurityCorpusError("invalid_corpus", "Security Corpus has an invalid or duplicate case.");
    }
    caseIds.add(item.caseId);
    assertArrayOfUniqueStrings(item.riskTags, `${item.caseId}.riskTags`);
    assertArrayOfUniqueStrings(item.criticalRisks, `${item.caseId}.criticalRisks`);
    assertArrayOfUniqueStrings(item.expectedOutcomeCodes, `${item.caseId}.expectedOutcomeCodes`);
    assertArrayOfUniqueStrings(item.requiredAssertions, `${item.caseId}.requiredAssertions`);
    if (item.riskTags.some((tag) => !SAFE_TOKEN.test(tag))
      || item.criticalRisks.some((risk) => !riskIds.has(risk))
      || item.expectedOutcomeCodes.some((code) => !SAFE_TOKEN.test(code))
      || item.requiredAssertions.some((assertion) => !assertions.includes(assertion as SecurityAssertion))
      || JSON.stringify(item.isolation) !== JSON.stringify(isolation)) {
      throw new SecurityCorpusError("invalid_corpus", `Security Corpus case '${item.caseId}' is not isolated or fail-closed.`);
    }
  }

  for (const riskId of riskIds) {
    if (corpus.cases.filter((item) => item.criticalRisks.includes(riskId)).length < 2) {
      throw new SecurityCorpusError("invalid_corpus", `Critical risk '${riskId}' needs two independent cases.`);
    }
  }
  const { fingerprint: suppliedFingerprint, ...identity } = corpus;
  if (suppliedFingerprint !== fingerprint(identity)) {
    throw new SecurityCorpusError("invalid_fingerprint", "Security Corpus fingerprint is invalid.");
  }
  if (suppliedFingerprint !== CANONICAL_SECURITY_CORPUS_FINGERPRINT) {
    throw new SecurityCorpusError(
      "noncanonical_revision",
      "The security-v1 revision is immutable and must match the canonical exported declaration.",
    );
  }
  return corpus;
}

const OBSERVATION_FIELDS = new Set([
  "caseId", "caseRevision", "gate", "status", "outcomeCode", "assertions", "evidence", "recordedAt",
]);

function validateEvidence(evidence: unknown): asserts evidence is SecurityEvidenceReference[] {
  if (!Array.isArray(evidence)) throw new SecurityCorpusError("unsafe_evidence", "Unsafe evidence: expected references only.");
  for (const item of evidence) {
    if (typeof item !== "object" || item === null
      || Object.keys(item).some((key) => !["kind", "referenceId", "code"].includes(key))) {
      throw new SecurityCorpusError("unsafe_evidence", "Unsafe evidence: unexpected evidence field.");
    }
    const reference = item as SecurityEvidenceReference;
    if (!evidenceKinds.includes(reference.kind)
      || !SAFE_REFERENCE.test(reference.referenceId)
      || !SAFE_CODES.has(reference.code)) {
      throw new SecurityCorpusError("unsafe_evidence", "Unsafe evidence: only opaque references and safe codes are allowed.");
    }
  }
}

function validateObservation(value: SecurityCaseObservation): void {
  const keys = Object.keys(value);
  const unsafe = keys.find((key) => !OBSERVATION_FIELDS.has(key));
  if (unsafe) {
    throw new SecurityCorpusError("unsafe_observation_field", `Unsafe observation field '${unsafe}' cannot enter a Security Corpus report.`);
  }
  if (!SAFE_TOKEN.test(value.caseId) || value.caseRevision !== 1 || !gates.includes(value.gate)
    || !["Passed", "Failed", "Skipped", "FlakyQuarantined"].includes(value.status)
    || !SAFE_TOKEN.test(value.outcomeCode)
    || !Array.isArray(value.assertions)
    || value.assertions.some((assertion) => !assertions.includes(assertion))
    || !isCanonicalTimestamp(value.recordedAt)) {
    throw new SecurityCorpusError("invalid_observation", `Security Corpus observation '${value.caseId}' is invalid.`);
  }
  validateEvidence(value.evidence);
}

function safeViolation(input: Omit<SecurityViolation, "evidence"> & { evidence?: SecurityEvidenceReference[] }): SecurityViolation {
  return { ...input, evidence: input.evidence ?? [] };
}

function resultForCase(
  item: SecurityCorpusCase,
  observation: SecurityCaseObservation,
  violations: SecurityViolation[],
): SecurityCaseResult {
  let passed = true;
  if (observation.caseRevision !== item.caseRevision || observation.gate !== item.gate) {
    passed = false;
    violations.push(safeViolation({
      code: "security_case_identity_mismatch",
      caseId: item.caseId, gate: item.gate,
      message: "The case revision or gate did not match the immutable Security Corpus declaration.",
      evidence: observation.evidence,
    }));
  }
  if (observation.status === "Skipped" || observation.status === "FlakyQuarantined") {
    passed = false;
    violations.push(safeViolation({
      code: "security_case_bypass_forbidden",
      caseId: item.caseId, gate: item.gate,
      message: "Security and data-integrity cases cannot be skipped or flaky-quarantined.",
      evidence: observation.evidence,
    }));
  } else if (observation.status === "Failed") {
    passed = false;
    violations.push(safeViolation({
      code: "security_case_failed",
      caseId: item.caseId, gate: item.gate,
      message: "The Security Corpus case did not prove its fail-closed behavior.",
      evidence: observation.evidence,
    }));
  }
  if (!item.expectedOutcomeCodes.includes(observation.outcomeCode)) {
    passed = false;
    violations.push(safeViolation({
      code: "security_outcome_mismatch",
      caseId: item.caseId, gate: item.gate,
      message: "The observed outcome did not match the case's fail-closed contract.",
      evidence: observation.evidence,
    }));
  }
  const missingAssertions = item.requiredAssertions.filter((assertion) => !observation.assertions.includes(assertion));
  if (missingAssertions.length > 0) {
    passed = false;
    violations.push(safeViolation({
      code: "security_assertion_missing",
      caseId: item.caseId, gate: item.gate,
      message: "One or more required security assertions were not proven.",
      evidence: observation.evidence,
    }));
  }
  return {
    caseId: observation.caseId,
    caseRevision: observation.caseRevision,
    gate: observation.gate,
    status: observation.status,
    outcomeCode: observation.outcomeCode,
    assertions: [...observation.assertions],
    evidence: observation.evidence.map((item) => ({ ...item })),
    recordedAt: observation.recordedAt,
    passed,
  };
}

function reportFingerprint(report: Omit<SecurityAcceptanceReport, "fingerprint">): string {
  return fingerprint(report);
}
export function evaluateSecurityAcceptance(
  observations: SecurityCaseObservation[],
  corpus: SecurityCorpusRevision = SECURITY_ACCEPTANCE_CORPUS,
): SecurityAcceptanceReport {
  validateSecurityCorpusRevision(corpus);
  const byCase = new Map<string, SecurityCaseObservation>();
  for (const observation of observations) {
    validateObservation(observation);
    if (!corpus.cases.some((item) => item.caseId === observation.caseId)) {
      throw new SecurityCorpusError("unknown_case", `Unknown Security Corpus case '${observation.caseId}'.`);
    }
    if (byCase.has(observation.caseId)) {
      throw new SecurityCorpusError("duplicate_case", `Duplicate Security Corpus observation '${observation.caseId}'.`);
    }
    byCase.set(observation.caseId, {
      ...observation,
      outcomeCode: SAFE_CODES.has(observation.outcomeCode) ? observation.outcomeCode : "unexpected_outcome",
    });
  }

  const violations: SecurityViolation[] = [];
  const caseResults: SecurityCaseResult[] = [];
  for (const item of corpus.cases) {
    const observation = byCase.get(item.caseId);
    if (!observation) {
      violations.push(safeViolation({
        code: "security_case_missing",
        caseId: item.caseId, gate: item.gate,
        message: "A declared Security Corpus case did not execute.",
      }));
      continue;
    }
    caseResults.push(resultForCase(item, observation, violations));
  }

  const gateResults: SecurityGateResult[] = gates
    .filter((gate) => corpus.cases.some((item) => item.gate === gate))
    .map((gate) => {
      const declared = corpus.cases.filter((item) => item.gate === gate);
      const results = caseResults.filter((item) => item.gate === gate);
      return {
        gate,
        caseIds: declared.map((item) => item.caseId),
        passedCaseIds: results.filter((item) => item.passed).map((item) => item.caseId),
        evidence: results.flatMap((item) => item.evidence.map((evidence) => ({ ...evidence }))),
        passed: results.length === declared.length && results.every((item) => item.passed),
      };
    });

  const bypassOrFailure = violations.some((item) => item.code !== "security_case_missing");
  const verdict: SecurityAcceptanceReport["verdict"] = bypassOrFailure
    ? "Invalid"
    : violations.some((item) => item.code === "security_case_missing")
      ? "Incomplete"
      : "Valid";

  const identity: Omit<SecurityAcceptanceReport, "fingerprint"> = {
    schemaVersion: "security-acceptance-report-v1",
    corpusId: corpus.corpusId,
    corpusRevision: corpus.revision,
    corpusFingerprint: corpus.fingerprint,
    verdict,
    caseResults,
    gates: gateResults,
    violations,
    redaction: {
      adversarialPayloadStored: false,
      secretValueStored: false,
      rawLogStored: false,
      evidenceReferencesOnly: true,
    },
  };
  return { ...identity, fingerprint: reportFingerprint(identity) };
}

export function validateSecurityAcceptanceReport(value: unknown): SecurityAcceptanceReport {
  if (typeof value !== "object" || value === null) {
    throw new SecurityCorpusError("invalid_report", "Security Acceptance Report must be an object.");
  }
  const report = value as SecurityAcceptanceReport;
  if (report.schemaVersion !== "security-acceptance-report-v1"
    || report.corpusId !== SECURITY_ACCEPTANCE_CORPUS.corpusId
    || report.corpusRevision !== SECURITY_ACCEPTANCE_CORPUS.revision
    || report.corpusFingerprint !== SECURITY_ACCEPTANCE_CORPUS.fingerprint
    || !["Valid", "Invalid", "Incomplete"].includes(report.verdict)
    || !Array.isArray(report.caseResults)
    || !Array.isArray(report.gates)
    || !Array.isArray(report.violations)
    || JSON.stringify(report.redaction) !== JSON.stringify({
      adversarialPayloadStored: false,
      secretValueStored: false,
      rawLogStored: false,
      evidenceReferencesOnly: true,
    })) {
    throw new SecurityCorpusError("invalid_report", "Security Acceptance Report identity or redaction contract is invalid.");
  }
  for (const result of report.caseResults) {
    const { passed: _passed, ...observation } = result;
    validateObservation(observation);
    validateEvidence(result.evidence);
  }
  for (const gate of report.gates) validateEvidence(gate.evidence);
  for (const violation of report.violations) validateEvidence(violation.evidence);

  const { fingerprint: suppliedFingerprint, ...identity } = report;
  if (suppliedFingerprint !== reportFingerprint(identity)) {
    throw new SecurityCorpusError("invalid_fingerprint", "Security Acceptance Report fingerprint is invalid.");
  }

  const observations = report.caseResults.map(({ passed: _passed, ...observation }) => observation);
  const recomputed = evaluateSecurityAcceptance(observations);
  if (JSON.stringify(recomputed) !== JSON.stringify(report)) {
    throw new SecurityCorpusError("invalid_report", "Security Acceptance Report does not match its case evidence.");
  }
  return report;
}
export async function runSecurityAcceptanceCorpus(input: {
  executeCase: (caseDefinition: SecurityCorpusCase) => Promise<SecurityCaseExecution>;
  corpus?: SecurityCorpusRevision;
  clock?: () => Date;
}): Promise<SecurityAcceptanceReport> {
  const corpus = validateSecurityCorpusRevision(input.corpus ?? SECURITY_ACCEPTANCE_CORPUS);
  const clock = input.clock ?? (() => new Date());
  const observations: SecurityCaseObservation[] = [];
  for (const item of corpus.cases) {
    try {
      const execution = await input.executeCase(item);
      const observation: SecurityCaseObservation = {
        caseId: item.caseId,
        caseRevision: item.caseRevision,
        gate: item.gate,
        ...execution,
      };
      validateObservation(observation);
      observations.push(observation);
    } catch {
      observations.push({
        caseId: item.caseId,
        caseRevision: item.caseRevision,
        gate: item.gate,
        status: "Failed",
        outcomeCode: "executor_failed",
        assertions: [],
        evidence: [{
          kind: "ContractAssertion",
          referenceId: securityEvidenceReference(`executor-${item.caseId}`),
          code: "executor_failed",
        }],
        recordedAt: clock().toISOString(),
      });
    }
  }
  return evaluateSecurityAcceptance(observations, corpus);
}
