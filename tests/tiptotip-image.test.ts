import type { AddressInfo } from "node:net";
import fastify from "fastify";
import { describe, expect, it } from "vitest";
import { vi } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { SCOPES } from "../src/domain/scopes.js";
import type { DatabaseStore } from "../src/repositories/database-store.js";
import { buildServer } from "../src/server.js";

async function testServer() {
  return buildServer({
    ...loadConfig(),
    tokenPepper: "tiptotip-image-test-pepper",
    sessionPepper: "tiptotip-image-session-pepper",
    databaseUrl: "pglite://memory",
    autoMigrate: true,
    nodeEnv: "test",
    mediaStorageEndpoint: "memory://",
    mediaPublicBaseUrl: "http://gateway.test"
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitFor<T>(read: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for asynchronous image task.");
}

async function createTiptotipUpstream() {
  const gate = deferred();
  const requests: Array<Record<string, unknown>> = [];
  const state = {
    block: true,
    statusCode: 200,
    body: {
      model: "gpt-image-2",
      created: 1_787_326_685,
      data: [{ url: "https://cdn.example.com/results/image.png", size: "2048x2048" }],
      usage: { generated_images: 1, output_tokens: 100, total_tokens: 100 }
    } as Record<string, unknown>
  };
  const upstream = fastify({ logger: false });
  upstream.post("/v1/images/generations", async (request, reply) => {
    requests.push({ authorization: request.headers.authorization, body: request.body });
    if (state.block) await gate.promise;
    reply.header("x-request-id", "sync-image-failure-request");
    return reply.status(state.statusCode).send(state.body);
  });
  await upstream.listen({ host: "127.0.0.1", port: 0 });
  const address = upstream.server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    state,
    release: gate.resolve,
    close: () => upstream.close()
  };
}

async function createTiptotipClient(store: DatabaseStore, baseUrl: string) {
  const provider = await store.createProvider({
    name: "Tiptotip Images",
    slug: `tiptotip-images-${Math.random().toString(16).slice(2)}`,
    baseUrl,
    authMode: "bearer",
    secretRef: "plain:tiptotip-provider-key",
    commonHeaders: {},
    commonQuery: {},
    config: { kind: "image", imageStrategy: "tiptotip-images-sync", requestConcurrency: 4 },
    status: "available"
  });
  const modelKey = `tiptotip-${Math.random().toString(16).slice(2)}`;
  await store.createModelAdapter({
    providerId: provider.id,
    adapterKey: modelKey,
    modelKey: "gpt-image-2",
    displayName: "GPT Image 2",
    capability: "image",
    enabled: true,
    endpoint: "/images/generations",
    method: "POST",
    parameterSchema: { maxOutputImages: 4, maxReferenceImages: 8 },
    requestMapping: {
      strategy: "tiptotip-images-sync",
      modelPath: "$.model",
      quantity: { path: "$.n", default: 1, max: 4, reserveStrategy: "requested" },
      referenceImages: { path: "$.image", format: "string_or_array", max: 8 }
    },
    responseMapping: { outputPath: "$.data" },
    poll: { mode: "none" },
    streaming: {},
    rateLimit: {},
    fallback: {}
  });
  await store.createPricingRule({
    model: modelKey,
    capability: "image",
    pricingMode: "unit",
    billingUnit: "image",
    baseCredits: 2,
    unitCredits: 3,
    settingMultipliers: {},
    status: "active"
  });
  const account = await store.createAccount({
    name: "Tiptotip Customer",
    type: "customer",
    status: "active",
    billingMode: "prepaid",
    metadata: {},
    initialCredits: 100
  });
  const token = await store.createApiToken(account.id, {
    name: "Tiptotip Token",
    scopes: Object.values(SCOPES),
    modelAccessMode: "selected",
    allowedAdapterKeys: [modelKey],
    allowedCapabilities: ["image"],
    rateLimit: { rpm: 1000, concurrency: 8 },
    budget: { perRequestCredits: 100, dailyCredits: 1000, monthlyCredits: 10000 },
    ipAllowlist: []
  });
  return { provider, modelKey, account, token };
}

describe("Tiptotip synchronous image channel", () => {
  it("normalizes admin configuration, preserves editable credentials, and protects channel bindings", async () => {
    const { app, store } = await testServer();
    try {
      const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@example.com", password: "ChangeMe123!" } });
      const headers = { cookie: String(login.headers["set-cookie"]) };
      const input = { name: "Tiptotip", slug: "tiptotip", baseUrl: "https://ai.tiptotip.cn/v1", authMode: "bearer", apiKey: "old-key", config: { imageStrategy: "tiptotip-images-sync" } };
      const created = await app.inject({ method: "POST", url: "/admin/api/providers", headers, payload: input });
      expect(created.statusCode, created.body).toBe(200);
      expect(created.json()).toMatchObject({ secretRef: "secret://redacted", config: { kind: "image", imageStrategy: "tiptotip-images-sync", requestConcurrency: 4, requestTimeoutMs: 600000 } });
      const providerId = created.json().id as string;
      const update = await app.inject({ method: "PATCH", url: `/admin/api/providers/${providerId}`, headers, payload: { baseUrl: "https://proxy.example/v1", apiKey: "new-key" } });
      expect(update.statusCode).toBe(200);
      expect(await store.getProviderFresh(providerId)).toMatchObject({ baseUrl: "https://proxy.example/v1", secretRef: "plain:new-key" });
      const model = await app.inject({ method: "POST", url: "/admin/api/models", headers, payload: {
        modelKey: "tiptotip-platform", displayName: "Tiptotip Platform", capability: "image", enabled: true,
        channel: { providerId, upstreamModelKey: "wanx-v1", endpoint: "/ignored", requestMapping: { strategy: "tiptotip-images-sync", quantity: { default: 2, max: 6 }, referenceImages: { max: 10 } } }
      } });
      expect(model.statusCode, model.body).toBe(200);
      expect(model.json().channel).toMatchObject({ upstreamModelKey: "wanx-v1", endpoint: "/images/generations", method: "POST",
        requestMapping: { strategy: "tiptotip-images-sync", modelPath: "$.model", quantity: { path: "$.n", default: 2, max: 6, reserveStrategy: "requested" }, referenceImages: { path: "$.image", format: "string_or_array", max: 10 } },
        responseMapping: { outputPath: "$.data" }, poll: { mode: "none" } });
      const swapped = await app.inject({ method: "PATCH", url: `/admin/api/providers/${providerId}`, headers, payload: { config: { imageStrategy: "openai-images-sync" } } });
      expect(swapped.statusCode).toBe(409);
      const invalidAuth = await app.inject({ method: "POST", url: "/admin/api/providers", headers, payload: { ...input, slug: "invalid", authMode: "none" } });
      expect(invalidAuth.statusCode).toBe(400);
      const wrongModel = await app.inject({ method: "POST", url: "/admin/api/models", headers, payload: {
        modelKey: "wrong-strategy", displayName: "wrong", capability: "image", channel: { providerId, upstreamModelKey: "gpt-image-2", requestMapping: { strategy: "openai-images-sync" } }
      } });
      expect(wrongModel.statusCode).toBe(400);
      const wrongCapability = await app.inject({ method: "POST", url: "/admin/api/models", headers, payload: {
        modelKey: "wrong-capability", displayName: "wrong", capability: "text", channel: { providerId, upstreamModelKey: "gpt", requestMapping: { strategy: "openai-chat-compatible" } }
      } });
      expect(wrongCapability.statusCode).toBe(400);
    } finally { await app.close(); }
  }, 15_000);

  it("wraps JSON generation as a task, maps references, and bills for every returned image once", async () => {
    const upstream = await createTiptotipUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createTiptotipClient(store, upstream.baseUrl);
      upstream.state.body = { created: 1787326685, data: [
        { url: "https://cdn.example.com/1.png", size: "1024x1024" },
        { url: "https://cdn.example.com/2.webp" }
      ] };
      const created = await app.inject({ method: "POST", url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` }, payload: {
          model: client.modelKey, prompt: "一只宇航员猫", n: 3,
          reference_images: ["https://cdn.example.com/ref-1.png", "https://cdn.example.com/ref-2.png"],
          resolution: "1024x1024", ratio: "1:1", watermark: false, metadata: { private: true }
        } });
      expect(created.statusCode).toBe(202);
      expect(created.json()).toMatchObject({ id: expect.stringMatching(/^img_/), object: "image.generation", status: "processing", images: [] });
      const taskId = created.json().id as string;
      await waitFor(() => Promise.resolve(upstream.requests.length), (n) => n === 1);
      expect(upstream.requests[0]).toEqual({ authorization: "Bearer tiptotip-provider-key", body: {
        model: "gpt-image-2", prompt: "一只宇航员猫", n: 3,
        image: ["https://cdn.example.com/ref-1.png", "https://cdn.example.com/ref-2.png"],
        resolution: "1024x1024", ratio: "1:1", watermark: false, response_format: "url"
      } });
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 11 });
      const pending = await app.inject({ method: "GET", url: `/v1/tasks/${taskId}`, headers: { authorization: `Bearer ${client.token.token}` } });
      expect(pending.json()).toMatchObject({ status: "processing", images: [] });
      upstream.release();
      await waitFor(() => store.getTask(taskId), (task) => task?.status === "completed");
      for (let i = 0; i < 2; i++) {
        const query = await app.inject({ method: "GET", url: `/v1/tasks/${taskId}`, headers: { authorization: `Bearer ${client.token.token}` } });
        expect(query.json()).toMatchObject({ status: "completed", images: [
          { url: "https://cdn.example.com/1.png", mime_type: "image/png", size: "1024x1024" },
          { url: "https://cdn.example.com/2.webp", mime_type: "image/webp", size: "1024x1024" }
        ], usage: { estimated_credits: 11, captured_credits: 8 } });
      }
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 92, reservedCredits: 0 });
      expect((await store.listLedger(client.account.id)).filter((e) => e.taskId === taskId && e.entryType === "capture")).toHaveLength(1);
      expect(upstream.requests).toHaveLength(1);
    } finally { upstream.release(); await app.close(); await upstream.close(); }
  }, 15_000);

  it("accepts the documented reference aliases and stores all base64 results as image URLs", async () => {
    const upstream = await createTiptotipUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createTiptotipClient(store, upstream.baseUrl);
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
      upstream.state.block = false;
      for (const refs of [
        { image: "https://cdn.example.com/ref.png" },
        { image: ["https://cdn.example.com/ref.png"] },
        { image_urls: ["https://cdn.example.com/ref.png"] }
      ]) {
        upstream.state.body = { data: [{ b64_json: png.toString("base64") }, { b64_json: png.toString("base64") }] };
        const created = await app.inject({ method: "POST", url: "/v1/images/generations", headers: { authorization: `Bearer ${client.token.token}` },
          payload: { model: client.modelKey, prompt: "edit", ...refs, n: 2, response_format: "b64_json" } });
        expect(created.statusCode).toBe(202);
        const taskId = created.json().id as string;
        await waitFor(() => store.getTask(taskId), (task) => task?.status === "completed");
        const query = await app.inject({ method: "GET", url: `/v1/tasks/${taskId}`, headers: { authorization: `Bearer ${client.token.token}` } });
        expect(query.json().images).toHaveLength(2);
        for (const output of query.json().images) {
          expect(output.url).toContain("http://gateway.test/media/");
          const download = await app.inject({ method: "GET", url: new URL(output.url).pathname + new URL(output.url).search });
          expect(download.statusCode).toBe(200);
          expect(download.rawPayload).toEqual(png);
        }
        expect(query.body).not.toContain("b64_json");
        expect(upstream.requests.at(-1)).toMatchObject({ body: { image: "https://cdn.example.com/ref.png", response_format: "b64_json", n: 2 } });
      }
    } finally { upstream.release(); await app.close(); await upstream.close(); }
  }, 15_000);

  it("rejects invalid parameters before submission and releases reservations", async () => {
    const upstream = await createTiptotipUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createTiptotipClient(store, upstream.baseUrl);
      for (const [extra, code] of [
        [{ prompt: " " }, "prompt_required"],
        [{ n: 5 }, "image_count_exceeded"],
        [{ n: 1.5 }, "invalid_image_count"],
        [{ size: "1024x1024", resolution: "2K" }, "image_size_conflict"],
        [{ reference_images: "https://cdn.example.com/ref.png" }, "invalid_reference_images"],
        [{ reference_images: ["data:image/png;base64,AAAA"] }, "invalid_reference_images"],
        [{ image_urls: "https://cdn.example.com/ref.png" }, "invalid_reference_images"],
        [{ image: "https://cdn.example.com/ref.png", reference_images: [] }, "reference_image_fields_conflict"],
        [{ reference_images: Array(9).fill("https://cdn.example.com/ref.png") }, "too_many_reference_images"],
        [{ response_format: "jpeg" }, "invalid_response_format"],
        [{ mask: "https://cdn.example.com/mask.png" }, "image_mask_not_supported"]
      ] as const) {
        const response = await app.inject({ method: "POST", url: "/v1/images/generations", headers: { authorization: `Bearer ${client.token.token}` },
          payload: { ...{ model: client.modelKey, prompt: "draw" }, ...extra } });
        expect(response.statusCode, response.body).toBe(400);
        expect(response.json().error.code).toBe(code);
      }
      expect(upstream.requests).toHaveLength(0);
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 0 });
    } finally { upstream.release(); await app.close(); await upstream.close(); }
  }, 15_000);

  it("reports a definitive upstream error and refunds the reservation", async () => {
    const upstream = await createTiptotipUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createTiptotipClient(store, upstream.baseUrl);
      upstream.state.block = false;
      upstream.state.statusCode = 400;
      upstream.state.body = { error: { code: "content_rejected", message: "Prompt rejected" } };
      const created = await app.inject({ method: "POST", url: "/v1/images/generations", headers: { authorization: `Bearer ${client.token.token}` }, payload: { model: client.modelKey, prompt: "draw" } });
      const taskId = created.json().id as string;
      await waitFor(() => store.getTask(taskId), (task) => task?.status === "failed" && task.billingStatus === "released");
      const result = await app.inject({ method: "GET", url: `/v1/tasks/${taskId}`, headers: { authorization: `Bearer ${client.token.token}` } });
      expect(result.json()).toMatchObject({ status: "failed", images: [], error: { code: "content_rejected", message: "Prompt rejected" } });
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 0 });
    } finally { upstream.release(); await app.close(); await upstream.close(); }
  }, 15_000);

  it("retries base64 storage without exposing raw data or generating again", async () => {
    const upstream = await createTiptotipUpstream();
    const { app, store, gateway } = await testServer();
    try {
      const client = await createTiptotipClient(store, upstream.baseUrl);
      upstream.state.block = false;
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
      upstream.state.body = { data: [{ b64_json: png.toString("base64") }] };
      const save = vi.spyOn(store, "createMediaArtifact").mockRejectedValue(new Error("temporary storage metadata failure"));
      const created = await app.inject({ method: "POST", url: "/v1/images/generations", headers: { authorization: `Bearer ${client.token.token}` }, payload: { model: client.modelKey, prompt: "draw", response_format: "b64_json" } });
      const taskId = created.json().id as string;
      await waitFor(() => store.getTask(taskId), (task) => task?.stage === "materializing" && task.errorCode === "image_finalization_pending");
      const pending = await app.inject({ method: "GET", url: `/v1/tasks/${taskId}`, headers: { authorization: `Bearer ${client.token.token}` } });
      expect(pending.json()).toMatchObject({ status: "processing", images: [] });
      expect(pending.body).not.toContain("b64_json");
      save.mockRestore();
      await gateway.resumeImageFinalization();
      await waitFor(() => store.getTask(taskId), (task) => task?.status === "completed");
      expect(upstream.requests).toHaveLength(1);
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 95, reservedCredits: 0 });
    } finally { vi.restoreAllMocks(); upstream.release(); await app.close(); await upstream.close(); }
  }, 15_000);
});
