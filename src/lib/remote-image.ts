import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { IncomingMessage, RequestOptions } from "node:http";
import { PublicApiError } from "../domain/errors.js";

export interface RemoteImageOptions {
  maxBytesPerImage: number;
  maxTotalBytes: number;
  timeoutMs: number;
  allowPrivateNetwork?: boolean;
}

interface DownloadedImage {
  bytes: Buffer;
  mimeType: string;
}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export async function imageUrlsToDataUrls(urls: string[], options: RemoteImageOptions): Promise<string[]> {
  const results: string[] = [];
  let totalBytes = 0;
  for (const source of urls) {
    const image = await downloadImage(new URL(source), options, 0);
    totalBytes += image.bytes.byteLength;
    if (totalBytes > options.maxTotalBytes) {
      throw new PublicApiError(413, "reference_images_too_large", "The combined reference image size exceeds the configured limit.");
    }
    results.push(`data:${image.mimeType};base64,${image.bytes.toString("base64")}`);
  }
  return results;
}

async function downloadImage(url: URL, options: RemoteImageOptions, redirectCount: number): Promise<DownloadedImage> {
  if (redirectCount > 3) {
    throw new PublicApiError(422, "reference_image_redirect_limit", "A reference image exceeded the redirect limit.");
  }
  validateRemoteUrl(url);
  const address = await resolveRemoteAddress(url.hostname, Boolean(options.allowPrivateNetwork));
  const response = await requestImage(url, address, options.timeoutMs);
  const statusCode = response.statusCode ?? 0;

  if (redirectStatuses.has(statusCode)) {
    const location = response.headers.location;
    response.resume();
    if (!location) throw new PublicApiError(422, "reference_image_fetch_failed", "A reference image redirect did not include a location.");
    return downloadImage(new URL(location, url), options, redirectCount + 1);
  }
  if (statusCode < 200 || statusCode >= 300) {
    response.resume();
    throw new PublicApiError(422, "reference_image_fetch_failed", `A reference image returned HTTP ${statusCode}.`);
  }

  const declaredLength = Number(response.headers["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > options.maxBytesPerImage) {
    response.destroy();
    throw new PublicApiError(413, "reference_image_too_large", "A reference image exceeds the configured size limit.");
  }

  const bytes = await readLimitedBody(response, options.maxBytesPerImage);
  const headerType = String(response.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase();
  const mimeType = headerType.startsWith("image/") ? headerType : detectImageMimeType(bytes);
  if (!mimeType) {
    throw new PublicApiError(422, "reference_image_invalid_content", "A reference image URL did not return supported image content.");
  }
  return { bytes, mimeType };
}

function validateRemoteUrl(url: URL) {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PublicApiError(400, "invalid_reference_images", "Reference images must use HTTP or HTTPS URLs.");
  }
  if (url.username || url.password) {
    throw new PublicApiError(400, "invalid_reference_images", "Reference image URLs cannot contain credentials.");
  }
  const hostname = url.hostname.toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw new PublicApiError(400, "reference_image_url_forbidden", "Reference image URLs cannot target local services.");
  }
}

async function resolveRemoteAddress(hostname: string, allowPrivateNetwork: boolean): Promise<{ address: string; family: number }> {
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new PublicApiError(422, "reference_image_fetch_failed", "A reference image hostname could not be resolved.");
  }
  if (!addresses.length) throw new PublicApiError(422, "reference_image_fetch_failed", "A reference image hostname did not resolve.");
  if (!allowPrivateNetwork && addresses.some((entry) => !isPublicAddress(entry.address))) {
    throw new PublicApiError(400, "reference_image_url_forbidden", "Reference image URLs cannot target private or reserved networks.");
  }
  return addresses.find((entry) => entry.family === 4) ?? addresses[0];
}

function requestImage(
  url: URL,
  address: { address: string; family: number },
  timeoutMs: number
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const requestOptions: RequestOptions = {
      protocol: url.protocol,
      hostname: address.address,
      family: address.family,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers: {
        host: url.host,
        accept: "image/*",
        "accept-encoding": "identity",
        "user-agent": "tokenhub-reference-fetch/1.0"
      }
    };
    if (url.protocol === "https:" && isIP(url.hostname) === 0) {
      (requestOptions as RequestOptions & { servername: string }).servername = url.hostname;
    }
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(requestOptions, resolve);
    request.setTimeout(timeoutMs, () => request.destroy(new Error("reference_image_timeout")));
    request.once("error", (error) => {
      const message = error.message === "reference_image_timeout" ? "A reference image download timed out." : "A reference image could not be downloaded.";
      reject(new PublicApiError(422, "reference_image_fetch_failed", message));
    });
    request.end();
  });
}

function readLimitedBody(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    response.on("data", (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.byteLength;
      if (total > maxBytes) {
        response.destroy();
        reject(new PublicApiError(413, "reference_image_too_large", "A reference image exceeds the configured size limit."));
        return;
      }
      chunks.push(bytes);
    });
    response.once("end", () => resolve(Buffer.concat(chunks, total)));
    response.once("error", () => reject(new PublicApiError(422, "reference_image_fetch_failed", "A reference image download was interrupted.")));
  });
}

function detectImageMimeType(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (bytes.length >= 2 && bytes.subarray(0, 2).toString("ascii") === "BM") return "image/bmp";
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = bytes.subarray(8, 12).toString("ascii");
    if (["avif", "avis"].includes(brand)) return "image/avif";
    if (["heic", "heix", "hevc", "hevx", "mif1"].includes(brand)) return "image/heic";
  }
  return null;
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
}

function isPublicIpv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && c <= 2) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function isPublicIpv6(address: string): boolean {
  const bytes = ipv6Bytes(address);
  if (!bytes) return false;
  if (bytes.every((byte) => byte === 0)) return false;
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return false;
  if ((bytes[0] & 0xfe) === 0xfc) return false;
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return false;
  if (bytes[0] === 0xff) return false;
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return false;
  const mappedIpv4 = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  if (mappedIpv4) return isPublicIpv4(bytes.slice(12).join("."));
  return true;
}

function ipv6Bytes(address: string): number[] | null {
  const normalized = address.toLowerCase().split("%")[0];
  const doubleColon = normalized.indexOf("::");
  if (doubleColon !== normalized.lastIndexOf("::")) return null;
  const [leftRaw, rightRaw = ""] = doubleColon >= 0 ? [normalized.slice(0, doubleColon), normalized.slice(doubleColon + 2)] : [normalized, ""];
  const left = ipv6Groups(leftRaw);
  const right = ipv6Groups(rightRaw);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if ((doubleColon < 0 && missing !== 0) || (doubleColon >= 0 && missing < 1)) return null;
  const groups = [...left, ...Array.from({ length: Math.max(missing, 0) }, () => 0), ...right];
  if (groups.length !== 8) return null;
  return groups.flatMap((group) => [(group >> 8) & 0xff, group & 0xff]);
}

function ipv6Groups(value: string): number[] | null {
  if (!value) return [];
  const parts = value.split(":");
  const groups: number[] = [];
  for (const part of parts) {
    if (part.includes(".")) {
      if (!isPublicIpv4Shape(part)) return null;
      const octets = part.split(".").map(Number);
      groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function isPublicIpv4Shape(address: string): boolean {
  const parts = address.split(".").map(Number);
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255);
}
