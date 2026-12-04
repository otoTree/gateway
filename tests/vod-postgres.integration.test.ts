import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { openDatabase } from "../src/db/client.js";
import { DatabaseStore } from "../src/repositories/database-store.js";
import { VodRepository } from "../src/repositories/vod-repository.js";
import { BillingService } from "../src/services/billing-service.js";
import { RedisService } from "../src/redis/redis-service.js";

const url = process.env.TEST_VOD_POSTGRES_URL;
const integration = url ? describe : describe.skip;
integration("VOD real PostgreSQL durability", () => {
  it("serializes multi-instance claims, quota admission and idempotency conflicts", async () => {
    const connection = await openDatabase({ ...loadConfig(), databaseUrl: url!, autoMigrate: true });
    try {
      const a = new VodRepository(connection.db); const b = new VodRepository(connection.db); const scope = `test:${randomUUID()}`;
      const row = await a.put("operations", { id: randomUUID(), scope, kind: "operation", status: "queued", data: {} });
      const claims = await Promise.all([a.claim("operations", row.id, "a"), b.claim("operations", row.id, "b")]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      const admissions = await Promise.all(Array.from({ length: 10 }, (_, index) => (index % 2 ? a : b).quota(scope, "shared", `task-${index}`, 1)));
      expect(admissions.filter(Boolean)).toHaveLength(1);
      const quota = (await a.list("events", { scope })).find(r => r.kind === "quota")!;
      const held = (quota.data.tasks as string[])[0]!;
      await a.patch("operations", row.id, { leaseUntil: new Date(0).toISOString() });
      expect(await b.quota(scope, "shared", "another-task", 1)).toBe(false);
      await b.releaseQuota(scope, "shared", held);
      expect(await a.quota(scope, "shared", "another-task", 1)).toBe(true);
      const key = randomUUID(); const records = await Promise.all([a, b].map(r => r.insertOnce("events", { id: randomUUID(), scope, kind: "request", status: "recorded", dedupKey: key, requestHash: "same", data: {} })));
      expect(records.filter(r => r.created)).toHaveLength(1); expect(records[0]!.record.id).toBe(records[1]!.record.id);
      await expect(a.insertOnce("events", { id: randomUUID(), scope, kind: "request", status: "recorded", dedupKey: key, requestHash: "different", data: {} })).rejects.toMatchObject({ code: "idempotency_conflict" });
    } finally { await connection.close(); }
  });
  for (const engine of ["postgres", "redis"] as const) it.skipIf(engine === "redis" && !process.env.TEST_REDIS_URL)(`settles a material operation once with ${engine} billing across service instances`, async () => {
    const config = { ...loadConfig(), databaseUrl: url!, autoMigrate: true, redisUrl: process.env.TEST_REDIS_URL ?? "memory://", redisKeyPrefix: `vod-billing-${randomUUID()}`, billingEngine: engine };
    const connection = await openDatabase(config);
    const redis = engine === "redis" ? await RedisService.connect(config) : null;
    try {
      if (redis) await redis.setBillingBacklogHealth({status:"ok",pendingCount:0,oldestPendingMs:0,checkedAt:new Date().toISOString(),lastError:""});
      const store = new DatabaseStore(connection.db, "vod-integration-test", redis);
      const account = await store.createAccount({ name: "VOD integration", type: "customer", status: "active", billingMode: "prepaid", initialCredits: 100, metadata: {} });
      const token = await store.createApiToken(account.id, { name: "billing", scopes: ["assets:access"], modelAccessMode: "all", allowedAdapterKeys: [], allowedCapabilities: [], assetLibraryAccessMode: "all", allowedAssetLibraryKeys: [], budget: { perRequestCredits: 10, dailyCredits: 50 }, rateLimit: {}, ipAllowlist: [] });
      const repo = new VodRepository(connection.db); const operation = await repo.put("operations", { id: randomUUID(), accountId: account.id, scope: "test", kind: "operation", status: "queued", data: {} });
      const subject = { id: operation.id, accountId: account.id, apiTokenId: token.id, estimatedCredits: 2.125 };
      const a = new BillingService(store, redis, () => undefined, engine); const b = new BillingService(store, redis, () => undefined, engine);
      await a.reserveAssetOperation(subject, token);
      await b.reserveAssetOperation(subject, token);
      await a.settleAssetOperation(subject, true);
      await b.settleAssetOperation(subject, true);
      await a.settleAssetOperation(subject, false); // Durable first terminal decision wins.
      const credit = engine === "redis" ? await redis!.getBillingAccount(account.id) : await store.getCreditAccount(account.id);
      if (engine === "redis") { const snapshot = await redis!.getBillingAccount(account.id); expect(snapshot?.balanceNanos).toBe("97875000000"); expect(snapshot?.reservedNanos).toBe("0"); } else { const snapshot = await store.getCreditAccount(account.id); expect(snapshot?.balanceCredits).toBe(97.875); expect(snapshot?.reservedCredits).toBe(0); }
      const ledger = await store.listLedger(account.id); expect(ledger.filter(r => r.entryType === "capture")).toHaveLength(1);
      expect(ledger.find(r => r.entryType === "capture")?.assetOperationId).toBe(operation.id);
      const free = await repo.put("operations", { id: randomUUID(), accountId: account.id, scope: "test", kind: "operation", status: "queued", data: {} });
      const freeSubject = { ...subject, id: free.id, estimatedCredits: 0 };
      await a.reserveAssetOperation(freeSubject, token); await a.settleAssetOperation(freeSubject, true); await b.settleAssetOperation(freeSubject, true);
      const failed = await repo.put("operations", { id: randomUUID(), accountId: account.id, scope: "test", kind: "operation", status: "queued", data: {} });
      const failedSubject = { ...subject, id: failed.id };
      await a.reserveAssetOperation(failedSubject, token); await a.settleAssetOperation(failedSubject, false); await b.settleAssetOperation(failedSubject, false);
      if (redis) { const snapshot = await redis.getBillingAccount(account.id); expect(snapshot?.balanceNanos).toBe("97875000000"); expect(snapshot?.reservedNanos).toBe("0"); }
      else expect(await store.getCreditAccount(account.id)).toMatchObject({balanceCredits:97.875,reservedCredits:0});
    } finally { await redis?.close(); await connection.close(); }
  });
});
