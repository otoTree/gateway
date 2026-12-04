import { createHash, createHmac } from "node:crypto";

const ALGORITHM = "HMAC-SHA256";
const CREDENTIAL_PREFIX = "volcengine-ak:v1:";

export interface VolcengineAccessKeyCredentials {
  accessKeyId: string;
  accessKeySecret: string;
}

export interface VolcengineSigningInput {
  url: URL;
  method: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  credentials: VolcengineAccessKeyCredentials;
  service: string;
  region: string;
  timestamp?: string;
}

export function encodeVolcengineAccessKeyCredentials(accessKeyId: string, accessKeySecret: string): string {
  const payload = Buffer.from(
    JSON.stringify({ accessKeyId: accessKeyId.trim(), accessKeySecret: accessKeySecret.trim() }),
    "utf8"
  ).toString("base64url");
  return `${CREDENTIAL_PREFIX}${payload}`;
}

export function decodeVolcengineAccessKeyCredentials(value: string): VolcengineAccessKeyCredentials {
  const plaintext = value.startsWith("plain:") ? value.slice("plain:".length) : value;
  if (!plaintext.startsWith(CREDENTIAL_PREFIX)) throw new Error("Volcengine AccessKey credentials are not configured.");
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
    throw new Error("Volcengine AccessKey credentials have an invalid format.");
  }
}

export function signVolcengineRequest(input: VolcengineSigningInput): Record<string, string> {
  const headers = normalizeHeaders(input.headers ?? {});
  const timestamp = normalizeTimestamp(input.timestamp) || currentVolcengineTimestamp();
  const service = input.service.trim();
  const region = input.region.trim();
  if (!service || !region) throw new Error("Volcengine signing service and region are required.");

  const bodyHash = sha256(input.body ?? "");
  headers.host = normalizedHost(input.url.host);
  headers["x-date"] = timestamp;
  headers["x-content-sha256"] = bodyHash;

  const { canonicalHeaders, signedHeaders } = canonicalizeHeaders(headers);
  const canonicalRequest = [
    input.method.toUpperCase(),
    normalizePath(input.url.pathname || "/"),
    canonicalizeQuery(input.url),
    canonicalHeaders,
    signedHeaders,
    bodyHash
  ].join("\n");
  const date = timestamp.slice(0, 8);
  const credentialScope = `${date}/${region}/${service}/request`;
  const stringToSign = [ALGORITHM, timestamp, credentialScope, sha256(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(input.credentials.accessKeySecret, date), region), service), "request");
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  return {
    ...headers,
    authorization: `${ALGORITHM} Credential=${input.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  };
}

export function currentVolcengineTimestamp(now = new Date()): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function normalizeTimestamp(value?: string): string {
  const trimmed = value?.trim() ?? "";
  return /^\d{8}T\d{6}Z$/.test(trimmed) ? trimmed : "";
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
  const names = Object.keys(headers)
    .filter((key) => key === "host" || key === "content-type" || key === "content-md5" || key.startsWith("x-"))
    .sort();
  const canonicalHeaders = names.map((name) => `${name}:${normalizeHeaderValue(name, headers[name])}\n`).join("");
  return { canonicalHeaders, signedHeaders: names.join(";") };
}

function normalizeHeaderValue(name: string, value: string): string {
  const normalized = value.trim().replace(/[ \t]+/g, " ");
  if (name !== "host") return normalized;
  return normalized.replace(/:(80|443)$/, "");
}

function canonicalizeQuery(url: URL): string {
  const entries = [...url.searchParams.entries()].sort(([leftKey, leftValue], [rightKey, rightValue]) => {
    const keyOrder = asciiCompare(rfc3986(leftKey), rfc3986(rightKey));
    return keyOrder || asciiCompare(rfc3986(leftValue), rfc3986(rightValue));
  });
  return entries.map(([key, value]) => `${rfc3986(key)}=${rfc3986(value)}`).join("&");
}

function normalizePath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodePathSegment(decodeURIComponentSafe(segment)))
    .join("/");
}

function encodePathSegment(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizedHost(host: string): string {
  return host.replace(/:(80|443)$/, "");
}

function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function asciiCompare(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key: string | Uint8Array, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}
