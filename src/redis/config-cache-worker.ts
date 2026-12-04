import { randomUUID } from "node:crypto";
import type { DatabaseStore } from "../repositories/database-store.js";

export class ConfigCacheWorker {
  private readonly owner = randomUUID();
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private lastErrorReportedAt = 0;

  constructor(
    private readonly store: DatabaseStore,
    private readonly intervalMs = 250,
    private readonly onError: (error: unknown) => void = () => undefined
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.running) await this.running;
    for (let index = 0; index < 20; index += 1) {
      const before = await this.store.configChangeOutboxStats();
      if (before.pendingCount === 0) break;
      await this.flush();
    }
  }

  async flush(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.run()
      .catch((error) => {
        const now = Date.now();
        if (now - this.lastErrorReportedAt >= 30_000) {
          this.lastErrorReportedAt = now;
          this.onError(error);
        }
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  async health(): Promise<{ pendingCount: number; oldestPendingMs: number; cache: ReturnType<DatabaseStore["configCacheStats"]> }> {
    return { ...(await this.store.configChangeOutboxStats()), cache: this.store.configCacheStats() };
  }

  private async run(): Promise<void> {
    const events = await this.store.claimConfigChanges(this.owner, 100, Math.max(this.intervalMs * 10, 5_000));
    for (const event of events) {
      try {
        await this.store.refreshConfigCacheEvent(event);
        await this.store.completeConfigChange(event.id, this.owner);
      } catch (error) {
        await this.store.failConfigChange(event.id, this.owner, error);
      }
    }
  }
}
