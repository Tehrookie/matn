import { fingerprint, combine } from "./quality.mjs";

/** Safe projections from the live collector; controlled transports never qualify. */
export function evaluateLiveEvidence(kind, evidence, context, costDecision) {
  if (!evidence || evidence.schemaVersion !== "readiness-live-evidence-v1"
    || fingerprint(evidence.binding) !== fingerprint(context) || !evidence.collectorRevision
    || !Number.isFinite(Date.parse(evidence.collectedAt))) return { status: "Missing", reasons: ["live_evidence_absent_or_incompatible"] };
  if (kind === "live-external") {
    const { disclosure, operation, artifact, selection, workflow, measurement } = evidence;
    const estimatedCostAccepted = costDecision?.authority === "Owner"
      && costDecision.mode === "OfficialEstimateUntilDirectBilling"
      && costDecision.recordId && costDecision.sourceRef
      && costDecision.operationRunId === operation?.id
      && costDecision.artifactSha256 === artifact?.sha256
      && fingerprint(costDecision.binding) === fingerprint(context)
      && Number.isFinite(costDecision.estimatedCostUsd) && costDecision.estimatedCostUsd >= 0
      && costDecision.priceKind === "PublishedRetailEstimate"
      && costDecision.actualCostUsd === null
      && costDecision.sourceSha256?.match(/^[a-f0-9]{64}$/)
      && costDecision.estimateSha256?.match(/^[a-f0-9]{64}$/);
    if (operation?.status === "Failed" || workflow?.status === "Failed") return { status: "Failed", reasons: ["live_execution_failed"] };
    if (measurement?.qualityReview?.authority === "Owner" && measurement.qualityReview.recordId
      && measurement.qualityReview.artifactSha256 === artifact?.sha256 && measurement.qualityReview.accepted === false) {
      return { status: "Failed", reasons: ["live_quality_rejected"], evidenceRef: evidence.id };
    }
    const checks = {
      disclosure: disclosure?.authority === "Owner" && disclosure.status === "Approved" && disclosure.id && disclosure.planFingerprint
        && disclosure.operationRunId === operation?.id && disclosure.providerRevision === operation?.providerRevision,
      result: operation?.status === "Succeeded" && operation.resultSource === "Execution" && operation.external === true
        && operation.executionFingerprint && operation.providerRevision && operation.adapterRevision,
      artifact: artifact?.disposition === "Available" && artifact.sha256 === artifact.downloadSha256
        && /^[a-f0-9]{64}$/.test(artifact.sha256 ?? "") && operation?.artifactIds?.includes(artifact.id),
      selection: selection?.authority === "Owner" && selection.id && selection.operationRunId === operation?.id
        && selection.artifactId === artifact?.id,
      workflow: workflow?.status === "Succeeded" && workflow.id && workflow.selectionId === selection?.id
        && workflow.consumedArtifactIds?.includes(artifact?.id),
      measurement: measurement?.qualityReview?.authority === "Owner" && measurement.qualityReview.recordId
        && measurement.qualityReview.artifactSha256 === artifact?.sha256
        && measurement.qualityReview.accepted === true
        && Number.isFinite(measurement.wallMilliseconds) && measurement.wallMilliseconds > 0
        && (Number.isFinite(measurement.costUsd) && measurement.costUsd >= 0 && measurement.costModelRevision
          || estimatedCostAccepted)
        && Number.isInteger(measurement.disclosureCount) && measurement.disclosureCount > 0
        && measurement.resourceScope === "ClientAdapterOnly; Azure internal CPU/RSS unavailable",
    };
    return { status: Object.values(checks).every(Boolean) ? "Passed" : "Missing",
      reasons: Object.entries(checks).filter(([, value]) => !value).map(([key]) => `unverified:${key}`), evidenceRef: evidence.id,
      ...(estimatedCostAccepted ? { cost: { basis: "OwnerAcceptedOfficialEstimate",
        estimatedCostUsd: costDecision.estimatedCostUsd, actualCostUsd: null, approvalRef: costDecision.recordId } } : {}) };
  }
  const channels = ["Web", "Telegram", "Hermes"].map(channel => {
    const items = evidence.channels?.filter(item => item.channel === channel) ?? [];
    const item = items[0];
    if (items.some(item => item.outcome === "Failed")) return { channel, status: "Failed" };
    const passed = items.length === 1 && item.transport === "Live" && item.clientIdentityId && item.authorizationGrantId
      && item.environmentFingerprint && item.environmentFingerprint === item.authorizedEnvironmentFingerprint
      && item.requestId && item.resultArtifactId && item.deliveredArtifactSha256 === item.artifactSha256
      && /^[a-f0-9]{64}$/.test(item.artifactSha256 ?? "") && item.deliveryReceiptId
      && item.ownerAuthorizationRef && (channel !== "Hermes" || item.clientHandshakeId)
      && (channel !== "Telegram" || item.inboundUpdateId && item.outboundMessageId);
    return { channel, status: passed ? "Passed" : "Missing" };
  });
  return { status: combine(channels.map(item => item.status)), channels, evidenceRef: evidence.id };
}
