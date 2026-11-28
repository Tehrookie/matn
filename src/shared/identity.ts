import { createHash, createHmac, randomBytes } from "node:crypto";

export function createUuidV7(now = Date.now()): string {
  const bytes = Buffer.alloc(16);
  bytes.writeUIntBE(now, 0, 6);
  const entropy = randomBytes(10);
  bytes[6] = 0x70 | (entropy[0]! & 0x0f);
  bytes[7] = entropy[1]!;
  bytes[8] = 0x80 | (entropy[2]! & 0x3f);
  entropy.copy(bytes, 9, 3);

  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function digestSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export function deriveOpaqueToken(secret: string, context: string): string {
  return createHmac("sha256", secret).update(context, "utf8").digest("base64url");
}
