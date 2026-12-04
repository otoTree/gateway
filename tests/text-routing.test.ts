import { describe, expect, it } from "vitest";
import fastify from "fastify";
import type { AddressInfo } from "node:net";
import { buildServer } from "../src/server.js";
import { loadConfig } from "../src/config/env.js";
import { SCOPES } from "../src/domain/scopes.js";

async function fixture() {
  const calls: Array<{ channel: string; body: Record<string, unknown>; url: string }> = [];
  let failure = 0;
  let streamFailure = false;
  const upstream = fastify();
  upstream.post("/:channel/*", async (request, reply) => {
    const channel = (request.params as { channel: string }).channel;
    const body = request.body as Record<string, unknown>;
    calls.push({ channel, body, url: request.url });
    if (channel === "a" && failure) return reply.status(failure).send({ error: { message: "busy" } });
    if (body.stream && streamFailure) return reply.type("text/event-stream").send('data: {"type":"response.failed","response":{"error":{"code":"ModelOverloaded","message":"Provider stream failed"}}}\n\ndata: {"usage":{"input_tokens":2}}\n\ndata: [DONE]\n\n');
    if (body.stream) return reply.type("text/event-stream").send('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n');
    return { model: body.model, channel, choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
  });
  await upstream.listen({ host: "127.0.0.1", port: 0 });
  const port = (upstream.server.address() as AddressInfo).port;
  const built = await buildServer({ ...loadConfig(), nodeEnv: "test", databaseUrl: "pglite://memory", redisUrl: "memory://", autoMigrate: true });
  const { app, store } = built;
  const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@example.com", password: "ChangeMe123!" } });
  const admin = { cookie: String(login.headers["set-cookie"]) };
  const provider = async (channel: string) => store.createProvider({ name: channel, slug: channel, baseUrl: `http://127.0.0.1:${port}/${channel}`, authMode: "none", secretRef: "", commonHeaders: {}, commonQuery: {}, status: "available" });
  const a = await provider("a");
  const b = await provider("b");
  const create = await app.inject({ method: "POST", url: "/admin/api/models", headers: admin, payload: {
    modelKey: "shared", displayName: "Shared", capability: "text", channel: { providerId: a.id, upstreamModelKey: "upstream-a", requestMapping: { strategy: "openai-chat-compatible", modelPath: "$.model" } }
  } });
  expect(create.statusCode).toBe(200);
  await store.createPricingRule({ model: "shared", capability: "text", pricingMode: "token", inputCreditsPerMillionTokens: 1, outputCreditsPerMillionTokens: 4, minimumCredits: 0.001, status: "active" });
  const add = async (strategy = "openai-chat-compatible", enabled = true) => {
    const before = new Set((await store.listModelAdapters()).map((channel) => channel.adapterKey));
    const result = await app.inject({ method: "POST", url: "/admin/api/models/shared/channels", headers: admin, payload: { providerId: b.id, upstreamModelKey: "upstream-b", enabled, requestMapping: { strategy, modelPath: "$.model" } } });
    expect(result.statusCode).toBe(200);
    const added = result.json().channels.find((channel: { adapterKey: string }) => !before.has(channel.adapterKey));
    expect(await store.findActivePricing("shared", "text", added.adapterKey)).toBeNull();
    expect(added.pricing).toBeNull();
    const price = await app.inject({ method: "POST", url: "/admin/api/pricing-rules", headers: admin, payload: { model: "shared", modelAdapterKey: added.adapterKey, capability: "text", pricingMode: "token", inputCreditsPerMillionTokens: 1, outputCreditsPerMillionTokens: 4, minimumCredits: 0.001 } });
    expect(price.statusCode, price.body).toBe(200);
    return result.json();
  };
  const account = await store.createAccount({ name: "Routing", initialCredits: 10 });
  const token = await store.createApiToken(account.id, { name: "Routing", scopes: Object.values(SCOPES), allowedAdapterKeys: ["shared"], allowedCapabilities: ["text"], rateLimit: { rpm: 200, concurrency: 10 }, budget: {}, ipAllowlist: [] });
  const headers = { authorization: `Bearer ${token.token}` };
  const call = (extra: Record<string, unknown> = {}, url = "/v1/chat/completions") => app.inject({ method: "POST", url, headers, payload: { model: "shared", messages: [{ role: "user", content: "hello" }], max_tokens: 20, ...extra } });
  return { ...built, upstream, admin, a, b, account, token, calls, headers, add, call, fail: (status: number) => { failure = status; }, failStream: () => { streamFailure = true; }, close: async () => { await app.close(); await upstream.close(); } };
}

describe("text model routing and deletion", () => {
  it("moves a priced route, removes the empty ID and cached grants, and routes by admin priority", async () => {
    const f = await fixture();
    try {
      expect((await f.call()).statusCode).toBe(200);
      const [history] = await f.store.listTasks(f.account.id);
      const source = (await f.store.getModel("shared"))!;
      const [route] = await f.store.modelAdaptersForModel(source.id);
      const price = (await f.store.findActivePricing("shared", "text", route.adapterKey))!;
      const target = await f.app.inject({ method: "POST", url: "/admin/api/models", headers: f.admin, payload: {
        modelKey: "target", displayName: "Target", capability: "text", channel: {
          providerId: f.b.id, upstreamModelKey: "upstream-b", requestMapping: { strategy: "openai-chat-compatible", modelPath: "$.model" }
        }
      } });
      expect(target.statusCode).toBe(200);
      const backup = target.json().channels[0];
      await f.store.createPricingRule({ model: "target", capability: "text", modelAdapterKey: backup.adapterKey, minimumCredits: 0.002 });
      await f.store.updateApiToken(f.token.id, { allowedAdapterKeys: ["shared", "target"] });
      // Warm both token caches before the transaction removes the old grant.
      await f.store.getApiToken(f.token.id);
      await f.store.findTokenByHash(f.token.tokenHash);
      const moved = await f.app.inject({ method: "PATCH", url: `/admin/api/models/shared/channels/${route.adapterKey}`, headers: f.admin, payload: { platformModelKey: "target" } });
      expect(moved.statusCode, moved.body).toBe(200);
      expect(moved.json().channels.map((c: { adapterKey: string }) => c.adapterKey)).toEqual([backup.adapterKey, route.adapterKey]);
      expect(await f.store.getModel("shared")).toBeNull();
      expect(await f.store.getApiToken(f.token.id)).toMatchObject({ allowedAdapterKeys: ["target"] });
      expect(await f.store.findTokenByHash(f.token.tokenHash)).toMatchObject({ allowedAdapterKeys: ["target"] });
      expect(await f.store.getPricingRule(price.id)).toEqual({ ...price, model: "target", updatedAt: expect.any(String) });
      expect(await f.store.getTask(history.id)).toEqual(history);
      expect((await f.call({ model: "target" })).json().channel).toBe("b");
      const order = [route.adapterKey, backup.adapterKey];
      const sorted = await f.app.inject({ method: "PUT", url: "/admin/api/models/target/channels/order", headers: f.admin, payload: { adapterKeys: order } });
      expect(sorted.statusCode).toBe(200);
      expect(sorted.json().channels.map((c: { priority: number }) => c.priority)).toEqual([10, 20]);
      const invalid = await f.app.inject({ method: "PUT", url: "/admin/api/models/target/channels/order", headers: f.admin, payload: { adapterKeys: [route.adapterKey, route.adapterKey] } });
      expect(invalid.statusCode).toBe(400);
      expect((await f.call({ model: "target" })).json().channel).toBe("a");
      f.fail(503);
      expect((await f.call({ model: "target" })).json().channel).toBe("b");
      // Reusing the now-free platform ID must not collide with the moved adapter key.
      const recreated = await f.app.inject({ method: "POST", url: "/admin/api/models", headers: f.admin, payload: {
        modelKey: "shared", displayName: "Recreated", capability: "text", channel: { providerId: f.a.id, upstreamModelKey: "new-upstream" }
      } });
      expect(recreated.statusCode, recreated.body).toBe(200);
      expect(recreated.json().channels[0].adapterKey).not.toBe(route.adapterKey);
      expect((await f.store.getTask(history.id))?.pricingRuleSnapshot).toEqual(history.pricingRuleSnapshot);
    } finally { await f.close(); }
  });

  it("deletes the last channel and its platform ID while preserving historical snapshots", async () => {
    const f = await fixture();
    try {
      await f.call();
      const [history] = await f.store.listTasks(f.account.id);
      const model = (await f.store.getModel("shared"))!;
      const [route] = await f.store.modelAdaptersForModel(model.id);
      await f.store.getApiToken(f.token.id);
      const deleted = await f.app.inject({ method: "DELETE", url: `/admin/api/models/shared/channels/${route.adapterKey}`, headers: f.admin });
      expect(deleted.json()).toMatchObject({ deleted: true, modelKey: "shared", channels: [] });
      expect(await f.store.getModel("shared")).toBeNull();
      expect(await f.store.getModelAdapter(route.adapterKey)).toBeNull();
      expect(await f.store.listPricingRules()).toEqual([]);
      expect((await f.store.getApiToken(f.token.id))?.allowedAdapterKeys).toEqual([]);
      expect(await f.store.getTask(history.id)).toEqual({ ...history, pricingRuleId: null });
    } finally { await f.close(); }
  });

  it("prioritizes upstream mappings, skips unavailable routes, and keeps permissions/pricing on one public model", async () => {
    const f = await fixture();
    try {
      const model = await f.add();
      expect(model.channels).toHaveLength(2);
      const second = model.channels.find((channel: { providerId: string }) => channel.providerId === f.b.id);
      const responses = [];
      for (let index = 0; index < 4; index += 1) responses.push((await f.call()).json());
      expect(responses.map((response) => response.channel)).toEqual(["a", "a", "a", "a"]);
      expect(responses[0].channel).toBe(responses[1].channel);
      expect(responses.every((response) => response.model === `upstream-${response.channel}`)).toBe(true);
      await f.store.updateProvider(f.a.id, { status: "disabled" });
      expect((await f.call()).json().channel).toBe("b");
      const listed = await f.app.inject({ method: "GET", url: "/v1/models", headers: f.headers });
      expect(listed.json().data.map((model: { id: string }) => model.id)).toEqual(["shared"]);
      const disabled = await f.app.inject({ method: "PATCH", url: `/admin/api/models/shared/channels/${second.adapterKey}`, headers: f.admin, payload: { enabled: false } });
      expect(disabled.statusCode).toBe(200);
      await f.store.updateModel("shared", { enabled: false });
      await f.store.updateModel("shared", { enabled: true, displayName: "Renamed" });
      expect((await f.store.getModelAdapter(second.adapterKey))?.enabled).toBe(false);
      expect((await f.call()).statusCode).toBe(503);
      await f.store.updateProvider(f.a.id, { status: "available" });
      expect((await f.call()).json().channel).toBe("a");
      await f.app.inject({ method: "PATCH", url: `/admin/api/models/shared/channels/${second.adapterKey}`, headers: f.admin, payload: { enabled: true, requestMapping: { strategy: "anthropic-messages" } } });
      expect((await f.call()).json().channel).toBe("a");
      expect((await f.call({}, "/v1/messages")).json().channel).toBe("b");
      expect((await f.call({}, "/v1/responses")).statusCode).toBe(503);
      const removed = await f.app.inject({ method: "DELETE", url: `/admin/api/models/shared/channels/${second.adapterKey}`, headers: f.admin });
      expect(removed.json().channels).toHaveLength(1);
      expect((await f.store.listPricingRules()).filter((rule) => rule.model === "shared")).toHaveLength(1);
    } finally { await f.close(); }
  });

  it("fails over retryable errors and initial stream failures with one task and one charge per request", async () => {
    const f = await fixture();
    try {
      await f.add();
      await f.store.updateProvider(f.b.id, { status: "degraded" });
      for (const status of [408, 429, 500, 503]) {
        f.fail(status);
        const before = f.calls.length;
        expect((await f.call()).json().channel).toBe("b");
        expect(f.calls.slice(before).map((call) => call.channel)).toEqual(["a", "b"]);
      }
      f.fail(400);
      const before = f.calls.length;
      expect((await f.call()).statusCode).toBe(400);
      expect(f.calls.slice(before).map((call) => call.channel)).toEqual(["a"]);
      f.fail(503);
      const stream = await f.call({ stream: true });
      expect(stream.statusCode).toBe(200);
      expect(stream.body).toContain("[DONE]");
      const tasks = await f.store.listTasks(f.account.id);
      expect(tasks).toHaveLength(6);
      for (const task of tasks) {
        expect(task.failureRecords).toHaveLength(1);
        expect(task.failureRecords?.[0]).toMatchObject({ source: "upstream", message: "busy", response: { error: { message: "busy" } } });
        expect((await f.store.getRequestLog(task.apiRequestId!))?.failureRecords).toEqual(task.failureRecords);
      }
      expect(tasks.filter((task) => task.billingStatus === "captured")).toHaveLength(5);
      expect(tasks.filter((task) => task.billingStatus === "captured").every((task) => task.provider === "b" && task.model === "shared")).toBe(true);
      expect(tasks.filter((task) => task.status === "failed")).toHaveLength(1);
      const credit = await f.store.getCreditAccount(f.account.id);
      expect(credit?.balanceCredits).toBeCloseTo(9.995, 9);
      expect(credit?.reservedCredits).toBe(0);
      // A connection failure on A also falls back to B.
      await f.store.updateProvider(f.a.id, { baseUrl: "http://127.0.0.1:1" });
      expect((await f.call()).json().channel).toBe("b");
    } finally { await f.close(); }
  });

  it("records upstream stream errors even when a usage event follows the failure", async () => {
    const f = await fixture();
    try {
      f.failStream();
      const response = await f.call({ stream: true });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("ModelOverloaded");
      const [task] = await f.store.listTasks(f.account.id);
      expect(task).toMatchObject({ status: "failed", errorCode: "ModelOverloaded", errorMessage: "Provider stream failed", billingStatus: "released" });
      expect(task.failureRecords).toEqual([expect.objectContaining({ source: "upstream", httpStatus: 200, code: "ModelOverloaded", response: { type: "response.failed", response: { error: { code: "ModelOverloaded", message: "Provider stream failed" } }, usage: { input_tokens: 2 } } })]);
      expect((await f.store.getRequestLog(task.apiRequestId!))?.failureRecords).toEqual(task.failureRecords);
    } finally { await f.close(); }
  });

  it("deletes routes/pricing/token grants, preserves history, and prevents deleting active tasks", async () => {
    const f = await fixture();
    try {
      await f.add();
      expect((await f.call()).statusCode).toBe(200);
      const [task] = await f.store.listTasks(f.account.id);
      await f.store.updateTask(task.id, { status: "processing" });
      const blocked = await f.app.inject({ method: "DELETE", url: "/admin/api/models/shared", headers: f.admin });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error.code).toBe("model_in_use");
      expect(await f.store.getModel("shared")).not.toBeNull();
      await f.store.updateTask(task.id, { status: "completed" });
      const response = await f.app.inject({ method: "DELETE", url: "/admin/api/models/shared", headers: f.admin });
      expect(response.json()).toMatchObject({ deleted: true, modelKey: "shared" });
      expect(await f.store.getModel("shared")).toBeNull();
      expect(await f.store.listModelAdapters()).toHaveLength(0);
      expect(await f.store.listPricingRules()).toHaveLength(0);
      expect((await f.store.listApiTokens(f.account.id))[0].allowedAdapterKeys).toEqual([]);
      expect((await f.store.listTasks(f.account.id))[0]).toMatchObject({ id: task.id, model: "shared", billingStatus: "captured" });
      expect(await f.store.listRequestLogs(f.account.id)).toHaveLength(1);
      expect((await f.call()).statusCode).toBe(404);
    } finally { await f.close(); }
  });
});
