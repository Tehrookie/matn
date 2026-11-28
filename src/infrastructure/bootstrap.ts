export interface WebClientBootstrap {
  instanceId: string;
  credential: string;
}

export function parseWebClientBootstraps(value: string): WebClientBootstrap[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("WEB_CLIENT_IDENTITIES_JSON must contain at least one Web instance.");
  }

  const identities = parsed.map((entry): WebClientBootstrap => {
    if (
      typeof entry !== "object"
      || entry === null
      || !("instanceId" in entry)
      || !("credential" in entry)
      || typeof entry.instanceId !== "string"
      || typeof entry.credential !== "string"
      || entry.instanceId.length === 0
      || entry.credential.length < 24
    ) {
      throw new Error("Each Web Client Identity needs an instanceId and a long credential.");
    }
    return { instanceId: entry.instanceId, credential: entry.credential };
  });

  if (new Set(identities.map(({ instanceId }) => instanceId)).size !== identities.length) {
    throw new Error("Web Client Identity instanceIds must be unique.");
  }
  if (new Set(identities.map(({ credential }) => credential)).size !== identities.length) {
    throw new Error("Each Web Client Identity requires an independent credential.");
  }
  return identities;
}
