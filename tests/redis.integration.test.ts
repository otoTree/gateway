import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { openDatabase, type DatabaseConnection } from "../src/db/client.js";
import { PublicApiError } from "../src/domain/errors.js";
import { DatabaseStore } from "../src/repositories/database-store.js";
import { RedisService } from "../src/redis/redis-service.js";
import { UsageFlushWorker } from "../src/redis/usage-flush-worker.js";
import { BillingReconciliationWorker } from "../src/redis/billing-reconciliation-worker.js";
import { BillingService } from "../src/services/billing-service.js";
import { RateLimitService } from "../src/services/rate-limit-service.js";

const redisUrl = process.env.TEST_REDIS_URL;
const describeRedis = redisUrl ? describe : describe.skip;

describeRedis("Redis production coordination", () => {
  let redis: RedisService;
  let secondRedis: RedisService;
  let prefix: string;

  beforeEach(async () => {
    prefix = `gateway-test-${randomUUID()}`;
    redis = await connectRedis(prefix);
    secondRedis = await connectRedis(prefix);
  });

  afterEach(async () => {
    await Promise.allSettled([redis?.close(), secondRedis?.close()]);
  });

  it("enforces RPM atomically across service instances", async () => {
    const attempts = await Promise.allSettled(
      Array.from({ length: 10 }, (_, index) => (index % 2 === 0 ? redis : secondRedis).checkRpm("token-rpm", 5))
    );

    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(5);
    expect(
      attempts.filter(
        (result) => result.status === "rejected" && result.reason instanceof PublicApiError && result.reason.code === "rate_limit_exceeded"
      )
    ).toHaveLength(5);
  });

  it("releases concurrency leases and expires abandoned leases", async () => {
    const lease = await redis.acquireConcurrency("token-concurrency", "account-concurrency", 1, 1, 100);
    await expect(secondRedis.acquireConcurrency("token-concurrency", "account-concurrency", 1, 1, 100)).rejects.toMatchObject({
      code: "concurrency_limit_exceeded"
    });

    await redis.releaseConcurrency(lease);
    const releasedLease = await secondRedis.acquireConcurrency("token-concurrency", "account-concurrency", 1, 1, 100);
    await secondRedis.releaseConcurrency(releasedLease);

    await redis.acquireConcurrency("token-expiry", "account-expiry", 1, 1, 50);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const replacement = await secondRedis.acquireConcurrency("token-expiry", "account-expiry", 1, 1, 50);
    await secondRedis.releaseConcurrency(replacement);

    const providerLease = await redis.acquireResourceConcurrency("provider", "tencent-image", 1, 100);
    expect(providerLease).not.toBeNull();
    expect(await secondRedis.acquireResourceConcurrency("provider", "tencent-image", 1, 100)).toBeNull();
    await redis.releaseResourceConcurrency(providerLease!);
    const nextProviderLease = await secondRedis.acquireResourceConcurrency("provider", "tencent-image", 1, 100);
    expect(nextProviderLease).not.toBeNull();
    await secondRedis.releaseResourceConcurrency(nextProviderLease!);
  });

  it("reserves daily and monthly budgets atomically", async () => {
    const reserve = async (reservationId: string) => {
      const input = {
        tokenId: "token-budget",
        reservationId,
        estimatedCredits: 2,
        dailyLimit: 10,
        monthlyLimit: 10
      };
      const result = await redis.reserveBudget(input);
      if (result === "needs_initialization") {
        return redis.reserveBudget({ ...input, persistedDailyCredits: 0, persistedMonthlyCredits: 0 });
      }
      return result;
    };
    const attempts = await Promise.allSettled(Array.from({ length: 10 }, (_, index) => reserve(`budget-${index}`)));

    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(5);
    expect(
      attempts.filter(
        (result) => result.status === "rejected" && result.reason instanceof PublicApiError && result.reason.code === "daily_budget_exceeded"
      )
    ).toHaveLength(5);
  });

  it("settles a maximum image reservation down to the actual charge", async () => {
    const initial = {
      tokenId: "image-budget",
      reservationId: "image-reservation",
      estimatedCredits: 6,
      dailyLimit: 10,
      monthlyLimit: 10,
      persistedDailyCredits: 0,
      persistedMonthlyCredits: 0
    };
    await redis.reserveBudget(initial);
    await redis.settleBudgetReservation(initial.tokenId, initial.reservationId, 2);
    await expect(
      redis.reserveBudget({ ...initial, reservationId: "image-reservation-2", estimatedCredits: 8, persistedDailyCredits: undefined, persistedMonthlyCredits: undefined })
    ).resolves.toBe("reserved");
    await expect(
      redis.reserveBudget({ ...initial, reservationId: "image-reservation-3", estimatedCredits: 1, persistedDailyCredits: undefined, persistedMonthlyCredits: undefined })
    ).rejects.toMatchObject({ code: "daily_budget_exceeded" });
  });

  it("retains the original budget period across month boundaries and missing compatibility keys", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-31T23:59:00Z"));
      await redis.reserveBudget({ tokenId: "month-end", reservationId: "january", estimatedCredits: 8,
        dailyLimit: 10, monthlyLimit: 10, persistedDailyCredits: 0, persistedMonthlyCredits: 0 });
      vi.setSystemTime(new Date("2026-02-01T00:01:00Z"));
      await redis.delete(redis.key("budget", "reservation", "january"), redis.key("budget", "period", "january"),
        redis.key("budget", "month-end", "day", "2026-01-31"), redis.key("budget", "month-end", "month", "2026-01"));
      await redis.settleBudgetReservation("month-end", "january", 6);
      expect(await redis.getBudgetReservation("month-end", "january")).toEqual({ day: "2026-01-31", amount: 6, status: "settled" });
      await expect(redis.reserveBudget({ tokenId: "month-end", reservationId: "february", estimatedCredits: 10,
        dailyLimit: 10, monthlyLimit: 10, persistedDailyCredits: 0, persistedMonthlyCredits: 0 })).resolves.toBe("reserved");
      vi.setSystemTime(new Date("2026-01-31T23:59:30Z"));
      await expect(redis.reserveBudget({ tokenId: "month-end", reservationId: "january-over", estimatedCredits: 5,
        dailyLimit: 10, monthlyLimit: 10 })).rejects.toMatchObject({ code: "daily_budget_exceeded" });
    } finally { vi.useRealTimers(); }
  });

  it("rebuilds missing budget totals once under concurrent requests and preserves decimal limits", async () => {
    const day = new Date().toISOString().slice(0, 10);
    const initial = { tokenId: "rebuild", reservationId: "original", estimatedCredits: 0.1, dailyLimit: 0.3, monthlyLimit: 0.3,
      persistedDailyCredits: 0, persistedMonthlyCredits: 0 };
    await redis.reserveBudget(initial);
    await redis.delete(redis.key("budget", "rebuild", "day", day), redis.key("budget", "rebuild", "month", day.slice(0, 7)));
    const attempts = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => (i % 2 ? redis : secondRedis)
      .reserveBudget({ ...initial, reservationId: `parallel-${i}`, persistedDailyCredits: undefined, persistedMonthlyCredits: undefined })));
    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    await redis.settleBudgetReservation("rebuild", "original", 0);
    await expect(redis.reserveBudget({ ...initial, reservationId: "released-space" })).resolves.toBe("reserved");
  });

  it("detects integer overflow before modifying money or the budget journal", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await redis.reserveBudget({ tokenId: "overflow", reservationId: "tiny", estimatedCredits: 0.000000001,
      dailyLimit: 1, monthlyLimit: 1, persistedDailyCredits: 0, persistedMonthlyCredits: 0 });
    const original = { balanceNanos: "-9223372036854775807", reservedNanos: "1", availableNanos: "-9223372036854775808", version: "1" };
    await redis.initializeBillingAccount("overflow", original);
    expect(await redis.applyBillingOperation({ ledgerId: "overflow-op", accountId: "overflow", balanceDeltaNanos: "-2",
      reservedDeltaNanos: "-1", availableDeltaNanos: "-1", requiredAvailableNanos: "0", appliedAt: new Date().toISOString(),
      budgetSettlement: { tokenId: "overflow", reservationId: "tiny", actual: 0.000000002, day } }))
      .toMatchObject({ status: "inconsistent", error: "billing_integer_out_of_range" });
    expect(await redis.getBillingAccount("overflow")).toEqual(original);
    expect(await redis.getBudgetReservation("overflow", "tiny")).toMatchObject({ amount: 0.000000001, status: "reserved" });
  });

  it("changes credit and token budget reserves together and replays a top-up once", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await redis.reserveBudget({ tokenId: "route-token", reservationId: "route-request", estimatedCredits: 2, dailyLimit: 7, monthlyLimit: 7, persistedDailyCredits: 0, persistedMonthlyCredits: 0 });
    await redis.initializeBillingAccount("route-account", { balanceNanos: "20000000000", reservedNanos: "2000000000", availableNanos: "18000000000", version: "1" });
    const operation = { ledgerId: "topup", accountId: "route-account", balanceDeltaNanos: "0", reservedDeltaNanos: "4000000000", availableDeltaNanos: "-4000000000", requiredAvailableNanos: "4000000000", appliedAt: new Date().toISOString(), budgetResize: { tokenId: "route-token", reservationId: "route-request", target: 6, dailyLimit: 7, monthlyLimit: 7, day } };
    expect(await redis.applyBillingOperation({ ...operation, ledgerId: "budget-rejected", budgetResize: { ...operation.budgetResize, target: 8 } })).toMatchObject({ status: "insufficient", error: "monthly_budget_exceeded" });
    expect(await redis.getBillingAccount("route-account")).toMatchObject({ reservedNanos: "2000000000", version: "1" });
    await redis.initializeBillingAccount("poor-route-account", { balanceNanos: "3000000000", reservedNanos: "2000000000", availableNanos: "1000000000", version: "1" });
    expect(await redis.applyBillingOperation({ ...operation, accountId: "poor-route-account", ledgerId: "credit-rejected" })).toMatchObject({ status: "insufficient", error: "insufficient_credits" });
    // Neither refusal changed the budget, so a target of six remains possible.
    expect(await redis.applyBillingOperation(operation)).toMatchObject({ status: "applied", reservedNanos: "6000000000", version: "2" });
    expect(await secondRedis.applyBillingOperation(operation)).toMatchObject({ status: "applied", reservedNanos: "6000000000", version: "2" });
    await redis.settleBudgetReservation("route-token", "route-request", 2);
    await expect(redis.reserveBudget({ tokenId: "route-token", reservationId: "next-route-request", estimatedCredits: 5, dailyLimit: 7, monthlyLimit: 7 })).resolves.toBe("reserved");
  });

  it("fails closed when Redis coordination becomes unavailable", async () => {
    const limiter = new RateLimitService(redis);
    await redis.close();
    await expect(limiter.checkRpm("closed-token", 1)).rejects.toMatchObject({
      statusCode: 503,
      code: "coordination_unavailable"
    });
  });
});

describeRedis("Redis cache and PostgreSQL usage integration", () => {
  let redis: RedisService;
  let database: DatabaseConnection;
  let store: DatabaseStore;

  beforeEach(async () => {
    redis = await connectRedis(`gateway-store-test-${randomUUID()}`);
    const config = loadConfig();
    database = await openDatabase({
      databaseUrl: "pglite://memory",
      databaseMaxConnections: config.databaseMaxConnections,
      autoMigrate: true
    });
    store = new DatabaseStore(database.db, "redis-integration-pepper", redis);
  });

  afterEach(async () => {
    await Promise.allSettled([redis?.close(), database?.close()]);
  });

  it("invalidates catalog caches without caching plaintext provider secrets", async () => {
    const provider = await store.createProvider({
      name: "Redis Provider",
      slug: "redis-provider",
      baseUrl: "https://provider.example.com",
      authMode: "bearer",
      secretRef: "sk-provider-secret",
      commonHeaders: {},
      commonQuery: {},
      status: "available"
    });
    await store.listProviders();
    const cachedRows = await redis.getJson<Array<{ secretRef: string }>>(redis.key("cache", "catalog", "providers"));
    expect(cachedRows?.[0]?.secretRef).not.toContain("sk-provider-secret");

    await store.updateProvider(provider.id, { name: "Updated Redis Provider" });
    expect((await store.listProviders())[0]?.name).toBe("Updated Redis Provider");

    const adapter = await store.createModelAdapter({
      providerId: provider.id,
      adapterKey: "redis-text-model",
      modelKey: "upstream-text-model",
      displayName: "Redis Text Model",
      capability: "text",
      enabled: true,
      endpoint: "/v1/chat/completions",
      method: "POST",
      parameterSchema: {},
      requestMapping: {},
      responseMapping: {},
      poll: {},
      streaming: { mode: "real" },
      rateLimit: {},
      fallback: {}
    });
    const rule = await store.createPricingRule({
      model: adapter.adapterKey,
      capability: "text",
      inputCreditsPerMillionTokens: 1,
      outputCreditsPerMillionTokens: 2,
      status: "active"
    });
    await store.listPricingRules();
    await store.updatePricingRule(rule.id, { outputCreditsPerMillionTokens: 3 });
    expect((await store.findActivePricing(adapter.adapterKey, "text"))?.outputCreditsPerMillionTokens).toBe(3);
  });

  it("keeps primary and backup model prices independent after save, refresh and config events", async () => {
    const provider = await store.createProvider({ name: "Prices", slug: "prices", baseUrl: "https://example.com", authMode: "none", secretRef: "", commonHeaders: {}, commonQuery: {}, status: "available" });
    const model = await store.createModel({ modelKey: "video-pricing", displayName: "Video pricing", capability: "video", enabled: true });
    await store.createModelAdapter({ gatewayModelId: model.id, providerId: provider.id, adapterKey: "backup-route", modelKey: "upstream", displayName: "Video", capability: "video", enabled: true,
      endpoint: "/create", method: "POST", parameterSchema: {}, requestMapping: {}, responseMapping: {}, poll: {}, streaming: {}, rateLimit: {}, fallback: {} });
    await store.createModelAdapter({ gatewayModelId: model.id, providerId: provider.id, adapterKey: "primary-route", modelKey: "upstream-primary", displayName: "Video", capability: "video", enabled: true, priority: 0,
      endpoint: "/create", method: "POST", parameterSchema: {}, requestMapping: {}, responseMapping: {}, poll: {}, streaming: {}, rateLimit: {}, fallback: {} });
    const shared = await store.createPricingRule({ model: "video-pricing", capability: "video", pricingMode: "unit", unitCredits: 1 });
    const specific = await store.createPricingRule({ model: "video-pricing", capability: "video", modelAdapterKey: "backup-route", pricingMode: "token", outputCreditsPerMillionTokens: 42 });
    await store.listPricingRules();
    await store.findActivePricing(shared.model, "video");
    // Reading the backup price must not overwrite the primary model price.
    await store.getPricingRule(specific.id);
    expect((await store.findActivePricing(shared.model, "video"))?.id).toBe(shared.id);
    await store.updatePricingRule(shared.id, { pricingMode: "token", outputCreditsPerMillionTokens: 70, metadata: { note: "saved" } });
    const events = await store.claimConfigChanges("pricing-test", 100);
    for (const event of events) {
      await store.refreshConfigCacheEvent(event);
      await store.completeConfigChange(event.id, "pricing-test");
    }
    const restarted = new DatabaseStore(database.db, "redis-integration-pepper", redis);
    expect(await restarted.findActivePricing(shared.model, "video")).toMatchObject({ id: shared.id, pricingMode: "token", outputCreditsPerMillionTokens: 70, metadata: { note: "saved" } });
    expect(await restarted.findActivePricing(shared.model, "video", "backup-route")).toMatchObject({ id: specific.id, outputCreditsPerMillionTokens: 42 });
    expect((await restarted.listPricingRules()).find((r) => r.id === shared.id)).toMatchObject({ pricingMode: "token", outputCreditsPerMillionTokens: 70 });
  });

  it("caches video tasks by platform and provider task IDs", async () => {
    const account = await store.createAccount({ name: "Task Account", initialCredits: 100 });
    const token = await store.createApiToken(account.id, {
      name: "Task Token",
      scopes: ["tasks:read"],
      allowedAdapterKeys: [],
      allowedCapabilities: ["video"]
    });
    const task = await store.createTask({
      accountId: account.id,
      apiTokenId: token.id,
      apiRequestId: null,
      requestId: "request-task-cache",
      taskType: "video",
      provider: "provider",
      model: "video-model",
      status: "processing",
      providerTaskId: null,
      requestPayload: {},
      responsePayload: null,
      outputs: [],
      errorCode: null,
      errorMessage: null,
      estimatedCredits: 2,
      capturedCredits: 0,
      billingStatus: "reserved",
      billingLedgerId: null,
      pollCount: 0,
      nextPollAt: null,
      startedAt: null,
      finishedAt: null
    });
    await store.updateTask(task.id, { providerTaskId: "upstream-task-123" });

    expect((await store.findTaskForToken(task.id, token.id))?.id).toBe(task.id);
    expect((await store.findTaskForToken("upstream-task-123", token.id))?.id).toBe(task.id);
  });

  it("keeps synchronous text tasks out of Redis and removes legacy task cache entries", async () => {
    const account = await store.createAccount({ name: "Text Cache Account", initialCredits: 100 });
    const token = await store.createApiToken(account.id, {
      name: "Text Cache Token",
      scopes: ["tasks:read"],
      allowedAdapterKeys: [],
      allowedCapabilities: ["text"]
    });
    const task = await store.createTask({
      accountId: account.id,
      apiTokenId: token.id,
      apiRequestId: null,
      requestId: "request-text-cache",
      taskType: "text",
      provider: "provider",
      model: "text-model",
      status: "processing",
      providerTaskId: null,
      requestPayload: { input: "x".repeat(128 * 1024) },
      responsePayload: null,
      outputs: [],
      errorCode: null,
      errorMessage: null,
      estimatedCredits: 2,
      capturedCredits: 0,
      billingStatus: "reserved",
      billingLedgerId: null,
      pollCount: 0,
      nextPollAt: null,
      startedAt: null,
      finishedAt: null
    });
    const idKey = redis.key("cache", "task", "id", task.id);
    const tokenKey = redis.key("cache", "task", "token", token.id, task.id);

    expect(await redis.getJson(idKey)).toBeNull();
    expect(await redis.getJson(tokenKey)).toBeNull();

    await redis.setJson(idKey, task, 60);
    await redis.setJson(tokenKey, task, 60);
    expect((await store.getTask(task.id))?.id).toBe(task.id);
    expect(await redis.getJson(idKey)).toBeNull();
    expect(await redis.getJson(tokenKey)).toBeNull();
  });

  it("flushes one aggregated usage delta per token bucket to PostgreSQL", async () => {
    const account = await store.createAccount({ name: "Usage Account", initialCredits: 100 });
    const token = await store.createApiToken(account.id, {
      name: "Usage Token",
      scopes: ["models:read"],
      allowedAdapterKeys: [],
      allowedCapabilities: ["text"]
    });
    const billing = new BillingService(store, redis);
    await billing.recordUsage(account.id, token.id, 2, 1);
    await billing.recordUsage(account.id, token.id, 3, 2);

    const worker = new UsageFlushWorker(redis, store, 60_000, (error) => {
      throw error;
    });
    await worker.flush();

    const day = new Date().toISOString().slice(0, 10);
    expect(await store.getUsageBucket(token.id, "day", day)).toMatchObject({
      requestCount: 2,
      reservedCredits: 5,
      capturedCredits: 3
    });
  });

  it("atomically reserves one account under concurrent Redis billing load and reconciles PostgreSQL", async () => {
    const account = await store.createAccount({ name: "Concurrent Billing Account", initialCredits: 100 });
    const errors: unknown[] = [];
    const billing = new BillingService(store, redis, (error) => errors.push(error), "redis");
    const worker = new BillingReconciliationWorker(redis, store, 250, 10_000, 10_000, (error) => errors.push(error));
    await worker.initialize();
    worker.start();

    const attempts = await Promise.allSettled(
      Array.from({ length: 1000 }, (_, index) => billing.reserve(account.id, 0.2, `reserve:load:${index}`))
    );
    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(500);
    expect(
      attempts.filter(
        (result) => result.status === "rejected" && result.reason instanceof PublicApiError && result.reason.code === "insufficient_credits"
      )
    ).toHaveLength(500);

    await worker.flush();
    await worker.stop();
    const live = await redis.getBillingAccount(account.id);
    const persisted = await store.getCreditAccount(account.id);
    expect(live).toMatchObject({ balanceNanos: "100000000000", reservedNanos: "100000000000", availableNanos: "0" });
    expect(persisted).toMatchObject({ balanceCredits: 100, reservedCredits: 100, billingVersion: 501 });
    expect((await store.billingPendingStats()).pendingCount).toBe(0);
    expect(errors).toEqual([]);
  }, 30_000);

  it("keeps Redis billing idempotent and recovers an applied dirty operation", async () => {
    const account = await store.createAccount({ name: "Recoverable Billing Account", initialCredits: 50 });
    const errors: unknown[] = [];
    const worker = new BillingReconciliationWorker(redis, store, 250, 10_000, 10_000, (error) => errors.push(error));
    await worker.initialize();
    const billing = new BillingService(store, redis, (error) => errors.push(error), "redis");

    await Promise.all(Array.from({ length: 20 }, () => billing.reserve(account.id, 7, "reserve:redis-idempotent")));
    expect((await redis.getBillingAccount(account.id))?.reservedNanos).toBe("7000000000");
    expect((await store.billingPendingStats()).pendingCount).toBe(1);

    await worker.flush();
    await worker.flush();
    expect(await store.getCreditAccount(account.id)).toMatchObject({ balanceCredits: 50, reservedCredits: 7, billingVersion: 2 });
    expect((await store.listLedger(account.id)).filter((entry) => entry.idempotencyKey === "reserve:redis-idempotent")).toHaveLength(1);
    expect((await store.getBillingMonthlySummary(account.id, new Date().toISOString().slice(0, 7)))?.entryCount).toBe(2);
    expect(errors).toEqual([]);
  });

  it("rejects paid operations before writing a journal row when Redis is unavailable", async () => {
    const account = await store.createAccount({ name: "Unavailable Billing Account", initialCredits: 50 });
    const worker = new BillingReconciliationWorker(redis, store, 250, 10_000, 10_000);
    await worker.initialize();
    const billing = new BillingService(store, redis, () => undefined, "redis");
    const ledgerCount = (await store.listLedger(account.id)).length;

    await redis.close();
    await expect(billing.reserve(account.id, 5, "reserve:redis-unavailable")).rejects.toMatchObject({
      statusCode: 503,
      code: "billing_unavailable"
    });
    expect((await store.listLedger(account.id))).toHaveLength(ledgerCount);
  });

  it("settles credits atomically and resumes task projection after interruption", async () => {
    const account = await store.createAccount({ name: "Settlement Account", initialCredits: 20 });
    const worker = new BillingReconciliationWorker(redis, store, 250, 10_000, 10_000);
    await worker.initialize();
    const billing = new BillingService(store, redis, () => undefined, "redis");
    const task = await store.createTask({
      id: "task_settlement",
      accountId: account.id,
      apiTokenId: null,
      apiRequestId: null,
      requestId: "request_settlement",
      taskType: "image",
      provider: "provider",
      model: "image-model",
      status: "completed",
      providerTaskId: "provider-task-settlement",
      requestPayload: {},
      responsePayload: {},
      outputs: [],
      errorCode: null,
      errorMessage: null,
      estimatedCredits: 10,
      capturedCredits: 0,
      billingStatus: "reserved",
      billingLedgerId: null,
      pollCount: 0,
      nextPollAt: null,
      startedAt: null,
      finishedAt: new Date().toISOString()
    });

    await billing.reserve(account.id, 10, "reserve:settlement", { taskId: task.id });
    await store.createPortraitIfAbsent(`settlement:${task.id}`, account.id, "billing_settlement", { outcome: "capture", actual: 6, idempotencyKey: "capture:settlement" });
    const update = store.updateTask.bind(store);
    const interruption = vi.spyOn(store, "updateTask").mockImplementation(async (taskId, patch) => {
      if (patch.billingStatus === "captured") throw new Error("Process stopped before task projection");
      return update(taskId, patch);
    });
    await expect(billing.capture(task, 6, "capture:settlement")).rejects.toThrow("Process stopped");
    interruption.mockRestore();
    await worker.flush();
    expect(await store.getTask(task.id)).toMatchObject({ billingStatus: "reserved" });
    expect(await redis.getBillingAccount(account.id)).toMatchObject({ reservedNanos: "0" });
    const recoveredBilling = new BillingService(store, redis, () => undefined, "redis");
    await recoveredBilling.repairAppliedTaskBilling();
    // Simulate a restart after selecting capture, while a competing failure tries to refund.
    await Promise.all([billing.release(task), billing.capture(task, 9), billing.capture(task, 6, "capture:settlement")]);
    await worker.flush();
    await worker.stop();

    expect(await redis.getBillingAccount(account.id)).toMatchObject({
      balanceNanos: "14000000000",
      reservedNanos: "0",
      availableNanos: "14000000000",
      version: "3"
    });
    expect(await store.getCreditAccount(account.id)).toMatchObject({
      balanceCredits: 14,
      reservedCredits: 0,
      billingVersion: 3
    });
    const entries = await store.listLedger(account.id);
    expect(entries.filter((entry) => entry.entryType === "capture" && entry.amountCredits === 6)).toHaveLength(1);
    expect(entries.filter((entry) => entry.entryType === "release")).toHaveLength(0);
    expect(entries.find((entry) => entry.entryType === "capture")?.reservedDeltaCredits).toBe(-10);
    expect(await store.getBillingMonthlySummary(account.id, new Date().toISOString().slice(0, 7))).toMatchObject({
      entryCount: 3,
      capturedCredits: 6
    });
  });

  it("releases stale synchronous text tasks without touching asynchronous media tasks", async () => {
    const account = await store.createAccount({ name: "Stale Text Account", initialCredits: 20 });
    const oldTimestamp = new Date(Date.now() - 40 * 60_000).toISOString();
    const textTask = await store.createTask({
      accountId: account.id,
      apiTokenId: null,
      apiRequestId: null,
      requestId: "request-stale-text",
      taskType: "text",
      provider: "provider",
      model: "text-model",
      status: "processing",
      providerTaskId: null,
      requestPayload: {},
      responsePayload: null,
      outputs: [],
      errorCode: null,
      errorMessage: null,
      estimatedCredits: 5,
      capturedCredits: 0,
      billingStatus: "reserved",
      billingLedgerId: null,
      pollCount: 0,
      nextPollAt: null,
      startedAt: oldTimestamp,
      finishedAt: null,
      createdAt: oldTimestamp,
      updatedAt: oldTimestamp
    });
    const imageTask = await store.createTask({
      accountId: account.id,
      apiTokenId: null,
      apiRequestId: null,
      requestId: "request-active-image",
      taskType: "image",
      provider: "provider",
      model: "image-model",
      status: "processing",
      providerTaskId: "provider-image-task",
      requestPayload: {},
      responsePayload: null,
      outputs: [],
      errorCode: null,
      errorMessage: null,
      estimatedCredits: 6,
      capturedCredits: 0,
      billingStatus: "reserved",
      billingLedgerId: null,
      pollCount: 0,
      nextPollAt: null,
      startedAt: oldTimestamp,
      finishedAt: null,
      createdAt: oldTimestamp,
      updatedAt: oldTimestamp
    });
    const billing = new BillingService(store, redis, () => undefined, "redis");
    const worker = new BillingReconciliationWorker(
      redis,
      store,
      250,
      10_000,
      10_000,
      () => undefined,
      (entry) => billing.releaseOrphanReserve(entry),
      (task) => billing.recoverStaleTextTask(task)
    );
    await worker.initialize();
    await billing.reserve(account.id, 5, "reserve:stale-text", { taskId: textTask.id });
    await billing.reserve(account.id, 6, "reserve:active-image", { taskId: imageTask.id });

    await worker.flush();
    await worker.flush();
    await worker.stop();

    expect(await store.getTask(textTask.id)).toMatchObject({
      status: "expired",
      billingStatus: "released",
      errorCode: "text_request_abandoned"
    });
    expect(await store.getTask(imageTask.id)).toMatchObject({ status: "processing", billingStatus: "reserved" });
    expect(await redis.getBillingAccount(account.id)).toMatchObject({ reservedNanos: "6000000000", availableNanos: "14000000000" });
    expect(await store.getCreditAccount(account.id)).toMatchObject({ reservedCredits: 6 });
  });

  it("refreshes an older Redis snapshot from PostgreSQL when switching back from the rollback engine", async () => {
    const account = await store.createAccount({ name: "Rollback Switch Account", initialCredits: 50 });
    const worker = new BillingReconciliationWorker(redis, store, 250, 10_000, 10_000);
    await worker.initialize();
    expect(await redis.getBillingAccount(account.id)).toMatchObject({ balanceNanos: "50000000000", version: "1" });

    await store.adjustCredits(account.id, 5, "postgres rollback adjustment", { idempotencyKey: "adjust:rollback-switch" });
    await worker.initialize();

    expect(await redis.getBillingAccount(account.id)).toMatchObject({
      balanceNanos: "55000000000",
      reservedNanos: "0",
      availableNanos: "55000000000",
      version: "2"
    });
  });

  it("requeues only failed usage deltas without dropping the rest of a drained batch", async () => {
    const bucketKey = new Date().toISOString().slice(0, 10);
    await redis.recordUsage({
      accountId: "account-ok",
      tokenId: "token-ok",
      bucketType: "day",
      bucketKey,
      requestCount: 1,
      reservedCredits: 1,
      capturedCredits: 1
    });
    await redis.recordUsage({
      accountId: "account-fail",
      tokenId: "token-fail",
      bucketType: "day",
      bucketKey,
      requestCount: 1,
      reservedCredits: 2,
      capturedCredits: 0
    });
    const persisted: string[] = [];
    const fakeStore = {
      async upsertUsageBucket(input: { apiTokenId: string }) {
        if (input.apiTokenId === "token-fail") throw new Error("database unavailable");
        persisted.push(input.apiTokenId);
      }
    } as unknown as DatabaseStore;
    const errors: unknown[] = [];
    const worker = new UsageFlushWorker(redis, fakeStore, 60_000, (error) => errors.push(error));

    await worker.flush();
    const requeued = await redis.drainUsageDeltas(10);

    expect(persisted).toEqual(["token-ok"]);
    expect(errors).toHaveLength(1);
    expect(requeued).toHaveLength(1);
    expect(requeued[0]?.tokenId).toBe("token-fail");
  });
});

async function connectRedis(prefix: string): Promise<RedisService> {
  return RedisService.connect({
    redisUrl: redisUrl!,
    redisKeyPrefix: prefix,
    redisCacheTtlSeconds: 60
  });
}
