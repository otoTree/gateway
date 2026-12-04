import { REQUEST_CONCURRENCY_LEASE_MS } from "../lib/text-request-timeout.js";
import { PublicApiError } from "../domain/errors.js";
import type { RedisService } from "../redis/redis-service.js";

interface Counter {
  count: number;
  resetAt: number;
}

export class RateLimitService {
  private readonly rpmCounters = new Map<string, Counter>();
  private readonly concurrencyCounters = new Map<string, number>();

  constructor(private readonly redis: RedisService | null = null) {}

  async checkQps(resource: string, limit: number): Promise<void> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new PublicApiError(503, "invalid_qps_configuration", "A positive upstream QPS limit is required.");
    if (this.redis) return this.redis.checkQps(resource, limit);
    const key = `qps:${resource}:${Math.floor(Date.now() / 1000)}`;
    const current = this.rpmCounters.get(key) ?? { count: 0, resetAt: Date.now() + 2000 };
    if (current.count >= limit) throw new PublicApiError(429, "upstream_qps_exceeded", "Upstream Action QPS quota exceeded.");
    current.count++; this.rpmCounters.set(key, current); this.cleanup();
  }

  async checkRpm(tokenId: string, rpm?: number): Promise<void> {
    if (!rpm) return;
    if (this.redis) {
      try {
        await this.redis.checkRpm(tokenId, rpm);
        return;
      } catch (error) {
        if (error instanceof PublicApiError) throw error;
        throw new PublicApiError(503, "coordination_unavailable", "Request coordination service is unavailable.");
      }
    }
    const minute = Math.floor(Date.now() / 60000);
    const key = `${tokenId}:${minute}`;
    const current = this.rpmCounters.get(key) ?? { count: 0, resetAt: Date.now() + 60000 };
    if (current.count >= rpm) {
      throw new PublicApiError(429, "rate_limit_exceeded", "Token minute request limit exceeded.");
    }
    current.count += 1;
    this.rpmCounters.set(key, current);
    this.cleanup();
  }

  async enterConcurrency(tokenId: string, accountId: string, tokenLimit?: number, accountLimit = 64): Promise<() => Promise<void>> {
    if (this.redis) {
      try {
        const lease = await this.redis.acquireConcurrency(tokenId, accountId, tokenLimit ?? 0, accountLimit, REQUEST_CONCURRENCY_LEASE_MS);
        return async () => {
          try {
            await this.redis?.releaseConcurrency(lease);
          } catch {
            // The lease has a TTL, so a failed release cannot block the token permanently.
          }
        };
      } catch (error) {
        if (error instanceof PublicApiError) throw error;
        throw new PublicApiError(503, "coordination_unavailable", "Request coordination service is unavailable.");
      }
    }
    const tokenKey = `token:${tokenId}`;
    const accountKey = `account:${accountId}`;
    const tokenCurrent = this.concurrencyCounters.get(tokenKey) ?? 0;
    const accountCurrent = this.concurrencyCounters.get(accountKey) ?? 0;
    if (tokenLimit && tokenCurrent >= tokenLimit) {
      throw new PublicApiError(429, "concurrency_limit_exceeded", "Token concurrency limit exceeded.");
    }
    if (accountCurrent >= accountLimit) {
      throw new PublicApiError(429, "account_concurrency_limit_exceeded", "Account concurrency limit exceeded.");
    }
    this.concurrencyCounters.set(tokenKey, tokenCurrent + 1);
    this.concurrencyCounters.set(accountKey, accountCurrent + 1);
    return async () => {
      this.concurrencyCounters.set(tokenKey, Math.max((this.concurrencyCounters.get(tokenKey) ?? 1) - 1, 0));
      this.concurrencyCounters.set(accountKey, Math.max((this.concurrencyCounters.get(accountKey) ?? 1) - 1, 0));
    };
  }

  async enterProviderConcurrency(providerId: string, limit?: number): Promise<() => Promise<void>> {
    if (!limit) return async () => undefined;
    if (this.redis) {
      try {
        const lease = await this.redis.acquireResourceConcurrency("provider", providerId, limit, REQUEST_CONCURRENCY_LEASE_MS);
        if (!lease) throw new PublicApiError(429, "provider_concurrency_limit_exceeded", "The provider channel request concurrency limit was reached.");
        return async () => {
          try {
            await this.redis?.releaseResourceConcurrency(lease);
          } catch {
            // Resource leases expire automatically if Redis cannot process the release.
          }
        };
      } catch (error) {
        if (error instanceof PublicApiError) throw error;
        throw new PublicApiError(503, "coordination_unavailable", "Request coordination service is unavailable.");
      }
    }
    const key = `provider:${providerId}`;
    const current = this.concurrencyCounters.get(key) ?? 0;
    if (current >= limit) {
      throw new PublicApiError(429, "provider_concurrency_limit_exceeded", "The provider channel request concurrency limit was reached.");
    }
    this.concurrencyCounters.set(key, current + 1);
    return async () => {
      this.concurrencyCounters.set(key, Math.max((this.concurrencyCounters.get(key) ?? 1) - 1, 0));
    };
  }

  async enterExclusiveOperation(operationId: string, ttlMs = 60 * 60_000): Promise<() => Promise<void>> {
    if (this.redis) {
      try {
        const lease = await this.redis.acquireResourceConcurrency("operation", operationId, 1, ttlMs);
        if (!lease) throw new PublicApiError(409, "operation_in_progress", "The operation is already in progress.");
        return async () => {
          try {
            await this.redis?.releaseResourceConcurrency(lease);
          } catch {
            // The distributed lease expires automatically if Redis cannot process the release.
          }
        };
      } catch (error) {
        if (error instanceof PublicApiError) throw error;
        throw new PublicApiError(503, "coordination_unavailable", "Request coordination service is unavailable.");
      }
    }
    const key = `operation:${operationId}`;
    if ((this.concurrencyCounters.get(key) ?? 0) > 0) {
      throw new PublicApiError(409, "operation_in_progress", "The operation is already in progress.");
    }
    this.concurrencyCounters.set(key, 1);
    return async () => {
      this.concurrencyCounters.delete(key);
    };
  }

  private cleanup() {
    const now = Date.now();
    for (const [key, counter] of this.rpmCounters.entries()) {
      if (counter.resetAt < now) this.rpmCounters.delete(key);
    }
  }
}
