/** Emits safe test identities and deliberately projected domain evidence. */
export default async function* readinessReporter(source) {
  const outcomes = [];
  let summary;
  for await (const event of source) {
    if (event.type === "test:pass" || event.type === "test:fail") {
      const { name, details, file } = event.data;
      const outcome = { type: "journey", name, file,
        status: event.data.skip || event.data.todo ? "Missing" : event.type === "test:pass" ? "Passed" : "Failed",
        durationMilliseconds: details?.duration_ms ?? null };
      outcomes.push(outcome);
      yield JSON.stringify(outcome) + "\n";
    }
    if (event.type === "test:diagnostic" && event.data.message.startsWith("readiness-evidence:")) {
      const value = JSON.parse(event.data.message.slice("readiness-evidence:".length));
      yield JSON.stringify({ type: "evidence", id: value.id, gateId: value.gateId,
        status: value.status, journey: value.journey, details: value.details }) + "\n";
    }
    if (event.type === "test:summary" && !event.data.file) summary = event.data;
  }
  const { SECURITY_CASE_PROOFS, evaluateSecurityProofRun } = await import("../src/experiments/security-corpus-proofs.js");
  const recordedAt = new Date().toISOString();
  const observations = Object.values(SECURITY_CASE_PROOFS).flat().flatMap(binding => {
    const fileSuffix = binding.testFile.replace(/^tests\//, "/tests/").replace(/\.ts$/, ".js");
    // suiteTests registers through suite.ts, which Node reports as the source file.
    // Keep this alias restricted to the one known registration seam.
    const matches = outcomes.filter(outcome => outcome.name === binding.testName
      && (outcome.file?.endsWith(fileSuffix)
        || binding.lane === "DockerAcceptance"
          && binding.testFile === "tests/acceptance/local-platform.acceptance.ts"
          && outcome.file?.endsWith("/tests/acceptance/suite.js")));
    return matches.length === 0 || matches.every(match => match.status === "Missing") ? [] : [{
      proofId: binding.proofId,
      status: matches.length === 1 && matches[0].status === "Passed" ? "Passed" : "Failed",
      recordedAt,
    }];
  });
  const security = evaluateSecurityProofRun(observations);
  yield JSON.stringify({ type: "evidence", id: security.fingerprint, gateId: "security-corpus",
    journey: "security-proof-catalog", status: security.verdict === "Valid" ? "Passed" : security.verdict === "Invalid" ? "Failed" : "Missing",
    details: security }) + "\n";
  if (summary) yield JSON.stringify({ type: "completion", success: summary.success }) + "\n";
}
