import { createCipheriv, randomBytes } from "node:crypto";

const ownerKeyHex = process.env.AZURE_DI_OWNER_KEY;
if (!ownerKeyHex || !/^[a-f0-9]{64}$/i.test(ownerKeyHex)) {
  process.stderr.write("AZURE_DI_OWNER_KEY must be 64 hex characters.\n");
  process.exit(1);
}
const chunks = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const secret = Buffer.concat(chunks).toString("utf8").trim();
if (!secret || secret.length > 512) {
  process.stderr.write("A non-empty Azure key must be provided on stdin.\n");
  process.exit(1);
}
const iv = randomBytes(12);
const cipher = createCipheriv("aes-256-gcm", Buffer.from(ownerKeyHex, "hex"), iv);
const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
process.stdout.write(Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64") + "\n");
