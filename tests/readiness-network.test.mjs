import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptanceNetworkOverride, configureAcceptanceNetwork, assertOwnedAcceptanceNetwork } from "../scripts/acceptance-network.mjs";

test("acceptance network stays opt-in and carries its override on every composed command", () => {
  const directory = mkdtempSync(join(tmpdir(), "acceptance-network-"));
  try {
    const compose = ["compose", "--project-name", "fixture", "-f", "compose.yaml", "-f", "compose.acceptance.yaml"];
    assert.equal(configureAcceptanceNetwork({ compose, reportDirectory: directory }), compose);
    const configured = configureAcceptanceNetwork({ compose, subnet: "10.253.107.64/27", reportDirectory: directory });
    assert.deepEqual(configured.slice(0, -2), compose);
    assert.equal(configured.at(-2), "-f");
    assert.deepEqual(JSON.parse(readFileSync(configured.at(-1), "utf8")), {
      networks: { default: { ipam: { config: [{ subnet: "10.253.107.64/27" }] } } },
    });
    assert.deepEqual(compose.slice(-2), ["-f", "compose.acceptance.yaml"]);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test("acceptance network rejects public, oversized, undersized, malformed and unaligned ranges", () => {
  for (const subnet of ["", "1.2.3.0/24", "10.0.0.0/16", "10.0.0.0/28", "10.0.0.1/27", "192.169.0.0/24", "172.32.0.0/24", "10.0.0.0/27/extra", "::1/27"]) {
    assert.throws(() => acceptanceNetworkOverride(subnet), /ACCEPTANCE_NETWORK_SUBNET/);
  }
  for (const subnet of ["10.253.107.64/27", "172.16.0.0/24", "192.168.1.128/25"]) {
    assert.equal(acceptanceNetworkOverride(subnet).networks.default.ipam.config[0].subnet, subnet);
  }
});

test("acceptance network readback rejects another project's network or changed IPAM", () => {
  const observed = { Name: "fixture_default", Driver: "bridge", Labels: { "com.docker.compose.project": "fixture" }, IPAM: { Config: [{ Subnet: "10.253.107.64/27" }] } };
  assert.doesNotThrow(() => assertOwnedAcceptanceNetwork(observed, "fixture", "10.253.107.64/27"));
  assert.throws(() => assertOwnedAcceptanceNetwork(observed, "other", "10.253.107.64/27"));
  assert.throws(() => assertOwnedAcceptanceNetwork(observed, "fixture", "10.253.107.96/27"));
});
