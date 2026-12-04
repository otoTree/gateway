import { TEXT_REQUEST_RECOVERY_MS } from "../lib/text-request-timeout.js";
import type { GenerationTask } from "../domain/types.js";
import type { DatabaseStore } from "../repositories/database-store.js";

export class TextBillingRecoveryWorker {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(
    private readonly store: DatabaseStore,
    private readonly recover: (task: GenerationTask) => Promise<void>,
    private readonly repair: () => Promise<void>,
    private readonly intervalMs = 30_000,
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
  }

  async flush(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.run().catch(this.onError).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async run(): Promise<void> {
    const cutoff = new Date(Date.now() - TEXT_REQUEST_RECOVERY_MS).toISOString();
    for (const task of await this.store.claimStaleTextTasks(cutoff, 250)) await this.recover(task);
    await this.repair();
  }
}
