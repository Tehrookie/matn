import assert from "node:assert/strict";
import test from "node:test";
import { acceptanceSuite, suiteTests, type AcceptanceSuite } from "./acceptance/suite.js";

test("Acceptance suite selection isolates integration from optional quality protocols", async () => {
  assert.equal(acceptanceSuite("integration"), "integration");
  assert.throws(() => acceptanceSuite("typo"), /Unknown acceptance suite/);
  for (const selected of ["integration", "quality"] as const) {
    assert.equal(acceptanceSuite(selected), selected);
    const registered: string[] = [];
    const register = ((name: string) => { registered.push(name); return Promise.resolve(); }) as typeof test;
    for (const scope of ["integration", "quality"] as const)
      await suiteTests(scope, selected, register)(scope, () => {});
    const expected: AcceptanceSuite[] = [selected];
    assert.deepEqual(registered, expected);
  }
});
