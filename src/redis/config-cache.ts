import type { RedisService } from "./redis-service.js";

export class ConfigCache {
  private readonly flights = new Map<string, Promise<unknown>>();
  private hits = 0;
  private misses = 0;
  private coalesced = 0;
  private failures = 0;

  constructor(private readonly redis: RedisService | null, private readonly enabled = true) {}

  async load<T>(key: string, loader: () => Promise<T>, ttlSeconds?: number): Promise<T> {
    if (!this.redis || !this.enabled || !key) return loader();
    try {
      const cached = await withTimeout(this.redis.getJson<T>(key), 100);
      if (cached !== null) {
        this.hits += 1;
        return cached;
      }
      this.misses += 1;
    } catch {
      this.failures += 1;
      return loader();
    }
    const existing = this.flights.get(key);
    if (existing) {
      this.coalesced += 1;
      return (await existing) as T;
    }
    const flight = loader()
      .then(async (value) => {
        if (value !== null && value !== undefined) {
          const base = ttlSeconds ?? this.redis!.cacheTtlSeconds;
          const jitter = ttlSeconds === undefined ? Math.floor((Math.random() - 0.5) * Math.max(2, base * 0.2)) : 0;
          try {
            await withTimeout(this.redis!.setJson(key, value, Math.max(1, base + jitter)), 100);
          } catch {
            // PostgreSQL remains authoritative when the cache is unavailable.
          }
        }
        return value;
      })
      .finally(() => this.flights.delete(key));
    this.flights.set(key, flight);
    return flight;
  }

  stats() {
    return { hits: this.hits, misses: this.misses, coalesced: this.coalesced, failures: this.failures };
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("config cache operation timed out")), timeoutMs);
        timer.unref();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
