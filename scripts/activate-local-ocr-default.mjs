/** Apply the Owner-authorized local quality default only for the verified build.
 * Uses the existing Owner command and appends history; never edits the database.
 */
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { captureReadinessRevisions } from './readiness-report.mjs';

const [reportPath, base = 'http://127.0.0.1:8080', receiptPath] = process.argv.slice(2);
assert(reportPath && receiptPath, 'Usage: node scripts/activate-local-ocr-default.mjs READINESS_JSON LOCAL_WEB_URL LOCAL_RECEIPT_JSON');
const url = new URL(base);
assert(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/', 'Local Web URL required');
const report = JSON.parse(await readFile(reportPath, 'utf8'));
assert.equal(report.schemaVersion, 'platform-readiness-report-v1');
assert(report.stages.length && report.stages.every(stage => stage.status === 'Passed' && stage.exitCode === 0), 'Canonical Docker stages must pass');
assert(report.gates.some(gate => gate.id === 'complete-test-stream' && gate.status === 'Passed'), 'Complete canonical test stream required');
assert(report.journeys.some(journey => journey.name === 'Local quality and fast modes execute through HTTP, real sandbox, Worker and validated Artifacts'
  && journey.status === 'Passed'), 'Actual Worker integration proof required');
const current = captureReadinessRevisions();
for (const key of ['sourceSha256', 'dockerfileSha256', 'contractsSha256', 'composeSha256', 'acceptanceComposeSha256', 'ampereComposeSha256', 'lockfileSha256', 'acceptanceSuiteSha256']) {
  assert.equal(report.revisions[key], current[key], `Verified build changed: ${key}`);
}
// A passing test image does not prove the running platform has been upgraded.
// Fail closed until Web, API and Worker are running that exact verified image.
assert.match(report.revisions.imageDigest ?? '', /^sha256:[a-f0-9]{64}$/);
for (const service of ['web', 'api', 'worker']) {
  const containers = spawnSync('docker', ['compose', 'ps', '--quiet', service], { encoding: 'utf8' });
  assert.equal(containers.status, 0, 'Runtime inventory unavailable');
  const ids = containers.stdout.trim().split(/\s+/).filter(Boolean);
  assert.equal(ids.length, 1, `One running ${service} is required`);
  const image = spawnSync('docker', ['inspect', '--format', '{{.Image}}', ids[0]], { encoding: 'utf8' });
  assert.equal(image.status, 0, 'Runtime image unavailable');
  assert.equal(image.stdout.trim(), report.revisions.imageDigest, `${service} must use the verified image before activation`);
}
const request = (path, options = {}) => fetch(new URL(path, url), { ...options,
  redirect: 'error', signal: AbortSignal.timeout(30000) });
const session = await request('/api/owner/sessions', { method: 'POST', headers: { 'idempotency-key': randomUUID() } });
assert.equal(session.status, 201, 'Owner session unavailable');
const cookie = session.headers.get('set-cookie')?.split(';', 1)[0];
assert(cookie, 'Owner session unavailable');
const response = await request('/api/provider-catalog?capability=OcrScannedPdf', { headers: { cookie } });
assert.equal(response.status, 200);
const catalog = await response.json();
const providerRevisionId = '019c0000-0000-7000-8000-000000000521';
assert(catalog.providers.some(provider => provider.revisions.some(revision => revision.id === providerRevisionId
  && revision.state === 'Active' && revision.selectionRole === 'Provider')), 'Verified local Provider missing');
let outcome;
if (catalog.defaults.owner?.providerRevisionId === providerRevisionId) {
  outcome = catalog.defaults.owner;
} else {
  const applied = await request('/api/owner-defaults/OcrScannedPdf', { method: 'PUT',
    headers: { cookie, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ providerRevisionId, expectedRevision: catalog.defaults.owner?.revision ?? 0,
      reason: 'Owner authorized local Surya quality as default after independent quality review and verified Docker Worker/PDF integration; cosmetic errors and CPU cost accepted; historical numeric policies unchanged.' }),
  });
  assert.equal(applied.status, 200, 'Versioned Owner Default command rejected');
  outcome = await applied.json();
}
assert.equal(outcome.providerRevisionId, providerRevisionId);
await writeFile(receiptPath, JSON.stringify({ schemaVersion: 't99-owner-default-activation-v1',
  providerRevisionId, ownerDefaultRevision: outcome.revision, canonicalRunId: report.runId,
  sourceSha256: current.sourceSha256, appliedAt: new Date().toISOString(),
  externalDisclosureApproved: false, historicalNumericPolicyApproved: false }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
process.stdout.write('Local Surya Owner Default applied; cloud disclosure remains separate.\n');
