import type { Provider } from "../domain/types.js";

export const TEXT_REQUEST_TIMEOUT_MS = 30 * 60_000;
export const TEXT_REQUEST_RECOVERY_MS = TEXT_REQUEST_TIMEOUT_MS + 2 * 60_000;
export const REQUEST_CONCURRENCY_LEASE_MS = TEXT_REQUEST_TIMEOUT_MS + 60_000;
export function textRequestTimeout(provider: Provider): number {
  const value = Number(provider.config.requestTimeoutMs ?? TEXT_REQUEST_TIMEOUT_MS);
  return Number.isSafeInteger(value) && value >= 1 && value <= TEXT_REQUEST_TIMEOUT_MS ? value : TEXT_REQUEST_TIMEOUT_MS;
}
