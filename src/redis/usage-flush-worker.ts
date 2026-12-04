import type { DatabaseStore } from "../repositories/database-store.js";
import type { RedisService, UsageDelta } from "./redis-service.js";

export class UsageFlushWorker {
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private lastErrorReportedAt = 0;

  constructor(
    private readonly redis: RedisService,
    private readonly store: DatabaseStore,
    private readonly intervalMs: number,
    private readonly onError: (error: unknown) => void
  ) {}

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.intervalMs);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.flushing) await this.flushing;
    for (let index = 0; index < 20; index += 1) {
      let count = 0;
      try {
        count = await this.flushBatch();
      } catch (error) {
        this.reportError(error);
        break;
      }
      if (count === 0) break;
    }
  }

  async flush() {
    if (this.flushing) return this.flushing;
    this.flushing = this.flushBatch()
      .then(() => {
        this.lastErrorReportedAt = 0;
      })
      .catch((error) => this.reportError(error))
      .finally(() => {
        this.flushing = null;
      });
    return this.flushing;
  }

  private async flushBatch(): Promise<number> {
    const deltas = await this.redis.drainUsageDeltas(200);
    if (!deltas.length) return 0;
    let firstError: unknown = null;
    for (let index = 0; index < deltas.length; index += 20) {
      const results = await Promise.allSettled(deltas.slice(index, index + 20).map((delta) => this.persistDelta(delta)));
      const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failed && firstError === null) firstError = failed.reason;
    }
    if (firstError !== null) throw firstError;
    return deltas.length;
  }

  private async persistDelta(delta: UsageDelta) {
    try {
      await this.store.upsertUsageBucket({
        accountId: delta.accountId,
        apiTokenId: delta.tokenId,
        bucketType: delta.bucketType,
        bucketKey: delta.bucketKey,
        requestCount: delta.requestCount,
        reservedCredits: delta.reservedCredits,
        capturedCredits: delta.capturedCredits
      });
    } catch (error) {
      await this.redis.requeueUsageDelta(delta);
      throw error;
    }
  }

  private reportError(error: unknown): void {
    const now = Date.now();
    if (now - this.lastErrorReportedAt < 30_000) return;
    this.lastErrorReportedAt = now;
    this.onError(error);
  }
}
