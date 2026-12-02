import { fixtures } from "./readiness-fixtures.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildReadinessReport, readinessGates } from "../src/readiness/report.mjs";

const { bundle, scopes } = fixtures();
const run = events => buildReadinessReport({ runId: "readiness-contract-test", startedAt: "2026-10-03T00:00:00Z",
  completedAt: "2026-10-03T00:01:00Z", environment: {}, revisions: {},
  stages: [{ name: "docker-acceptance", status: "Passed", exitCode: 0 }], events, reviewBundle: bundle });
const successfulJourneys = () => readinessGates.map(([, name]) => ({ type: "journey", name, status: "Passed" }));
const reviewedEvidence = () => ["document-quality", "retrieval-quality", "retrieval-no-answer", "security-corpus"]
  .map(gateId => ({ type: "evidence", id: `${gateId}-review`, gateId, status: "Passed", journey: readinessGates[0][1],
    details: { qualityScopes: Object.fromEntries(Object.entries(scopes).filter(([scope]) => scope.startsWith(gateId + ":"))) } }));

test("Readiness cannot approve an interrupted test stream even if its observed gates passed", () => {
  assert.equal(run([...successfulJourneys(), ...reviewedEvidence()]).verdict, "InsufficientCoverage");
});

test("Evidence from a skipped journey cannot approve a quality gate", () => {
  const report = run([{ type: "completion" },
    { type: "journey", name: readinessGates[0][1], status: "Missing" }, ...reviewedEvidence()]);
  assert.equal(report.gates.find(gate => gate.id === "document-quality").status, "Missing");
});

const complete = () => [...successfulJourneys(), ...reviewedEvidence(), { type: "completion", success: true }];

test("A completion marker without an explicit successful summary is insufficient evidence", () => {
  const events = complete();
  delete events.find(event => event.type === "completion").success;
  assert.equal(run(events).verdict, "InsufficientCoverage");
});

test("Readiness approves only complete coverage with independently reviewed gates", () => {
  assert.equal(run(complete()).verdict, "Ready");
});

test("A critical security failure dominates successful journeys and quality reviews", () => {
  const events = complete();
  events.find(event => event.name === readinessGates.find(([id]) => id === "security")[1]).status = "Failed";
  assert.equal(run(events).verdict, "NotReady");
});

test("A skipped journey, absent quality review or duplicate pass leaves coverage insufficient", () => {
  for (const change of [
    events => { events[0].status = "Missing"; },
    events => events.splice(events.findIndex(event => event.gateId === "document-quality"), 1),
    events => events.push(events[0]),
  ]) {
    const events = complete();
    change(events);
    assert.equal(run(events).verdict, "InsufficientCoverage");
  }
});

test("A failed attempt cannot be erased by a later successful retry", () => {
  assert.equal(run([...complete(), { type: "journey", name: readinessGates[0][1], status: "Failed" }]).verdict, "NotReady");
});

test("Failure outside the named gates and failed infrastructure still prevent readiness", () => {
  assert.equal(run([...complete(), { type: "journey", name: "additional-security-proof", status: "Failed" }]).verdict, "NotReady");
  const report = buildReadinessReport({ runId: "failed-build", events: complete(),
    stages: [{ name: "docker-build", status: "Failed", exitCode: 1 }] });
  assert.equal(report.verdict, "NotReady");
});

test("A failed runner summary prevents readiness even without a named failing test", () => {
  const events = complete();
  events.find(event => event.type === "completion").success = false;
  assert.equal(run(events).verdict, "NotReady");
});
