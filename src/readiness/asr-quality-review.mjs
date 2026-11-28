// Offline review candidates only. These functions neither publish a baseline nor activate a policy.
export const nativeQualityMetrics = ["cer", "wer", "missingSpeechRate", "hallucinatedSpeechRate", "timeCoverage"];
export const nativeCostMetrics = ["nativeAdapterRealTimeFactor", "nativeAdapterWallMilliseconds", "nativeCpuMilliseconds", "nativeMaxIndividualProcessRssBytes"];
export const higherQualityIsBetter = metric => metric === "timeCoverage";
export const finite = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
export const extreme = (metric, values) => higherQualityIsBetter(metric) ? Math.min(...values) : Math.max(...values);
export function distribution(values) {
  const sorted = values.filter(finite).sort((a, b) => a - b);
  const percentile = p => {
    if (!sorted.length) return null;
    const position = (sorted.length - 1) * p, index = Math.floor(position);
    return sorted[index] + (position - index) * ((sorted[index + 1] ?? sorted[index]) - sorted[index]);
  };
  return { expected: values.length, measured: sorted.length, missing: values.length - sorted.length,
    minimum: sorted[0] ?? null, p50: percentile(.5), p95: percentile(.95), maximum: sorted.at(-1) ?? null };
}
export function summarizeNativeQuality(rows, metrics) {
  return { rows: rows.length, executionsWithNonzeroExit: rows.filter(row => row.exitCode !== 0).length,
    allCases: Object.fromEntries(metrics.map(metric => [metric, distribution(rows.map(row => row.metrics[metric]))])),
    nonHoldoutCases: Object.fromEntries(metrics.map(metric => [metric,
      distribution(rows.filter(row => !row.holdoutPreviouslyConsumed).map(row => row.metrics[metric]))])),
    formalQualityGateStatus: "Missing", qualifiedPlatformBaseline: false };
}
export function proposeNativeSliceCriteria(rows, baselineRows) {
  const calibration = baselineRows.filter(row => !row.holdoutPreviouslyConsumed);
  const thresholdCaseIds = [...new Set(calibration.map(row => row.caseId))].sort();
  const criteria = [...nativeQualityMetrics, ...nativeCostMetrics, "scratchPeakBytes"].map(metric => {
    const referenceValues = calibration.map(row => row.metrics[metric]);
    const observedValues = rows.map(row => row.metrics[metric]);
    const referenceComplete = referenceValues.length > 0 && referenceValues.every(finite);
    const observedComplete = observedValues.length > 0 && observedValues.every(finite);
    const reference = referenceComplete ? extreme(metric, referenceValues) : null;
    const measuredObserved = observedValues.filter(finite);
    const observed = measuredObserved.length ? extreme(metric, measuredObserved) : null;
    const cost = nativeCostMetrics.includes(metric);
    // Existing T95 proposal convention: exact Golden Reference fulfillment, not bounds fitted to bad output.
    const absolute = nativeQualityMetrics.includes(metric) ? higherQualityIsBetter(metric) ? 1 : 0
      : cost && reference !== null ? reference * 1.25 : null;
    const regression = nativeQualityMetrics.includes(metric) ? 0 : cost && reference !== null ? reference * .25 : null;
    const absoluteObservedPass = observed !== null && absolute !== null
      ? higherQualityIsBetter(metric) ? observed >= absolute : observed <= absolute : null;
    const meetsAbsolute = absoluteObservedPass === false ? false : observedComplete ? absoluteObservedPass : null;
    const regressionObservedPass = observed !== null && reference !== null && regression !== null
      ? higherQualityIsBetter(metric) ? reference - observed <= regression : observed - reference <= regression : null;
    const meetsRegression = regressionObservedPass === false ? false : observedComplete ? regressionObservedPass : null;
    return { metric, absolute, regression, reference, observed, referenceComplete, observedComplete,
      meetsAbsolute, meetsRegression, preview: meetsAbsolute === false || meetsRegression === false ? "WouldFailDraft"
        : meetsAbsolute === true && meetsRegression === true ? "WouldMeetDraft" : "Unmeasured",
      rationale: nativeQualityMetrics.includes(metric) ? "Exact reference target from existing T95 proposal convention; zero regression, not a usability standard or Owner-approved threshold"
        : cost ? "25% headroom on corrected baseline non-holdout native costs; not an Operation Run budget"
        : "Exact scratch peak is unavailable; sampled lower bound cannot define a peak limit",
      referenceEvidence: calibration.map(row => row.evidenceRef) };
  });
  return { status: "DraftBlocked", thresholdCaseIds, baselineVariantId: "baseline", criteria,
    policyActivationAllowed: false, baselineEligible: false, ownerApproval: null,
    preview: criteria.some(axis => axis.preview === "WouldFailDraft") ? "WouldFailDraft" : "Incomplete",
    blockers: ["qualified_platform_baseline_missing", "required_formal_timing_unresolved",
      "native_resources_are_not_operation_run_resources", "exact_scratch_peak_unavailable", "owner_policy_approval_absent"] };
}
