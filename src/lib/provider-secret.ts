import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const ENCRYPTED_PREFIX = "enc:v1:";

export function encryptProviderSecretRef(secretRef: string, encryptionSecret: string): string {
  if (!secretRef || secretRef.startsWith("env:") || secretRef.startsWith(ENCRYPTED_PREFIX)) return secretRef;
  const plaintext = secretRef.startsWith("plain:") ? secretRef.slice("plain:".length) : secretRef;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(encryptionSecret), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${ENCRYPTED_PREFIX}${iv.toString("base64url")}:${authTag.toString("base64url")}:${ciphertext.toString("base64url")}`;
}

export function decryptProviderSecretRef(secretRef: string, encryptionSecret: string): string {
  if (!secretRef.startsWith(ENCRYPTED_PREFIX)) return secretRef;
  const parts = secretRef.slice(ENCRYPTED_PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("Provider secret has an invalid encrypted format.");
  const [ivValue, tagValue, ciphertextValue] = parts;
  try {
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(encryptionSecret), Buffer.from(ivValue, "base64url"));
    decipher.setAuthTag(Buffer.from(tagValue, "base64url"));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(ciphertextValue, "base64url")), decipher.final()]).toString("utf8");
    return `plain:${plaintext}`;
  } catch {
    throw new Error("Provider secret could not be decrypted. Check TOKEN_PEPPER before starting the service.");
  }
}

export function providerSecretNeedsMigration(secretRef: string): boolean {
  return Boolean(secretRef) && !secretRef.startsWith("env:") && !secretRef.startsWith(ENCRYPTED_PREFIX);
}

function encryptionKey(secret: string): Buffer {
  return createHash("sha256").update(`provider-secret:${secret}`).digest();
}
