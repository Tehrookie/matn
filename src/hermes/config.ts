export interface HermesConfig {
  clientCredential: string;
  clientInstanceId: string;
  apiInternalUrl: string;
  pollIntervalMs: number;
  requestTimeoutMs: number;
}

export function loadHermesConfig(env: NodeJS.ProcessEnv = process.env): HermesConfig {
  const clientCredential =
    env.HERMES_CLIENT_CREDENTIAL?.trim() || "local-hermes-development-credential";
  const clientInstanceId =
    env.HERMES_CLIENT_INSTANCE_ID?.trim() || "local-hermes-1";
  const apiInternalUrl =
    (env.API_INTERNAL_URL?.trim() || "http://127.0.0.1:3000").replace(/\/+$/, "");
  const pollIntervalMs = env.HERMES_POLL_INTERVAL_MS ? Number(env.HERMES_POLL_INTERVAL_MS) : 1000;
  const requestTimeoutMs = env.HERMES_REQUEST_TIMEOUT_MS ? Number(env.HERMES_REQUEST_TIMEOUT_MS) : 30000;

  return {
    clientCredential,
    clientInstanceId,
    apiInternalUrl,
    pollIntervalMs: Number.isSafeInteger(pollIntervalMs) && pollIntervalMs > 0 ? pollIntervalMs : 1000,
    requestTimeoutMs: Number.isSafeInteger(requestTimeoutMs) && requestTimeoutMs > 0 ? requestTimeoutMs : 30000,
  };
}
