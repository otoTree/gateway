import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client.js";
import { MemoryStore } from "../src/repositories/memory-store.js";
import { DatabaseStore } from "../src/repositories/database-store.js";
import { RedisService } from "../src/redis/redis-service.js";
import { loadConfig } from "../src/config/env.js";
import type { Capability, GatewayModel } from "../src/domain/types.js";

async function routes(store: MemoryStore | DatabaseStore, capability: Capability) {
  const prefix = randomUUID();
  const provider = await store.createProvider({ name: prefix, slug: prefix, baseUrl: "https://example.invalid", authMode: "none", secretRef: "", commonHeaders: {}, commonQuery: {}, status: "available" });
  const createModel = (suffix: string) => store.createModel({ modelKey: `${prefix}-${suffix}`, displayName: suffix, capability, enabled: true });
  const source = await createModel("source");
  const target = await createModel("target");
  const add = (model: GatewayModel, key: string, priority?: number) => store.createModelAdapter({ gatewayModelId: model.id, providerId: provider.id, adapterKey: `${prefix}-${key}`, modelKey: "upstream", displayName: "route", capability, enabled: true, priority, endpoint: "/create", method: "POST", parameterSchema: {}, requestMapping: {}, responseMapping: {}, poll: {}, streaming: {}, rateLimit: {}, fallback: {} });
  return { source, target, add, route: await add(source, "route"), backup: await add(target, "backup", 500) };
}

describe("model association persistence", () => {
  it.each(["text", "image", "video"] as const)("keeps %s prices, reservations and historical route IDs through snapshot reload", async (capability) => {
    const dir = await mkdtemp(join(tmpdir(), "model-association-"));
    try {
      const file = join(dir, "snapshot.json");
      const store = new MemoryStore("test-pepper", file);
      const f = await routes(store, capability);
      const price = store.createPricingRule({ model: f.source.modelKey, modelAdapterKey: f.route.adapterKey, capability, pricingMode: "token", outputCreditsPerMillionTokens: 70, minimumCredits: 0.1, metadata: { videoReserveCreditsPerSecond: 0.8, videoTokenPricing: { "480p": { withoutVideoInput: 70, withVideoInput: 42 } } } });
      const history = store.createTask({ accountId: "historical-account", apiTokenId: null, apiRequestId: null, requestId: "history", taskType: capability, provider: "provider", model: f.source.modelKey, modelAdapterKey: f.route.adapterKey, status: "completed", providerTaskId: "accepted", requestPayload: {}, responsePayload: {}, outputs: [], errorCode: null, errorMessage: null, estimatedCredits: 4, capturedCredits: 3, pricingRuleSnapshot: price, billingStatus: "captured", billingLedgerId: null, pollCount: 1, nextPollAt: null, startedAt: null, finishedAt: null });
      store.updateModelAdapter(f.route.adapterKey, { gatewayModelId: f.target.id });
      expect(store.models.has(f.source.modelKey)).toBe(false);
      expect(store.modelAdaptersForModel(f.target.id).map((r) => r.adapterKey)).toEqual([f.backup.adapterKey, f.route.adapterKey]);
      expect(store.pricingRules.get(price.id)).toEqual({ ...price, model: f.target.modelKey, updatedAt: expect.any(String) });
      const moved = new MemoryStore("test-pepper", file);
      expect(moved.pricingRules.get(price.id)?.metadata).toEqual(price.metadata);
      expect(moved.generationTasks.get(history.id)).toEqual(history);
      moved.deleteModelAdapter(f.route.adapterKey);
      moved.deleteModelAdapter(f.backup.adapterKey);
      const deleted = new MemoryStore("test-pepper", file);
      expect(deleted.models.size).toBe(0);
      expect(deleted.generationTasks.get(history.id)?.modelAdapterKey).toBe(history.modelAdapterKey);
      expect(deleted.generationTasks.get(history.id)?.pricingRuleSnapshot).toEqual(price);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

for (const databaseUrl of ["pglite://memory", ...(process.env.TEST_ROUTING_DATABASE_URL ? [process.env.TEST_ROUTING_DATABASE_URL] : [])]) {
  describe(`model association transactions (${databaseUrl.startsWith("pglite") ? "PGlite" : "PostgreSQL"})`, () => {
    it("rolls back a move/cleanup and invalidates cached prices and token grants only after commit", async () => {
      const db = await openDatabase({ databaseUrl, databaseMaxConnections: 4, autoMigrate: true });
      const redis = process.env.TEST_REDIS_URL
        ? await RedisService.connect({ ...loadConfig(), redisUrl: process.env.TEST_REDIS_URL, redisKeyPrefix: `association-${randomUUID()}` })
        : null;
      try {
        const store = new DatabaseStore(db.db, "test-pepper", redis);
        const f = await routes(store, "video");
        const price = await store.createPricingRule({ model: f.source.modelKey, capability: "video", modelAdapterKey: f.route.adapterKey, metadata: { videoReserveCreditsPerSecond: 0.8 } });
        const account = await store.createAccount({ name: "test", initialCredits: 10 });
        const token = await store.createApiToken(account.id, { name: "test", scopes: [], allowedAdapterKeys: [f.source.modelKey, f.target.modelKey], allowedCapabilities: ["video"], rateLimit: {}, budget: {}, ipAllowlist: [] });
        await store.getModel(f.source.modelKey); await store.listModelAdapters(); await store.getPricingRule(price.id); await store.findTokenByHash(token.tokenHash);
        await expect(store.transaction(async (tx) => {
          await tx.updateModelAdapter(f.route.adapterKey, { gatewayModelId: f.target.id });
          throw new Error("rollback");
        })).rejects.toThrow("rollback");
        expect(await store.getModel(f.source.modelKey)).not.toBeNull();
        expect(await store.getPricingRule(price.id)).toEqual(price);
        expect((await store.getModelAdapter(f.route.adapterKey))?.gatewayModelId).toBe(f.source.id);
        await store.updateModelAdapter(f.route.adapterKey, { gatewayModelId: f.target.id });
        expect(await store.getModel(f.source.modelKey)).toBeNull();
        expect((await store.getPricingRule(price.id))?.model).toBe(f.target.modelKey);
        expect((await store.findTokenByHash(token.tokenHash))?.allowedAdapterKeys).toEqual([f.target.modelKey]);
        expect((await store.getCreditAccount(account.id))?.balanceCredits).toBe(10);
      } finally { await redis?.close(); await db.close(); }
    });

    if (!databaseUrl.startsWith("pglite")) it("serializes opposing route moves and concurrent additions without deleting occupied models", async () => {
      const db = await openDatabase({ databaseUrl, databaseMaxConnections: 4, autoMigrate: true });
      try {
        const store = new DatabaseStore(db.db, "test-pepper");
        const f = await routes(store, "text");
        const retained = await f.add(f.source, "retained");
        await f.add(f.target, "target-retained");
        const results = await Promise.allSettled([
          store.updateModelAdapter(f.route.adapterKey, { gatewayModelId: f.target.id }),
          store.updateModelAdapter(f.backup.adapterKey, { gatewayModelId: f.source.id })
        ]);
        expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(await store.getModel(f.source.modelKey)).not.toBeNull();
        expect(await store.getModel(f.target.modelKey)).not.toBeNull();
        await Promise.all([store.deleteModelAdapter(retained.adapterKey), f.add(f.source, "concurrent")]);
        expect((await store.modelAdaptersForModel(f.source.id))).toHaveLength(2);
        expect(await store.getModel(f.source.modelKey)).not.toBeNull();
      } finally { await db.close(); }
    });
  });
}
