import type { Pool } from "pg";
import { resolveAzureSecret } from "../execution/secret-broker.js";

/** Cache ciphertext only; the Worker decrypts it after persisted disclosure approval. */
export async function createPostgresSecretResolver(pool: Pool, input: {
  secretReference: string;
  ownerKeyHex: string | undefined;
  envelopeBase64: string | undefined;
}): Promise<() => string> {
  let envelope = input.envelopeBase64;
  if (!envelope && input.ownerKeyHex) {
    try {
      const result = await pool.query<{ ciphertext_envelope: string }>(
        "SELECT ciphertext_envelope FROM security.encrypted_secrets WHERE name = $1", [input.secretReference],
      );
      envelope = result.rows[0]?.ciphertext_envelope;
    } catch { throw new Error("azure_secret_unavailable"); }
  }
  return () => resolveAzureSecret({ ownerKeyHex: input.ownerKeyHex, envelopeBase64: envelope });
}
