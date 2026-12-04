import { TEXT_REQUEST_RECOVERY_MS } from "../lib/text-request-timeout.js";
import { randomUUID } from "node:crypto";
import type { Account, CreditLedgerEntry, GenerationTask } from "../domain/types.js";
import { addNanos, creditsToNanos, nanosToCreditString } from "../lib/credits.js";
import { nowIso } from "../lib/ids.js";
import type { DatabaseStore } from "../repositories/database-store.js";
import type { BillingDirtyOperation, RedisService } from "./redis-service.js";

export class BillingReconciliationWorker {
  private readonly owner = randomUUID();
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private lastPendingScanAt = 0;
  private lastOrphanScanAt = 0;
  private lastStaleTextScanAt = 0;
  private lastErrorReportedAt = 0;

  constructor(
    private readonly redis: RedisService,
    private readonly store: DatabaseStore,
    private readonly intervalMs = 250,
    private readonly pendingLimit = 10_000,
    private readonly oldestPendingLimitMs = 10_000,
    private readonly onError: (error: unknown) => void = () => undefined,
    private readonly releaseOrphan?: (entry: CreditLedgerEntry) => Promise<void>,
    private readonly recoverStaleTextTask?: (task: GenerationTask) => Promise<void>,
    private readonly repairAppliedTaskBilling?: () => Promise<void>
  ) {}

  async initialize(): Promise<void> {
    if (!(await this.redis.tryAcquireBillingLeader(this.owner, 30_000))) return;
    const credits = await this.store.listCreditAccounts();
    for (let index = 0; index < credits.length; index += 250) {
      if (!(await this.redis.tryAcquireBillingLeader(this.owner, 30_000))) return;
      await Promise.all(credits.slice(index, index + 250).map((credit) => this.synchronizeAccount(credit.accountId)));
    }
    await this.replayPending(10_000);
    await this.flushOwnedBatch();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.flushing) await this.flushing;
    for (let index = 0; index < 20; index += 1) {
      if (!(await this.redis.tryAcquireBillingLeader(this.owner, 5_000))) break;
      const before = await this.store.billingPendingStats();
      if (before.pendingCount === 0) break;
      await this.replayPending(1000);
      await this.flushOwnedBatch();
    }
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.runFlush()
      .then(() => {
        this.lastErrorReportedAt = 0;
      })
      .catch((error) => this.reportError(error))
      .finally(() => {
        this.flushing = null;
      });
    return this.flushing;
  }

  private async runFlush(): Promise<void> {
    if (!(await this.redis.tryAcquireBillingLeader(this.owner, 5_000))) return;
    const now = Date.now();
    if (now - this.lastPendingScanAt >= 1_000) {
      this.lastPendingScanAt = now;
      await this.replayPending(1000);
    }
    await this.flushOwnedBatch();
    if (this.releaseOrphan && now - this.lastOrphanScanAt >= 60_000) {
      this.lastOrphanScanAt = now;
      const cutoff = new Date(now - 5 * 60_000).toISOString();
      for (const entry of await this.store.findOrphanReserveLedger(cutoff, 100)) await this.releaseOrphan(entry);
    }
    if (this.recoverStaleTextTask && now - this.lastStaleTextScanAt >= 30_000) {
      this.lastStaleTextScanAt = now;
      const cutoff = new Date(now - TEXT_REQUEST_RECOVERY_MS).toISOString();
      for (const task of await this.store.claimStaleTextTasks(cutoff, 250)) await this.recoverStaleTextTask(task);
    }
    if (this.repairAppliedTaskBilling) await this.repairAppliedTaskBilling();
  }

  private async flushOwnedBatch(): Promise<void> {
    const operations = await this.redis.drainBillingOperations(1000);
    try {
      if (operations.length) {
        await this.store.reconcileBillingEntries(operations.map(reconciliationEntry));
        await this.redis.markBillingOperationsReconciled(operations.map((operation) => operation.ledgerId));
      }
      const stats = await this.store.billingPendingStats();
      const degraded = stats.pendingCount > this.pendingLimit || stats.oldestPendingMs > this.oldestPendingLimitMs;
      await this.redis.setBillingBacklogHealth({
        status: degraded ? "degraded" : "ok",
        pendingCount: stats.pendingCount,
        oldestPendingMs: stats.oldestPendingMs,
        checkedAt: nowIso(),
        lastError: degraded ? "billing reconciliation backlog exceeded its safety threshold" : ""
      });
    } catch (error) {
      await this.redis.requeueBillingOperations(operations.map((operation) => operation.ledgerId));
      throw error;
    }
  }

  private async replayPending(limit: number): Promise<void> {
    const pending = await this.store.listPendingLedger(limit);
    if (!pending.length) return;
    const accounts = new Map((await this.store.listAccounts()).map((account) => [account.id, account]));
    for (const entry of pending) {
      try {
        await this.replayEntry(entry, accounts.get(entry.accountId));
      } catch (error) {
        await this.store.markLedgerAttempt(entry.id, error instanceof Error ? error.message : "billing replay failed");
        throw error;
      }
    }
  }

  private async replayEntry(entry: CreditLedgerEntry, account: Account | undefined): Promise<void> {
    if (!account) {
      await this.store.markLedgerFailed(entry.id, "credit account owner is missing");
      return;
    }
    await this.initializeAccount(entry.accountId);
    const balanceDelta = creditsToNanos(entry.balanceDeltaCredits);
    const reservedDelta = creditsToNanos(entry.reservedDeltaCredits);
    const requiredAvailable =
      entry.entryType === "reserve" && account.billingMode === "prepaid"
        ? reservedDelta
        : entry.entryType === "adjustment" && balanceDelta < 0n
          ? -balanceDelta
          : 0n;
    const result = await this.redis.applyBillingOperation({
      ledgerId: entry.id,
      accountId: entry.accountId,
      balanceDeltaNanos: balanceDelta.toString(),
      reservedDeltaNanos: reservedDelta.toString(),
      availableDeltaNanos: addNanos(balanceDelta, -reservedDelta).toString(),
      requiredAvailableNanos: requiredAvailable.toString(),
      appliedAt: entry.appliedAt ?? nowIso(),
      ...(entry.metadata.budgetReserve ? { budgetReserve: entry.metadata.budgetReserve as NonNullable<import("./redis-service.js").BillingOperationInput["budgetReserve"]> } : {}),
      ...(entry.metadata.budgetResize ? { budgetResize: entry.metadata.budgetResize as NonNullable<import("./redis-service.js").BillingOperationInput["budgetResize"]> } : {}),
      ...(entry.metadata.budgetSettlement ? { budgetSettlement: entry.metadata.budgetSettlement as NonNullable<import("./redis-service.js").BillingOperationInput["budgetSettlement"]> } : {}),
      ...(entry.metadata.taskSettlement ? { taskSettlement: entry.metadata.taskSettlement as NonNullable<import("./redis-service.js").BillingOperationInput["taskSettlement"]> } : {})
    });
    if (result.status === "insufficient" || result.status === "inconsistent") {
      await this.store.markLedgerFailed(entry.id, result.error || result.status);
      return;
    }
    if (result.status === "uninitialized") throw new Error(`billing account ${entry.accountId} could not be initialized`);
  }

  private async initializeAccount(accountId: string): Promise<void> {
    const credit = await this.store.getCreditAccount(accountId);
    if (!credit) throw new Error(`credit account ${accountId} is missing`);
    const balance = creditsToNanos(credit.balanceCredits);
    const reserved = creditsToNanos(credit.reservedCredits);
    await this.redis.initializeBillingAccount(accountId, {
      balanceNanos: balance.toString(),
      reservedNanos: reserved.toString(),
      availableNanos: addNanos(balance, -reserved).toString(),
      version: String(credit.billingVersion)
    });
  }

  private async synchronizeAccount(accountId: string): Promise<void> {
    const credit = await this.store.getCreditAccount(accountId);
    if (!credit) throw new Error(`credit account ${accountId} is missing`);
    const balance = creditsToNanos(credit.balanceCredits);
    const reserved = creditsToNanos(credit.reservedCredits);
    const persisted = {
      balanceNanos: balance.toString(),
      reservedNanos: reserved.toString(),
      availableNanos: addNanos(balance, -reserved).toString(),
      version: String(credit.billingVersion)
    };
    const live = await this.redis.getBillingAccount(accountId);
    if (!live) {
      await this.redis.initializeBillingAccount(accountId, persisted);
      return;
    }
    const liveVersion = BigInt(live.version);
    const persistedVersion = BigInt(persisted.version);
    if (liveVersion === persistedVersion) {
      if (live.balanceNanos !== persisted.balanceNanos || live.reservedNanos !== persisted.reservedNanos || live.availableNanos !== persisted.availableNanos) {
        throw new Error(`billing account ${accountId} has conflicting snapshots at version ${live.version}`);
      }
      return;
    }
    const pending = await this.store.listPendingLedger(1, accountId);
    if (liveVersion < persistedVersion && pending.length === 0) {
      await this.redis.replaceBillingAccount(accountId, persisted);
      return;
    }
    if (liveVersion > persistedVersion && pending.length > 0) return;
    throw new Error(`billing account ${accountId} version mismatch: redis=${live.version}, postgres=${persisted.version}`);
  }

  private reportError(error: unknown): void {
    const now = Date.now();
    if (now - this.lastErrorReportedAt < 30_000) return;
    this.lastErrorReportedAt = now;
    this.onError(error);
    if (!this.redis.isReady()) return;
    void this.redis
      .setBillingBacklogHealth({
        status: "degraded",
        pendingCount: 0,
        oldestPendingMs: 0,
        checkedAt: nowIso(),
        lastError: error instanceof Error ? error.message.slice(0, 500) : "billing reconciliation failed"
      })
      .catch(() => undefined);
  }
}

function reconciliationEntry(operation: BillingDirtyOperation) {
  return {
    ledgerId: operation.ledgerId,
    accountId: operation.accountId,
    balanceDeltaCredits: nanosToCreditString(operation.balanceDeltaNanos),
    reservedDeltaCredits: nanosToCreditString(operation.reservedDeltaNanos),
    balanceAfterCredits: nanosToCreditString(operation.balanceNanos),
    reservedAfterCredits: nanosToCreditString(operation.reservedNanos),
    accountVersion: Number(operation.version),
    appliedAt: operation.appliedAt
  };
}
