import { describe, expect, it } from "vitest";
import fastify from "fastify";
import type { AddressInfo } from "node:net";
import { buildServer } from "../src/server.js";
import { loadConfig } from "../src/config/env.js";
import { SCOPES } from "../src/domain/scopes.js";
import {
  canonicalizeAliyunQuery,
  currentAcsDate,
  encodeAliyunAccessKeyCredentials,
  signAliyunAcs3Request
} from "../src/lib/aliyun-acs3.js";
import type { DatabaseStore } from "../src/repositories/database-store.js";

async function testServer() {
  return buildServer({
    ...loadConfig(),
    tokenPepper: "aliyun-yike-test-pepper",
    sessionPepper: "aliyun-yike-test-session-pepper",
    databaseUrl: "pglite://memory",
    autoMigrate: true,
    nodeEnv: "test"
  });
}

async function createYikeClient(store: DatabaseStore, baseUrl: string) {
  const provider = await store.createProvider({
    name: "Yike test channel",
    slug: `aliyun-yike-${Math.random().toString(16).slice(2)}`,
    baseUrl,
    authMode: "aliyun_ak",
    secretRef: `plain:${encodeAliyunAccessKeyCredentials("LTAI_TEST_ID", "test-access-key-secret")}`,
    commonHeaders: {},
    commonQuery: {},
    config: { service: "yike", version: "2026-07-07", regionId: "cn-beijing", requestConcurrency: 2 },
    status: "available"
  });
  const modelKey = `yike-video-${Math.random().toString(16).slice(2)}`;
  await store.createModelAdapter({
    providerId: provider.id,
    adapterKey: modelKey,
    modelKey: "wan2.1-t2v-turbo",
    displayName: "Yike 视频测试模型",
    capability: "video",
    enabled: true,
    endpoint: "/rpc/video",
    method: "POST",
    parameterSchema: {},
    requestMapping: {
      strategy: "aliyun-yike-video",
      modelPath: "$.model",
      action: "legacy-submit-action"
    },
    responseMapping: {
      taskIdPath: "$.id",
      statusPath: "$.status",
      outputPath: "$.data",
      errorPath: "$.error.message"
    },
    poll: {
      mode: "on_demand",
      endpoint: "/rpc/video",
      method: "POST",
      action: "legacy-query-action",
      taskIdPath: "$.id",
      statusPath: "$.status",
      outputPath: "$.data",
      errorPath: "$.error.message",
      successStatuses: ["finished"],
      failureStatuses: ["failed"]
    },
    streaming: {},
    rateLimit: {},
    fallback: {}
  });
  await store.createPricingRule({
    model: modelKey,
    capability: "video",
    pricingMode: "unit",
    billingUnit: "second",
    baseCredits: 1,
    unitCredits: 1,
    settingMultipliers: {},
    status: "active"
  });
  const account = await store.createAccount({
    name: "Yike test account",
    type: "customer",
    status: "active",
    billingMode: "prepaid",
    metadata: {},
    initialCredits: 100
  });
  const token = await store.createApiToken(account.id, {
    name: "Yike test token",
    scopes: Object.values(SCOPES),
    modelAccessMode: "selected",
    allowedAdapterKeys: [modelKey],
    allowedCapabilities: ["video"],
    rateLimit: { rpm: 120, concurrency: 4 },
    budget: { perRequestCredits: 50 },
    ipAllowlist: []
  });
  return { account, token, modelKey };
}

describe("Alibaba Yike video channel", () => {
  it("matches Alibaba's published ACS3 signing vector and canonical query rules", () => {
    const signed = signAliyunAcs3Request({
      url: new URL("https://ecs.cn-shanghai.aliyuncs.com/?ImageId=win2019_1809_x64_dtc_zh-cn_40G_alibase_20230811.vhd&RegionId=cn-shanghai"),
      method: "POST",
      headers: { accept: "application/json" },
      body: "",
      credentials: { accessKeyId: "YourAccessKeyId", accessKeySecret: "YourAccessKeySecret" },
      action: "RunInstances",
      version: "2014-05-26",
      timestamp: "2023-10-26T10:22:32Z",
      nonce: "3156853299f313e23d1673dc12e1703d"
    });
    expect(signed.authorization).toBe(
      "ACS3-HMAC-SHA256 Credential=YourAccessKeyId,SignedHeaders=host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature=06563a9e1b43f5dfe96b81484da74bceab24a1d853912eee15083a6f0f3283c0"
    );
    expect(currentAcsDate(new Date("2023-10-26T10:22:32.999Z"))).toBe("2023-10-26T10:22:32Z");
    expect(canonicalizeAliyunQuery(new URL("https://example.test/?z=2&A=two%20words&z=1"))).toBe("A=two%20words&z=1&z=2");
  });

  it("normalizes an Alibaba AccessKey channel and Yike model through the admin API", async () => {
    const { app } = await testServer();
    try {
      const login = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "admin@example.com", password: "ChangeMe123!" }
      });
      const cookie = String(login.headers["set-cookie"]);
      const slug = `aliyun-yike-admin-${Math.random().toString(16).slice(2)}`;
      const modelKey = `yike-admin-${Math.random().toString(16).slice(2)}`;
      const providerResponse = await app.inject({
        method: "POST",
        url: "/admin/api/providers",
        headers: { cookie },
        payload: {
          name: "阿里云 Yike 渠道",
          slug,
          baseUrl: "https://yike.example.com/api/v1/",
          authMode: "aliyun_ak",
          accessKeyId: "LTAI_ADMIN_ID",
          accessKeySecret: "admin-secret",
          config: { service: "yike", version: "2026-07-07", regionId: "cn-beijing", requestConcurrency: 3 },
          status: "available"
        }
      });
      expect(providerResponse.statusCode).toBe(200);
      expect(providerResponse.json()).toMatchObject({
        baseUrl: "https://yike.example.com/api/v1/",
        authMode: "aliyun_ak",
        secretRef: "secret://redacted",
        config: { service: "yike", version: "2026-07-07", regionId: "cn-beijing", requestConcurrency: 3 }
      });

      const modelResponse = await app.inject({
        method: "POST",
        url: "/admin/api/models",
        headers: { cookie },
        payload: {
          modelKey,
          displayName: "Yike 视频模型",
          capability: "video",
          enabled: true,
          channel: {
            providerId: providerResponse.json().id,
            upstreamModelKey: "ignored-by-yike",
            endpoint: "/submit",
            requestMapping: { strategy: "aliyun-yike-video", modelPath: "$.model", action: "custom-action" },
            responseMapping: {
              taskIdPath: "$.id",
              statusPath: "$.status",
              outputPath: "$.data",
              errorPath: "$.error.message"
            },
            poll: {
              endpoint: "/query",
              method: "GET",
              action: "custom-query-action",
              taskIdPath: "$.id",
              statusPath: "$.status",
              outputPath: "$.data",
              errorPath: "$.error.message",
              successStatuses: ["completed"],
              failureStatuses: ["error"]
            }
          }
        }
      });
      expect(modelResponse.statusCode).toBe(200);
      expect(modelResponse.json().channel).toMatchObject({
        endpoint: "/submit",
        method: "POST",
        upstreamModelKey: "ignored-by-yike",
        requestMapping: { strategy: "aliyun-yike-video", action: "SubmitVideoGenerationJob", modelPath: "$.Model" },
        responseMapping: {
          taskIdPath: "$.JobId",
          statusPath: "$.VideoGenerationJob.Status",
          outputPath: "$.VideoGenerationJob.Output",
          errorPath: "$.VideoGenerationJob.ErrorMessage"
        },
        poll: {
          endpoint: "/query",
          method: "POST",
          action: "GetVideoGenerationJob",
          taskIdPath: "$.JobId",
          statusPath: "$.VideoGenerationJob.Status",
          outputPath: "$.VideoGenerationJob.Output",
          errorPath: "$.VideoGenerationJob.ErrorMessage",
          successStatuses: ["finished"],
          failureStatuses: ["failed", "failure", "canceled", "cancelled", "aborted"]
        }
      });

      const tencentProviderResponse = await app.inject({
        method: "POST",
        url: "/admin/api/providers",
        headers: { cookie },
        payload: {
          name: "腾讯 VOD 图片渠道",
          slug: `tencent-image-${Math.random().toString(16).slice(2)}`,
          baseUrl: "https://vod.tencentcloudapi.com/",
          authMode: "tencent_tc3",
          secretId: "AKID_TEST",
          secretKey: "test-secret",
          config: { service: "vod", version: "2018-07-17", subAppId: 1253332893, requestConcurrency: 1 },
          status: "available"
        }
      });
      expect(tencentProviderResponse.statusCode).toBe(200);
      const invalidVideoChannel = await app.inject({
        method: "POST",
        url: "/admin/api/models",
        headers: { cookie },
        payload: {
          modelKey: `invalid-tencent-video-${Math.random().toString(16).slice(2)}`,
          displayName: "无效视频模型",
          capability: "video",
          enabled: true,
          channel: {
            providerId: tencentProviderResponse.json().id,
            upstreamModelKey: "video-model",
            endpoint: "/videos/generations",
            requestMapping: { strategy: "generic-async-video", modelPath: "$.model" },
            responseMapping: {},
            poll: {}
          }
        }
      });
      expect(invalidVideoChannel.statusCode).toBe(400);
      expect(invalidVideoChannel.json()).toMatchObject({ error: { code: "video_provider_invalid" } });
    } finally {
      await app.close();
    }
  });

  it("signs RPC requests, replaces only Model, and settles on the first finished query", async () => {
    const requests: Array<{ action: string; url: string; authorization: string; cookie: string; query: Record<string, unknown> }> = [];
    let queryStatus = "Executing";
    let queryCount = 0;
    const upstream = fastify({ logger: false });
    upstream.post("/rpc/video", async (request, reply) => {
      const query = request.query as Record<string, unknown>;
      const action = String(request.headers["x-acs-action"] ?? "");
      requests.push({
        action,
        url: request.url,
        authorization: String(request.headers.authorization ?? ""),
        cookie: String(request.headers.cookie ?? ""),
        query
      });
      reply.header("x-yike-response", "preserved");
      if (action === "SubmitVideoGenerationJob") return reply.status(202).send({ JobId: "yike-job-1", RequestId: "request-1" });
      queryCount += 1;
      if (queryStatus === "Finished") {
        return reply.send({
          JobId: "yike-job-1",
          VideoGenerationJob: { Status: "Finished", Output: JSON.stringify({ VideoUrl: "https://cdn.example.com/video.mp4" }) }
        });
      }
      return reply.send({ JobId: "yike-job-1", VideoGenerationJob: { Status: queryStatus } });
    });
    await upstream.listen({ host: "127.0.0.1", port: 0 });
    const address = upstream.server.address() as AddressInfo;
    const { app, store } = await testServer();
    try {
      const client = await createYikeClient(store, `http://127.0.0.1:${address.port}`);
      const create = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: {
          authorization: `Bearer ${client.token.token}`,
          cookie: "downstream-cookie=must-not-leak",
          "x-api-key": "downstream-key-must-not-leak"
        },
        payload: {
          model: client.modelKey,
          Prompt: "a glass city",
          Duration: 5,
          Input: { nested: [true, 2, { keep: "value" }] },
          Model: "attacker-model"
        }
      });
      expect(create.statusCode).toBe(202);
      expect(create.json()).toEqual({ JobId: "yike-job-1", RequestId: "request-1" });
      expect(requests[0]).toMatchObject({ action: "SubmitVideoGenerationJob", cookie: "", query: { Model: "wan2.1-t2v-turbo", Prompt: "a glass city", Duration: "5" } });
      expect(requests[0].query.model).toBeUndefined();
      expect(requests[0].query.Input).toBe(JSON.stringify({ nested: [true, 2, { keep: "value" }] }));
      expect(requests[0].authorization).toMatch(/^ACS3-HMAC-SHA256 Credential=LTAI_TEST_ID,/);
      expect(requests[0].authorization).not.toContain("test-access-key-secret");

      const task = (await store.listTasks(client.account.id)).find((item) => item.providerTaskId === "yike-job-1")!;
      expect(task).toMatchObject({ status: "processing", billingStatus: "reserved", estimatedCredits: 6 });
      expect((await store.getCreditAccount(client.account.id))?.reservedCredits).toBe(6);

      const processing = await app.inject({
        method: "GET",
        url: "/v1/tasks/yike-job-1",
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(processing.statusCode).toBe(200);
      expect(processing.json().VideoGenerationJob.Status).toBe("Executing");
      expect(requests[1]).toMatchObject({ action: "GetVideoGenerationJob", query: { JobId: "yike-job-1" } });
      expect(requests[1].query.Model).toBeUndefined();

      queryStatus = "Finished";
      const finished = await app.inject({
        method: "GET",
        url: "/v1/tasks/yike-job-1",
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(finished.statusCode).toBe(200);
      expect(finished.json().VideoGenerationJob.Output).toContain("VideoUrl");
      const settled = await store.getTask(task.id);
      expect(settled).toMatchObject({ status: "completed", billingStatus: "captured", capturedCredits: 6 });
      expect(settled?.finishedAt).toBeTruthy();
      const finishedAt = settled?.finishedAt;
      const repeated = await app.inject({
        method: "GET",
        url: "/v1/tasks/yike-job-1",
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(repeated.statusCode).toBe(200);
      expect((await store.getTask(task.id))?.finishedAt).toBe(finishedAt);
      expect(queryCount).toBe(3);
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 94, reservedCredits: 0 });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("keeps a known Yike task processing when its query is rate limited", async () => {
    const rateLimitedBody = {
      error: {
        code: "rate_limited",
        type: "upstream_error",
        message: "too many requests"
      }
    };
    const upstream = fastify({ logger: false });
    upstream.post("/rpc/video", async (request, reply) => {
      if (String(request.headers["x-acs-action"] ?? "") === "GetVideoGenerationJob") {
        return reply.status(429).send(rateLimitedBody);
      }
      return reply.status(202).send({ JobId: "yike-job-rate-limited", RequestId: "request-rate-limited" });
    });
    await upstream.listen({ host: "127.0.0.1", port: 0 });
    const address = upstream.server.address() as AddressInfo;
    const { app, store } = await testServer();
    try {
      const client = await createYikeClient(store, `http://127.0.0.1:${address.port}`);
      const created = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: client.modelKey, Prompt: "keep polling after a rate limit" }
      });
      expect(created.statusCode).toBe(202);

      const task = (await store.listTasks(client.account.id)).find((item) => item.providerTaskId === "yike-job-rate-limited")!;
      const queried = await app.inject({
        method: "GET",
        url: "/v1/tasks/yike-job-rate-limited",
        headers: { authorization: `Bearer ${client.token.token}` }
      });

      expect(queried.statusCode).toBe(429);
      expect(queried.json()).toEqual(rateLimitedBody);
      expect(await store.getTask(task.id)).toMatchObject({
        status: "processing",
        errorCode: "rate_limited",
        errorMessage: "too many requests",
        billingStatus: "reserved",
        finishedAt: null
      });
      expect((await store.getCreditAccount(client.account.id))?.reservedCredits).toBe(task.estimatedCredits);
      expect(await store.getRequestLog(task.apiRequestId!)).toMatchObject({
        status: "processing",
        statusCode: 429,
        errorCode: "rate_limited",
        errorMessage: "too many requests"
      });
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("marks Failed and upstream HTTP errors as failed while returning the original response", async () => {
    let mode: "failed" | "processing" | "http" = "failed";
    const failedBody = {
      JobId: "yike-job-failed",
      VideoGenerationJob: { Status: "Failed", ErrorMessage: "内容不符合要求" }
    };
    const httpBody = { error: { code: "NotFound", message: "Task not found", type: "InvalidRequestError" } };
    const processingBody = { JobId: "yike-job-not-found", VideoGenerationJob: { Status: "Executing" } };
    const upstream = fastify({ logger: false });
    upstream.post("/rpc/video", async (request, reply) => {
      if (mode === "http") return reply.status(404).send(httpBody);
      if (mode === "processing" && String(request.headers["x-acs-action"] ?? "") === "SubmitVideoGenerationJob") {
        return reply.status(202).send(processingBody);
      }
      return reply.status(202).send(failedBody);
    });
    await upstream.listen({ host: "127.0.0.1", port: 0 });
    const address = upstream.server.address() as AddressInfo;
    const { app, store } = await testServer();
    try {
      const client = await createYikeClient(store, `http://127.0.0.1:${address.port}`);
      const failedCreate = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: client.modelKey, Prompt: "bad" }
      });
      expect(failedCreate.statusCode).toBe(202);
      const failedTask = (await store.listTasks(client.account.id)).find((item) => item.providerTaskId === "yike-job-failed")!;
      mode = "failed";
      const failedQuery = await app.inject({
        method: "GET",
        url: "/v1/tasks/yike-job-failed",
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(failedQuery.statusCode).toBe(202);
      expect(failedQuery.json()).toEqual(failedBody);
      expect(await store.getTask(failedTask.id)).toMatchObject({ status: "failed", errorCode: "provider_task_failed", billingStatus: "released" });

      mode = "processing";
      const processingCreate = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: client.modelKey, Prompt: "task disappears" }
      });
      expect(processingCreate.statusCode).toBe(202);
      const notFoundTask = (await store.listTasks(client.account.id)).find((item) => item.providerTaskId === "yike-job-not-found")!;
      mode = "http";
      const notFoundQuery = await app.inject({
        method: "GET",
        url: "/v1/tasks/yike-job-not-found",
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(notFoundQuery.statusCode).toBe(404);
      expect(notFoundQuery.json()).toEqual(httpBody);
      expect(await store.getTask(notFoundTask.id)).toMatchObject({ status: "failed", errorCode: "NotFound", billingStatus: "released" });

      mode = "http";
      const httpCreate = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: client.modelKey, Prompt: "network lookup" }
      });
      expect(httpCreate.statusCode).toBe(404);
      expect(httpCreate.json()).toEqual(httpBody);
      const httpTask = (await store.listTasks(client.account.id)).find((item) => item.providerTaskId === null && item.status === "failed");
      expect(httpTask).toBeTruthy();
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("settles an immediate Finished create response without an extra query", async () => {
    let queryCount = 0;
    const immediateBody = {
      JobId: "yike-job-immediate",
      VideoGenerationJob: {
        Status: "Finished",
        Output: JSON.stringify({ Medias: [{ OutputUrl: "https://cdn.example.com/immediate.mp4" }] })
      }
    };
    const upstream = fastify({ logger: false });
    upstream.post("/rpc/video", async (request, reply) => {
      if (String(request.headers["x-acs-action"] ?? "") === "GetVideoGenerationJob") queryCount += 1;
      return reply.status(202).send(immediateBody);
    });
    await upstream.listen({ host: "127.0.0.1", port: 0 });
    const address = upstream.server.address() as AddressInfo;
    const { app, store } = await testServer();
    try {
      const client = await createYikeClient(store, `http://127.0.0.1:${address.port}`);
      const create = await app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: client.modelKey, Prompt: "immediate result", Duration: 5 }
      });
      expect(create.statusCode).toBe(202);
      expect(create.json()).toEqual(immediateBody);
      const task = (await store.listTasks(client.account.id)).find((item) => item.providerTaskId === "yike-job-immediate");
      expect(task).toMatchObject({ status: "completed", billingStatus: "captured", capturedCredits: 6 });
      expect(task?.finishedAt).toBeTruthy();
      expect(queryCount).toBe(0);
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 94, reservedCredits: 0 });
    } finally {
      await app.close();
      await upstream.close();
    }
  });
});
