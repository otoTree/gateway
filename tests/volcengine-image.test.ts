import type { AddressInfo } from "node:net";
import fastify from "fastify";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { SCOPES } from "../src/domain/scopes.js";
import type { DatabaseStore } from "../src/repositories/database-store.js";
import { buildServer } from "../src/server.js";

async function testServer() {
  return buildServer({
    ...loadConfig(),
    tokenPepper: "volcengine-image-test-pepper",
    sessionPepper: "volcengine-image-session-pepper",
    databaseUrl: "pglite://memory",
    autoMigrate: true,
    nodeEnv: "test"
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

async function createArkUpstream() {
  const gate = deferred();
  const requests: Array<Record<string, unknown>> = [];
  const state = {
    block: true,
    statusCode: 200,
    body: {
      model: "doubao-seedream-5-0-pro-260628",
      created: 1_787_326_685,
      data: [{ url: "https://ark.example/results/seedream.png", size: "2048x2048" }],
      usage: { generated_images: 1, output_tokens: 100, total_tokens: 100 }
    } as Record<string, unknown>
  };
  const upstream = fastify({ logger: false });
  upstream.post("/api/v3/images/generations", async (request, reply) => {
    requests.push({ authorization: request.headers.authorization, body: request.body });
    if (state.block) await gate.promise;
    reply.header("x-request-id", "sync-image-failure-request");
    return reply.status(state.statusCode).send(state.body);
  });
  await upstream.listen({ host: "127.0.0.1", port: 0 });
  const address = upstream.server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/api/v3`,
    requests,
    state,
    release: gate.resolve,
    close: () => upstream.close()
  };
}

async function createArkClient(store: DatabaseStore, baseUrl: string) {
  const provider = await store.createProvider({
    name: "Volcengine Ark Images",
    slug: `volcengine-ark-images-${Math.random().toString(16).slice(2)}`,
    baseUrl,
    authMode: "bearer",
    secretRef: "plain:ark-provider-key",
    commonHeaders: {},
    commonQuery: {},
    config: { kind: "image", imageStrategy: "volcengine-images-sync", requestConcurrency: 4 },
    status: "available"
  });
  const modelKey = `seedream-${Math.random().toString(16).slice(2)}`;
  await store.createModelAdapter({
    providerId: provider.id,
    adapterKey: modelKey,
    modelKey: "doubao-seedream-5-0-pro-260628",
    displayName: "Seedream 5.0 Pro",
    capability: "image",
    enabled: true,
    endpoint: "/images/generations",
    method: "POST",
    parameterSchema: { maxOutputImages: 1, maxReferenceImages: 10 },
    requestMapping: {
      strategy: "volcengine-images-sync",
      modelPath: "$.model",
      quantity: { path: "", default: 1, max: 1, reserveStrategy: "max" },
      referenceImages: { path: "$.image", format: "string_or_array", max: 10 }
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
    name: "Seedream Customer",
    type: "customer",
    status: "active",
    billingMode: "prepaid",
    metadata: {},
    initialCredits: 100
  });
  const token = await store.createApiToken(account.id, {
    name: "Seedream Token",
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

describe("Volcengine Ark synchronous image channel", () => {
  it("returns a platform task immediately and completes it from the synchronous URL response", async () => {
    const upstream = await createArkUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createArkClient(store, upstream.baseUrl);
      const create = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: {
          model: client.modelKey,
          prompt: "保留主体，改成杂志封面",
          reference_images: ["https://cdn.example.com/reference.png"],
          size: "2K",
          output_format: "png",
          watermark: false,
          stream: true,
          response_format: "b64_json"
        }
      });

      expect(create.statusCode).toBe(202);
      expect(create.json()).toMatchObject({ id: expect.stringMatching(/^img_/), status: "processing", images: [] });
      const taskId = create.json().id as string;
      expect(await store.getTask(taskId)).toMatchObject({ status: "processing", providerTaskId: null });
      await waitFor(async () => upstream.requests.length, (count) => count === 1);
      expect(upstream.requests[0]).toMatchObject({
        authorization: "Bearer ark-provider-key",
        body: {
          model: "doubao-seedream-5-0-pro-260628",
          prompt: "保留主体，改成杂志封面",
          image: "https://cdn.example.com/reference.png",
          size: "2K",
          output_format: "png",
          watermark: false,
          stream: false,
          response_format: "url"
        }
      });

      upstream.release();
      const completedTask = await waitFor(
        () => store.getTask(taskId),
        (task) => task?.status === "completed"
      );
      expect(completedTask).toMatchObject({ status: "completed", capturedCredits: 5, billingStatus: "captured" });
      const query = await app.inject({
        method: "GET",
        url: `/v1/tasks/${taskId}`,
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(query.statusCode).toBe(200);
      expect(query.json()).toMatchObject({
        id: taskId,
        status: "completed",
        model: client.modelKey,
        images: [{ url: "https://ark.example/results/seedream.png", size: "2048x2048", mime_type: "image/png" }],
        usage: { estimated_credits: 5, captured_credits: 5 }
      });
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 95, reservedCredits: 0 });
    } finally {
      upstream.release();
      await app.close();
      await upstream.close();
    }
  }, 15_000);

  it.each([200, 429])("persists original sync image failure details for HTTP %s", async (httpStatus) => {
    const upstream = await createArkUpstream();
    upstream.state.block = false;
    upstream.state.statusCode = httpStatus;
    upstream.state.body = { ResponseMetadata: { Error: { Code: "ImageRejected", Message: "Upstream rejected this image request" } }, access_token: "secret-diagnostic-token" };
    const { app, store } = await testServer();
    try {
      const client = await createArkClient(store, upstream.baseUrl);
      const created = await app.inject({ method: "POST", url: "/v1/images/generations", headers: { authorization: `Bearer ${client.token.token}` }, payload: { model: client.modelKey, prompt: "rejected image" } });
      expect(created.statusCode).toBe(202);
      const failed = await waitFor(() => store.getTask(created.json().id), (task) => task?.status === "failed" && task.billingStatus === "released");
      expect(failed).toMatchObject({ errorCode: "ImageRejected", errorMessage: "Upstream rejected this image request" });
      expect(failed?.failureRecords).toEqual([expect.objectContaining({ stage: "image_generation", source: "upstream", httpStatus, upstreamRequestId: "sync-image-failure-request", code: "ImageRejected", response: { ...upstream.state.body, access_token: "[redacted]" } })]);
      await waitFor(() => store.getRequestLog(failed!.apiRequestId!), (request) => request?.status === "failed");
      expect((await store.getRequestLog(failed!.apiRequestId!))?.failureRecords).toEqual(failed?.failureRecords);
    } finally {
      upstream.release();
      await app.close();
      await upstream.close();
    }
  }, 15_000);

  it("normalizes admin configuration while keeping Base URL, API Key, and upstream model replaceable", async () => {
    const { app, store } = await testServer();
    try {
      const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@example.com", password: "ChangeMe123!" } });
      const cookie = String(login.headers["set-cookie"]);
      const createdProvider = await app.inject({
        method: "POST",
        url: "/admin/api/providers",
        headers: { cookie },
        payload: {
          name: "Ark Images",
          slug: "ark-images",
          baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
          authMode: "bearer",
          apiKey: "old-ark-key",
          config: { kind: "image", imageStrategy: "volcengine-images-sync", requestConcurrency: 6 },
          status: "available"
        }
      });
      expect(createdProvider.statusCode).toBe(200);
      const providerId = createdProvider.json().id as string;

      const updatedProvider = await app.inject({
        method: "PATCH",
        url: `/admin/api/providers/${providerId}`,
        headers: { cookie },
        payload: { baseUrl: "https://ark-proxy.example/api/v3", apiKey: "new-ark-key" }
      });
      expect(updatedProvider.statusCode).toBe(200);
      expect(updatedProvider.json()).toMatchObject({ baseUrl: "https://ark-proxy.example/api/v3", secretRef: "secret://redacted" });
      expect(await store.getProviderFresh(providerId)).toMatchObject({ baseUrl: "https://ark-proxy.example/api/v3", secretRef: "plain:new-ark-key" });

      const model = await app.inject({
        method: "POST",
        url: "/admin/api/models",
        headers: { cookie },
        payload: {
          modelKey: "seedream-platform",
          displayName: "Seedream Platform",
          capability: "image",
          enabled: true,
          channel: {
            providerId,
            upstreamModelKey: "doubao-seedream-4-5-251128",
            endpoint: "/ignored",
            requestMapping: {
              strategy: "volcengine-images-sync",
              quantity: { default: 1, max: 15 },
              referenceImages: { max: 14 }
            }
          }
        }
      });
      expect(model.statusCode).toBe(200);
      expect(model.json().channel).toMatchObject({
        upstreamModelKey: "doubao-seedream-4-5-251128",
        endpoint: "/images/generations",
        requestMapping: {
          strategy: "volcengine-images-sync",
          quantity: { path: "", default: 1, max: 15, reserveStrategy: "max" },
          referenceImages: { path: "$.image", format: "string_or_array", max: 14 }
        },
        responseMapping: { outputPath: "$.data" },
        poll: { mode: "none" }
      });
    } finally {
      await app.close();
    }
  }, 15_000);
});
