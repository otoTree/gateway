import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export function createRawToken(): string {
  return `sk-gw-${randomBytes(32).toString("base64url")}`;
}

export function hashToken(rawToken: string, pepper: string): string {
  return createHmac("sha256", pepper).update(rawToken).digest("hex");
}

export function tokenPrefix(rawToken: string): string {
  return rawToken.slice(0, 18);
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
