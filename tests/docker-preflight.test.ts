import assert from "node:assert/strict";
import test from "node:test";

import { classifyDockerFailure } from "../scripts/docker-preflight-lib.mjs";

test("Docker preflight identifies disabled WSL integration", () => {
  const message = classifyDockerFailure(
    "The command 'docker' could not be found in this WSL 2 distro. " +
      "We recommend to activate the WSL integration in Docker Desktop settings.",
  );

  assert.match(message, /WSL integration is disabled/);
  assert.match(message, /fresh WSL\/Codex session/);
});

test("Docker preflight routes Codex sandbox socket denial to host execution", () => {
  const message = classifyDockerFailure(
    "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock",
    { codexSandbox: true },
  );

  assert.match(message, /approved host permissions/);
  assert.doesNotMatch(message, /fresh WSL\/Codex session/);
});
