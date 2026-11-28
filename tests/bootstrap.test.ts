import assert from "node:assert/strict";
import test from "node:test";

import { parseWebClientBootstraps } from "../src/infrastructure/bootstrap.js";

test("multiple Web instances require independent instance IDs and credentials", () => {
  const configured = parseWebClientBootstraps(JSON.stringify([
    { instanceId: "web-1", credential: "first-independent-credential" },
    { instanceId: "web-2", credential: "second-independent-credential" },
  ]));
  assert.equal(configured.length, 2);

  assert.throws(() => parseWebClientBootstraps(JSON.stringify([
    { instanceId: "web-1", credential: "shared-credential-long-enough" },
    { instanceId: "web-2", credential: "shared-credential-long-enough" },
  ])), /independent credential/);
});
