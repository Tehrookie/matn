import { createHash } from "node:crypto";

const resources = ["durationMilliseconds", "cpuMilliseconds", "peakMemoryBytes", "temporaryStorageBytes"];
export const SELECTED_RETRIEVAL_VARIANTS = ["bge-fp32-native", "minilm-l6-v6"];
export const qualityScopeMetrics = {
  "document-quality:extraction": ["TextAccuracy", "Structure", "ReadingOrder", "Tables", "PdfSafety", ...resources],
  "document-quality:ocr": ["TextAccuracy", "ReadingOrder", "PdfSafety", ...resources],
  ...Object.fromEntries(["no-rerank"].map(id => [`retrieval-quality:${id}`, ["recallAtK", "mrr", "ndcgAtK", ...resources]])),
  ...Object.fromEntries(["no-rerank"].map(id => [`retrieval-no-answer:${id}`, ["falsePositiveRate", ...resources]])),
  ...Object.fromEntries(SELECTED_RETRIEVAL_VARIANTS.map(id => [`retrieval-quality:${id}`,
    ["recallAtK", "mrr", "ndcgAtK", "firstCorrect", "completeSupport", "answerableRejectionRate", ...resources]])),
  ...Object.fromEntries(SELECTED_RETRIEVAL_VARIANTS.map(id => [`retrieval-no-answer:${id}`, ["falsePositiveRate", ...resources]])),
};
const requiredMetrics = scope => qualityScopeMetrics[scope];
export const higherIsBetter = new Set(["recallAtK", "mrr", "ndcgAtK", "firstCorrect", "completeSupport", "timeCoverage"]);
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
export const fingerprint = value => createHash("sha256").update(JSON.stringify(canonical(value)) ?? "null").digest("hex");
const finite = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
export const worst = (metric, values) => higherIsBetter.has(metric) ? Math.min(...values) : Math.max(...values);
export const combine = states => states.includes("Failed") ? "Failed" : states.length && states.every(s => s === "Passed") ? "Passed" : "Missing";

export function inspectMeasurement(scope, measurement, sourceCorrection) {
  const reasons = [];
  const required = requiredMetrics(scope);
  if (!required || !measurement || measurement.revision !== "quality-measurement-v1") return { status: "Missing", reasons: ["measurement_absent"] };
  const { rows, cases, repetitions, pins } = measurement;
  if (!pins || ["corpus", "inputSet", "catalog", "provider", "adapter", "profile", "evaluation", "resourceProtocol", "environment"].some(key => !pins[key])) reasons.push("revision_pins_missing");
  if (!Array.isArray(cases) || !cases.length || !Number.isInteger(repetitions) || repetitions < 2 || !Array.isArray(rows)) {
    return { status: "Missing", reasons: [...reasons, "coverage_missing"] };
  }
  const expected = cases.flatMap(item => Array.from({ length: repetitions }, (_, i) => `${item.id}/${i + 1}`));
  const cells = rows.map(row => `${row.caseId}/${row.repetition}`);
  if (new Set(cases.map(item => item.id)).size !== cases.length || cells.length !== expected.length
    || expected.some(cell => cells.filter(item => item === cell).length !== 1)) reasons.push("coverage_incomplete_or_duplicate");
  if (rows.some(row => row.execution === "Failed" || row.execution === "TimedOut" || row.eligibility === "Ineligible") || measurement.validity === "Invalid") {
    return { status: "Failed", reasons: [...reasons, "trial_or_report_failed"] };
  }
  if (measurement.validity !== "Valid") reasons.push("report_not_valid");
  if (rows.some(row => row.execution !== "Succeeded" || row.eligibility !== "Eligible" || !row.evidenceRef)) reasons.push("eligible_execution_evidence_missing");
  for (const metric of required) {
    const relevant = rows.filter(row => row.declaredMetrics?.includes(metric));
    if (!relevant.length || relevant.some(row => !finite(row.metrics?.[metric]))) reasons.push(`unmeasured:${metric}`);
    // Only extraction structure/tables may be absent from a case's Golden Reference.
    // Text, reading order and PDF safety remain required for every Core/holdout cell.
    const optionalByCase = scope === "document-quality:extraction" && ["Structure", "Tables"].includes(metric);
    if (!optionalByCase && relevant.length !== rows.length) reasons.push(`incomplete:${metric}`);
    if (optionalByCase && cases.some(item => {
      const caseRows = rows.filter(row => row.caseId === item.id);
      const declared = caseRows.filter(row => row.declaredMetrics?.includes(metric));
      return declared.length > 0 && declared.length !== caseRows.length;
    })) reasons.push(`incomplete:${metric}`);
  }
  if (measurement.sourceCorrectionPending) {
    const sourceFingerprint = fingerprint({ corpus: pins?.corpus, cases });
    const decisions = sourceCorrection?.caseDecisions ?? [];
    if (sourceCorrection?.authority !== "Owner" || sourceCorrection.status !== "Approved"
      || !sourceCorrection.recordId || !sourceCorrection.rationale || !Number.isFinite(Date.parse(sourceCorrection.approvedAt))
      || sourceCorrection.sourceFingerprint !== sourceFingerprint
      || !measurement.review?.recordId || sourceCorrection.publishedReportId !== measurement.review.recordId
      || decisions.length !== cases.length || new Set(decisions.map(item => item.recordId)).size !== decisions.length
      || cases.some(item => decisions.filter(decision => decision.caseId === item.id && decision.recordId
        && decision.authority === "Owner" && decision.decision === "SourceCorrectionApproved"
        && decision.sourceApprovalRecordId === sourceCorrection.recordId
        && /^[a-f0-9]{64}$/.test(item.contentSha256 ?? "")
        && decision.contentSha256 === item.contentSha256).length !== 1)) {
      reasons.push("source_correction_pending_owner");
    }
  }
  return { status: reasons.length ? "Missing" : "Passed", reasons };
}

export function inspectBaselineEligibility(scope, baseline) {
  if (SELECTED_RETRIEVAL_VARIANTS.some(id => scope.endsWith(`:${id}`))) {
    const reference = baseline?.selectedBaselineReference;
    const expectedScope = `${scope.split(":")[0]}:no-rerank`;
    const sameCases = value => value?.cases?.map(item => ({ id: item.id, holdout: item.holdout }))
      .sort((a, b) => a.id.localeCompare(b.id));
    if (baseline?.baselineEligible !== true || reference?.scope !== expectedScope
      || inspectMeasurement(expectedScope, reference?.measurement).status !== "Passed"
      || reference.measurement.baselineEligible !== true
      || ["corpus", "inputSet", "resourceProtocol", "environment"].some(key =>
        reference.measurement.pins?.[key] !== baseline.pins?.[key])
      || fingerprint(sameCases(reference.measurement)) !== fingerprint(sameCases(baseline))) {
      return ["complete_compatible_platform_default_retrieval_baseline_missing"];
    }
    return [];
  }
  return baseline?.baselineEligible === true ? [] : ["not_eligible_platform_default_baseline"];
}

/** Policies and approvals are local Owner review artifacts, never status overrides. */
export function evaluateQualityScope(scope, measurement, bundle, context) {
  const sourceCorrection = bundle?.sourceCorrections?.[scope];
  const inspection = inspectMeasurement(scope, measurement, sourceCorrection);
  if (inspection.status === "Failed") return inspection;
  const metricGaps = inspection.reasons.filter(reason => reason.startsWith("unmeasured:") || reason.startsWith("incomplete:"));
  const reasons = inspection.reasons.filter(reason => !metricGaps.includes(reason));
  const entry = bundle?.policies?.find(item => item.policy?.scope === scope);
  if (!entry) return { status: "Missing", reasons: [...reasons, ...metricGaps, "owner_policy_absent"] };
  const { policy, baseline, approval } = entry;
  const digest = fingerprint(policy);
  if (bundle.policies.filter(item => item.policy?.scope === scope).length !== 1) reasons.push("duplicate_policy");
  if (policy.revision !== "readiness-quality-policy-v1" || !policy.version || !policy.rationale
    || approval?.authority !== "Owner" || approval.policyFingerprint !== digest || !approval.recordId
    || !approval.rationale || !Number.isFinite(Date.parse(approval.approvedAt))) reasons.push("owner_approval_missing_or_changed");
  if (fingerprint(bundle.binding) !== fingerprint(context)) reasons.push("report_binding_mismatch");
  if (!measurement || fingerprint(policy.pins) !== fingerprint(measurement.pins)) reasons.push("measurement_revision_mismatch");
  if (!baseline || policy.baselineFingerprint !== fingerprint(baseline)
    || inspectMeasurement(scope, baseline, sourceCorrection).status !== "Passed" || baseline.baselineEligible !== true
    || !baseline.review?.recordId || baseline.review?.authority !== "Owner" || baseline.review?.status !== "Published"
    || baseline.review.measurementFingerprint !== fingerprint({ ...baseline, review: undefined })) reasons.push("baseline_not_reviewed_or_eligible");
  if (baseline && (["corpus", "inputSet", "catalog", "evaluation", "resourceProtocol", "environment"].some(key => baseline.pins?.[key] !== policy.pins?.[key])
    || baseline.repetitions < 2 || baseline.validity !== "Valid")) reasons.push("baseline_incompatible");
  const eligible = baseline?.cases?.filter(item => !item.holdout).map(item => item.id).sort();
  if (!eligible?.length || fingerprint(policy.thresholdCaseIds?.slice().sort()) !== fingerprint(eligible)) reasons.push("holdout_or_calibration_coverage_mismatch");
  if (baseline && measurement) {
    const identity = value => value.cases?.map(item => ({ id: item.id, holdout: item.holdout })).sort((a, b) => a.id.localeCompare(b.id));
    if (fingerprint(identity(baseline)) !== fingerprint(identity(measurement))) reasons.push("baseline_case_scope_mismatch");
    if (measurement.rows?.some(row => {
      const reference = baseline.rows?.find(item => item.caseId === row.caseId);
      return !reference || fingerprint([...row.declaredMetrics ?? []].sort()) !== fingerprint([...reference.declaredMetrics ?? []].sort());
    })) reasons.push("axis_applicability_changed");
  }
  reasons.push(...inspectBaselineEligibility(scope, baseline));
  const required = requiredMetrics(scope);
  if (!required || !policy.criteria || required.some(metric => !finite(policy.criteria[metric]?.absolute)
    || !finite(policy.criteria[metric]?.regression))) reasons.push("incomplete_policy");
  // Incompatible evidence is Missing; compatible independent axes retain known failures alongside metric gaps.
  if (reasons.length) return { status: "Missing", reasons: [...reasons, ...metricGaps], policyFingerprint: digest };
  const axes = required.map(metric => {
    const relevant = measurement.rows.filter(row => row.declaredMetrics.includes(metric));
    const values = relevant.map(row => row.metrics?.[metric]);
    const measured = values.filter(finite);
    if (!measured.length) return { metric, status: "Missing", reason: "required_metric_unmeasured" };
    const baselineValues = baseline.rows.filter(row => eligible.includes(row.caseId) && row.declaredMetrics.includes(metric)).map(row => row.metrics?.[metric]);
    if (!baselineValues.length || baselineValues.some(value => !finite(value))) return { metric, status: "Missing", reason: "non_holdout_baseline_unmeasured" };
    const observed = worst(metric, measured), reference = worst(metric, baselineValues), rule = policy.criteria[metric];
    const passed = higherIsBetter.has(metric) ? observed >= rule.absolute && reference - observed <= rule.regression
      : observed <= rule.absolute && observed - reference <= rule.regression;
    const partial = measured.length !== values.length || metricGaps.includes(`incomplete:${metric}`);
    return { metric, status: !passed ? "Failed" : partial ? "Missing" : "Passed", observed, reference, ...rule,
      ...(partial ? { partial: true, reason: "required_metric_unmeasured" } : {}) };
  });
  return { status: combine(axes.map(axis => axis.status)), reasons: metricGaps, axes, policyFingerprint: digest, approvalRef: approval.recordId };
}


export function measurementDistributions(measurement) {
  if (!measurement?.rows) return {};
  const result = {};
  for (const metric of new Set(measurement.rows.flatMap(row => row.declaredMetrics ?? []))) {
    const rows = measurement.rows.filter(row => row.declaredMetrics?.includes(metric));
    const values = rows.map(row => row.metrics?.[metric]).filter(finite).sort((a, b) => a - b);
    const percentile = fraction => values.length ? values[Math.max(0, Math.ceil(values.length * fraction) - 1)] : null;
    result[metric] = { count: values.length, missing: rows.length - values.length,
      p50: percentile(0.5), p95: percentile(0.95), minimum: values[0] ?? null, maximum: values.at(-1) ?? null };
  }
  return result;
}
