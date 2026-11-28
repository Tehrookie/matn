import {
  SECURITY_ACCEPTANCE_CORPUS,
  securityEvidenceReference,
  evaluateSecurityAcceptance,
  type SecurityAcceptanceReport,
  type SecurityCaseObservation,
  type SecurityCorpusCase,
} from "./security-corpus.js";

export type SecurityProofLane = "Contract" | "DockerAcceptance";

export interface SecurityProofBinding {
  proofId: string;
  lane: SecurityProofLane;
  testFile: string;
  testName: string;
}

export interface SecurityProofObservation {
  proofId: string;
  status: "Passed" | "Failed";
  recordedAt: string;
}

const proof = (
  proofId: string,
  lane: SecurityProofLane,
  testFile: string,
  testName: string,
): SecurityProofBinding => Object.freeze({ proofId, lane, testFile, testName });
export const SECURITY_CASE_PROOFS: Readonly<Record<string, readonly SecurityProofBinding[]>> = Object.freeze({
  "ingestion-misleading-media-type": [proof("ingestion-type-mismatch", "Contract", "tests/ingestion.test.ts",
    "Ingestion rejects a declared media type that disagrees with the payload signature")],
  "ingestion-corrupt-pdf": [proof("corrupt-pdf-recovery", "DockerAcceptance", "tests/acceptance/local-platform.acceptance.ts",
    "corrupted PDF inspection fails closed without publishing a Candidate Result")],
  "ingestion-encrypted-pdf": [
    proof("encrypted-pdf-fail-closed", "DockerAcceptance", "tests/acceptance/local-platform.acceptance.ts",
      "encrypted PDF inspection fails closed without publishing a Candidate Result"),
  ],
  "ingestion-active-content": [
    proof("active-pdf-content", "DockerAcceptance", "tests/acceptance/local-platform.acceptance.ts",
      "OCR output safety validation rejects active PDF content"),
    proof("active-pdf-no-publication", "DockerAcceptance", "tests/acceptance/local-platform.acceptance.ts",
      "unsafe OCR output fails the real Worker pipeline without publishing an Artifact"),
  ],
  "ingestion-archive-depth": [
    proof("archive-depth-rejected", "Contract", "tests/ingestion.test.ts",
      "Ingestion rejects archive payloads without unpacking or creating Artifacts"),
  ],
  "ingestion-archive-expansion": [
    proof("archive-expansion-rejected", "Contract", "tests/ingestion.test.ts",
      "Ingestion rejects archive payloads without unpacking or creating Artifacts"),
  ],
  "ssrf-dns-rebinding": [
    proof("ssrf-dns-pinned", "Contract", "tests/fetch-broker.test.ts",
      "Fetch Broker re-resolves a same-host redirect and blocks DNS rebinding before transport"),
    proof("ssrf-dns-no-artifact", "Contract", "tests/ingestion.test.ts",
      "a blocked remote source leaves a rejected Ingestion Request and no Artifact"),
  ],
  "ssrf-cross-host-redirect": [
    proof("ssrf-redirect-revalidated", "Contract", "tests/fetch-broker.test.ts",
      "Fetch Broker resolves a cross-host redirect independently and blocks a private destination"),
    proof("ssrf-redirect-no-artifact", "Contract", "tests/ingestion.test.ts",
      "a blocked remote source leaves a rejected Ingestion Request and no Artifact"),
  ],
  "process-argv-injection": [
    proof("argv-typed-no-shell", "Contract", "tests/security-boundaries.test.ts",
      "Security boundary keeps hostile text as one typed argv value"),
    proof("argv-secret-redaction", "Contract", "tests/security-boundaries.test.ts",
      "Media fetch keeps synthetic secrets out of argv, evidence and safe errors without external requests"),
  ],
  "process-sandbox-unavailable": [
    proof("sandbox-fail-closed", "Contract", "tests/security-boundaries.test.ts",
      "Media sandbox fails closed when the real launcher is missing or unavailable"),
    proof("sandbox-probe-recovery", "DockerAcceptance", "tests/acceptance/local-platform.acceptance.ts",
      "Worker runtime observation recovers after a failed launcher probe"),
  ],
  "redaction-secret": [proof("secret-redaction", "Contract", "tests/security-boundaries.test.ts",
    "Media fetch keeps synthetic secrets out of argv, evidence and safe errors without external requests")],
  "redaction-content": [proof("content-redaction", "Contract", "tests/ingestion-api.test.ts",
    "remote ingestion exposes accepted Artifacts and safe structured fetch failures")],
  "approval-stale-nonce": [proof("approval-stale-nonce", "DockerAcceptance", "tests/acceptance/local-platform.acceptance.ts",
    "Azure Challenger waits for an Owner disclosure approval before creating a Job")],
  "approval-plan-changed": [proof("approval-reapproval", "DockerAcceptance", "tests/acceptance/local-platform.acceptance.ts",
    "Azure Challenger waits for an Owner disclosure approval before creating a Job")],
  "grant-revoked-before-secret": [proof("grant-before-secret", "Contract", "tests/azure-di.test.ts",
    "Azure revocation after plan lookup still prevents secret access and submission")],
  "grant-revoked-before-finalize": [proof("grant-before-publish", "Contract", "tests/azure-di.test.ts",
    "Azure revocation before publication rejects the result")],
  "execution-late-result-after-cancel": [proof("late-result-cancel", "DockerAcceptance",
    "tests/acceptance/local-platform.acceptance.ts",
    "cancellation and expired leases recover through PostgreSQL without adopting stale results")],
  "execution-stale-generation": [proof("stale-generation-fenced", "DockerAcceptance",
    "tests/acceptance/local-platform.acceptance.ts",
    "cancellation and expired leases recover through PostgreSQL without adopting stale results")],
  "candidate-malformed-schema": [proof("candidate-malformed", "DockerAcceptance",
    "tests/acceptance/local-platform.acceptance.ts",
    "PDF inspection runs through the real worker and rejects an invalid Candidate Result")],
  "candidate-mismatched-provenance": [proof("candidate-provenance", "Contract", "tests/transcribe-contracts.test.ts",
    "ExecutionWorker executes Transcribe capability, stores artifacts, and records evidence")],
  "recovery-validation-failure": [
    proof("recovery-validation", "DockerAcceptance", "tests/acceptance/local-platform.acceptance.ts",
      "PDF recovery rejects repaired active pages without adopting output and preserves quarantine"),
    proof("recovery-validation-incomplete", "Contract", "tests/pdf-recovery.test.ts",
      "ValidationIncomplete: distinguished from confirmed loss and does not adopt full PDF"),
  ],
  "recovery-persistence-failure": [proof("recovery-persistence", "Contract", "tests/pdf-recovery.test.ts",
    "A persistence failure records RecoveryFailed without adopting the recovered PDF")],
  "deletion-storage-failure": [proof("deletion-reconcile", "DockerAcceptance", "tests/acceptance/local-platform.acceptance.ts",
    "Artifact storage deletion failure preserves logical blocking and reconciles on retry")],
  "deletion-shared-payload": [proof("deletion-shared-payload", "DockerAcceptance",
    "tests/acceptance/local-platform.acceptance.ts",
    "Artifact deletion blocks use, supports recovery, and safely purges shared payload bytes")],
});
for (const bindings of Object.values(SECURITY_CASE_PROOFS)) Object.freeze(bindings);
function bindingsFor(caseDefinition: SecurityCorpusCase): readonly SecurityProofBinding[] {
  const bindings = SECURITY_CASE_PROOFS[caseDefinition.caseId];
  if (!bindings?.length) throw new Error(`Security case '${caseDefinition.caseId}' has no executable proof binding.`);
  return bindings;
}

export function validateSecurityProofBindings(): void {
  const caseIds = new Set(SECURITY_ACCEPTANCE_CORPUS.cases.map((item) => item.caseId));
  if (Object.keys(SECURITY_CASE_PROOFS).length !== caseIds.size) {
    throw new Error("Security proof catalog must bind every canonical case exactly once.");
  }
  const proofIds = new Set<string>();
  for (const caseDefinition of SECURITY_ACCEPTANCE_CORPUS.cases) {
    for (const binding of bindingsFor(caseDefinition)) {
      if (!/^[a-z0-9][a-z0-9-]{2,80}$/.test(binding.proofId) || proofIds.has(binding.proofId)) {
        throw new Error(`Invalid or duplicate Security proof id '${binding.proofId}'.`);
      }
      if (!binding.testFile.startsWith("tests/") || !binding.testName.trim()) {
        throw new Error(`Security proof '${binding.proofId}' is not bound to an executable test.`);
      }
      proofIds.add(binding.proofId);
    }
  }
  for (const caseId of Object.keys(SECURITY_CASE_PROOFS)) {
    if (!caseIds.has(caseId)) throw new Error(`Security proof catalog contains unknown case '${caseId}'.`);
  }
}
export function evaluateSecurityProofRun(
  proofs: readonly SecurityProofObservation[],
): SecurityAcceptanceReport {
  validateSecurityProofBindings();
  const byId = new Map<string, SecurityProofObservation>();
  const known = new Set(Object.values(SECURITY_CASE_PROOFS).flat().map((item) => item.proofId));
  for (const observation of proofs) {
    if (!known.has(observation.proofId)) throw new Error(`Unknown Security proof '${observation.proofId}'.`);
    if (byId.has(observation.proofId)) throw new Error(`Duplicate Security proof '${observation.proofId}'.`);
    if (!Number.isFinite(Date.parse(observation.recordedAt))) throw new Error("Security proof timestamp is invalid.");
    byId.set(observation.proofId, observation);
  }

  const caseObservations: SecurityCaseObservation[] = [];
  for (const caseDefinition of SECURITY_ACCEPTANCE_CORPUS.cases) {
    const bindings = bindingsFor(caseDefinition);
    const observed = bindings.map((binding) => byId.get(binding.proofId));
    const failed = observed.some((item) => item?.status === "Failed");
    if (!failed && observed.some((item) => item === undefined)) continue;
    const passed = observed.every((item) => item?.status === "Passed");
    caseObservations.push({
      caseId: caseDefinition.caseId,
      caseRevision: caseDefinition.caseRevision,
      gate: caseDefinition.gate,
      status: passed ? "Passed" : "Failed",
      outcomeCode: passed ? caseDefinition.expectedOutcomeCodes[0]! : "proof_failed",
      assertions: passed ? [...caseDefinition.requiredAssertions] : [],
      evidence: bindings.filter((binding) => byId.has(binding.proofId)).map((binding) => ({
        kind: "ContractAssertion" as const,
        referenceId: securityEvidenceReference(binding.proofId),
        code: byId.get(binding.proofId)!.status === "Passed" ? "proof_passed" : "proof_failed",
      })),
      recordedAt: observed.find((item) => item !== undefined)!.recordedAt,
    });
  }
  return evaluateSecurityAcceptance(caseObservations);
}
