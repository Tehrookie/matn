import { fingerprint, inspectMeasurement, inspectBaselineEligibility } from './quality.mjs';

export const measurementRevisionKeys = ['sourceSha256', 'applicationSha256', 'contractsSha256',
  'dockerfileSha256', 'composeSha256', 'acceptanceComposeSha256', 'lockfileSha256',
  'acceptanceSuiteSha256', 'readinessContractRevision', 'imageDigest'];

export function inspectMeasurementReports(reports, context) {
  if (!Array.isArray(reports) || !reports.length) return { status: 'Missing', evidence: [], reasons: ['measurement_report_absent'] };
  const evidence = [], reasons = [];
  let failed = false;
  for (const report of reports) {
    if (report.stages?.some(stage => stage.status !== 'Passed')
      || report.journeys?.some(journey => journey.status === 'Failed')
      || report.gates?.find(gate => gate.id === 'complete-test-stream')?.status === 'Failed') failed = true;
    if (!report.runId || !report.stages?.length || !report.journeys?.length
      || measurementRevisionKeys.some(key => !report.revisions?.[key] || report.revisions[key] !== context.revisions?.[key])
      || report.revisions?.ampereComposeSha256 !== context.revisions?.ampereComposeSha256
      || fingerprint(report.environment) !== fingerprint(context.environment)
      || report.gates?.find(gate => gate.id === 'complete-test-stream')?.status !== 'Passed') {
      reasons.push('measurement_report_incompatible_or_incomplete');
      continue;
    }
    for (const item of report.evidence ?? []) {
      if (!item.details?.qualityScopes) continue;
      const outcomes = report.journeys.filter(journey => journey.name === item.journey);
      if (outcomes.length !== 1 || outcomes[0].status !== 'Passed') {
        reasons.push('measurement_journey_not_successful');
        continue;
      }
      evidence.push({ ...item, sourceRunId: report.runId, sourceReportFingerprint: fingerprint(report) });
    }
  }
  return { status: failed ? 'Failed' : reasons.length ? 'Missing' : 'Passed', evidence, reasons };
}

// Specific #101 contract, not a status override. New costs need a new snapshot review.
export function evaluateCurrentUse(scope, measurement, review, context) {
  const { publication, approval, snapshotApproval } = review ?? {};
  const entry = publication?.entries?.find(item => item.scope === scope);
  const missing = reason => ({ status: 'Missing', reasons: [reason] });
  const inspection = inspectMeasurement(scope, measurement);
  if (inspection.status === 'Failed') return inspection;
  const required = scope.startsWith('retrieval-quality:') ? { completeSupport: 1, answerableRejectionRate: 0 } : {};
  // Known mandatory failures take precedence over gaps in resources or approval.
  const axes = Object.entries(required).map(([metric, expected]) => ({ metric, expected,
    status: (Array.isArray(measurement?.rows) ? measurement.rows : []).some(row =>
      Number.isFinite(row.metrics?.[metric]) && row.metrics[metric] !== expected) ? 'Failed' : 'Passed' }));
  if (axes.some(axis => axis.status === 'Failed')) return { status: 'Failed', axes, reasons: ['required_support_or_rejection_failed'] };
  if (!entry || publication.entries.filter(item => item.scope === scope).length !== 1
    || fingerprint(review.binding) !== fingerprint(context)) return missing('current_use_evidence_or_binding_missing');
  const { baseline, policy } = entry;
  if (approval?.authority !== 'Owner' || approval.acceptanceStatus !== 'AcceptedForCurrentUse'
    || approval.acceptanceContract !== 't101-selected-current-use-policy-v2'
    || approval.publicationFingerprint !== fingerprint(publication)
    || approval.policyFingerprint !== fingerprint(publication.entries.map(item => item.policy))
    || approval.recordId !== publication.reviewRecordId || policy.approvalRef !== approval.recordId
    || fingerprint(publication.binding) !== fingerprint(approval.binding)
    || policy.baselineFingerprint !== fingerprint(baseline)
    || baseline.review?.authority !== 'Owner' || baseline.review.status !== 'Published'
    || baseline.review.recordId !== approval.recordId
    || baseline.review.measurementFingerprint !== fingerprint({ ...baseline, review: undefined })
    || entry.measurementFingerprint !== baseline.review.measurementFingerprint
    || inspectMeasurement(scope, baseline).status !== 'Passed'
    || inspectBaselineEligibility(scope, baseline).length) return missing('current_use_publication_or_approval_changed');
  if (inspection.status !== 'Passed') return inspection;
  if (fingerprint(policy.pins) !== fingerprint(measurement.pins)
    || fingerprint(measurement.cases) !== fingerprint(baseline.cases)
    || measurement.repetitions !== baseline.repetitions) return missing('current_use_measurement_scope_changed');
  if (fingerprint(policy.required) !== fingerprint(required)
    || policy.revision !== 't101-selected-current-use-policy-v2') return missing('current_use_contract_changed');
  const sameSnapshot = fingerprint(measurement) === entry.measurementFingerprint
    && fingerprint(context) === fingerprint(publication.binding);
  const newSnapshotApproved = snapshotApproval?.authority === 'Owner' && snapshotApproval.recordId
    && snapshotApproval.rationale && Number.isFinite(Date.parse(snapshotApproval.approvedAt))
    && snapshotApproval.measurementsFingerprint === fingerprint(review.measurements)
    && fingerprint(review.measurements?.[scope]) === fingerprint(measurement)
    && fingerprint(snapshotApproval.binding) === fingerprint(context);
  return { status: sameSnapshot || newSnapshotApproved ? 'AcceptedForCurrentUse' : 'Missing', axes,
    reasons: sameSnapshot || newSnapshotApproved ? [] : ['new_snapshot_requires_owner_review'],
    acceptanceContract: policy.revision, approvalRef: newSnapshotApproved ? snapshotApproval.recordId : approval.recordId,
    baselineFingerprint: fingerprint(baseline), measurementFingerprint: fingerprint(measurement),
    diagnostics: { retained: policy.diagnosticMetrics, resourceDecision: policy.resourceDecision },
    limitations: ['Current-use acceptance does not claim numeric ranking targets or successful no-answer rejection.'] };
}

export function evaluateScopeDecision(scope, decisions, context, measurement) {
  const record = decisions?.entries?.find(item => item.scope === scope);
  if (!record) return null;
  if (decisions.entries.filter(item => item.scope === scope).length !== 1
    || fingerprint(decisions.binding) !== fingerprint(context)
    || record.authority !== 'Owner' || !record.recordId || !record.sourceRef || !record.rationale
    || !record.sourceSha256?.match(/^[a-f0-9]{64}$/)
    || !record.runtimeFingerprint || record.runtimeFingerprint !== context.revisions?.applicationSha256) {
    return { status: 'Missing', reasons: ['scope_decision_absent_or_incompatible'] };
  }
  if (scope === 'document-quality:extraction' && record.mode === 'AcceptedCurrentDigitalCosts') {
    const inspection = inspectMeasurement(scope, measurement);
    if (inspection.status === 'Failed') return inspection;
    // This exception covers observed time/CPU only. Quality, safety, memory and
    // scratch retain their original requirements, including every holdout row.
    const limits = { TextAccuracy: 0, Structure: 0, ReadingOrder: 0, Tables: 0, PdfSafety: 0,
      peakMemoryBytes: 114467840, temporaryStorageBytes: 63220 };
    const axes = Object.entries(limits).map(([metric, absolute]) => ({ metric, absolute,
      status: (Array.isArray(measurement?.rows) ? measurement.rows : [])
        .some(row => Number.isFinite(row.metrics?.[metric]) && row.metrics[metric] > absolute) ? 'Failed' : 'Passed' }));
    if (axes.some(axis => axis.status === 'Failed')) return { status: 'Failed', axes,
      reasons: ['digital_quality_safety_or_retained_resource_limit_failed'] };
    if (inspection.status !== 'Passed') return inspection;
    if (record.acceptanceContract !== 't95-digital-observed-costs-v1'
      || !Number.isFinite(Date.parse(record.approvedAt))
      || fingerprint(record.acceptedMetrics) !== fingerprint(['durationMilliseconds', 'cpuMilliseconds'])
      || record.measurementFingerprint !== fingerprint(measurement)
      || record.publication?.status !== 'Published' || !record.publication.reportId
      || record.publication.measurementFingerprint !== fingerprint(measurement)
      || !/^[a-f0-9]{64}$/.test(record.publication.receiptSha256 ?? '')) {
      return { status: 'Missing', reasons: ['digital_snapshot_approval_or_publication_missing'] };
    }
    return { status: 'AcceptedForCurrentUse', axes, reasons: [], approvalRef: record.recordId,
      acceptanceContract: record.acceptanceContract, measurementFingerprint: fingerprint(measurement),
      limitations: ['Exact observed time/CPU snapshot accepted; previous numeric failures retained. No new thresholds or future-snapshot approval.'] };
  }
  if (scope === 'document-quality:ocr' && record.mode === 'AcceptedCurrentOcr') {
    return { status: 'AcceptedForCurrentUse', acceptanceBasis: 'Owner accepted current OCR; optional #108',
      approvalRef: record.recordId, reasons: [], limitations: ['No Proposed numeric policy or general OCR quality is approved.'] };
  }
  if (/^retrieval-(quality|no-answer):no-rerank$/.test(scope)
    && record.mode === 'RetiredRetrievalComparison') {
    return { required: false, applicability: 'HistoricalComparison', approvalRef: record.recordId,
      limitations: ['Raw measurements retain their own status; current BGE/MiniLM scopes remain required.'] };
  }
  return { status: 'Missing', reasons: ['unsupported_scope_decision'] };
}
