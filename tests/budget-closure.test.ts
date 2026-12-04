import { describe, expect, it, vi } from "vitest";
import fastify from "fastify";
import type { AddressInfo } from "node:net";
import { buildServer } from "../src/server.js";
import { loadConfig } from "../src/config/env.js";
import { SCOPES } from "../src/domain/scopes.js";

const redisUrl = process.env.TEST_MEDIA_REDIS_URL ?? process.env.TEST_REDIS_URL;
const describeRedis = redisUrl ? describe : describe.skip;

async function fixture(capability: "image" | "video", credits = 30, budget: Partial<Record<string, number>> = {}) {
  const calls: Array<{ channel: string; body: Record<string, unknown>; method: string }> = [];
  let rejection = 503;
  let ambiguous = false;
  let missingId = false;
  let acceptedError = false;
  let final = "succeeded";
  let usage: number | null = 2_000_000;
  const upstream = fastify();
  upstream.post("/:channel/create", async (req, reply) => {
    const channel = (req.params as { channel: string }).channel;
    calls.push({ channel, body: req.body as Record<string, unknown>, method: "POST" });
    if (channel === "a" && ambiguous) { reply.hijack(); req.raw.socket.destroy(); return; }
    if (channel === "a" && missingId) return { status: "queued" };
    if (channel === "a" && acceptedError) return reply.code(503).send({ id: "accepted-a", status: "queued", error: { message: "Envelope failed after acceptance" } });
    if (channel === "a" && rejection) return reply.code(rejection).send({ error: { code: "busy", message: "busy" } });
    return { id: `accepted-${channel}`, status: "queued" };
  });
  upstream.get("/:channel/tasks/:id", async (req) => {
    const channel = (req.params as { channel: string }).channel;
    calls.push({ channel, body: {}, method: "GET" });
    return { id: `accepted-${channel}`, status: final, duration: 3, usage: usage === null ? {} : { completion_tokens: usage, total_tokens: usage }, data: [{ url: `https://cdn.example/${capability}` }] };
  });
  await upstream.listen({ host: "127.0.0.1", port: 0 });
  const port = (upstream.server.address() as AddressInfo).port;
  const built = await buildServer({ ...loadConfig(), nodeEnv: "test", databaseUrl: "pglite://memory", redisUrl: redisUrl ?? "memory://", billingEngine: "redis", redisKeyPrefix: `media-routing-${crypto.randomUUID()}`, autoMigrate: true });
  const { store, app } = built;
  const providers = await Promise.all(["a", "b"].map((channel) => store.createProvider({ name: channel, slug: channel, baseUrl: `http://127.0.0.1:${port}/${channel}`, authMode: "none", secretRef: "", commonHeaders: {}, commonQuery: {}, status: "available" })));
  const model = await store.createModel({ modelKey: "shared-media", displayName: "Shared media", capability, enabled: true });
  const routes = [];
  for (const [i, provider] of providers.entries()) routes.push(await store.createModelAdapter({ gatewayModelId: model.id, providerId: provider.id, adapterKey: `route-${i}`, modelKey: `upstream-${i}`, displayName: "route", capability, enabled: true, priority: i * 10, assetLibraryId: null, endpoint: "/create", method: "POST", parameterSchema: {}, requestMapping: { strategy: capability === "video" ? "generic-async-video" : "openai-images-async", modelPath: "$.model" }, responseMapping: { taskIdPath: "$.id", statusPath: "$.status", outputPath: "$.data" }, poll: { endpoint: "/tasks/{taskId}", method: "GET", statusPath: "$.status", outputPath: "$.data" }, streaming: {}, rateLimit: {}, fallback: {} }));
  await store.createPricingRule({ model: model.modelKey, capability, pricingMode: "unit", billingUnit: capability === "image" ? "image" : "second", unitCredits: 1 });
  await store.createPricingRule({ model: model.modelKey, capability, modelAdapterKey: routes[1]!.adapterKey, pricingMode: "unit", billingUnit: capability === "image" ? "image" : "second", unitCredits: 2 });
  const account = await store.createAccount({ name: "routing", initialCredits: credits });
  const token = await store.createApiToken(account.id, { name: "routing", scopes: Object.values(SCOPES), allowedAdapterKeys: [model.modelKey], allowedCapabilities: [capability], rateLimit: { rpm: 200, concurrency: 20 }, budget, ipAllowlist: [] });
  const headers = { authorization: `Bearer ${token.token}` };
  const create = () => app.inject({ method: "POST", url: `/v1/${capability === "image" ? "images" : "videos"}/generations`, headers, payload: { model: model.modelKey, prompt: "hello", duration: 5 } });
  const query = (id: string) => app.inject({ method: "GET", url: `/v1/tasks/${id}`, headers });
  return { ...built, calls, model, routes, providers, account, token, create, query, acceptedError: () => { acceptedError = true; }, reject: (v: number) => { rejection = v; }, disconnect: () => { ambiguous = true; }, omitId: () => { missingId = true; }, terminal: (v: string) => { final = v; }, usage: (v: number | null) => { usage = v; }, close: async () => { await app.close(); await upstream.close(); } };
}

describeRedis("Redis budget settlement recovery", () => {
  it("resumes a partial usage projection even after the task is already captured", async () => {
    const f = await fixture("video", 100, { dailyCredits: 20 });
    try {
      await f.billingWorker!.stop();
      await f.create();
      const [task] = await f.store.listTasks(f.account.id);
      const usage = vi.spyOn(f.redis!, "recordUsage").mockRejectedValueOnce(new Error("Usage projection interrupted"));
      try { await f.billing.capture(task, 6); } catch { /* The persistent projection must survive this interruption. */ }
      usage.mockRestore();
      expect(await f.store.getTask(task.id)).toMatchObject({ billingStatus: "captured", capturedCredits: 6 });
      expect(await f.redis!.pendingSettlementProjections()).toHaveLength(1);
      const money = await f.redis!.getBillingAccount(f.account.id);
      await f.billing.repairAppliedTaskBilling();
      expect(await f.redis!.pendingSettlementProjections()).toEqual([]);
      expect(await f.redis!.getBillingAccount(f.account.id)).toEqual(money);
      await f.usageWorker!.flush();
      expect(await f.store.getUsageBucket(f.token.id, "month", new Date().toISOString().slice(0, 7)))
        .toMatchObject({ requestCount: 1, reservedCredits: 6, capturedCredits: 6 });
    } finally { await f.close(); }
  });

  it("recovers a pre-upgrade released image budget without another customer query", async () => {
    const f = await fixture("image", 100, { dailyCredits: 20 });
    try {
      await f.billingWorker!.stop();
      f.reject(0); await f.create();
      const [task] = await f.store.listTasks(f.account.id);
      const now = new Date().toISOString();
      const { entry } = await f.store.insertLedgerIfAbsent({
        id: "legacy-release", transactionId: task.apiRequestId!, accountId: f.account.id, taskId: task.id,
        apiTokenId: f.token.id, apiRequestId: task.apiRequestId, entryType: "release", amountCredits: task.estimatedCredits,
        balanceDeltaCredits: 0, reservedDeltaCredits: -task.estimatedCredits, balanceAfterCredits: null, reservedAfterCredits: null,
        accountVersion: null, status: "pending", idempotencyKey: `release:${task.id}`, reason: "task failed", metadata: { taskId: task.id },
        appliedAt: null, attemptCount: 0, lastError: null, createdAt: now, updatedAt: now
      });
      await f.redis!.applyBillingOperation({ ledgerId: entry.id, accountId: f.account.id, balanceDeltaNanos: "0",
        reservedDeltaNanos: "-1000000000", availableDeltaNanos: "1000000000", requiredAvailableNanos: "0", appliedAt: now });
      await f.store.updateTask(task.id, { status: "failed", billingStatus: "released", billingLedgerId: entry.id });
      expect(await f.redis!.getBudgetReservation(f.token.id, task.apiRequestId!)).toMatchObject({ amount: 1, status: "reserved" });
      const money = await f.redis!.getBillingAccount(f.account.id);
      await f.billingWorker!.flush();
      expect(await f.redis!.getBudgetReservation(f.token.id, task.apiRequestId!)).toMatchObject({ amount: 0, status: "settled" });
      expect(await f.redis!.getBillingAccount(f.account.id)).toEqual(money);
      await expect(f.billing.checkTokenBudget(f.token, 20, "legacy-full-budget")).resolves.toBeUndefined();
    } finally { await f.close(); }
  });

  it("captures actual cost above the reserve once and blocks further prepaid requests", async () => {
    const f = await fixture("video", 12, { dailyCredits: 20 });
    try {
      await f.create();
      const [task] = await f.store.listTasks(f.account.id);
      await f.billing.capture(task, 15);
      await f.billing.capture(task, 15);
      expect(await f.redis!.getBillingAccount(f.account.id)).toMatchObject({ balanceNanos: "-3000000000", reservedNanos: "0" });
      expect(await f.redis!.getBudgetReservation(f.token.id, task.apiRequestId!)).toMatchObject({ amount: 15, status: "settled" });
      await expect(f.billing.checkTokenBudget(f.token, 6, "over-budget")).rejects.toMatchObject({ code: "daily_budget_exceeded" });
      expect((await f.create()).statusCode).toBe(402);
      await f.billingWorker!.flush(); await f.usageWorker!.flush();
      expect(await f.store.getUsageBucket(f.token.id, "month", new Date().toISOString().slice(0, 7)))
        .toMatchObject({ requestCount: 1, reservedCredits: 15, capturedCredits: 15 });
    } finally { await f.close(); }
  });

  it("atomically rejects an initial reserve without leaving token budget behind", async () => {
    const f = await fixture("video", 4, { dailyCredits: 20 });
    try {
      expect((await f.create()).statusCode).toBe(402);
      expect(f.calls).toHaveLength(0);
      const [request] = await f.store.listRequestLogs(f.account.id);
      expect(await f.redis!.getBudgetReservation(f.token.id, request.id)).toBeNull();
      expect(await f.redis!.getBillingAccount(f.account.id)).toMatchObject({ reservedNanos: "0" });
      await expect(f.billing.checkTokenBudget(f.token, 20, "unused-budget")).resolves.toBeUndefined();
    } finally { await f.close(); }
  });

  it("repairs an interrupted capture written by the older two-operation ledger", async () => {
    const f = await fixture("video", 100, { dailyCredits: 20 });
    try {
      await f.create();
      const [task] = await f.store.listTasks(f.account.id);
      await f.billingWorker!.flush();
      const ledger = await f.store.insertLedgerIfAbsent({
        id: "legacy-capture", transactionId: task.apiRequestId!, accountId: f.account.id, taskId: task.id,
        apiTokenId: f.token.id, apiRequestId: task.apiRequestId, entryType: "capture", amountCredits: 6,
        balanceDeltaCredits: -6, reservedDeltaCredits: -6, balanceAfterCredits: null, reservedAfterCredits: null,
        accountVersion: null, status: "pending", idempotencyKey: `capture:${task.id}`, reason: "task completed", metadata: { taskId: task.id },
        appliedAt: null, attemptCount: 0, lastError: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      });
      await f.redis!.applyBillingOperation({ ledgerId: ledger.entry.id, accountId: f.account.id,
        balanceDeltaNanos: "-6000000000", reservedDeltaNanos: "-6000000000", availableDeltaNanos: "0",
        requiredAvailableNanos: "0", appliedAt: new Date().toISOString() });
      await f.billingWorker!.flush();
      await f.billing.repairAppliedTaskBilling();
      await f.billingWorker!.flush();
      expect(await f.redis!.getBillingAccount(f.account.id)).toMatchObject({ balanceNanos: "94000000000", reservedNanos: "0" });
      expect(await f.redis!.getBudgetReservation(f.token.id, task.apiRequestId!)).toMatchObject({ amount: 6, status: "settled" });
      expect(await f.store.getTask(task.id)).toMatchObject({ billingStatus: "captured", capturedCredits: 6 });
      expect((await f.store.listLedger(f.account.id)).filter((entry) => entry.entryType === "capture")).toHaveLength(1);
    } finally { await f.close(); }
  });

  it("keeps money and budget unchanged when a settlement cannot be validated", async () => {
    const f = await fixture("video", 100, { dailyCredits: 20 });
    try {
      await f.create();
      const [task] = await f.store.listTasks(f.account.id);
      const r = f.redis!;
      const original = await r.getBillingAccount(f.account.id);
      await r.setJson(r.key("billing", "projections"), { wrong: "type" }, 60);
      expect((await f.query(task.id)).statusCode).toBeGreaterThanOrEqual(500);
      expect(await r.getBillingAccount(f.account.id)).toEqual(original);
      expect(await r.getBudgetReservation(f.token.id, task.apiRequestId!)).toMatchObject({ amount: 10, status: "reserved" });
      expect(await r.getTaskSettlement(task.id)).toBeNull();
    } finally { await f.close(); }
  });

  it("replays a lost Redis success response once and finishes usage after a process restart", async () => {
    const f = await fixture("video", 100, { dailyCredits: 20 });
    try {
      await f.create();
      const [task] = await f.store.listTasks(f.account.id);
      const r = f.redis!;
      const apply = r.applyBillingOperation.bind(r);
      const lostResponse = vi.spyOn(r, "applyBillingOperation").mockImplementation(async (operation) => {
        const result = await apply(operation);
        if (operation.taskSettlement) throw new Error("Connection lost after Lua committed");
        return result;
      });
      await f.query(task.id);
      lostResponse.mockRestore();
      expect(await r.getBudgetReservation(f.token.id, task.apiRequestId!)).toMatchObject({ amount: 6, status: "settled" });
      expect(await r.getBillingAccount(f.account.id)).toMatchObject({ balanceNanos: "94000000000", reservedNanos: "0" });
      const receipt = await r.getTaskSettlement(task.id);
      expect(receipt).toMatchObject({ outcome: "capture", actual: 6 });
      await f.billingWorker!.flush();
      await f.billing.repairAppliedTaskBilling();
      await f.query(task.id); await f.billingWorker!.flush(); await f.usageWorker!.flush();
      expect(await r.getBillingAccount(f.account.id)).toMatchObject({ balanceNanos: "94000000000", reservedNanos: "0" });
      expect((await f.store.listLedger(f.account.id)).filter((entry) => entry.entryType === "capture")).toHaveLength(1);
      expect(await r.pendingSettlementProjections()).toEqual([]);
      expect(await f.store.getUsageBucket(f.token.id, "month", new Date().toISOString().slice(0, 7)))
        .toMatchObject({ requestCount: 1, reservedCredits: 6, capturedCredits: 6 });
    } finally { await f.close(); }
  });

  it("fails closed when both the persistent budget journal and its legacy reservation are unavailable", async () => {
    const f = await fixture("video", 100, { dailyCredits: 20 });
    try {
      await f.create();
      const [task] = await f.store.listTasks(f.account.id);
      const r = f.redis!;
      const original = await r.getBillingAccount(f.account.id);
      await r.delete(r.key("budget", f.token.id, "ledger"), r.key("budget", "reservation", task.apiRequestId!), r.key("budget", "period", task.apiRequestId!));
      expect((await f.query(task.id)).statusCode).toBe(503);
      expect(await r.getBillingAccount(f.account.id)).toEqual(original);
      expect(await r.getTaskSettlement(task.id)).toBeNull();
      expect(await f.store.getTask(task.id)).toMatchObject({ billingStatus: "reserved" });
      await expect(f.billing.checkTokenBudget(f.token, 1, "unsafe-new-request")).rejects.toMatchObject({ code: "budget_recovery_required" });
    } finally { await f.close(); }
  });

  it("restores a lost Redis budget reservation before settling an accepted task", async () => {
    const f = await fixture("video", 100, { dailyCredits: 20 });
    try {
      await f.create();
      const [task] = await f.store.listTasks(f.account.id);
      await f.billingWorker?.flush(); await f.usageWorker?.flush();
      const r = f.redis!;
      const day = new Date().toISOString().slice(0, 10);
      await r.delete(r.key("budget", f.token.id, "day", day), r.key("budget", f.token.id, "month", day.slice(0, 7)), r.key("budget", "reservation", task.apiRequestId!), r.key("budget", "period", task.apiRequestId!));
      await f.billing.checkTokenBudget(f.token, 1, "after-budget-index-loss");
      await f.query(task.id);
      // Correct daily usage is 6 actual + 1 pending; another 10 fits the limit of 20.
      await expect(f.billing.checkTokenBudget(f.token, 10, "after-settlement")).resolves.toBeUndefined();
    } finally { await f.close(); }
  });
  it("retries failed image budget release after its credit release has completed", async () => {
    const f = await fixture("image", 100, { dailyCredits: 20 });
    try {
      f.reject(0); f.terminal("failed"); await f.create();
      const [task] = await f.store.listTasks(f.account.id);
      const original = f.billing.releaseTokenBudgetReservation.bind(f.billing);
      const interruption = vi.spyOn(f.billing, "releaseTokenBudgetReservation").mockRejectedValueOnce(new Error("Budget unavailable"));
      await f.query(task.id); interruption.mockImplementation(original);
      expect(await f.redis!.getBudgetReservation(f.token.id, task.apiRequestId!)).toMatchObject({ amount: 0, status: "settled" });
      await f.gateway.reconcileUnsettledMediaTasks(); await f.query(task.id);
      await expect(f.billing.checkTokenBudget(f.token, 20, "after-failed-image")).resolves.toBeUndefined();
      await f.billingWorker!.flush(); await f.usageWorker!.flush();
      expect(await f.store.getUsageBucket(f.token.id, "month", new Date().toISOString().slice(0, 7)))
        .toMatchObject({ requestCount: 1, reservedCredits: 0, capturedCredits: 0 });
    } finally { await f.close(); }
  });
});
