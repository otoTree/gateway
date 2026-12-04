import { loadConfig } from "../src/config/env.js";
import { openDatabase } from "../src/db/client.js";
import { DatabaseStore } from "../src/repositories/database-store.js";
import { RedisService } from "../src/redis/redis-service.js";
import { BillingReconciliationWorker } from "../src/redis/billing-reconciliation-worker.js";
import { BillingService } from "../src/services/billing-service.js";

const apply = process.argv.includes("--apply");
const config = loadConfig();
const database = await openDatabase({ ...config, autoMigrate: true });
let redis: RedisService | null = null;
try {
  redis = config.redisUrl === "memory://" ? null : await RedisService.connect(config);
  const store = new DatabaseStore(database.db, config.tokenPepper, redis);
  const cutoff = new Date(Date.now() - 5 * 60_000).toISOString();
  const [pending, stale, mismatches] = await Promise.all([
    store.listPendingLedger(10_000),
    store.listStaleTextTasks(cutoff, 10_000),
    store.listAppliedTaskBillingMismatches(10_000)
  ]);
  const pendingProjections = config.billingEngine === "redis" && redis ? await redis.pendingSettlementProjections(10_000) : [];
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", pendingLedger: pending.length, staleTextTasks: stale.length, taskBillingMismatches: mismatches.length, pendingSettlementProjections: pendingProjections.length }));
  if (!apply) process.exitCode = pending.length || stale.length || mismatches.length || pendingProjections.length ? 2 : 0;
  if (apply) {
    const billing = new BillingService(store, redis, (error) => console.error("billing recovery error", error), config.billingEngine);
    if (config.billingEngine === "redis" && redis) {
      const worker = new BillingReconciliationWorker(
        redis,
        store,
        250,
        config.billingPendingLimit,
        config.billingOldestPendingLimitMs,
        (error) => console.error("billing reconciliation error", error),
        (entry) => billing.releaseOrphanReserve(entry),
        (task) => billing.recoverStaleTextTask(task),
        () => billing.repairAppliedTaskBilling().then(() => undefined)
      );
      await worker.initialize();
      await worker.flush();
    } else {
      for (const task of await store.claimStaleTextTasks(cutoff, 10_000)) await billing.recoverStaleTextTask(task);
      await billing.repairAppliedTaskBilling(10_000);
    }
  }
} finally {
  await redis?.close();
  await database.close();
}
