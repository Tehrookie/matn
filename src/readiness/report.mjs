import { qualityScopeMetrics, evaluateQualityScope, combine, measurementDistributions } from "./quality.mjs";
import { evaluateLiveEvidence } from "./live.mjs";
import { evaluateCurrentUse, evaluateScopeDecision, inspectMeasurementReports } from "./current-use.mjs";
/** Public acceptance reporting seam. Outcomes come only from the real test runner. */
export const readinessGates = [
  ["platform", "local HTTP journey reaches the migrated PostgreSQL-backed platform"],
  ["digital-pdf", "digital PDF extraction publishes legal Document IR and a rebuildable Markdown projection"],
  ["scanned-pdf", "Arabic scanned PDF OCR publishes a validated searchable PDF and OCR Document IR"],
  ["media-asr", "Owner executes a chained workflow pipeline from MediaNormalize to Transcribe"],
  ["workflow", "Owner executes a durable linear typed workflow pipeline from PDF to Markdown"],
  ["workflow-recovery", "Workflow resumes after process loss with its adopted partial result intact"],
  ["local-experiment", "Owner executes a reproducible local experiment comparing OCR variants with balanced scheduling, outcome separation, and result selection"],
  ["external-disclosure-selection", "Owner compares a local and an external Variant through a Workflow, approves the Disclosure, and passes a pinned Result Selection to the gate"],
  ["retrieval", "Collection vector retrieval journey with Arabic text, E5 embeddings, Qdrant index, CAS rebuild, and space mismatch rejection"],
  ["retrieval-boundaries", "Arabic Latin boundaries survive actual ingestion, chunking and hybrid candidate retrieval"],
  ["cloud-asr", "Cloud transcription preserves six explicit choices, approval, actual costs and remote cleanup across real boundaries"],
  ["security", "unsafe OCR output fails the real Worker pipeline without publishing an Artifact"],
  ["lease-fencing", "cancellation and expired leases recover through PostgreSQL without adopting stale results"],
  ["backup", "Owner executes verified consistent backup with pinned payloads, manifest integrity, and secret security"],
  ["restore", "Restore and Reconciliation: verified backup restore into clean isolated environment with reconciler, projections, quarantine and security boundaries"],
  ["telegram", "Owner operates workflow from Telegram adapter, tracks progress, and downloads result"],
  ["telegram-disclosure", "Telegram signed disclosure decisions use real Redis and Platform, survive interrupted dispatch, and appear in Web"],
  ["hermes", "Hermes MCP executable exposes the scoped channel and verifies downloads against the real Platform"],
];

export function buildReadinessReport({ runId, startedAt, completedAt, environment, revisions, stages, events, reviewBundle }) {
  const journeys = events.filter(event => event.type === "journey");
  const evidence = events.filter(event => event.type === "evidence");
  const gates = readinessGates.map(([id, journey]) => {
    const outcomes = journeys.filter(item => item.name === journey);
    const status = outcomes.some(item => item.status === "Failed") ? "Failed"
      : outcomes.length === 1 && outcomes[0].status === "Passed" ? "Passed" : "Missing";
    return { id, critical: true, status, journey, evidenceRefs: outcomes.map(item => item.name) };
  });
  const context = { runId, revisions, environment };
  const acceptedEvidence = evidence.filter(item => item.journey === "security-proof-catalog"
    || journeys.filter(journey => journey.name === item.journey).length === 1
      && journeys.find(journey => journey.name === item.journey)?.status === "Passed");
  if (reviewBundle?.measurementReports) {
    const inspection = inspectMeasurementReports(reviewBundle.measurementReports, context);
    acceptedEvidence.push(...inspection.evidence);
    gates.push({ id: "measurement-runs", critical: true, status: inspection.status, reasons: inspection.reasons,
      journey: "Fresh compatible measurement reports", evidenceRefs: inspection.evidence.map(item => item.sourceRunId) });
  }
  // A producer's Passed string is not a quality approval. Derive each required scope.
  for (const scope of Object.keys(qualityScopeMetrics)) {
    const items = acceptedEvidence.filter(item => item.details?.qualityScopes?.[scope]);
    let assessment = items.length === 1
      ? evaluateQualityScope(scope, items[0].details.qualityScopes[scope], reviewBundle, context)
      : { status: "Missing", reasons: [items.length ? "duplicate_measurement" : "measurement_absent"] };
    const numericAssessment = assessment;
    if (items.length <= 1 && reviewBundle?.currentUse && scope.match(/:(bge-fp32-native|minilm-l6-v6)$/)) {
      assessment = evaluateCurrentUse(scope, items[0]?.details.qualityScopes[scope], reviewBundle.currentUse, context);
    }
    const disposition = evaluateScopeDecision(scope, reviewBundle?.scopeDecisions, context, items[0]?.details.qualityScopes[scope]);
    if (disposition) {
      const unsafe = numericAssessment.reasons?.includes("trial_or_report_failed")
        || numericAssessment.axes?.some(axis => axis.metric === "PdfSafety" && axis.status === "Failed");
      const measurement = items[0]?.details.qualityScopes[scope];
      const safetyRows = measurement?.rows;
      // Current-use quality acceptance cannot waive a new explicit safety failure,
      // even when no numeric policy exists to produce numericAssessment.axes.
      if (scope === "document-quality:ocr" && disposition.status === "AcceptedForCurrentUse" && measurement
        && Array.isArray(safetyRows) && safetyRows.some(row => row.metrics?.PdfSafety > 0)) {
        assessment = { status: "Failed", reasons: ["unsafe_pdf_evidence"], numericAssessment };
      } else if (!unsafe && scope === "document-quality:ocr" && disposition.status === "AcceptedForCurrentUse" && measurement
        && (!Array.isArray(safetyRows) || !safetyRows.length
          || safetyRows.some(row => !row.declaredMetrics?.includes("PdfSafety") || row.metrics?.PdfSafety !== 0))) {
        assessment = { status: "Missing", reasons: ["ocr_safety_measurement_incomplete"], numericAssessment };
      } else if (!unsafe && items.length <= 1) {
        assessment = { ...assessment, ...disposition, numericAssessment };
      }
    }
    gates.push({ id: scope, critical: true, ...assessment, journey: "Versioned measurement and Owner policy",
      evidenceRefs: items.map(item => item.id),
      sourceRunId: items[0]?.sourceRunId ?? runId,
      distributions: items.length === 1 ? measurementDistributions(items[0].details.qualityScopes[scope]) : {} });
  }
  for (const id of ["document-quality", "retrieval-quality", "retrieval-no-answer"]) {
    const children = gates.filter(gate => gate.id.startsWith(id + ":") && gate.required !== false);
    const observedFailure = acceptedEvidence.some(item => item.gateId === id && (item.status === "Failed"
      || item.details?.trials?.some(trial => ["Failed", "TimedOut"].includes(trial.execution))));
    gates.push({ id, critical: true, status: observedFailure ? "Failed" : combineReadiness(children.map(gate => gate.status)),
      journey: "Independent scope gates", evidenceRefs: children.flatMap(gate => gate.evidenceRefs) });
  }
  for (const id of ["live-external", "live-channels"]) {
    const assessment = evaluateLiveEvidence(id, reviewBundle?.live?.[id], context, reviewBundle?.costDecision);
    gates.push({ id, critical: true, ...assessment, journey: "Authorized live connection evidence", evidenceRefs: assessment.evidenceRef ? [assessment.evidenceRef] : [] });
  }
  const securityItems = acceptedEvidence.filter(item => item.gateId === "security-corpus");
  gates.push({ id: "security-corpus", critical: true, status: combine(securityItems.map(item => item.status)),
    journey: "security-proof-catalog", evidenceRefs: securityItems.map(item => item.id) });
  const completions = events.filter(event => event.type === "completion");
  gates.push({ id: "complete-test-stream", critical: true,
    status: completions.some(event => event.success === false) ? "Failed"
      : completions.length === 1 && completions[0].success === true ? "Passed" : "Missing",
    journey: "Canonical test runner completion", evidenceRefs: [] });
  const failed = events.some(event => event.type === "completion" && event.success === false) || stages.some(stage => stage.status !== "Passed")
    || journeys.some(journey => journey.status === "Failed") || gates.some(gate => gate.required !== false && gate.status === "Failed");
  const verdict = failed ? "NotReady" : gates.some(gate => gate.required !== false && gate.status === "Missing") ? "InsufficientCoverage" : "Ready";
  return {
    schemaVersion: "platform-readiness-report-v1", runId, startedAt, completedAt,
    verdict, verdictLabel: { Ready: "جاهز", NotReady: "غير جاهز", InsufficientCoverage: "تغطية غير كافية" }[verdict],
    environment, revisions, stages, gates, journeys, evidence,
    scopeDecisions: reviewBundle?.scopeDecisions ?? null,
    coverage: { required: gates.filter(gate => gate.required !== false).length,
      passed: gates.filter(gate => gate.required !== false && gate.status === "Passed").length,
      acceptedForCurrentUse: gates.filter(gate => gate.required !== false && gate.status === "AcceptedForCurrentUse").map(gate => gate.id),
      diagnostic: gates.filter(gate => gate.required === false).map(gate => gate.id),
      failed: gates.filter(gate => gate.required !== false && gate.status === "Failed").map(gate => gate.id),
      missing: gates.filter(gate => gate.required !== false && gate.status === "Missing").map(gate => gate.id) },
    limitations: [
      "Acceptance Azure uses an unreachable endpoint and no credentials; disclosure/selection success is not live Azure quality evidence.",
      "Telegram uses a controlled transport; Hermes uses the actual MCP executable. Live channel connectivity requires separate evidence.",
      "Core quality and resource approval is required. Owner Challenge is optional extended coverage and is never required for Core calibration.",
      "Retrieval resources measure API and model processes separately; largest individual RSS is not a sum of process peaks. Answer generation is not applicable under #26.",
    ],
  };
}

export function renderReadinessMarkdown(report) {
  return ["# تقرير جاهزية المنصة", "", `Run: ${report.runId}`, `Verdict: **${report.verdictLabel} (${report.verdict})**`, "",
    "| Gate | Required | Status | Evidence |", "| --- | --- | --- | --- |",
    ...report.gates.map(gate => `| ${gate.id} | ${gate.required === false ? "diagnostic" : "yes"} | ${gate.status} | ${gate.evidenceRefs.join(", ")} |`),
    "", "## Scope decisions", "", "```json", JSON.stringify(report.scopeDecisions, null, 2), "```",
    "", "## Environment and revisions", "", "```json", JSON.stringify({ environment: report.environment, revisions: report.revisions }, null, 2), "```",
    "", "## Stages", "", ...report.stages.map(stage => `- ${stage.name}: ${stage.status} (exit ${stage.exitCode})`),
    "", "## Quality, resources, coverage and disclosure evidence", "", "```json", JSON.stringify(report.evidence, null, 2), "```",
    "", "## Limits", "", ...report.limitations.map(limit => `- ${limit}`), "", `الحكم النهائي: **${report.verdictLabel}**`, ""].join("\n");
}

function combineReadiness(states) {
  if (states.includes("Failed")) return "Failed";
  if (!states.length || states.includes("Missing")) return "Missing";
  return states.includes("AcceptedForCurrentUse") ? "AcceptedForCurrentUse" : "Passed";
}
