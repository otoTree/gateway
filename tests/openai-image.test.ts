import type { AddressInfo } from "node:net";
import fastify from "fastify";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { SCOPES } from "../src/domain/scopes.js";
import { imageUrlsToDataUrls } from "../src/lib/remote-image.js";
import type { DatabaseStore } from "../src/repositories/database-store.js";
import { buildServer } from "../src/server.js";

async function waitFor<T>(read: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for asynchronous image task.");
}

async function testServer(overrides: Partial<ReturnType<typeof loadConfig>> = {}) {
  return buildServer({
    ...loadConfig(),
    tokenPepper: "openai-image-test-pepper",
    sessionPepper: "openai-image-session-pepper",
    databaseUrl: "pglite://memory",
    autoMigrate: true,
    nodeEnv: "test",
    ...overrides
  });
}

async function createImageUpstream() {
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
  const requests: Array<Record<string, unknown>> = [];
  const state: {
    createResponse: { statusCode: number; body: Record<string, unknown> };
    queryResponse: { statusCode: number; body: Record<string, unknown> };
  } = {
    createResponse: { statusCode: 202, body: { id: "image-task-1", task_id: "image-task-1", object: "image.task", status: "running", data: [] } },
    queryResponse: { statusCode: 200, body: { id: "image-task-1", task_id: "image-task-1", object: "image.task", status: "running", data: [] } }
  };
  const upstream = fastify({ logger: false });
  upstream.get("/generated.png", async (_request, reply) => reply.type("image/png").send(imageBytes));
  upstream.post("/v1/images/generations", async (request, reply) => {
    requests.push({
      kind: "generation",
      authorization: request.headers.authorization,
      cookie: request.headers.cookie,
      body: request.body
    });
    reply.header("x-image-provider", "preserved");
    return reply.status(state.createResponse.statusCode).send(state.createResponse.body);
  });
  upstream.get("/v1/images/:taskId", async (request, reply) => {
    requests.push({ kind: "query", authorization: request.headers.authorization, params: request.params });
    reply.header("x-image-query", "preserved");
    return reply.status(state.queryResponse.statusCode).send(state.queryResponse.body);
  });
  await upstream.listen({ host: "127.0.0.1", port: 0 });
  const address = upstream.server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests, state, close: () => upstream.close() };
}

async function createBase64ReferenceUpstream() {
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
  const requests: Array<Record<string, unknown>> = [];
  const state: { queryResponse: Record<string, unknown> } = {
    queryResponse: { task_id: "special-image-task-1", status: "in_progress", progress: 45 }
  };
  const upstream = fastify({ logger: false });
  upstream.get("/reference.png", async (_request, reply) => reply.type("image/png").send(imageBytes));
  upstream.post("/draw/v1/images/generations", async (request, reply) => {
    requests.push({ kind: "generation", authorization: request.headers.authorization, body: request.body });
    return reply.status(200).send({ task_id: "special-image-task-1", status: "processing", progress: 0 });
  });
  upstream.get("/v1/tasks/:taskId", async (request, reply) => {
    requests.push({ kind: "query", authorization: request.headers.authorization, params: request.params });
    return reply.status(200).send(state.queryResponse);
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

async function createImageClient(store: DatabaseStore, baseUrl: string) {
  const provider = await store.createProvider({
    name: "OpenAI Images Compatible",
    slug: `openai-image-${Math.random().toString(16).slice(2)}`,
    baseUrl,
    authMode: "bearer",
    secretRef: "plain:provider-image-secret",
    commonHeaders: {},
    commonQuery: {},
    config: { kind: "image", imageStrategy: "openai-images-async", requestConcurrency: 4 },
    status: "available"
  });
  const modelKey = `generic-image-${Math.random().toString(16).slice(2)}`;
  await store.createModelAdapter({
    providerId: provider.id,
    adapterKey: modelKey,
    modelKey: "gpt-image2-4K",
    displayName: "Generic Image",
    capability: "image",
    enabled: true,
    endpoint: "/images/generations",
    method: "POST",
    parameterSchema: { maxOutputImages: 4 },
    requestMapping: {
      strategy: "openai-images-async",
      modelPath: "$.model",
      quantity: { path: "$.n", default: 1, max: 4, reserveStrategy: "requested" }
    },
    responseMapping: {
      taskIdPath: "$.task_id",
      taskIdFallbackPath: "$.id",
      statusPath: "$.status",
      outputPath: "$.data",
      errorPath: "$.error.message",
      successStatuses: ["completed"],
      failureStatuses: ["failed", "error", "aborted", "canceled", "cancelled"]
    },
    poll: {
      endpoint: "/images/{taskId}",
      method: "GET",
      statusPath: "$.status",
      outputPath: "$.data",
      errorPath: "$.error.message",
      successStatuses: ["completed"],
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
    name: "Generic Image Customer",
    type: "customer",
    status: "active",
    billingMode: "prepaid",
    metadata: {},
    initialCredits: 100
  });
  const token = await store.createApiToken(account.id, {
    name: "Generic Image Token",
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

async function createSyncImageClient(store: DatabaseStore, baseUrl: string) {
  const provider = await store.createProvider({
    name: "Official Sync Images",
    slug: `official-sync-image-${Math.random().toString(16).slice(2)}`,
    baseUrl,
    authMode: "bearer",
    secretRef: "plain:sync-provider-secret",
    commonHeaders: {},
    commonQuery: {},
    config: { kind: "image", imageStrategy: "openai-images-sync", requestConcurrency: 4 },
    status: "available"
  });
  const modelKey = `official-sync-${Math.random().toString(16).slice(2)}`;
  await store.createModelAdapter({
    providerId: provider.id,
    adapterKey: modelKey,
    modelKey: "gpt-image-2",
    displayName: "Official Sync Image",
    capability: "image",
    enabled: true,
    endpoint: "/images/generations",
    method: "POST",
    parameterSchema: { maxOutputImages: 1 },
    requestMapping: {
      strategy: "openai-images-sync",
      modelPath: "$.model",
      quantity: { default: 1, max: 1, reserveStrategy: "fixed" },
      referenceImages: {}
    },
    responseMapping: { taskIdPath: "$.id", outputPath: "$.data" },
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
  const account = await store.createAccount({ name: "Sync Image Customer", type: "customer", status: "active", billingMode: "prepaid", metadata: {}, initialCredits: 100 });
  const token = await store.createApiToken(account.id, {
    name: "Sync Image Token",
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

describe("OpenAI-compatible image models", () => {
  it("blocks private-network reference URLs outside test-only gateway downloads", async () => {
    await expect(
      imageUrlsToDataUrls(["http://127.0.0.1/private.png"], {
        maxBytesPerImage: 1024,
        maxTotalBytes: 1024,
        timeoutMs: 1000,
        allowPrivateNetwork: false
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "reference_image_url_forbidden" });
  });

  it("passes through JSON fields, replaces only model, and settles an async task once", async () => {
    const upstream = await createImageUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createImageClient(store, upstream.baseUrl);
      const create = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}`, cookie: "must-not-forward=1" },
        payload: {
          model: client.modelKey,
          prompt: "draw a product",
          reference_images: ["https://cdn.example.com/reference-1.png", "https://cdn.example.com/reference-2.png"],
          ratio: "16:9",
          n: 2,
          async: true,
          custom: { nested: [1, false, "x"] }
        }
      });
      expect(create.statusCode).toBe(202);
      expect(create.headers["x-image-provider"]).toBe("preserved");
      expect(create.json()).toEqual(upstream.state.createResponse.body);
      expect(upstream.requests[0]).toMatchObject({
        kind: "generation",
        authorization: "Bearer provider-image-secret",
        cookie: undefined,
        body: {
          model: "gpt-image2-4K",
          prompt: "draw a product",
          reference_images: ["https://cdn.example.com/reference-1.png", "https://cdn.example.com/reference-2.png"],
          ratio: "16:9",
          n: 2,
          async: true,
          custom: { nested: [1, false, "x"] }
        }
      });
      const task = (await store.listTasks(client.account.id))[0];
      expect(task).toMatchObject({ providerTaskId: "image-task-1", status: "processing", estimatedCredits: 8 });
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 8 });

      upstream.state.queryResponse = {
        statusCode: 200,
        body: {
          id: "image-task-1",
          task_id: "image-task-1",
          object: "image.task",
          status: "completed",
          data: [{ url: "https://cdn.example.com/1.png" }, { b64_json: Buffer.from("image-2").toString("base64") }]
        }
      };
      const completed = await app.inject({
        method: "GET",
        url: "/v1/images/image-task-1",
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(completed.statusCode).toBe(200);
      expect(completed.headers["x-image-query"]).toBe("preserved");
      expect(completed.json()).toEqual(upstream.state.queryResponse.body);
      const settled = (await store.getTask(task.id))!;
      expect(settled).toMatchObject({ status: "completed", capturedCredits: 8, billingStatus: "captured" });
      expect(settled.outputs).toHaveLength(2);
      expect(JSON.stringify(settled.responsePayload)).not.toContain(Buffer.from("image-2").toString("base64"));
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 92, reservedCredits: 0 });

      await app.inject({ method: "GET", url: `/v1/tasks/${task.id}`, headers: { authorization: `Bearer ${client.token.token}` } });
      const ledger = await store.listLedger(client.account.id);
      expect(ledger.filter((entry) => entry.taskId === task.id && entry.entryType === "capture")).toHaveLength(1);
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("supports immediate image responses and charges by valid output count", async () => {
    const upstream = await createImageUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createImageClient(store, upstream.baseUrl);
      upstream.state.createResponse = {
        statusCode: 200,
        body: { object: "image", status: "completed", data: [{ url: "https://cdn.example.com/result.png" }] }
      };
      const response = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: client.modelKey, prompt: "sync", n: 3, async: false }
      });
      expect(response.statusCode).toBe(200);
      const task = (await store.listTasks(client.account.id))[0];
      expect(task).toMatchObject({ status: "completed", estimatedCredits: 11, capturedCredits: 5, billingStatus: "captured" });
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 95, reservedCredits: 0 });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("passes through an official sync channel URL response without downloading it", async () => {
    const upstream = await createImageUpstream();
    const { app, store } = await testServer({
      mediaStorageEndpoint: "memory://",
      mediaPublicBaseUrl: "http://gateway.test"
    });
    try {
      const client = await createSyncImageClient(store, upstream.baseUrl);
      const upstreamUrl = "https://cdn.example.invalid/generated/result.png";
      upstream.state.createResponse = {
        statusCode: 200,
        body: {
          created: 1789315313,
          data: [{ width: 1024, height: 1024, revised_prompt: "dance", url: upstreamUrl }],
          usage: { total_tokens: 658 }
        }
      };
      const create = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: client.modelKey, prompt: "draw a dancer" }
      });
      expect(create.statusCode).toBe(202);
      const taskId = create.json().id as string;
      const completed = await waitFor(() => store.getTask(taskId), (task) => task?.status === "completed");
      expect(completed).toMatchObject({ status: "completed", capturedCredits: 5, billingStatus: "captured" });
      const response = await app.inject({ method: "GET", url: `/v1/tasks/${taskId}`, headers: { authorization: `Bearer ${client.token.token}` } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        id: taskId,
        status: "completed",
        stage: "completed",
        model: client.modelKey,
        images: [{ url: upstreamUrl, mime_type: "image/png", size: "1024x1024" }]
      });
      expect(completed?.outputs).toEqual([{ url: upstreamUrl, mime_type: "image/png", size: "1024x1024" }]);
    } finally {
      await app.close();
      await upstream.close();
    }
  }, 15_000);

  it("stores an official sync channel base64 response in gateway media storage", async () => {
    const upstream = await createImageUpstream();
    const { app, store } = await testServer({
      mediaStorageEndpoint: "memory://",
      mediaPublicBaseUrl: "http://gateway.test"
    });
    try {
      const client = await createSyncImageClient(store, upstream.baseUrl);
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
      upstream.state.createResponse = {
        statusCode: 200,
        body: { data: [{ b64_json: png.toString("base64") }] }
      };
      const create = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: client.modelKey, prompt: "draw a stored image" }
      });
      expect(create.statusCode).toBe(202);
      const taskId = create.json().id as string;
      const completed = await waitFor(() => store.getTask(taskId), (task) => task?.status === "completed");
      expect(completed?.outputs).toEqual([
        { url: expect.stringContaining("http://gateway.test/media/"), mime_type: "image/png", size: "1024x1024" }
      ]);
      const mediaUrl = completed!.outputs[0]!.url as string;
      const artifactId = new URL(mediaUrl).pathname.split("/").pop()!;
      expect(await store.getMediaArtifact(decodeURIComponent(artifactId))).toMatchObject({ taskId, mimeType: "image/png" });
    } finally {
      await app.close();
      await upstream.close();
    }
  }, 15_000);

  it("preserves the upstream error body for an official sync image failure", async () => {
    const upstream = await createImageUpstream();
    const { app, store } = await testServer({
      mediaStorageEndpoint: "memory://",
      mediaPublicBaseUrl: "http://gateway.test"
    });
    try {
      const client = await createSyncImageClient(store, upstream.baseUrl);
      upstream.state.createResponse = {
        statusCode: 400,
        body: {
          error: {
            code: "upstream_text_reply",
            message: "非常抱歉，该提示可能违反了我们的内容政策。如果你认为此判断有误，请重试或修改提示语。",
            type: "invalid_request_error"
          }
        }
      };
      const create = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: client.modelKey, prompt: "rejected prompt" }
      });
      expect(create.statusCode).toBe(202);
      const taskId = create.json().id as string;
      const failed = await waitFor(() => store.getTask(taskId), (task) => task?.status === "failed");
      expect(failed).toMatchObject({
        errorCode: "upstream_text_reply",
        errorMessage: "非常抱歉，该提示可能违反了我们的内容政策。如果你认为此判断有误，请重试或修改提示语。",
        billingStatus: "released",
        capturedCredits: 0
      });
      const response = await app.inject({ method: "GET", url: `/v1/tasks/${taskId}`, headers: { authorization: `Bearer ${client.token.token}` } });
      expect(response.json()).toMatchObject({
        id: taskId,
        status: "failed",
        error: {
          code: "upstream_text_reply",
          message: "非常抱歉，该提示可能违反了我们的内容政策。如果你认为此判断有误，请重试或修改提示语。",
          type: "invalid_request_error"
        }
      });
      expect(await store.getRequestLog(failed!.apiRequestId!)).toMatchObject({
        statusCode: 400,
        errorCode: "upstream_text_reply"
      });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("maps the unified reference_images field to a configured upstream JSON path", async () => {
    const upstream = await createImageUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createImageClient(store, upstream.baseUrl);
      const adapter = await store.getModelAdapter(client.modelKey);
      await store.updateModelAdapter(client.modelKey, {
        requestMapping: {
          ...adapter!.requestMapping,
          referenceImages: { path: "$.input.images", format: "url_object_array", max: 2 }
        }
      });
      upstream.state.createResponse = {
        statusCode: 200,
        body: { object: "image", status: "completed", data: [{ url: "https://cdn.example.com/result.png" }] }
      };

      const response = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: {
          model: client.modelKey,
          prompt: "combine the references",
          reference_images: ["https://cdn.example.com/a.png", "https://cdn.example.com/b.png"],
          custom: { keep: true }
        }
      });

      expect(response.statusCode).toBe(200);
      expect(upstream.requests[0]).toMatchObject({
        body: {
          model: "gpt-image2-4K",
          prompt: "combine the references",
          input: { images: [{ url: "https://cdn.example.com/a.png" }, { url: "https://cdn.example.com/b.png" }] },
          custom: { keep: true }
        }
      });
      expect((upstream.requests[0].body as Record<string, unknown>).reference_images).toBeUndefined();
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("downloads reference URLs as data URLs and completes when a status-less query returns an image URL", async () => {
    const upstream = await createBase64ReferenceUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createImageClient(store, upstream.baseUrl);
      const adapter = await store.getModelAdapter(client.modelKey);
      await store.updateModelAdapter(client.modelKey, {
        endpoint: "/draw/v1/images/generations",
        requestMapping: {
          ...adapter!.requestMapping,
          referenceImages: {
            path: "$.image",
            format: "data_url_array",
            max: 4,
            maxBytesPerImage: 1024 * 1024,
            maxTotalBytes: 2 * 1024 * 1024,
            fetchTimeoutMs: 5000
          }
        },
        poll: {
          ...adapter!.poll,
          endpoint: "/v1/tasks/{taskId}",
          method: "GET",
          statusPath: "$.status",
          outputPath: "$.data"
        }
      });

      const directBase64 = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: {
          model: client.modelKey,
          prompt: "must not accept direct base64",
          image: [`data:image/png;base64,${upstream.imageBytes.toString("base64")}`]
        }
      });
      expect(directBase64.statusCode).toBe(400);
      expect(directBase64.json()).toMatchObject({ error: { code: "direct_reference_payload_forbidden" } });
      expect(upstream.requests).toHaveLength(0);
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 0 });

      const create = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: {
          model: client.modelKey,
          prompt: "use this reference",
          reference_images: [`${upstream.baseUrl}/reference.png`],
          n: 1,
          size: "16:9",
          async: true
        }
      });
      expect(create.statusCode).toBe(200);
      expect(upstream.requests[0]).toMatchObject({
        kind: "generation",
        authorization: "Bearer provider-image-secret",
        body: {
          model: "gpt-image2-4K",
          prompt: "use this reference",
          image: [`data:image/png;base64,${upstream.imageBytes.toString("base64")}`],
          n: 1,
          size: "16:9",
          async: true
        }
      });
      const task = (await store.listTasks(client.account.id))[0];
      expect(task).toMatchObject({ providerTaskId: "special-image-task-1", status: "processing" });
      expect(JSON.stringify(task.requestPayload)).not.toContain(upstream.imageBytes.toString("base64"));

      const processing = await app.inject({
        method: "GET",
        url: `/v1/tasks/${task.id}`,
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(processing.statusCode).toBe(200);
      expect(await store.getTask(task.id)).toMatchObject({ status: "processing", billingStatus: "reserved" });

      upstream.state.queryResponse = {
        created: 1782800000,
        data: [{ url: "https://cdn.example.com/results/special-image-task-1.png" }]
      };
      const completed = await app.inject({
        method: "GET",
        url: `/v1/tasks/${task.id}`,
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(completed.statusCode).toBe(200);
      expect(completed.json()).toEqual(upstream.state.queryResponse);
      expect(await store.getTask(task.id)).toMatchObject({ status: "completed", billingStatus: "captured", capturedCredits: 5 });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("rejects caller-supplied base64 references and releases the reservation", async () => {
    const upstream = await createImageUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createImageClient(store, upstream.baseUrl);
      const response = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: {
          model: client.modelKey,
          prompt: "invalid reference",
          reference_images: ["data:image/png;base64,AAAA"]
        }
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "invalid_reference_images" } });
      expect(await store.listTasks(client.account.id)).toHaveLength(0);
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 0 });
      expect(upstream.requests).toHaveLength(0);
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("keeps reference-image generation on the generations endpoint", async () => {
    const { app } = await testServer();
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/images/edits",
        payload: { model: "anything", reference_images: ["https://cdn.example.com/reference.png"] }
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ error: { code: "image_edits_not_supported" } });
    } finally {
      await app.close();
    }
  });

  it("passes through an async failure and releases the full reservation", async () => {
    const upstream = await createImageUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createImageClient(store, upstream.baseUrl);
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
          id: "image-task-1",
          task_id: "image-task-1",
          object: "image.task",
          status: "failed",
          data: [],
          error: { code: "content_rejected", message: "The prompt was rejected." }
        }
      };
      const failed = await app.inject({
        method: "GET",
        url: `/v1/tasks/${task.id}`,
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(failed.statusCode).toBe(200);
      expect(failed.json()).toEqual(upstream.state.queryResponse.body);
      expect(await store.getTask(task.id)).toMatchObject({
        status: "failed",
        errorCode: "content_rejected",
        errorMessage: "The prompt was rejected.",
        billingStatus: "released",
        capturedCredits: 0
      });
      const failedTask = await store.getTask(task.id);
      expect(failedTask?.failureRecords).toEqual([expect.objectContaining({ stage: "generation_query", source: "upstream", code: "content_rejected", message: "The prompt was rejected.", httpStatus: 200, response: upstream.state.queryResponse.body })]);
      expect((await store.getRequestLog(task.apiRequestId!))?.failureRecords).toEqual(failedTask?.failureRecords);
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 0 });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("normalizes a generic image channel through the admin API", async () => {
    const { app } = await testServer();
    try {
      const login = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "admin@example.com", password: "ChangeMe123!" } });
      const cookie = String(login.headers["set-cookie"]);
      const providerResponse = await app.inject({
        method: "POST",
        url: "/admin/api/providers",
        headers: { cookie },
        payload: {
          name: "Chaomo Images",
          slug: "chaomo-images",
          baseUrl: "https://www.chaomoapi.com/v1",
          authMode: "bearer",
          apiKey: "secret",
          config: { kind: "image", imageStrategy: "openai-images-async", requestConcurrency: 4 },
          status: "available"
        }
      });
      expect(providerResponse.statusCode).toBe(200);
      const model = await app.inject({
        method: "POST",
        url: "/admin/api/models",
        headers: { cookie },
        payload: {
          modelKey: "chaomo-gpt-image",
          displayName: "Chaomo GPT Image",
          capability: "image",
          enabled: true,
          channel: {
            providerId: providerResponse.json().id,
            upstreamModelKey: "gpt-image2-4K",
            endpoint: "/draw/v1/images/generations",
            requestMapping: {
              strategy: "openai-images-async",
              quantity: { max: 4 },
              referenceImages: {
                path: "$.reference_images",
                format: "string_array",
                max: 4,
                maxBytesPerImage: 8 * 1024 * 1024,
                maxTotalBytes: 20 * 1024 * 1024,
                fetchTimeoutMs: 12000
              }
            },
            responseMapping: {},
            poll: { endpoint: "/v1/tasks/{taskId}" }
          }
        }
      });
      expect(model.statusCode).toBe(200);
      expect(model.json().channel).toMatchObject({
        endpoint: "/draw/v1/images/generations",
        upstreamModelKey: "gpt-image2-4K",
        requestMapping: {
          strategy: "openai-images-async",
          modelPath: "$.model",
          quantity: { path: "$.n", max: 4 },
          referenceImages: {
            path: "$.reference_images",
            format: "string_array",
            max: 4,
            maxBytesPerImage: 8 * 1024 * 1024,
            maxTotalBytes: 20 * 1024 * 1024,
            fetchTimeoutMs: 12000
          }
        },
        responseMapping: { taskIdPath: "$.task_id", taskIdFallbackPath: "$.id", statusPath: "$.status", outputPath: "$.data" },
        poll: { endpoint: "/v1/tasks/{taskId}", method: "GET", statusPath: "$.status", outputPath: "$.data" }
      });
    } finally {
      await app.close();
    }
  });
});
