import assert from 'node:assert/strict';
import test from 'node:test';
import reporter from '../dist/scripts/readiness-reporter.mjs';
import { SECURITY_CASE_PROOFS } from '../dist/src/experiments/security-corpus-proofs.js';

const cases = Object.values(SECURITY_CASE_PROOFS).flat();
function events(change = () => {}) {
  const unique = [...new Map(cases.map(binding => [binding.testFile + binding.testName, binding])).values()];
  const list = unique.map(binding => ({ type: 'test:pass', data: {
    name: binding.testName, file: binding.lane === 'DockerAcceptance'
      ? '/app/dist/tests/acceptance/suite.js' : '/app/dist/' + binding.testFile.replace(/\.ts$/, '.js'),
    details: { duration_ms: 1 },
  } }));
  change(list);
  list.push({ type: 'test:summary', data: { success: true } });
  return list;
}
async function security(list) {
  const output = [];
  for await (const value of reporter((async function* () { yield* list; })())) output.push(JSON.parse(value));
  return output.find(event => event.gateId === 'security-corpus');
}
test('Security reporter resolves actual suite registration identities without dropping any proof', async () => {
  const result = await security(events());
  assert.equal(result.status, 'Passed');
  assert.equal(result.details.violations.length, 0);
});
test('Security registration alias never accepts an unrelated file, absent proof, skipped proof or duplicate pass', async () => {
  for (const change of [
    list => { list.find(e => e.data.file.endsWith('/suite.js')).data.file = '/app/dist/tests/unrelated.js'; },
    list => list.splice(list.findIndex(e => e.data.file.endsWith('/suite.js')), 1),
    list => { list.find(e => e.data.file.endsWith('/suite.js')).data.skip = true; },
    list => list.push(structuredClone(list.find(e => e.data.file.endsWith('/suite.js')))),
  ]) assert.notEqual((await security(events(change))).status, 'Passed');
});
test('Security execution failure dominates missing proof observations', async () => {
  assert.equal((await security(events(list => {
    const index = list.findIndex(e => e.data.file.endsWith('/suite.js'));
    list[index].type = 'test:fail';
    list.splice(index + 1, 1);
  }))).status, 'Failed');
});
