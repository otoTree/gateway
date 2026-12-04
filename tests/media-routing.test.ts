import { describe, expect, it, vi } from "vitest";
import fastify from "fastify";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/server.js";
import { loadConfig } from "../src/config/env.js";
import { SCOPES } from "../src/domain/scopes.js";
import { DatabaseStore } from "../src/repositories/database-store.js";

async function fixture(capability: "image" | "video", credits = 30, budget: Partial<Record<string, number>> = {}, databaseUrl = "pglite://memory") {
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
  const config = { ...loadConfig(), nodeEnv: "test", databaseUrl, redisUrl: process.env.TEST_MEDIA_REDIS_URL ?? "memory://", billingEngine: process.env.TEST_MEDIA_REDIS_URL ? "redis" as const : "postgres" as const, redisKeyPrefix: `media-routing-${crypto.randomUUID()}`, autoMigrate: true };
  const built = await buildServer(config);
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
  const create = (input: Record<string, unknown> = {}) => app.inject({ method: "POST", url: `/v1/${capability === "image" ? "images" : "videos"}/generations`, headers, payload: { model: model.modelKey, prompt: "hello", duration: 5, ...input } });
  const query = (id: string) => app.inject({ method: "GET", url: `/v1/tasks/${id}`, headers });
  return { ...built, config, calls, model, routes, providers, account, token, headers, create, query, acceptedError: () => { acceptedError = true; }, reject: (v: number) => { rejection = v; }, disconnect: () => { ambiguous = true; }, omitId: () => { missingId = true; }, terminal: (v: string) => { final = v; }, usage: (v: number | null) => { usage = v; }, close: async () => { await app.close(); await upstream.close(); } };
}

async function configureVideoTokenTiers(f: Awaited<ReturnType<typeof fixture>>, index: number, withoutVideoInput = 70, withVideoInput = 42) {
  const route = f.routes[index]!;
  await f.store.updateModelAdapter(route.adapterKey, { modelKey: "doubao-seedance-2-5-260628",
    parameterSchema: { seedanceVersion: "2.5", reserveCreditsPerSecond: index + 1 }, requestMapping: { strategy: "volcengine-seedance" },
    responseMapping: { ...route.responseMapping, usageOutputTokensPath: "$.usage.completion_tokens" } });
  return f.store.createPricingRule({ model: f.model.modelKey, capability: "video", modelAdapterKey: route.adapterKey,
    pricingMode: "token", outputCreditsPerMillionTokens: 999, minimumCredits: 0,
    metadata: { videoTokenPricing: { "480p": { withoutVideoInput, withVideoInput } } } });
}

describe("video reservation ownership", () => {
  it("rolls back task creation when linking the request fails, then releases only that request", async () => {
    const f = await fixture("video", 100, { dailyCredits: 100 });
    const original = DatabaseStore.prototype.updateRequestLog;
    let link: ReturnType<typeof vi.spyOn> | undefined;
    try {
      f.reject(0);
      await f.create({ duration: 20 });
      const [other] = await f.store.listTasks(f.account.id);
      link = vi.spyOn(DatabaseStore.prototype, "updateRequestLog").mockImplementationOnce(async function (this: DatabaseStore, requestId, patch) {
        if (patch.generationTaskId) throw new Error("Request link write failed after task insertion");
        return original.call(this, requestId, patch);
      });
      expect((await f.create()).statusCode).toBeGreaterThanOrEqual(500);
      link.mockRestore();
      await f.billingWorker?.flush();
      expect((await f.store.listTasks(f.account.id)).map((task) => task.id)).toEqual([other.id]);
      expect(await f.store.getCreditAccount(f.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 20 });
      const ledger = await f.store.listLedger(f.account.id);
      expect(ledger.filter((entry) => entry.entryType === "release")).toHaveLength(1);
      expect(f.calls.filter((call) => call.method === "POST")).toHaveLength(1);
    } finally { link?.mockRestore(); await f.close(); }
  });

  it("preserves a durable task's money and budget when its creation acknowledgement is lost", async () => {
    const f = await fixture("video", 100, { dailyCredits: 100 });
    const original = f.store.createTaskForRequest.bind(f.store);
    let create: ReturnType<typeof vi.spyOn> | undefined;
    try {
      f.reject(0);
      await f.create({ duration: 20 });
      const [other] = await f.store.listTasks(f.account.id);
      create = vi.spyOn(f.store, "createTaskForRequest").mockImplementationOnce(async (input) => {
        await original(input);
        throw new Error("Creation acknowledgement lost after commit");
      });
      expect((await f.create()).statusCode).toBeGreaterThanOrEqual(500);
      create.mockRestore();
      await f.billingWorker?.flush();
      const task = (await f.store.listTasks(f.account.id)).find((task) => task.id !== other.id)!;
      expect(task).toBeDefined();
      expect(await f.store.getCreditAccount(f.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 25 });
      if (f.config.billingEngine === "redis") {
        expect(await f.redis!.getBudgetReservation(f.token.id, task.apiRequestId!)).toMatchObject({ amount: 5, status: "reserved" });
      } else {
        expect((await f.store.getPortrait(`budget:${task.apiRequestId}`))?.data).toMatchObject({ amount: 5 });
        expect((await f.store.getPortrait(`budget:${task.apiRequestId}`))?.data.settled).not.toBe(true);
      }
      await f.gateway.failPreparedVideoTask(task.id, "reference_asset_conversion_failed", "Test asset failure");
      await f.gateway.failPreparedVideoTask(task.id, "reference_asset_conversion_failed", "Repeated notification");
      await f.billingWorker?.flush();
      expect(await f.store.getCreditAccount(f.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 20 });
      expect((await f.store.listLedger(f.account.id)).filter((entry) => entry.entryType === "release")).toHaveLength(1);
      expect(f.calls.filter((call) => call.method === "POST")).toHaveLength(1);
    } finally { create?.mockRestore(); await f.close(); }
  });

  it.skipIf(Boolean(process.env.TEST_MEDIA_REDIS_URL))("keeps the Postgres token budget reserved when money settlement fails, then retries the token price once", async () => {
    const f = await fixture("video", 100, { dailyCredits: 100 });
    try {
      f.reject(0); f.usage(38_830);
      await configureVideoTokenTiers(f, 0);
      await f.store.updateModelAdapter(f.routes[1]!.adapterKey, { enabled: false });
      await f.create({ resolution: "480p", content: [{ type: "text", text: "hello" }] });
      const [task] = await f.store.listTasks(f.account.id);
      // Reproduce an account whose shared frozen pool was depleted by old double releases.
      await f.store.updateCreditAccount(f.account.id, { reservedCredits: 1 });
      expect((await f.query(task.id)).statusCode).toBeGreaterThanOrEqual(500);
      expect(await f.store.getTask(task.id)).toMatchObject({ status: "completed", billingStatus: "reserved", capturedCredits: 0, outputTokens: 38_830 });
      const budget = await f.store.getPortrait(`budget:${task.apiRequestId}`);
      expect(budget?.data).toMatchObject({ amount: 5 });
      expect(budget?.data.settled).not.toBe(true);
      expect((await f.store.listLedger(f.account.id)).filter((entry) => entry.entryType === "capture")).toHaveLength(0);
      await f.store.updateCreditAccount(f.account.id, { reservedCredits: 5 });
      await f.query(task.id); await f.query(task.id); await f.billingWorker?.flush();
      expect(await f.store.getTask(task.id)).toMatchObject({ billingStatus: "captured", capturedCredits: 2.7181 });
      expect((await f.store.getPortrait(`budget:${task.apiRequestId}`))?.data).toMatchObject({ amount: 2.7181, settled: true });
      expect(await f.store.getCreditAccount(f.account.id)).toMatchObject({ reservedCredits: 0, balanceCredits: 97.2819 });
      expect((await f.store.listLedger(f.account.id)).filter((entry) => entry.entryType === "capture")).toHaveLength(1);
    } finally { await f.close(); }
  });
});

describe("video input-based token billing", () => {
  it.each(["generic-async-video", "volcengine-seedance"])("preserves uppercase resolution for %s submission while matching the billing tier", async (strategy) => {
    const f = await fixture("video", 100);
    try {
      f.reject(0); f.usage(1_000_000);
      await f.store.updateModelAdapter(f.routes[0]!.adapterKey, {
        parameterSchema: { seedanceVersion: "2.5" }, requestMapping: { strategy },
        responseMapping: { ...f.routes[0]!.responseMapping, usageOutputTokensPath: "$.usage.completion_tokens" }
      });
      await f.store.updateModelAdapter(f.routes[1]!.adapterKey, { enabled: false });
      await f.store.createPricingRule({ model: f.model.modelKey, capability: "video", modelAdapterKey: f.routes[0]!.adapterKey,
        pricingMode: "token", metadata: { videoReserveCreditsPerSecond: 1,
          videoTokenPricing: { "720p": { withoutVideoInput: 3, withVideoInput: 2 } } } });
      const result = await f.create({ resolution: "720P", content: [{ type: "text", text: "hello" }] });
      expect(result.statusCode, result.body).toBe(200);
      expect(f.calls.find((call) => call.method === "POST")?.body.resolution).toBe("720P");
      const [task] = await f.store.listTasks(f.account.id);
      expect(task).toMatchObject({ requestPayload: { resolution: "720P" }, estimatedCredits: 5,
        pricingRuleSnapshot: { outputCreditsPerMillionTokens: 3, metadata: { videoTokenPricingSelection: { resolution: "720p" } } } });
      expect((await f.query(task.id)).statusCode).toBe(200);
      await f.billingWorker?.flush();
      expect(await f.store.getTask(task.id)).toMatchObject({ capturedCredits: 3, billingStatus: "captured" });
    } finally { await f.close(); }
  });

  it.each([
    { name: "text", reference: null, tokens: 38_830, price: 70, actual: 2.7181 },
    { name: "image", reference: { type: "image_url", image_url: { url: "https://cdn.example/image.png" }, role: "reference_image" }, tokens: 38_830, price: 70, actual: 2.7181 },
    { name: "video", reference: { type: "video_url", video_url: { url: "https://cdn.example/video" }, role: "reference_video" }, tokens: 77_260, price: 42, actual: 3.24492 }
  ])("freezes the $name tier, bills actual tokens and ignores later price changes", async ({ reference, tokens, price, actual }) => {
    const f = await fixture("video", 100);
    try {
      f.reject(0); f.usage(tokens);
      const rule = await configureVideoTokenTiers(f, 0);
      await f.store.updateModelAdapter(f.routes[1]!.adapterKey, { enabled: false });
      const content = [{ type: "text", text: "hello" }, ...(reference ? [reference] : [])];
      expect((await f.create({ content, resolution: "480p", hasVideoInput: !reference })).statusCode).toBe(200);
      const [task] = await f.store.listTasks(f.account.id);
      expect(task.pricingRuleSnapshot?.outputCreditsPerMillionTokens).toBe(price);
      expect(task.estimatedCredits).toBe(5);
      await f.store.updatePricingRule(rule.id, { metadata: { videoTokenPricing: { "480p": { withoutVideoInput: 999, withVideoInput: 999 } } } });
      expect((await f.query(task.id)).statusCode).toBe(200);
      expect(f.gateway.taskResponse((await f.store.getTask(task.id))!).pricing).toMatchObject({ output_credits_per_million_tokens: price,
        video_token_pricing_selection: { resolution: "480p", has_video_input: price === 42 } });
      await f.query(task.id);
      await f.billingWorker?.flush(); await f.usageWorker?.flush();
      expect(await f.store.getTask(task.id)).toMatchObject({ billingStatus: "captured", outputTokens: tokens, capturedCredits: actual });
      expect(await f.store.getCreditAccount(f.account.id)).toMatchObject({ reservedCredits: 0, balanceCredits: 100 - actual });
      expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    } finally { await f.close(); }
  });

  it("uses the actual backup channel's input tier and shows the configured matrix in the catalog", async () => {
    const f = await fixture("video", 100);
    try {
      await configureVideoTokenTiers(f, 0);
      await configureVideoTokenTiers(f, 1, 35, 21);
      f.usage(77_260);
      const catalog = await f.app.inject({ method: "GET", url: "/v1/models", headers: f.headers });
      expect(catalog.json().data[0].metadata.pricing_options).toEqual(expect.arrayContaining([expect.objectContaining({
        video_token_pricing: { "480p": { without_video_input: 35, with_video_input: 21 } }
      })]));
      expect((await f.create({ resolution: "480p", content: [{ type: "video_url", video_url: { url: "https://cdn.example/ref.mp4" }, role: "reference_video" }] })).statusCode).toBe(200);
      const [task] = await f.store.listTasks(f.account.id);
      expect(task).toMatchObject({ modelAdapterKey: f.routes[1]!.adapterKey, estimatedCredits: 10, pricingRuleSnapshot: { outputCreditsPerMillionTokens: 21 } });
      await f.query(task.id); await f.query(task.id); await f.billingWorker?.flush();
      expect(await f.store.getTask(task.id)).toMatchObject({ capturedCredits: 1.62246, billingStatus: "captured" });
      expect(f.calls.filter((c) => c.method === "POST").map((c) => c.channel)).toEqual(["a", "b"]);
    } finally { await f.close(); }
  });

  it("rejects an unpriced resolution before freezing or submitting", async () => {
    const f = await fixture("video");
    try {
      await configureVideoTokenTiers(f, 0);
      await f.store.updateModelAdapter(f.routes[1]!.adapterKey, { enabled: false });
      const response = await f.create({ resolution: "720p", content: [{ type: "text", text: "hello" }] });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe("video_pricing_resolution_missing");
      expect(f.calls).toHaveLength(0);
      expect(await f.store.listTasks(f.account.id)).toHaveLength(0);
      expect(await f.store.getCreditAccount(f.account.id)).toMatchObject({ reservedCredits: 0, balanceCredits: 30 });
    } finally { await f.close(); }
  });

  it("validates price pairs in the admin API and preserves them through readback", async () => {
    const f = await fixture("video");
    try {
      const rule = await configureVideoTokenTiers(f, 0);
      const login = await f.app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@example.com", password: "ChangeMe123!" } });
      const headers = { cookie: String(login.headers["set-cookie"]) };
      const patch = (metadata: unknown) => f.app.inject({ method: "PATCH", url: `/admin/api/pricing-rules/${rule.id}`, headers, payload: { metadata } });
      expect((await patch({ videoTokenPricing: { "480p": { withoutVideoInput: 70 } } })).statusCode).toBe(400);
      expect((await patch({ videoTokenPricing: { "480p": { withoutVideoInput: 70, withVideoInput: 42 } }, note: "keep" })).statusCode).toBe(200);
      expect((await f.store.getPricingRule(rule.id))?.metadata).toEqual({ videoReserveCreditsPerSecond: 1, videoTokenPricing: { "480p": { withoutVideoInput: 70, withVideoInput: 42 } }, note: "keep" });
    } finally { await f.close(); }
  });

  it.each(["generic-async-video", "volcengine-seedance"])("saves model-owned output-token pricing and reservations independently of %s channel settings", async (strategy) => {
    const f = await fixture("video");
    try {
      await f.store.updateModelAdapter(f.routes[0]!.adapterKey, { requestMapping: { strategy }, responseMapping: { ...f.routes[0]!.responseMapping, usageOutputTokensPath: "$.usage.completion_tokens" } });
      const rule = (await f.store.listPricingRules()).find((r) => r.modelAdapterKey === f.routes[0]!.adapterKey)!;
      const login = await f.app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@example.com", password: "ChangeMe123!" } });
      const headers = { cookie: String(login.headers["set-cookie"]) };
      const patch = (payload: object) => f.app.inject({ method: "PATCH", url: `/admin/api/pricing-rules/${rule.id}`, headers, payload });
      const price = { pricingMode: "token", outputCreditsPerMillionTokens: 70, minimumCredits: 0.1,
        metadata: { videoReserveCreditsPerSecond: 0.8, videoTokenPricing: { "480p": { withoutVideoInput: 70, withVideoInput: 42 } } } };
      expect((await patch({ ...price, metadata: { videoTokenPricing: price.metadata.videoTokenPricing } })).statusCode).toBe(400);
      const beforeChannel = await f.store.getModelAdapter(f.routes[0]!.adapterKey);
      const saved = await patch(price);
      expect(saved.statusCode, saved.body).toBe(200);
      const readback = await f.app.inject({ method: "GET", url: "/admin/api/pricing-rules", headers });
      expect(readback.json().find((r: { id: string }) => r.id === rule.id)).toMatchObject(price);
      const catalog = await f.app.inject({ method: "GET", url: "/admin/api/model-catalog", headers });
      expect(catalog.json().find((m: { modelKey: string }) => m.modelKey === f.model.modelKey).pricing).toMatchObject(price);
      expect(await f.store.getModelAdapter(f.routes[0]!.adapterKey)).toEqual(beforeChannel);
      expect((await patch({ ...price, metadata: { ...price.metadata, videoReserveCreditsPerSecond: 0 } })).statusCode).toBe(400);
      expect(await f.store.getPricingRule(rule.id)).toMatchObject(price);
      expect((await patch({ minimumCredits: 0.2 })).statusCode).toBe(200);
      expect(await f.store.getPricingRule(rule.id)).toMatchObject({ pricingMode: "token", outputCreditsPerMillionTokens: 70, minimumCredits: 0.2, metadata: price.metadata });
      // A later channel edit cannot change a model's configured reservation rate.
      await f.store.updateModelAdapter(f.routes[0]!.adapterKey, { parameterSchema: { reserveCreditsPerSecond: 99 } });
      await f.store.updateModelAdapter(f.routes[1]!.adapterKey, { enabled: false });
      f.reject(0);
      const submitted = await f.create({ resolution: "480p", content: [{ type: "text", text: "hello" }] });
      expect(submitted.statusCode, submitted.body).toBe(200);
      expect((await f.store.listTasks(f.account.id))[0]).toMatchObject({ estimatedCredits: 4, pricingRuleSnapshot: { metadata: { videoReserveCreditsPerSecond: 0.8 } } });
    } finally { await f.close(); }
  });

  it("accepts Seedance token pricing without a manually entered usage mapping", async () => {
    const f = await fixture("video");
    try {
      await f.store.updateModelAdapter(f.routes[0]!.adapterKey, { requestMapping: { strategy: "volcengine-seedance" }, responseMapping: {} });
      const rule = (await f.store.listPricingRules()).find((r) => r.modelAdapterKey === f.routes[0]!.adapterKey)!;
      const login = await f.app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@example.com", password: "ChangeMe123!" } });
      const headers = { cookie: String(login.headers["set-cookie"]) };
      const response = await f.app.inject({ method: "PATCH", url: `/admin/api/pricing-rules/${rule.id}`, headers, payload: {
        pricingMode: "token", outputCreditsPerMillionTokens: 70, metadata: { videoReserveCreditsPerSecond: 15 }
      }});
      expect(response.statusCode, response.body).toBe(200);
    } finally { await f.close(); }
  });

  it("reports the missing reserve and usage mapping independently of automatic price tiers", async () => {
    const f = await fixture("video");
    try {
      const rule = (await f.store.listPricingRules()).find((r) => r.modelAdapterKey === f.routes[0]!.adapterKey)!;
      const login = await f.app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@example.com", password: "ChangeMe123!" } });
      const headers = { cookie: String(login.headers["set-cookie"]) };
      const save = (rate: number) => f.app.inject({ method: "PATCH", url: `/admin/api/pricing-rules/${rule.id}`, headers, payload: {
        pricingMode: "token", metadata: { videoReserveCreditsPerSecond: rate, videoTokenPricing: { "480p": { withoutVideoInput: 70, withVideoInput: 42 } } }
      } });
      const noReserve = await save(0);
      expect(noReserve.statusCode).toBe(400);
      expect(noReserve.json().error.code).toBe("video_reserve_rate_missing");
      const noUsage = await save(0.8);
      expect(noUsage.statusCode).toBe(400);
      expect(noUsage.json().error.code).toBe("video_usage_mapping_missing");
      expect((await f.store.getPricingRule(rule.id))?.pricingMode).toBe("unit");
      await f.store.updateModelAdapter(f.routes[0]!.adapterKey, { responseMapping: { ...f.routes[0]!.responseMapping, usageOutputTokensPath: "$.usage.completion_tokens" } });
      const saved = await save(0.8);
      expect(saved.statusCode, saved.body).toBe(200);
      const readback = await f.app.inject({ method: "GET", url: "/admin/api/pricing-rules", headers });
      expect(readback.json().find((r: { id: string }) => r.id === rule.id)).toMatchObject({ pricingMode: "token", metadata: {
        videoReserveCreditsPerSecond: 0.8, videoTokenPricing: { "480p": { withoutVideoInput: 70, withVideoInput: 42 } }
      } });
    } finally { await f.close(); }
  });

  it("links a legacy platform pricing rule to its only channel when saving token pricing", async () => {
    const f = await fixture("video");
    try {
      const legacy = await f.store.createPricingRule({ model: f.model.modelKey, capability: "video", pricingMode: "unit", billingUnit: "second", unitCredits: 1 });
      await f.store.updateModelAdapter(f.routes[0]!.adapterKey, { requestMapping: { strategy: "volcengine-seedance" }, responseMapping: {} });
      await f.store.updateModelAdapter(f.routes[1]!.adapterKey, { enabled: false });
      const login = await f.app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@example.com", password: "ChangeMe123!" } });
      const headers = { cookie: String(login.headers["set-cookie"]) };
      const response = await f.app.inject({ method: "PATCH", url: `/admin/api/pricing-rules/${legacy.id}`, headers, payload: {
        pricingMode: "token", outputCreditsPerMillionTokens: 70, metadata: { videoReserveCreditsPerSecond: 15 }
      }});
      expect(response.statusCode, response.body).toBe(200);
      expect((await f.store.getPricingRule(legacy.id))?.modelAdapterKey).toBe(f.routes[0]!.adapterKey);
    } finally { await f.close(); }
  });

  it("retains the editor's token pricing and reservation settings after closing and reopening the server", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-pricing-save-"));
    const f = await fixture("video", 30, {}, `pglite://${directory}`);
    let reopened: Awaited<ReturnType<typeof buildServer>> | undefined;
    try {
      const rule = (await f.store.listPricingRules()).find((r) => r.modelAdapterKey === f.routes[0]!.adapterKey)!;
      const login = await f.app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@example.com", password: "ChangeMe123!" } });
      const headers = { cookie: String(login.headers["set-cookie"]) };
      const price = { pricingMode: "token", outputCreditsPerMillionTokens: 70, minimumCredits: 0.1,
        metadata: { videoReserveCreditsPerSecond: 0.8, videoTokenPricing: { "480p": { withoutVideoInput: 70, withVideoInput: 42 } } } };
      await f.store.updateModelAdapter(f.routes[0]!.adapterKey, { responseMapping: { ...f.routes[0]!.responseMapping, usageOutputTokensPath: "$.usage.completion_tokens" } });
      const saved = await f.app.inject({ method: "PATCH", url: `/admin/api/pricing-rules/${rule.id}`, headers, payload: price });
      expect(saved.statusCode, saved.body).toBe(200);
      await f.app.close();
      reopened = await buildServer(f.config);
      const readback = await reopened.app.inject({ method: "GET", url: "/admin/api/pricing-rules", headers });
      expect(readback.statusCode).toBe(200);
      expect(readback.json().find((r: { id: string }) => r.id === rule.id)).toMatchObject(price);
      expect(await reopened.store.getModelAdapter(f.routes[0]!.adapterKey)).toMatchObject({ responseMapping: { usageOutputTokensPath: "$.usage.completion_tokens" } });
    } finally {
      await reopened?.app.close();
      await f.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("shows and charges the customer's discounted tier consistently in the console", async () => {
    const f = await fixture("video", 100);
    try {
      f.reject(0); f.usage(77_260);
      await configureVideoTokenTiers(f, 0);
      await f.store.updateModelAdapter(f.routes[1]!.adapterKey, { enabled: false });
      const group = await f.store.createCustomerGroup({ name: "discount", billingMultiplier: 0.8, status: "active", description: "" });
      await f.store.updateAccount(f.account.id, { billingGroupId: group.id });
      await f.store.createUser({ email: "tier-customer@example.com", password: "TestPassword123!", name: "Tier customer", role: "account_admin", accountId: f.account.id, status: "active" });
      const login = await f.app.inject({ method: "POST", url: "/auth/login", payload: { email: "tier-customer@example.com", password: "TestPassword123!" } });
      const headers = { cookie: String(login.headers["set-cookie"]) };
      const catalog = await f.app.inject({ method: "GET", url: "/console/api/models", headers });
      expect(catalog.json()[0].pricing.metadata.videoTokenPricing).toEqual({ "480p": { withoutVideoInput: 56, withVideoInput: 33.6 } });
      expect((await f.create({ resolution: "480p", content: [{ type: "video_url", video_url: { url: "https://cdn.example/video" }, role: "reference_video" }] })).statusCode).toBe(200);
      const [task] = await f.store.listTasks(f.account.id);
      await f.query(task.id);
      const tasks = await f.app.inject({ method: "GET", url: "/console/api/tasks", headers });
      expect(tasks.json().items[0]).toMatchObject({ capturedCredits: 2.595936, actualModel: { pricing: {
        outputCreditsPerMillionTokens: 33.6,
        videoTokenPricingSelection: { hasVideoInput: true, resolution: "480p", outputCreditsPerMillionTokens: 33.6 }
      } } });
    } finally { await f.close(); }
  });
});

describe("media priority routing", () => {
  it.each(["image", "video"] as const)("moves %s channels with their prices and protects accepted/unsettled tasks", async (capability) => {
    const f = await fixture(capability);
    try {
      const login = await f.app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@example.com", password: "ChangeMe123!" } });
      const admin = { cookie: String(login.headers["set-cookie"]) };
      const target = await f.store.createModel({ modelKey: "target", displayName: "Target", capability, enabled: true });
      const wrong = await f.store.createModel({ modelKey: "wrong", displayName: "Wrong", capability: "text", enabled: true });
      const route = f.routes[0]!;
      const path = `/admin/api/models/${f.model.modelKey}/channels/${route.adapterKey}`;
      const move = (platformModelKey: string) => f.app.inject({ method: "PATCH", url: path, headers: admin, payload: { platformModelKey } });
      expect((await move(wrong.modelKey)).json().error.code).toBe("model_capability_mismatch");
      expect((await move("missing")).statusCode).toBe(404);
      if (capability === "video") await configureVideoTokenTiers(f, 0);
      const price = (await f.store.findActivePricing(f.model.modelKey, capability, route.adapterKey))!;
      f.reject(0);
      expect((await f.create(capability === "video" ? { resolution: "480p", content: [{ type: "text", text: "hello" }] } : {})).statusCode).toBe(200);
      const [active] = await f.store.listTasks(f.account.id);
      expect(active.modelAdapterKey).toBe(route.adapterKey);
      expect((await move(target.modelKey)).json().error.code).toBe("model_channel_in_use");
      const deleted = await f.app.inject({ method: "DELETE", url: path, headers: admin });
      expect(deleted.json().error.code).toBe("model_channel_in_use");
      // A terminal upstream state still blocks movement while its reservation is unsettled.
      await f.store.updateTask(active.id, { status: "completed" });
      expect((await move(target.modelKey)).json().error.code).toBe("model_channel_in_use");
      await f.store.updateTask(active.id, { status: "processing" });
      await f.query(active.id); await f.billingWorker?.flush();
      const settled = (await f.store.getTask(active.id))!;
      expect(settled.billingStatus).toBe("captured");
      const moved = await move(target.modelKey);
      expect(moved.statusCode, moved.body).toBe(200);
      expect(await f.store.getPricingRule(price.id)).toEqual({ ...price, model: target.modelKey, updatedAt: expect.any(String) });
      expect(await f.store.getTask(active.id)).toEqual(settled);
      expect(await f.store.getModel(f.model.modelKey)).not.toBeNull();
      const backup = f.routes[1]!;
      const last = await f.app.inject({ method: "PATCH", url: `/admin/api/models/${f.model.modelKey}/channels/${backup.adapterKey}`, headers: admin, payload: { platformModelKey: target.modelKey } });
      expect(last.statusCode, last.body).toBe(200);
      expect(last.json().channels.map((r: { adapterKey: string }) => r.adapterKey)).toEqual([route.adapterKey, backup.adapterKey]);
      expect(await f.store.getModel(f.model.modelKey)).toBeNull();
      expect((await f.store.getApiToken(f.token.id))?.allowedAdapterKeys).toEqual([]);
      // Historical tasks keep their original model, route and pricing snapshots.
      expect(await f.store.getTask(active.id)).toEqual(settled);
      expect((await f.query(active.id)).statusCode).toBe(200);
      expect(await f.store.getModelAdapter(route.adapterKey)).toMatchObject({ gatewayModelId: target.id });
    } finally { await f.close(); }
  });

  it.each(["image", "video"] as const)("pins an accepted %s despite an error response envelope", async (capability) => {
    const f = await fixture(capability);
    try {
      f.acceptedError();
      await f.create();
      const [task] = await f.store.listTasks(f.account.id);
      expect(task).toMatchObject({ providerTaskId: "accepted-a", billingStatus: "reserved", status: "processing" });
      expect(f.calls.map((c) => c.channel)).toEqual(["a"]);
      await f.gateway.reconcileUnsettledMediaTasks();
      await f.billingWorker?.flush();
      expect(await f.store.getTask(task.id)).toMatchObject({ billingStatus: "captured", capturedCredits: capability === "image" ? 1 : 3 });
      expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    } finally { await f.close(); }
  });
  it("recovers usage recording after video acceptance without refunding or submitting again", async () => {
    const f = await fixture("video");
    try {
      f.reject(0);
      const original = f.billing.recordUsage.bind(f.billing);
      const usageSpy = vi.spyOn(f.billing, "recordUsage").mockRejectedValueOnce(new Error("Usage store unavailable"));
      await f.create();
      const [task] = await f.store.listTasks(f.account.id);
      expect(task).toMatchObject({ providerTaskId: "accepted-a", billingStatus: "reserved", status: "queued" });
      usageSpy.mockImplementation(original);
      await f.gateway.reconcileUnsettledMediaTasks();
      await f.billingWorker?.flush(); await f.usageWorker?.flush();
      expect(await f.store.getTask(task.id)).toMatchObject({ billingStatus: "captured", capturedCredits: 3 });
      const usage = await f.store.getUsageBucket(f.token.id, "month", new Date().toISOString().slice(0, 7));
      expect(usage).toMatchObject({ requestCount: 1, reservedCredits: 3, capturedCredits: 3 });
      expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    } finally { await f.close(); }
  });
  it("allows a queued synchronous image worker to switch before upstream acceptance", async () => {
    const f = await fixture("image");
    try {
      await f.store.updateModelAdapter(f.routes[0]!.adapterKey, { requestMapping: { strategy: "openai-images-sync", modelPath: "$.model" } });
      expect((await f.create()).statusCode).toBe(202);
      await vi.waitFor(async () => {
        const [task] = await f.store.listTasks(f.account.id);
        expect(task.id).toMatch(/^img_/);
        expect(task.providerTaskId).toBe("accepted-b");
      });
      expect(f.calls.map((c) => c.channel)).toEqual(["a", "b"]);
    } finally { await f.close(); }
  });
  it("skips a channel whose token reserve configuration is incomplete before submitting", async () => {
    const f = await fixture("video");
    try {
      await f.store.createPricingRule({ model: f.model.modelKey, capability: "video", modelAdapterKey: f.routes[0]!.adapterKey, pricingMode: "token", outputCreditsPerMillionTokens: 10 });
      expect((await f.create()).statusCode).toBe(200);
      expect(f.calls.map((c) => c.channel)).toEqual(["b"]);
      expect((await f.store.listTasks(f.account.id))).toHaveLength(1);
    } finally { await f.close(); }
  });
  it("skips an incompatible parameter schema before reserving the backup price", async () => {
    const f = await fixture("video");
    try {
      await f.store.updateModelAdapter(f.routes[0]!.adapterKey, { parameterSchema: { allowedParams: ["prompt"] } });
      expect((await f.create()).statusCode).toBe(200);
      expect(f.calls.map((c) => c.channel)).toEqual(["b"]);
    } finally { await f.close(); }
  });
  it.each(["video", "image"] as const)("fails over %s once, bills the selected route, and pins later queries", async (capability) => {
    const f = await fixture(capability);
    try {
      expect((await f.create()).statusCode).toBe(200);
      expect(f.calls.map((c) => c.channel)).toEqual(["a", "b"]);
      expect(f.calls.map((c) => c.body.model)).toEqual(["upstream-0", "upstream-1"]);
      const [task] = await f.store.listTasks(f.account.id);
      expect(task.providerTaskId).toBe("accepted-b");
      expect(task.model).toBe("shared-media");
      expect(task.estimatedCredits).toBe(capability === "video" ? 10 : 2);
      await f.store.updateModelAdapter(f.routes[1]!.adapterKey, { modelKey: "changed", poll: { endpoint: "/wrong" }, priority: -1 });
      await Promise.all([f.query(task.id), f.query(task.id), f.query(task.id)]);
      const done = await f.store.getTask(task.id);
      await f.billingWorker?.flush();
      await f.usageWorker?.flush();
      expect(done?.capturedCredits).toBe(capability === "video" ? 6 : 2);
      expect(done?.billingStatus).toBe("captured");
      expect((await f.store.getCreditAccount(f.account.id))?.reservedCredits).toBe(0);
      expect(f.calls.filter((c) => c.method === "GET").every((c) => c.channel === "b")).toBe(true);
      const captures = (await f.store.listLedger(f.account.id)).filter((l) => l.entryType === "capture");
      expect(captures).toHaveLength(1);
      expect(await f.store.listTasks(f.account.id)).toHaveLength(1);
      const usage = await f.store.getUsageBucket(f.token.id, "month", new Date().toISOString().slice(0, 7));
      expect(usage?.capturedCredits).toBe(capability === "video" ? 6 : 2);
    } finally { await f.close(); }
  });
  it.each([{ credits: 7, budget: {} }, { credits: 30, budget: { dailyCredits: 7 } }, { credits: 30, budget: { perRequestCredits: 7 } }])("stops before an unaffordable backup: %j", async ({ credits, budget }) => {
    const f = await fixture("video", credits, budget);
    try {
      expect((await f.create()).statusCode).toBe(402);
      expect(f.calls.map((c) => c.channel)).toEqual(["a"]);
      expect((await f.store.getCreditAccount(f.account.id))?.reservedCredits).toBe(0);
    } finally { await f.close(); }
  });
  it.each(["disconnect", "missing-id"])("retains reserve and never resubmits after %s", async (mode) => {
    const f = await fixture("video");
    try {
      if (mode === "disconnect") f.disconnect(); else f.omitId();
      await f.create();
      const [task] = await f.store.listTasks(f.account.id);
      expect(task.stage).toBe("submission_unknown");
      expect(task.billingStatus).toBe("reserved");
      await f.gateway.reconcileUnsettledMediaTasks();
      await f.gateway.processQueuedSyncImages();
      expect(f.calls).toHaveLength(1);
      await f.billingWorker?.flush();
      await f.gateway.resolveUnknownSubmission(task.id, null, "Upstream confirmed no task was accepted.");
      await f.billingWorker?.flush();
      expect((await f.store.getCreditAccount(f.account.id))?.reservedCredits).toBe(0);
    } finally { await f.close(); }
  });
  it("does not switch on parameter rejection or on an accepted task's failure", async () => {
    const f = await fixture("video");
    try {
      f.reject(400);
      expect((await f.create()).statusCode).toBe(400);
      expect(f.calls.map((c) => c.channel)).toEqual(["a"]);
      f.reject(0); f.terminal("failed");
      await f.create();
      const task = (await f.store.listTasks(f.account.id)).find((t) => t.providerTaskId)!;
      await f.query(task.id);
      expect((await f.store.getTask(task.id))?.billingStatus).toBe("released");
      expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(2);
    } finally { await f.close(); }
  });
  it("waits for actual video tokens, captures excess into debt, and blocks new paid submissions", async () => {
    const f = await fixture("video", 12);
    try {
      const route = f.routes[1]!;
      await f.store.updateModelAdapter(route.adapterKey, { parameterSchema: { reserveCreditsPerSecond: 2 }, responseMapping: { ...route.responseMapping, usageOutputTokensPath: "$.usage.completion_tokens" } });
      await f.store.createPricingRule({ model: f.model.modelKey, capability: "video", modelAdapterKey: route.adapterKey, pricingMode: "token", outputCreditsPerMillionTokens: 10, minimumCredits: 1 });
      f.usage(null); await f.create();
      const [task] = await f.store.listTasks(f.account.id);
      await f.query(task.id);
      expect((await f.store.getTask(task.id))?.billingStatus).toBe("reserved");
      f.usage(2_000_000); await f.query(task.id); await f.query(task.id);
      await f.billingWorker?.flush();
      await f.usageWorker?.flush();
      expect((await f.store.getTask(task.id))?.capturedCredits).toBe(20);
      expect(await f.store.getCreditAccount(f.account.id)).toMatchObject({ balanceCredits: -8, reservedCredits: 0 });
      const before = f.calls.length;
      expect((await f.create()).statusCode).toBe(402);
      expect(f.calls).toHaveLength(before);
    } finally { await f.close(); }
  });
});
