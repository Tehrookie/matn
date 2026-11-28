import { createHash, createDecipheriv } from "node:crypto";

export interface EncryptedSecretItem {
  name: string;
  revision: string;
  purpose: string;
  envelopeBase64: string;
}

export function computeKeyFingerprint(keyHex: string): string {
  return createHash("sha256").update(keyHex.trim().toLowerCase(), "utf8").digest("hex");
}

export function decryptSecretEnvelope(recoveryKeyHex: string, envelopeBase64: string): string {
  const envelope = Buffer.from(envelopeBase64, "base64");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(recoveryKeyHex, "hex"), envelope.subarray(0, 12));
  decipher.setAuthTag(envelope.subarray(12, 28));
  return Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString("utf8");
}

export function verifyEnvelopeDecryption(recoveryKeyHex: string, envelopeBase64: string): boolean {
  if (!recoveryKeyHex || !/^[a-f0-9]{64}$/i.test(recoveryKeyHex) || !envelopeBase64) {
    return false;
  }
  try {
    const envelope = Buffer.from(envelopeBase64, "base64");
    if (envelope.length < 29) return false;
    const iv = envelope.subarray(0, 12);
    const tag = envelope.subarray(12, 28);
    const ciphertext = envelope.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(recoveryKeyHex, "hex"), iv);
    decipher.setAuthTag(tag);
    const key = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return Boolean(key && key.length <= 512);
  } catch {
    return false;
  }
}

export function assertNoPlaintextSecrets(
  content: string,
  forbiddenPlaintexts: string[] = [],
): { leaked: boolean; matched?: string } {
  for (const forbidden of forbiddenPlaintexts) {
    if (forbidden && forbidden.length >= 8 && content.includes(forbidden)) {
      return { leaked: true, matched: "[FORBIDDEN_KEY_FOUND]" };
    }
  }
  // Check for common accidental secret leaks
  if (/Ocp-Apim-Subscription-Key\s*[:=]\s*["']?[a-zA-Z0-9]{16,}["']?/i.test(content)) {
    return { leaked: true, matched: "subscription_key" };
  }
  return { leaked: false };
}
