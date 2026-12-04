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
    tokenPepper: "rightapi-image-test-pepper",
    sessionPepper: "rightapi-image-session-pepper",
    databaseUrl: "pglite://memory",
    autoMigrate: true,
    nodeEnv: "test"
  });
}

async function createRightApiUpstream() {
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
  const requests: Array<Record<string, unknown>> = [];
  const state: {
    createResponse: { statusCode: number; body: Record<string, unknown> };
    queryResponse: { statusCode: number; body: Record<string, unknown> };
  } = {
    createResponse: { statusCode: 200, body: { task_id: "rightapi-task-1", status: "processing", error: null } },
    queryResponse: { statusCode: 200, body: { task_id: "rightapi-task-1", status: "in_progress", progress: 45 } }
  };
  const upstream = fastify({ logger: false });
  upstream.get("/reference.png", async (_request, reply) => reply.type("image/png").send(imageBytes));
  upstream.post("/draw/v1/images/generations", async (request, reply) => {
    requests.push({ kind: "generation", authorization: request.headers.authorization, body: request.body });
    return reply.status(state.createResponse.statusCode).send(state.createResponse.body);
  });
  upstream.get("/v1/tasks/:taskId", async (request, reply) => {
    requests.push({ kind: "query", authorization: request.headers.authorization, params: request.params });
    return reply.status(state.queryResponse.statusCode).send(state.queryResponse.body);
  });
  await upstream.listen({ host: "127.0.0.1", port: 0 });
  const address = upstream.server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    imageBytes,
    requests,
    state,
    close: () => upstream.close()
  };
}

async function createRightApiClient(store: DatabaseStore, baseUrl: string) {
  const provider = await store.createProvider({
    name: "RightAPI Images",
    slug: `rightapi-image-${Math.random().toString(16).slice(2)}`,
    baseUrl,
    authMode: "bearer",
    secretRef: "plain:rightapi-secret",
    commonHeaders: {},
    commonQuery: {},
    config: { kind: "image", imageStrategy: "rightapi-images", requestConcurrency: 4 },
    status: "available"
  });
  const modelKey = `rightapi-image-${Math.random().toString(16).slice(2)}`;
  await store.createModelAdapter({
    providerId: provider.id,
    adapterKey: modelKey,
    modelKey: "gpt-image-2",
    displayName: "RightAPI GPT Image 2",
    capability: "image",
    enabled: true,
    endpoint: "/draw/v1/images/generations",
    method: "POST",
    parameterSchema: { maxOutputImages: 4, maxReferenceImages: 4 },
    requestMapping: {
      strategy: "rightapi-images",
      modelPath: "$.model",
      quantity: { path: "$.n", default: 1, max: 4, reserveStrategy: "requested" },
      referenceImages: {
        path: "$.image",
        format: "data_url_array",
        max: 4,
        maxBytesPerImage: 1024 * 1024,
        maxTotalBytes: 2 * 1024 * 1024,
        fetchTimeoutMs: 5000
      }
    },
    responseMapping: {
      taskIdPath: "$.task_id",
      taskIdFallbackPath: "$.id",
      statusPath: "$.status",
      outputPath: "$.data",
      errorPath: "$.error.message",
      successStatuses: ["completed", "succeeded", "success", "done"],
      failureStatuses: ["failed", "error", "aborted", "canceled", "cancelled"]
    },
    poll: {
      endpoint: "/v1/tasks/{taskId}",
      method: "GET",
      statusPath: "$.status",
      outputPath: "$.data",
      errorPath: "$.error.message",
      successStatuses: ["completed", "succeeded", "success", "done"],
      failureStatuses: ["failed", "error", "aborted", "canceled", "cancelled"]
    },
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
    name: "RightAPI Customer",
    type: "customer",
    status: "active",
    billingMode: "prepaid",
    metadata: {},
    initialCredits: 100
  });
  const token = await store.createApiToken(account.id, {
    name: "RightAPI Token",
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

describe("RightAPI image supplier", () => {
  it("converts customer URLs to Data URLs and accepts a status-less success response", async () => {
    const upstream = await createRightApiUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createRightApiClient(store, upstream.baseUrl);
      const create = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: {
          model: client.modelKey,
          prompt: "参考图片生成产品主图",
          image: [`${upstream.baseUrl}/reference.png`],
          n: 1,
          size: "1:1",
          imageSize: "1K",
          async: true,
          custom: { keep: [1, false, "x"] }
        }
      });
      expect(create.statusCode).toBe(200);
      expect(create.json()).toEqual(upstream.state.createResponse.body);
      expect(upstream.requests[0]).toMatchObject({
        kind: "generation",
        authorization: "Bearer rightapi-secret",
        body: {
          model: "gpt-image-2",
          prompt: "参考图片生成产品主图",
          image: [`data:image/png;base64,${upstream.imageBytes.toString("base64")}`],
          n: 1,
          size: "1:1",
          imageSize: "1K",
          async: true,
          custom: { keep: [1, false, "x"] }
        }
      });
      expect((upstream.requests[0].body as Record<string, unknown>).reference_images).toBeUndefined();
      const task = (await store.listTasks(client.account.id))[0];
      expect(task).toMatchObject({ providerTaskId: "rightapi-task-1", status: "processing", estimatedCredits: 5 });
      expect(JSON.stringify(task.requestPayload)).not.toContain(upstream.imageBytes.toString("base64"));
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 5 });

      upstream.state.queryResponse = {
        statusCode: 200,
        body: { created: 1782800000, data: [{ url: "https://cdn.example.com/results/rightapi-task-1.png" }] }
      };
      const completed = await app.inject({
        method: "GET",
        url: `/v1/tasks/${task.id}`,
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(completed.statusCode).toBe(200);
      expect(completed.json()).toEqual(upstream.state.queryResponse.body);
      expect(await store.getTask(task.id)).toMatchObject({ status: "completed", billingStatus: "captured", capturedCredits: 5 });
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 95, reservedCredits: 0 });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("treats an explicit RightAPI failure as terminal and releases the reservation", async () => {
    const upstream = await createRightApiUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createRightApiClient(store, upstream.baseUrl);
      await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: client.modelKey, prompt: "will fail", n: 2, async: true }
      });
      const task = (await store.listTasks(client.account.id))[0];
      upstream.state.queryResponse = {
        statusCode: 200,
        body: {
          task_id: "rightapi-task-1",
          status: "failed",
          error: { code: "model_removed", message: "已下架，请使用nano-banana-fast模型" },
          cost: 0
        }
      };
      const failed = await app.inject({
        method: "GET",
        url: `/v1/tasks/${task.id}`,
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(failed.statusCode).toBe(200);
      expect(await store.getTask(task.id)).toMatchObject({
        status: "failed",
        errorCode: "model_removed",
        errorMessage: "已下架，请使用nano-banana-fast模型",
        billingStatus: "released",
        capturedCredits: 0
      });
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 0 });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("keeps a known task processing when a query is rate limited", async () => {
    const upstream = await createRightApiUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createRightApiClient(store, upstream.baseUrl);
      await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: client.modelKey, prompt: "wait", n: 1, async: true }
      });
      const task = (await store.listTasks(client.account.id))[0];
      upstream.state.queryResponse = {
        statusCode: 429,
        body: { error: { code: "rate_limited", type: "upstream_error", message: "too many requests" } }
      };
      const response = await app.inject({
        method: "GET",
        url: `/v1/tasks/${task.id}`,
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(response.statusCode).toBe(429);
      expect(await store.getTask(task.id)).toMatchObject({ status: "processing", billingStatus: "reserved", errorCode: "rate_limited" });
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 5 });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("rejects caller-supplied image payloads before contacting RightAPI", async () => {
    const upstream = await createRightApiUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createRightApiClient(store, upstream.baseUrl);
      const response = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: client.modelKey, prompt: "invalid", image: ["data:image/png;base64,AAAA"] }
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "direct_reference_payload_forbidden" } });
      expect(upstream.requests).toHaveLength(0);
      expect(await store.listTasks(client.account.id)).toHaveLength(0);
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 0 });

      const conflicting = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: {
          model: client.modelKey,
          prompt: "ambiguous",
          image: ["https://example.com/a.png"],
          reference_images: ["https://example.com/b.png"]
        }
      });
      expect(conflicting.statusCode).toBe(400);
      expect(conflicting.json()).toMatchObject({ error: { code: "reference_image_fields_conflict" } });
      expect(upstream.requests).toHaveLength(0);
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("normalizes RightAPI as a dedicated provider and rejects cross-strategy bindings", async () => {
    const { app } = await testServer();
    try {
      const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@example.com", password: "ChangeMe123!" } });
      const cookie = String(login.headers["set-cookie"]);
      const rightApiProvider = await app.inject({
        method: "POST",
        url: "/admin/api/providers",
        headers: { cookie },
        payload: {
          name: "RightAPI Images",
          slug: "rightapi-images",
          baseUrl: "https://www.rightapi.ai",
          authMode: "bearer",
          apiKey: "secret",
          config: { kind: "image", imageStrategy: "rightapi-images", requestConcurrency: 4 },
          status: "available"
        }
      });
      expect(rightApiProvider.statusCode).toBe(200);
      const modelPayload = {
        modelKey: "rightapi-gpt-image-2",
        displayName: "RightAPI GPT Image 2",
        capability: "image",
        enabled: true,
        channel: {
          providerId: rightApiProvider.json().id,
          upstreamModelKey: "gpt-image-2",
          endpoint: "/ignored",
          requestMapping: {
            strategy: "rightapi-images",
            quantity: { max: 4 },
            referenceImages: { max: 4, maxBytesPerImage: 8 * 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024, fetchTimeoutMs: 12000 }
          },
          responseMapping: { statusPath: "$.ignored" },
          poll: { endpoint: "/ignored" }
        }
      };
      const model = await app.inject({ method: "POST", url: "/admin/api/models", headers: { cookie }, payload: modelPayload });
      expect(model.statusCode).toBe(200);
      expect(model.json().channel).toMatchObject({
        endpoint: "/draw/v1/images/generations",
        requestMapping: {
          strategy: "rightapi-images",
          modelPath: "$.model",
          referenceImages: { path: "$.image", format: "data_url_array", max: 4 }
        },
        responseMapping: { statusPath: "$.status", outputPath: "$.data", errorPath: "$.error.message" },
        poll: { endpoint: "/v1/tasks/{taskId}", method: "GET", statusPath: "$.status", outputPath: "$.data" }
      });

      const invalidGeneric = await app.inject({
        method: "POST",
        url: "/admin/api/models",
        headers: { cookie },
        payload: {
          ...modelPayload,
          modelKey: "invalid-generic-on-rightapi",
          channel: { ...modelPayload.channel, requestMapping: { strategy: "openai-images-async", quantity: { max: 1 } } }
        }
      });
      expect(invalidGeneric.statusCode).toBe(400);
      expect(invalidGeneric.json()).toMatchObject({ error: { code: "image_provider_invalid" } });
    } finally {
      await app.close();
    }
  });
});
