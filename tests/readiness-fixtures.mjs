import { qualityScopeMetrics, fingerprint, higherIsBetter } from "../src/readiness/quality.mjs";
export const context = { runId: "readiness-contract-test", revisions: {}, environment: {} };
export function fixtures() {
  const scopes = {}, policies = [];
  for (const [scope, metrics] of Object.entries(qualityScopeMetrics)) {
    const measurement = { revision: "quality-measurement-v1", validity: "Valid", baselineEligible: true,
      pins: { corpus: "corpus", inputSet: "input-v1", catalog: "catalog", provider: "default", adapter: "adapter-v1",
        profile: "profile-v1", evaluation: "eval-v1", resourceProtocol: "resources-v1", environment: "environment" },
      repetitions: 2, cases: [{ id: "core", holdout: false }, { id: "holdout", holdout: true }],
      rows: ["core", "holdout"].flatMap(caseId => [1, 2].map(repetition => ({
        caseId, repetition, execution: "Succeeded", eligibility: "Eligible", evidenceRef: `${caseId}-${repetition}`,
        declaredMetrics: metrics, metrics: Object.fromEntries(metrics.map(metric => [metric, higherIsBetter.has(metric) ? 1 : 0])),
      }))) };
    const baseline = structuredClone(measurement);
    baseline.review = { authority: "Owner", status: "Published", recordId: "review-1", measurementFingerprint: fingerprint(baseline) };
    const policy = { revision: "readiness-quality-policy-v1", version: "test-v1", scope, pins: measurement.pins,
      baselineFingerprint: fingerprint(baseline), thresholdCaseIds: ["core"], rationale: "Test evidence only",
      criteria: Object.fromEntries(metrics.map(metric => [metric, { absolute: higherIsBetter.has(metric) ? 1 : 0, regression: 0 }])) };
    scopes[scope] = measurement;
    policies.push({ policy, baseline, approval: { authority: "Owner", recordId: "approval-1", rationale: "Test approval",
      approvedAt: "2026-10-04T00:00:00Z", policyFingerprint: fingerprint(policy) } });
  }
  for (const [name, measurement] of Object.entries(scopes)) {
    if (!name.endsWith(":bge-fp32-native") && !name.endsWith(":minilm-l6-v6")) continue;
    const referenceScope = `${name.split(":")[0]}:no-rerank`;
    measurement.selectedBaselineReference = { scope: referenceScope, measurement: structuredClone(scopes[referenceScope]) };
    const entry = policies.find(item => item.policy.scope === name);
    entry.baseline.selectedBaselineReference = structuredClone(measurement.selectedBaselineReference);
    entry.baseline.review.measurementFingerprint = fingerprint({ ...entry.baseline, review: undefined });
    entry.policy.baselineFingerprint = fingerprint(entry.baseline);
    entry.approval.policyFingerprint = fingerprint(entry.policy);
  }
  const live = {
    schemaVersion: "readiness-live-evidence-v1", binding: structuredClone(context), collectorRevision: "test-v1", collectedAt: "2026-10-04T00:00:00Z", id: "live-test",
    disclosure: { authority: "Owner", status: "Approved", id: "disclosure", planFingerprint: "plan", operationRunId: "operation", providerRevision: "azure-v1" },
    operation: { id: "operation", status: "Succeeded", resultSource: "Execution", external: true,
      executionFingerprint: "execution", providerRevision: "azure-v1", adapterRevision: "adapter-v1", artifactIds: ["artifact"] },
    artifact: { id: "artifact", disposition: "Available", sha256: "a".repeat(64), downloadSha256: "a".repeat(64) },
    selection: { authority: "Owner", id: "selection", operationRunId: "operation", artifactId: "artifact" },
    workflow: { status: "Succeeded", id: "workflow", selectionId: "selection", consumedArtifactIds: ["artifact"] },
    measurement: { qualityReview: { authority: "Owner", recordId: "review", artifactSha256: "a".repeat(64), accepted: true },
      wallMilliseconds: 1, costUsd: 0.01, costModelRevision: "cost-v1", disclosureCount: 1,
      resourceScope: "ClientAdapterOnly; Azure internal CPU/RSS unavailable" },
    channels: ["Web", "Telegram", "Hermes"].map(channel => ({ channel, transport: "Live", clientIdentityId: "client", authorizationGrantId: "grant",
      environmentFingerprint: "env", authorizedEnvironmentFingerprint: "env", requestId: "request", resultArtifactId: "artifact",
      deliveredArtifactSha256: "a".repeat(64), artifactSha256: "a".repeat(64), deliveryReceiptId: "delivery", ownerAuthorizationRef: "owner",
      clientHandshakeId: "handshake", inboundUpdateId: "inbound", outboundMessageId: "outbound" })) };
  return { scopes, bundle: { binding: structuredClone(context), policies, live: { "live-external": live, "live-channels": live } } };
}
