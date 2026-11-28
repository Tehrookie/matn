import { isIPv4 } from "node:net";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

// An opt-in, report-owned network avoids changing Docker's shared address pools.
// At least 30 addresses cover the complete acceptance topology and observers.
export function acceptanceNetworkOverride(subnet) {
  const [address, prefix, extra] = subnet.split("/");
  if (extra !== undefined || !isIPv4(address ?? "") || !/^(24|25|26|27)$/.test(prefix ?? "")) {
    throw new Error("ACCEPTANCE_NETWORK_SUBNET requires an aligned private IPv4 /24 through /27");
  }
  const octets = address.split(".").map(Number);
  const blockSize = 2 ** (32 - Number(prefix));
  const privateAddress = octets[0] === 10 ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168);
  if (!privateAddress || octets[3] % blockSize !== 0) {
    throw new Error("ACCEPTANCE_NETWORK_SUBNET must be a private network address without host bits");
  }
  return { networks: { default: { ipam: { config: [{ subnet }] } } } };
}

export function configureAcceptanceNetwork({ compose, subnet, reportDirectory }) {
  if (subnet === undefined) return compose;
  const override = acceptanceNetworkOverride(subnet);
  const path = resolve(reportDirectory, "acceptance-network.override.json");
  writeFileSync(path, JSON.stringify(override, null, 2) + "\n", { mode: 0o600 });
  return [...compose, "-f", path];
}

export function assertOwnedAcceptanceNetwork(network, projectName, subnet) {
  const subnets = network.IPAM?.Config?.map(row => row.Subnet);
  if (network.Labels?.["com.docker.compose.project"] !== projectName ||
      network.Name !== `${projectName}_default` || network.Driver !== "bridge" ||
      subnets?.length !== 1 || subnets[0] !== subnet) {
    throw new Error("acceptance_network_ownership_or_subnet_mismatch");
  }
}
