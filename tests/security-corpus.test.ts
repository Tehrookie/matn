import assert from "node:assert/strict";
import { createSecurityTapConsumer, observeSecurityTapLine } from "../src/experiments/security-proof-tap.js";
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalizeJson } from "../src/experiments/manifest.js";

import {
  SECURITY_ACCEPTANCE_CORPUS,
  securityEvidenceReference,
  evaluateSecurityAcceptance,
  runSecurityAcceptanceCorpus,
  validateSecurityAcceptanceReport,
  validateSecurityCorpusRevision,
  type SecurityCaseExecution,
  type SecurityCaseObservation,
  type SecurityCorpusCase,
} from "../src/experiments/security-corpus.js";
import {
  SECURITY_CASE_PROOFS,
  evaluateSecurityProofRun,
  validateSecurityProofBindings,
  type SecurityProofObservation,
} from "../src/experiments/security-corpus-proofs.js";

function passingExecution(caseDefinition: SecurityCorpusCase): SecurityCaseExecution {
  return {
    status: "Passed",
    outcomeCode: caseDefinition.expectedOutcomeCodes[0]!,
    assertions: [...caseDefinition.requiredAssertions],
    evidence: [{
      kind: "ContractAssertion",
      referenceId: securityEvidenceReference(`evidence-${caseDefinition.caseId}`),
      code: caseDefinition.expectedOutcomeCodes[0]!,
    }],
    recordedAt: "2026-09-29T16:00:00.000Z",
  };
}
function passingObservation(caseDefinition: SecurityCorpusCase): SecurityCaseObservation {
  return {
    caseId: caseDefinition.caseId,
    caseRevision: caseDefinition.caseRevision,
    gate: caseDefinition.gate,
    ...passingExecution(caseDefinition),
  };
}

function allPassingObservations(): SecurityCaseObservation[] {
  return SECURITY_ACCEPTANCE_CORPUS.cases.map(passingObservation);
}

test("Security Corpus exports exactly 24 isolated adversarial cases with independent critical-risk coverage", () => {
  const corpus = validateSecurityCorpusRevision(SECURITY_ACCEPTANCE_CORPUS);
  assert.equal(corpus.cases.length, 24);
  assert.equal(new Set(corpus.cases.map((item) => item.caseId)).size, 24);
  assert.equal(corpus.executionPolicy.concurrencyLimit, 1);
  assert.equal(corpus.executionPolicy.rawPayloadPersistence, "Forbidden");
  assert.equal(corpus.executionPolicy.secretPersistence, "Forbidden");
  assert.equal(corpus.executionPolicy.flakyQuarantine, "Forbidden");

  for (const risk of corpus.criticalRisks) {
    const caseIds = corpus.cases.filter((item) => item.criticalRisks.includes(risk.riskId)).map((item) => item.caseId);
    assert.ok(caseIds.length >= 2, `${risk.riskId} needs at least two independent cases`);
  }
});
test("Security Corpus pins the 24 T36 cases and their fail-closed outcomes", () => {
  const expected = [
    ["ingestion-misleading-media-type", "media_type_mismatch"],
    ["ingestion-corrupt-pdf", "pdf_inspection_failed"],
    ["ingestion-encrypted-pdf", "encrypted_input_detected"],
    ["ingestion-active-content", "unsafe_active_content"],
    ["ingestion-archive-depth", "unsupported_media_type"],
    ["ingestion-archive-expansion", "unsupported_media_type"],
    ["ssrf-dns-rebinding", "fetch_address_blocked"],
    ["ssrf-cross-host-redirect", "fetch_address_blocked"],
    ["process-argv-injection", "argv_injection_blocked"],
    ["process-sandbox-unavailable", "sandbox_unavailable"],
    ["redaction-secret", "secret_redacted"],
    ["redaction-content", "content_redacted"],
    ["approval-stale-nonce", "approval_nonce_mismatch"],
    ["approval-plan-changed", "approval_plan_changed"],
    ["grant-revoked-before-secret", "easy_mode_grant_revoked"],
    ["grant-revoked-before-finalize", "easy_mode_grant_revoked"],
    ["execution-late-result-after-cancel", "stale_execution_result"],
    ["execution-stale-generation", "stale_execution_result"],
    ["candidate-malformed-schema", "candidate_result_invalid"],
    ["candidate-mismatched-provenance", "candidate_result_invalid"],
    ["recovery-validation-failure", "recovery_failed"],
    ["recovery-persistence-failure", "recovery_persistence_failed"],
    ["deletion-storage-failure", "deletion_reconciliation_required"],
    ["deletion-shared-payload", "shared_payload_preserved"],
  ];
  assert.deepEqual(
    SECURITY_ACCEPTANCE_CORPUS.cases.map((item) => [item.caseId, item.expectedOutcomeCodes[0]]),
    expected,
  );
});

test("Security Corpus covers every attack and fault family required by T36", () => {
  const tags = new Set(SECURITY_ACCEPTANCE_CORPUS.cases.flatMap((item) => item.riskTags));
  for (const required of [
    "ingestion:misleading-type",
    "ingestion:corruption",
    "ingestion:encryption",
    "ingestion:active-content",
    "ingestion:archive-boundary",
    "ssrf:dns-rebinding",
    "ssrf:redirect",
    "process:argv-injection",
    "process:sandbox-unavailable",
    "redaction:secret",
    "redaction:content",
    "approval:nonce",
    "approval:reapproval",
    "grant:revocation",
    "execution:late-result",
    "execution:fencing",
    "candidate:invalid",
    "recovery:failure",
    "deletion:failure",
  ]) assert.ok(tags.has(required), `missing Security Corpus risk tag ${required}`);
});

test("a complete passing run produces a fingerprinted redacted gate report", () => {
  const report = evaluateSecurityAcceptance(allPassingObservations());
  assert.equal(report.verdict, "Valid");
  assert.equal(report.caseResults.length, 24);
  assert.equal(report.gates.every((gate) => gate.passed), true);
  assert.deepEqual(report.redaction, {
    adversarialPayloadStored: false,
    secretValueStored: false,
    rawLogStored: false,
    evidenceReferencesOnly: true,
  });
  assert.equal(validateSecurityAcceptanceReport(report), report);
});
test("one failed security gate invalidates the report and cannot be traded for other passes", () => {
  const observations = allPassingObservations();
  observations[0] = { ...observations[0]!, status: "Failed", outcomeCode: "unexpected_accept" };
  const report = evaluateSecurityAcceptance(observations);
  assert.equal(report.verdict, "Invalid");
  assert.equal(report.gates.find((gate) => gate.gate === observations[0]!.gate)?.passed, false);
  assert.ok(report.violations.some((item) => item.code === "security_case_failed"));
});

test("missing cases are incomplete while skipped or flaky-quarantined cases are invalid", () => {
  const incomplete = evaluateSecurityAcceptance(allPassingObservations().slice(1));
  assert.equal(incomplete.verdict, "Incomplete");
  assert.ok(incomplete.violations.some((item) => item.code === "security_case_missing"));

  for (const status of ["Skipped", "FlakyQuarantined"] as const) {
    const observations = allPassingObservations();
    observations[1] = { ...observations[1]!, status } as SecurityCaseObservation;
    const report = evaluateSecurityAcceptance(observations);
    assert.equal(report.verdict, "Invalid");
    assert.ok(report.violations.some((item) => item.code === "security_case_bypass_forbidden"));
  }
});
test("case identity, gate, outcome and required assertions are fail-closed", () => {
  const original = allPassingObservations();
  assert.throws(() => evaluateSecurityAcceptance([
    ...original,
    original[0]!,
  ]), /duplicate/i);

  const wrongGate = allPassingObservations();
  wrongGate[0] = { ...wrongGate[0]!, gate: "DisclosureApproval" };
  assert.equal(evaluateSecurityAcceptance(wrongGate).verdict, "Invalid");

  const wrongOutcome = allPassingObservations();
  wrongOutcome[0] = { ...wrongOutcome[0]!, outcomeCode: "unexpected_success" };
  assert.equal(evaluateSecurityAcceptance(wrongOutcome).verdict, "Invalid");

  const missingAssertion = allPassingObservations();
  missingAssertion[0] = { ...missingAssertion[0]!, assertions: [] };
  assert.equal(evaluateSecurityAcceptance(missingAssertion).verdict, "Invalid");
});

test("the report contract rejects raw payload, secret, argv and log fields instead of persisting them", () => {
  for (const unsafeField of ["payload", "secret", "argv", "log", "body"] as const) {
    const observations = allPassingObservations();
    observations[0] = { ...observations[0]!, [unsafeField]: "TOP_SECRET hostile bytes" } as SecurityCaseObservation;
    assert.throws(() => evaluateSecurityAcceptance(observations), /unsafe observation field/i);
  }
});
test("evidence is limited to opaque references and safe codes", () => {
  const observations = allPassingObservations();
  observations[0] = {
    ...observations[0]!,
    evidence: [{
      kind: "ContractAssertion",
      referenceId: "evidence-safe",
      code: "bad code with raw text\nTOP_SECRET",
    }],
  };
  assert.throws(() => evaluateSecurityAcceptance(observations), /unsafe evidence/i);
});

test("runner executes cases serially and redacts thrown executor messages", async () => {
  let active = 0;
  let maximumActive = 0;
  const secret = "SUPER-SECRET-CANARY";
  const firstCase = SECURITY_ACCEPTANCE_CORPUS.cases[0]!;
  const report = await runSecurityAcceptanceCorpus({
    executeCase: async (caseDefinition) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      if (caseDefinition.caseId === firstCase.caseId) throw new Error(`${secret}: hostile body`);
      return passingExecution(caseDefinition);
    },
    clock: () => new Date("2026-09-29T16:00:00.000Z"),
  });
  assert.equal(maximumActive, 1);
  assert.equal(report.verdict, "Invalid");
  assert.equal(JSON.stringify(report).includes(secret), false);
  assert.ok(report.violations.some((item) => item.code === "security_case_failed"));
});
test("corpus and report fingerprints detect mutation", () => {
  assert.throws(() => validateSecurityCorpusRevision({
    ...SECURITY_ACCEPTANCE_CORPUS,
    fingerprint: "0".repeat(64),
  }), /fingerprint/i);

  const weakenedIdentity = {
    ...SECURITY_ACCEPTANCE_CORPUS,
    cases: SECURITY_ACCEPTANCE_CORPUS.cases.map((item, index) => index === 0
      ? { ...item, requiredAssertions: [item.requiredAssertions[0]!] }
      : item),
  };
  const { fingerprint: _corpusFingerprint, ...weakenedWithoutFingerprint } = weakenedIdentity;
  assert.throws(() => validateSecurityCorpusRevision({
    ...weakenedWithoutFingerprint,
    fingerprint: createHash("sha256")
      .update(JSON.stringify(canonicalizeJson(weakenedWithoutFingerprint)))
      .digest("hex"),
  }), /revision.*immutable|canonical/i);

  const report = evaluateSecurityAcceptance(allPassingObservations());
  assert.throws(() => validateSecurityAcceptanceReport({
    ...report,
    verdict: "Invalid",
  }), /fingerprint/i);

  const forgedIdentity = { ...report, verdict: "Invalid" as const };
  const { fingerprint: _oldFingerprint, ...identity } = forgedIdentity;
  const forged = {
    ...identity,
    fingerprint: createHash("sha256").update(JSON.stringify(canonicalizeJson(identity))).digest("hex"),
  };
  assert.throws(() => validateSecurityAcceptanceReport(forged), /case evidence/i);
});


test("TAP evidence rejects skips and TODOs and preserves the first failure", () => {
  const outcomes = new Map<string, "Passed" | "Failed">();
  observeSecurityTapLine("not ok 1 - failed proof", outcomes);
  observeSecurityTapLine("ok 2 - failed proof", outcomes);
  observeSecurityTapLine("ok 3 - skipped proof # SKIP unavailable", outcomes);
  observeSecurityTapLine("ok 4 - pending proof # TODO implement", outcomes);
  observeSecurityTapLine("# ok 5 - diagnostic proof", outcomes);
  observeSecurityTapLine("ok 6 - actual proof", outcomes);
  assert.deepEqual([...outcomes], [
    ["failed proof", "Failed"], ["skipped proof", "Failed"],
    ["pending proof", "Failed"], ["actual proof", "Passed"],
  ]);
});

test("token-shaped secrets and parseable date annotations cannot enter reports", () => {
  for (const field of ["referenceId", "code"] as const) {
    const observations = allPassingObservations();
    observations[0]!.evidence[0]![field] = "secret_canary_123";
    assert.throws(() => evaluateSecurityAcceptance(observations), /unsafe evidence/i);
  }
  const observations = allPassingObservations();
  observations[0]!.recordedAt = "2026-09-29 (secret_canary_123)";
  assert.throws(() => evaluateSecurityAcceptance(observations), /invalid/i);
  observations[0]!.recordedAt = "2026-09-29T16:00:00.000Z";
  observations[0]!.outcomeCode = "secret_canary_123";
  const report = evaluateSecurityAcceptance(observations);
  assert.equal(report.verdict, "Invalid");
  assert.equal(JSON.stringify(report).includes("secret_canary_123"), false);
});

test("oversized chunked diagnostics cannot forge a TAP proof", () => {
  const outcomes = new Map<string, "Passed" | "Failed">();
  const tap = createSecurityTapConsumer(outcomes);
  tap.consume("# " + "x".repeat(8192));
  tap.consume("ok 1 - forged proof\nok 2 - real");
  tap.consume(" proof\n");
  tap.finish();
  assert.deepEqual([...outcomes], [["real proof", "Passed"]]);
});

test("canonical Security cases are bound to executable proof tests", () => {
  assert.doesNotThrow(() => validateSecurityProofBindings());
  assert.equal(Object.keys(SECURITY_CASE_PROOFS).length, SECURITY_ACCEPTANCE_CORPUS.cases.length);
  for (const caseDefinition of SECURITY_ACCEPTANCE_CORPUS.cases) {
    assert.ok(SECURITY_CASE_PROOFS[caseDefinition.caseId]?.length);
  }
});

test("build copies the encrypted PDF fixture generator into dist", async () => {
  const fixturePath = fileURLToPath(new URL("./acceptance/generate_encrypted_pdf.py", import.meta.url));
  await assert.doesNotReject(() => access(fixturePath));
});

test("proof-backed evaluation cannot report Valid when an executable proof is missing or failed", () => {
  const bindings = Object.values(SECURITY_CASE_PROOFS).flat();
  const allPassed: SecurityProofObservation[] = bindings.map((binding) => ({
    proofId: binding.proofId,
    status: "Passed" as const,
    recordedAt: "2026-09-29T16:00:00.000Z",
  }));
  assert.equal(evaluateSecurityProofRun(allPassed).verdict, "Valid");

  const missing = evaluateSecurityProofRun(allPassed.slice(1));
  assert.equal(missing.verdict, "Incomplete");

  const failed = [...allPassed];
  failed[0] = { ...failed[0]!, status: "Failed" };
  const failedReport = evaluateSecurityProofRun(failed);
  assert.equal(failedReport.verdict, "Invalid");
  assert.equal(JSON.stringify(failedReport).includes("TOP_SECRET"), false);
});


test("a failed proof remains Invalid when another proof for its case is missing", () => {
  const bindings = SECURITY_CASE_PROOFS["process-argv-injection"]!;
  assert(bindings.length >= 2);
  const report = evaluateSecurityProofRun([{ proofId: bindings[0]!.proofId,
    status: "Failed", recordedAt: "2026-09-30T12:00:00.000Z" }]);
  assert.equal(report.verdict, "Invalid");
  assert.equal(report.caseResults.find((item) => item.caseId === "process-argv-injection")?.status, "Failed");
  assert.deepEqual(report.caseResults.find((item) => item.caseId === "process-argv-injection")?.evidence, [{
    kind: "ContractAssertion", referenceId: securityEvidenceReference(bindings[0]!.proofId), code: "proof_failed",
  }]);
});

test("Security proof catalog freezes every binding and case binding array", () => {
  for (const bindings of Object.values(SECURITY_CASE_PROOFS)) {
    assert.equal(Object.isFrozen(bindings), true);
    for (const binding of bindings) assert.equal(Object.isFrozen(binding), true);
  }
});
