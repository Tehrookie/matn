import { createDecipheriv } from "node:crypto";

// The worker calls this only after the persisted disclosure approval has been checked.
// The encrypted envelope and Owner key are supplied to the worker process, never to a Job.
export function resolveAzureSecret(input: { ownerKeyHex: string | undefined; envelopeBase64: string | undefined }): string {
  const { ownerKeyHex, envelopeBase64 } = input;
  if (!ownerKeyHex || !/^[a-f0-9]{64}$/i.test(ownerKeyHex) || !envelopeBase64) {
    throw new Error("azure_secret_unavailable");
  }
  try {
    const envelope = Buffer.from(envelopeBase64, "base64");
    if (envelope.length < 29) throw new Error("invalid_envelope");
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(ownerKeyHex, "hex"), envelope.subarray(0, 12));
    decipher.setAuthTag(envelope.subarray(12, 28));
    const key = Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString("utf8");
    if (!key || key.length > 512) throw new Error("invalid_secret");
    return key;
  } catch {
    throw new Error("azure_secret_unavailable");
  }
}
