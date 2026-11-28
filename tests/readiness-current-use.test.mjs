import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { evaluateCurrentUse, evaluateScopeDecision } from '../src/readiness/current-use.mjs';
import { evaluateLiveEvidence } from '../src/readiness/live.mjs';
import { fingerprint } from '../src/readiness/quality.mjs';
import { fixtures, context } from './readiness-fixtures.mjs';
const root = 'tests/fixtures/review-baselines/t101-contract-integration/';
function approved() {
  const publication = JSON.parse(gunzipSync(readFileSync(root + 'owner-published-baselines.json.gz')));
  const approval = JSON.parse(readFileSync(root + 'owner-current-results-approval.json'));
  return { publication, approval, binding: publication.binding };
}
function measured(entry) { const value = structuredClone(entry.baseline); delete value.review; return value; }
test('A bound synthetic #101 snapshot retains current-use acceptance and FPR=1 diagnostics', () => {
  const review = approved();
  for (const entry of review.publication.entries) {
    const result = evaluateCurrentUse(entry.scope, measured(entry), review, review.binding);
    assert.equal(result.status, 'AcceptedForCurrentUse', JSON.stringify(result));
    if (entry.scope.startsWith('retrieval-no-answer:')) assert(entry.baseline.rows.every(row => row.metrics.falsePositiveRate === 1));
  }
});
test('Current-use approval fails closed for changed publication, report binding and new unapproved costs', () => {
  for (const mutate of [
    (review, measurement) => { measurement.rows[0].metrics.durationMilliseconds += 1; },
    review => { review.publication.entries[0].policy.required.completeSupport = 0; },
    review => { review.binding = { ...review.binding, runId: 'different-run' }; },
  ]) {
    const review = approved(), entry = review.publication.entries[0], measurement = measured(entry);
    const target = structuredClone(review.binding);
    mutate(review, measurement);
    assert.equal(evaluateCurrentUse(entry.scope, measurement, review, target).status, 'Missing');
  }
});
test('Current-use keeps support loss and failed Trials Failed, missing required metrics Missing', () => {
  for (const [change, expected] of [
    [m => { m.rows[0].metrics.completeSupport = 0; }, 'Failed'],
    [m => { m.rows[0].execution = 'Failed'; }, 'Failed'],
    [m => { m.rows[0].metrics.completeSupport = null; }, 'Missing'],
  ]) {
    const review = approved(), entry = review.publication.entries.find(e => e.scope.startsWith('retrieval-quality:'));
    const measurement = measured(entry); change(measurement);
    assert.equal(evaluateCurrentUse(entry.scope, measurement, review, review.binding).status, expected);
  }
});
test('An explicit new snapshot review binds every measured scope and cannot cover another measurement', () => {
  const review = approved(), entry = review.publication.entries[0], measurement = measured(entry);
  measurement.rows[0].metrics.durationMilliseconds += 1;
  review.measurements = { [entry.scope]: measurement };
  review.snapshotApproval = { authority: 'Owner', recordId: 'test-only', approvedAt: '2026-10-30T00:00:00Z',
    rationale: 'Test fixture', binding: review.binding, measurementsFingerprint: fingerprint(review.measurements) };
  assert.equal(evaluateCurrentUse(entry.scope, measurement, review, review.binding).status, 'AcceptedForCurrentUse');
  measurement.rows[0].metrics.durationMilliseconds += 1;
  assert.equal(evaluateCurrentUse(entry.scope, measurement, review, review.binding).status, 'Missing');
});
test('Scope decisions cannot suppress arbitrary required gates or survive an application change', () => {
  const target = { ...context, revisions: { applicationSha256: 'app' } };
  const entry = { scope: 'document-quality:ocr', authority: 'Owner', recordId: 'decision', sourceRef: '#99',
    rationale: 'Test decision', sourceSha256: 'a'.repeat(64), runtimeFingerprint: 'app', mode: 'AcceptedCurrentOcr' };
  const decisions = { binding: target, entries: [entry] };
  assert.equal(evaluateScopeDecision(entry.scope, decisions, target).status, 'AcceptedForCurrentUse');
  entry.runtimeFingerprint = 'changed';
  assert.equal(evaluateScopeDecision(entry.scope, decisions, target).status, 'Missing');
  entry.runtimeFingerprint = 'app'; entry.scope = 'security-corpus';
  assert.equal(evaluateScopeDecision(entry.scope, decisions, target).status, 'Missing');
});
test('Owner profile adoption retires only the original comparison requirements and preserves raw failures', async () => {
  const { buildReadinessReport, readinessGates } = await import('../src/readiness/report.mjs');
  const f = fixtures(), target = { ...context, revisions: { applicationSha256: 'app' } };
  f.bundle.binding = target;
  f.scopes['retrieval-quality:no-rerank'].rows[0].metrics.mrr = 0;
  const entries = ['retrieval-quality:no-rerank', 'retrieval-no-answer:no-rerank'].map(scope => ({
    scope, mode: 'RetiredRetrievalComparison', authority: 'Owner', recordId: 'fixture', sourceRef: '#95',
    sourceSha256: 'a'.repeat(64), runtimeFingerprint: 'app', rationale: 'Explicit profile adoption test',
  }));
  f.bundle.scopeDecisions = { binding: target, entries };
  const events = [...readinessGates.map(([, name]) => ({ type: 'journey', name, status: 'Passed' })),
    { type: 'evidence', id: 'fixture', journey: readinessGates[0][1], details: { qualityScopes: f.scopes } },
    { type: 'completion', success: true }];
  const report = buildReadinessReport({ ...target, stages: [{ status: 'Passed' }], events, reviewBundle: f.bundle });
  const diagnostic = report.gates.find(gate => gate.id === entries[0].scope);
  assert.equal(diagnostic.required, false);
  assert.equal(diagnostic.status, 'Failed');
  assert.equal(diagnostic.numericAssessment.status, 'Failed');
  assert(report.coverage.diagnostic.includes(diagnostic.id));
  assert(!report.coverage.failed.includes(diagnostic.id));
  const forged = { ...entries[0], scope: 'retrieval-quality:bge-fp32-native' };
  assert.equal(evaluateScopeDecision(forged.scope, { binding: target, entries: [forged] }, target).status, 'Missing');
  entries[0].runtimeFingerprint = 'changed';
  assert.equal(evaluateScopeDecision(entries[0].scope, f.bundle.scopeDecisions, target).status, 'Missing');
});
test('Azure official estimate is an explicit bounded decision; actual billing stays null and quality is still required', () => {
  const evidence = structuredClone(fixtures().bundle.live['live-external']);
  evidence.measurement.costUsd = null;
  const decision = { authority: 'Owner', mode: 'OfficialEstimateUntilDirectBilling', recordId: 'decision', sourceRef: '#95',
    operationRunId: evidence.operation.id, artifactSha256: evidence.artifact.sha256, binding: context,
    estimatedCostUsd: 0.01, priceKind: 'PublishedRetailEstimate', actualCostUsd: null,
    sourceSha256: 'a'.repeat(64), estimateSha256: 'b'.repeat(64) };
  assert.equal(evaluateLiveEvidence('live-external', evidence, context).status, 'Missing');
  const result = evaluateLiveEvidence('live-external', evidence, context, decision);
  assert.equal(result.status, 'Passed'); assert.equal(result.cost.actualCostUsd, null);
  const changed = structuredClone(decision); changed.operationRunId = 'another';
  assert.equal(evaluateLiveEvidence('live-external', evidence, context, changed).status, 'Missing');
  evidence.measurement.qualityReview.accepted = false;
  assert.equal(evaluateLiveEvidence('live-external', evidence, context, decision).status, 'Failed');
});

test('Supplemental measurement reports require identical runtime/source/environment and successful complete execution', async () => {
  const { inspectMeasurementReports, measurementRevisionKeys } = await import('../src/readiness/current-use.mjs');
  const target = { revisions: Object.fromEntries(measurementRevisionKeys.map(key => [key, 'fixed'])), environment: { cpu: 'host' } };
  const source = { runId: 'measured-run', revisions: target.revisions, environment: target.environment,
    stages: [{ status: 'Passed' }], journeys: [{ name: 'measure', status: 'Passed' }],
    gates: [{ id: 'complete-test-stream', status: 'Passed' }],
    evidence: [{ journey: 'measure', details: { qualityScopes: { scope: {} } } }] };
  assert.equal(inspectMeasurementReports([source], target).status, 'Passed');
  const armTarget = { ...target, revisions: { ...target.revisions, ampereComposeSha256: 'arm' } };
  const armSource = { ...source, revisions: armTarget.revisions };
  assert.equal(inspectMeasurementReports([armSource], armTarget).status, 'Passed');
  assert.equal(inspectMeasurementReports([source], armTarget).status, 'Missing');
  assert.equal(inspectMeasurementReports([armSource], target).status, 'Missing');
  const otherArm = { ...armTarget, revisions: { ...armTarget.revisions, ampereComposeSha256: 'changed' } };
  assert.equal(inspectMeasurementReports([armSource], otherArm).status, 'Missing');
  for (const mutate of [
    s => { s.revisions.sourceSha256 = 'changed'; },
    s => { s.environment.cpu = 'different'; },
    s => { s.gates[0].status = 'Missing'; },
    s => { s.journeys.push(s.journeys[0]); },
  ]) {
    const changed = structuredClone(source); mutate(changed);
    const result = inspectMeasurementReports([changed], target);
    assert.equal(result.status, 'Missing'); assert.equal(result.evidence.length, 0);
  }
  const failed = structuredClone(source); failed.stages[0].status = 'Failed';
  assert.equal(inspectMeasurementReports([failed], target).status, 'Failed');
});

test('Current OCR acceptance never masks explicit unsafe or unmeasured PDF evidence without a numeric policy', async () => {
  const { buildReadinessReport, readinessGates } = await import('../src/readiness/report.mjs');
  for (const [pdfSafety, expected] of [[1, 'Failed'], [null, 'Missing']]) {
    const f = fixtures(), target = { ...context, revisions: { applicationSha256: 'app' } };
    f.bundle.policies = f.bundle.policies.filter(e => e.policy.scope !== 'document-quality:ocr');
    f.scopes['document-quality:ocr'].rows[0].metrics.PdfSafety = pdfSafety;
    f.bundle.binding = target;
    for (const evidence of Object.values(f.bundle.live)) evidence.binding = target;
    f.bundle.scopeDecisions = { binding: target, entries: [{ scope: 'document-quality:ocr', mode: 'AcceptedCurrentOcr',
      authority: 'Owner', recordId: 'fixture', sourceRef: '#99', sourceSha256: 'a'.repeat(64),
      runtimeFingerprint: 'app', rationale: 'Test fixture' }] };
    const events = [...readinessGates.map(([, name]) => ({ type: 'journey', name, status: 'Passed' })),
      { type: 'evidence', id: 'fixture', journey: readinessGates[0][1], gateId: 'document-quality', details: { qualityScopes: f.scopes } },
      { type: 'evidence', id: 'security', journey: 'security-proof-catalog', gateId: 'security-corpus', status: 'Passed' },
      { type: 'completion', success: true }];
    const report = buildReadinessReport({ ...target, stages: [{ status: 'Passed' }], events, reviewBundle: f.bundle });
    assert.equal(report.gates.find(gate => gate.id === 'document-quality:ocr').status, expected);
    assert.equal(report.verdict, expected === 'Failed' ? 'NotReady' : 'InsufficientCoverage');
  }
});


test('Digital observed-cost acceptance preserves numeric failure and binds publication to the exact snapshot', async () => {
  const { buildReadinessReport, readinessGates } = await import('../src/readiness/report.mjs');
  const f = fixtures(), scope = 'document-quality:extraction';
  const target = { ...context, revisions: { applicationSha256: 'app' } };
  f.bundle.binding = target;
  const measurement = f.scopes[scope];
  measurement.rows[0].metrics.durationMilliseconds = 2319;
  measurement.rows[0].metrics.cpuMilliseconds = 2187.774;
  const entry = { scope, authority: 'Owner', recordId: 'test-only', sourceRef: 'test-only',
    sourceSha256: 'a'.repeat(64), runtimeFingerprint: 'app', rationale: 'Test fixture only',
    mode: 'AcceptedCurrentDigitalCosts', acceptanceContract: 't95-digital-observed-costs-v1',
    approvedAt: '2026-10-30T00:00:00Z', acceptedMetrics: ['durationMilliseconds', 'cpuMilliseconds'],
    measurementFingerprint: fingerprint(measurement), publication: { reportId: 'test-only', status: 'Published',
      measurementFingerprint: fingerprint(measurement), receiptSha256: 'b'.repeat(64) } };
  const decisions = { binding: target, entries: [entry] };
  assert.equal(evaluateScopeDecision(scope, decisions, target, measurement).status, 'AcceptedForCurrentUse');
  f.bundle.scopeDecisions = decisions;
  const events = [...readinessGates.map(([, name]) => ({ type: 'journey', name, status: 'Passed' })),
    { type: 'evidence', id: 'fixture', journey: readinessGates[0][1], details: { qualityScopes: f.scopes } },
    { type: 'completion', success: true }];
  const report = buildReadinessReport({ ...target, stages: [{ status: 'Passed' }], events, reviewBundle: f.bundle });
  const gate = report.gates.find(gate => gate.id === scope);
  assert.equal(gate.status, 'AcceptedForCurrentUse');
  assert.equal(gate.numericAssessment.status, 'Failed');
  for (const [mutate, expected] of [
    [m => { m.rows[0].metrics.durationMilliseconds += 1; }, 'Missing'],
    [m => { m.pins.profile = 'different'; }, 'Missing'],
    [m => { m.rows[0].metrics.PdfSafety = 1; }, 'Failed'],
    [m => { m.rows[0].metrics.TextAccuracy = 1; }, 'Failed'],
    [m => { m.rows[0].metrics.peakMemoryBytes = 114467841; }, 'Failed'],
    [m => { m.rows[0].metrics.temporaryStorageBytes = 63221; }, 'Failed'],
    [m => { m.rows[0].metrics.cpuMilliseconds = null; }, 'Missing'],
    [m => { m.rows[0].execution = 'Failed'; }, 'Failed'],
    [m => { m.rows.pop(); }, 'Missing'],
  ]) {
    const changed = structuredClone(measurement); mutate(changed);
    assert.equal(evaluateScopeDecision(scope, decisions, target, changed).status, expected);
  }
  for (const metric of ['PdfSafety', 'TextAccuracy', 'peakMemoryBytes', 'temporaryStorageBytes']) {
    const changed = structuredClone(measurement);
    changed.rows[0].metrics[metric] = 200000000;
    changed.rows[0].metrics.cpuMilliseconds = null;
    assert.equal(evaluateScopeDecision(scope, decisions, target, changed).status, 'Failed');
    // An incompatible numeric policy cannot mask the observed retained-axis failure.
    f.bundle.policies = [];
    const changedEvents = events.map(event => event.type === 'evidence'
      ? { ...event, details: { qualityScopes: { [scope]: changed } } } : event);
    const failed = buildReadinessReport({ ...target, stages: [{ status: 'Passed' }], events: changedEvents, reviewBundle: f.bundle });
    assert.equal(failed.gates.find(gate => gate.id === scope).status, 'Failed');
    assert.equal(failed.verdict, 'NotReady');
  }
  for (const mutate of [
    e => { delete e.publication; }, e => { e.publication.status = 'Draft'; },
    e => { e.publication.measurementFingerprint = 'different'; },
    e => { e.acceptedMetrics.push('PdfSafety'); }, e => { e.runtimeFingerprint = 'different'; },
  ]) {
    const changed = structuredClone(entry); mutate(changed);
    assert.equal(evaluateScopeDecision(scope, { binding: target, entries: [changed] }, target, measurement).status, 'Missing');
  }
});

test('Mandatory selected support failures win over missing resources and absent publication', () => {
  for (const [metric, value] of [['completeSupport', 0], ['answerableRejectionRate', 1]]) {
    for (const withoutPublication of [false, true]) {
      const review = approved(), entry = review.publication.entries.find(e => e.scope.startsWith('retrieval-quality:'));
      const measurement = measured(entry), target = structuredClone(review.binding);
      measurement.rows[0].metrics[metric] = value;
      measurement.rows[0].metrics.cpuMilliseconds = null;
      if (withoutPublication) delete review.publication;
      assert.equal(evaluateCurrentUse(entry.scope, measurement, review, target).status, 'Failed');
    }
  }
});

test('A failed selected Trial remains Failed without current-use approval through report assembly', async () => {
  const { buildReadinessReport, readinessGates } = await import('../src/readiness/report.mjs');
  const f = fixtures(), scope = 'retrieval-quality:bge-fp32-native';
  f.scopes[scope].rows[0].execution = 'Failed';
  f.bundle.currentUse = { binding: context };
  const events = [...readinessGates.map(([, name]) => ({ type: 'journey', name, status: 'Passed' })),
    { type: 'evidence', id: 'fixture', journey: readinessGates[0][1], details: { qualityScopes: f.scopes } },
    { type: 'completion', success: true }];
  const report = buildReadinessReport({ ...context, stages: [{ status: 'Passed' }], events, reviewBundle: f.bundle });
  assert.equal(report.gates.find(g => g.id === scope).status, 'Failed');
  assert.equal(report.verdict, 'NotReady');
});
