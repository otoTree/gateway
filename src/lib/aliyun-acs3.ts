import { createHash, createHmac, randomUUID } from "node:crypto";

const ALGORITHM = "ACS3-HMAC-SHA256";
const CREDENTIAL_PREFIX = "aliyun-ak:v1:";

export interface AliyunAccessKeyCredentials {
  accessKeyId: string;
  accessKeySecret: string;
}

export interface AliyunAcs3SigningInput {
  url: URL;
  method: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  credentials: AliyunAccessKeyCredentials;
  action: string;
  version: string;
  regionId?: string;
  timestamp?: string;
  nonce?: string;
}

/**
 * Keep the credential payload versioned so a future Alibaba credential type can
 * be introduced without making existing provider secrets ambiguous.
 */
export function encodeAliyunAccessKeyCredentials(accessKeyId: string, accessKeySecret: string): string {
  const payload = Buffer.from(
    JSON.stringify({ accessKeyId: accessKeyId.trim(), accessKeySecret: accessKeySecret.trim() }),
    "utf8"
  ).toString("base64url");
  return `${CREDENTIAL_PREFIX}${payload}`;
}

export function decodeAliyunAccessKeyCredentials(value: string): AliyunAccessKeyCredentials {
  const plaintext = value.startsWith("plain:") ? value.slice("plain:".length) : value;
  if (!plaintext.startsWith(CREDENTIAL_PREFIX)) throw new Error("Alibaba AccessKey credentials are not configured.");
  try {
    const parsed = JSON.parse(Buffer.from(plaintext.slice(CREDENTIAL_PREFIX.length), "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const accessKeyId = typeof parsed.accessKeyId === "string" ? parsed.accessKeyId.trim() : "";
    const accessKeySecret = typeof parsed.accessKeySecret === "string" ? parsed.accessKeySecret.trim() : "";
    if (!accessKeyId || !accessKeySecret) throw new Error("missing credentials");
    return { accessKeyId, accessKeySecret };
  } catch {
    throw new Error("Alibaba AccessKey credentials have an invalid format.");
  }
}

export function signAliyunAcs3Request(input: AliyunAcs3SigningInput): Record<string, string> {
  const headers = normalizeHeaders(input.headers ?? {});
  const xAcsDate = normalizeAcsDate(input.timestamp) || currentAcsDate();
  const nonce = input.nonce?.trim() || randomUUID();
  const body = input.body ?? "";
  const bodyHash = sha256(body);

  headers.host = input.url.host;
  headers["x-acs-version"] = input.version.trim();
  headers["x-acs-action"] = input.action.trim();
  headers["x-acs-date"] = xAcsDate;
  headers["x-acs-signature-nonce"] = nonce;
  headers["x-acs-content-sha256"] = bodyHash;
  if (input.regionId?.trim()) headers["x-acs-region-id"] = input.regionId.trim();

  const { canonicalHeaders, signedHeaders } = canonicalizeHeaders(headers);
  const canonicalRequest = [
    input.method.toUpperCase(),
    input.url.pathname || "/",
    canonicalizeQuery(input.url),
    canonicalHeaders,
    signedHeaders,
    bodyHash
  ].join("\n");
  const stringToSign = `${ALGORITHM}\n${sha256(canonicalRequest)}`;
  const signature = createHmac("sha256", input.credentials.accessKeySecret).update(stringToSign, "utf8").digest("hex");

  return {
    ...headers,
    authorization: `${ALGORITHM} Credential=${input.credentials.accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`
  };
}

export function currentAcsDate(now = new Date()): string {
  // ACS3 accepts second precision only. `toISOString()` can contain
  // milliseconds, which would make an otherwise valid signature invalid.
  return now.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function normalizeAcsDate(value?: string): string {
  const trimmed = value?.trim() ?? "";
  return trimmed.replace(/\.\d+Z$/, "Z");
}

export function canonicalizeAliyunQuery(url: URL): string {
  return canonicalizeQuery(url);
}

function normalizeHeaders(input: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!key || value == null) continue;
    result[key.toLowerCase()] = String(value).trim();
  }
  return result;
}

function canonicalizeHeaders(headers: Record<string, string>): { canonicalHeaders: string; signedHeaders: string } {
  const values = new Map<string, string[]>();
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = rawKey.toLowerCase();
    if (!key.startsWith("x-acs-") && key !== "host" && key !== "content-type") continue;
    const entries = values.get(key) ?? [];
    entries.push(rawValue.trim());
    values.set(key, entries);
  }
  const names = [...values.keys()].sort();
  const canonicalHeaders = names.map((name) => `${name}:${(values.get(name) ?? []).sort().join(",")}\n`).join("");
  return { canonicalHeaders, signedHeaders: names.join(";") };
}

function canonicalizeQuery(url: URL): string {
  const entries = [...url.searchParams.entries()].sort(([leftKey, leftValue], [rightKey, rightValue]) => {
    const encodedLeftKey = rfc3986(leftKey);
    const encodedRightKey = rfc3986(rightKey);
    const keyOrder = asciiCompare(encodedLeftKey, encodedRightKey);
    return keyOrder || asciiCompare(rfc3986(leftValue), rfc3986(rightValue));
  });
  return entries.map(([key, value]) => `${rfc3986(key)}=${rfc3986(value)}`).join("&");
}

function asciiCompare(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
