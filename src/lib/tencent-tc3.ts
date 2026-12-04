import { createHash, createHmac } from "node:crypto";

const ALGORITHM = "TC3-HMAC-SHA256";
const CREDENTIAL_PREFIX = "tc3:v1:";
const CONTENT_TYPE = "application/json; charset=utf-8";

export interface TencentTc3Credentials {
  secretId: string;
  secretKey: string;
}

export interface TencentTc3SigningInput {
  url: URL;
  action: string;
  service?: string;
  version: string;
  body: string;
  credentials: TencentTc3Credentials;
  region?: string;
  timestamp?: number;
}

export function encodeTencentTc3Credentials(secretId: string, secretKey: string): string {
  const payload = Buffer.from(JSON.stringify({ secretId: secretId.trim(), secretKey: secretKey.trim() }), "utf8").toString("base64url");
  return `${CREDENTIAL_PREFIX}${payload}`;
}

export function decodeTencentTc3Credentials(value: string): TencentTc3Credentials {
  const plaintext = value.startsWith("plain:") ? value.slice("plain:".length) : value;
  if (!plaintext.startsWith(CREDENTIAL_PREFIX)) throw new Error("Tencent TC3 credentials are not configured.");
  try {
    const parsed = JSON.parse(Buffer.from(plaintext.slice(CREDENTIAL_PREFIX.length), "base64url").toString("utf8")) as Record<string, unknown>;
    const secretId = typeof parsed.secretId === "string" ? parsed.secretId.trim() : "";
    const secretKey = typeof parsed.secretKey === "string" ? parsed.secretKey.trim() : "";
    if (!secretId || !secretKey) throw new Error("missing credentials");
    return { secretId, secretKey };
  } catch {
    throw new Error("Tencent TC3 credentials have an invalid format.");
  }
}

export function signTencentTc3Request(input: TencentTc3SigningInput): Record<string, string> {
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const service = input.service?.trim() || "vod";
  const canonicalHeaders = `content-type:${CONTENT_TYPE}\nhost:${input.url.host}\n`;
  const signedHeaders = "content-type;host";
  const canonicalRequest = [
    "POST",
    input.url.pathname || "/",
    canonicalQuery(input.url),
    canonicalHeaders,
    signedHeaders,
    sha256(input.body)
  ].join("\n");
  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = [ALGORITHM, String(timestamp), credentialScope, sha256(canonicalRequest)].join("\n");
  const secretDate = hmac(`TC3${input.credentials.secretKey}`, date);
  const secretService = hmac(secretDate, service);
  const secretSigning = hmac(secretService, "tc3_request");
  const signature = createHmac("sha256", secretSigning).update(stringToSign).digest("hex");
  const authorization = `${ALGORITHM} Credential=${input.credentials.secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return {
    authorization,
    "content-type": CONTENT_TYPE,
    "x-tc-action": input.action,
    "x-tc-timestamp": String(timestamp),
    "x-tc-version": input.version,
    ...(input.region?.trim() ? { "x-tc-region": input.region.trim() } : {})
  };
}

function canonicalQuery(url: URL): string {
  return [...url.searchParams.entries()]
    .sort(([leftKey, leftValue], [rightKey, rightValue]) => leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue))
    .map(([key, value]) => `${rfc3986(key)}=${rfc3986(value)}`)
    .join("&");
}

function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key: string | Buffer, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}
