import { describe, expect, it } from "vitest";
import fastify from "fastify";
import type { AddressInfo } from "node:net";
import { buildServer } from "../src/server.js";
import { loadConfig } from "../src/config/env.js";
import { SCOPES } from "../src/domain/scopes.js";
import { encodeTencentTc3Credentials, signTencentTc3Request } from "../src/lib/tencent-tc3.js";
import type { DatabaseStore } from "../src/repositories/database-store.js";
import { providers as providerRows } from "../src/db/schema.js";

async function testServer() {
  return buildServer({
    ...loadConfig(),
    tokenPepper: "tencent-image-test-pepper",
    sessionPepper: "tencent-image-session-pepper",
    databaseUrl: "pglite://memory",
    autoMigrate: true,
    nodeEnv: "test"
  });
}

interface TencentUpstreamState {
  queryResponse: { statusCode: number; body: Record<string, unknown> };
}

async function createTencentUpstream() {
  const requests: Array<{
    action: string;
    authorization: string;
    timestamp: string;
    version: string;
    region: string;
    cookie: string;
    apiKey: string;
    body: Record<string, unknown>;
  }> = [];
  const state: TencentUpstreamState = {
    queryResponse: {
      statusCode: 200,
      body: { Response: { Status: "PROCESSING", AigcImageTask: { ErrCode: 0 } } }
    }
  };
  const upstream = fastify({ logger: false, bodyLimit: 9 * 1024 * 1024 });
  upstream.post("/", async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    requests.push({
      action: String(request.headers["x-tc-action"] ?? ""),
      authorization: String(request.headers.authorization ?? ""),
      timestamp: String(request.headers["x-tc-timestamp"] ?? ""),
      version: String(request.headers["x-tc-version"] ?? ""),
      region: String(request.headers["x-tc-region"] ?? ""),
      cookie: String(request.headers.cookie ?? ""),
      apiKey: String(request.headers["x-api-key"] ?? ""),
      body
    });
    reply.header("x-tencent-request", "preserved");
    if (request.headers["x-tc-action"] === "DescribeTaskDetail") {
      return reply.status(state.queryResponse.statusCode).send(state.queryResponse.body);
    }
    return reply.status(201).send({ Response: { TaskId: "tencent-image-task-1", RequestId: "provider-request-1" } });
  });
  await upstream.listen({ host: "127.0.0.1", port: 0 });
  const address = upstream.server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/`,
    requests,
    state,
    close: () => upstream.close()
  };
}

async function createImageClient(store: DatabaseStore, baseUrl: string, options: { reserveStrategy?: "requested" | "max"; max?: number } = {}) {
  const provider = await store.createProvider({
    name: "Tencent VOD Image",
    slug: `tencent-image-${Math.random().toString(16).slice(2)}`,
    baseUrl,
    authMode: "tencent_tc3",
    secretRef: `plain:${encodeTencentTc3Credentials("AKID_IMAGE_TEST", "SECRET_IMAGE_TEST")}`,
    commonHeaders: {},
    commonQuery: {},
    config: { service: "vod", version: "2018-07-17", subAppId: 1500000123, region: "ap-guangzhou", requestConcurrency: 2 },
    status: "available"
  });
  const modelKey = `og-image-${Math.random().toString(16).slice(2)}`;
  await store.createModelAdapter({
    providerId: provider.id,
    adapterKey: modelKey,
    modelKey: "OG:image2_high",
    displayName: "OG Image High",
    capability: "image",
    enabled: true,
    endpoint: "/",
    method: "POST",
    parameterSchema: { supportsOutputImageCount: true, maxOutputImages: 8 },
    requestMapping: {
      strategy: "tencent-vod-aigc-image",
      action: "CreateAigcImageTask",
      modelName: "OG",
      modelVersion: "image2_high",
      quantity: {
        path: "$.OutputConfig.OutputImageCount",
        default: 1,
        max: options.max ?? 8,
        reserveStrategy: options.reserveStrategy ?? "requested"
      }
    },
    responseMapping: { taskIdPath: "$.Response.TaskId" },
    poll: {
      endpoint: "/",
      method: "POST",
      action: "DescribeTaskDetail",
      statusPath: "$.Response.Status",
      outputPath: "$.Response.AigcImageTask.Output.FileInfos"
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
    settingMultipliers: { "$.OutputConfig.Resolution": { "2K": 2 } },
    status: "active"
  });
  const account = await store.createAccount({
    name: "Image Customer",
    type: "customer",
    status: "active",
    billingMode: "prepaid",
    metadata: {},
    initialCredits: 100
  });
  const token = await store.createApiToken(account.id, {
    name: "Image Token",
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

describe("Tencent VOD image models", () => {
  it("matches a deterministic TC3-HMAC-SHA256 vector", () => {
    const body = '{"Limit":1,"Filters":[{"Values":["未命名"],"Name":"instance-name"}]}';
    const headers = signTencentTc3Request({
      url: new URL("https://cvm.tencentcloudapi.com/"),
      action: "DescribeInstances",
      service: "cvm",
      version: "2017-03-12",
      region: "ap-guangzhou",
      body,
      credentials: { secretId: "AKIDEXAMPLE", secretKey: "local-test-key" },
      timestamp: 1551113065
    });
    expect(headers).toEqual({
      authorization:
        "TC3-HMAC-SHA256 Credential=AKIDEXAMPLE/2019-02-25/cvm/tc3_request, SignedHeaders=content-type;host, Signature=1310909d4b1f5b05c59550c194043d737078881aa6b08f5efec6b41ffdd10919",
      "content-type": "application/json; charset=utf-8",
      "x-tc-action": "DescribeInstances",
      "x-tc-timestamp": "1551113065",
      "x-tc-version": "2017-03-12",
      "x-tc-region": "ap-guangzhou"
    });
  });

  it("normalizes Tencent channel and image model configuration through admin APIs", async () => {
    const { app, store } = await testServer();
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "admin@example.com", password: "ChangeMe123!" }
    });
    const cookie = String(login.headers["set-cookie"]);
    const providerResponse = await app.inject({
      method: "POST",
      url: "/admin/api/providers",
      headers: { cookie },
      payload: {
        name: "Tencent Image",
        slug: "tencent-image-admin",
        baseUrl: "https://should-be-replaced.example.com",
        authMode: "tencent_tc3",
        secretId: "AKID_ADMIN_SECRET",
        secretKey: "ADMIN_SECRET_KEY",
        config: { service: "vod", version: "2018-07-17", subAppId: 1500000999, region: "", requestConcurrency: 3 },
        status: "available"
      }
    });
    expect(providerResponse.statusCode).toBe(200);
    expect(providerResponse.json()).toMatchObject({
      baseUrl: "https://vod.tencentcloudapi.com/",
      authMode: "tencent_tc3",
      secretRef: "secret://redacted",
      config: { subAppId: 1500000999, requestConcurrency: 3 }
    });
    const [persistedProvider] = await (store as unknown as { db: { select: () => { from: (table: typeof providerRows) => Promise<Array<{ secretRef: string }>> } } }).db
      .select()
      .from(providerRows);
    expect(persistedProvider.secretRef).toMatch(/^enc:v1:/);
    expect(persistedProvider.secretRef).not.toContain("AKID_ADMIN_SECRET");
    expect(persistedProvider.secretRef).not.toContain("ADMIN_SECRET_KEY");

    const presets = await app.inject({ method: "GET", url: "/admin/api/image-model-presets", headers: { cookie } });
    expect(presets.statusCode).toBe(200);
    expect(presets.json()).toHaveLength(17);
    expect(presets.json()).toContainEqual(expect.objectContaining({ modelName: "Kling", modelVersion: "3.0-Omni" }));

    const providerId = providerResponse.json().id as string;
    const unsupported = await app.inject({
      method: "POST",
      url: "/admin/api/models",
      headers: { cookie },
      payload: {
        modelKey: "unsupported-image",
        displayName: "Unsupported",
        capability: "image",
        enabled: true,
        channel: {
          providerId,
          upstreamModelKey: "MJ:v7",
          requestMapping: { strategy: "tencent-vod-aigc-image", modelName: "MJ", modelVersion: "v7", quantity: { max: 1, reserveStrategy: "max" } }
        }
      }
    });
    expect(unsupported.statusCode).toBe(400);
    expect(unsupported.json().error.code).toBe("image_model_version_unsupported");

    const created = await app.inject({
      method: "POST",
      url: "/admin/api/models",
      headers: { cookie },
      payload: {
        modelKey: "og-admin-image",
        displayName: "OG Admin Image",
        capability: "image",
        enabled: true,
        channel: {
          providerId,
          upstreamModelKey: "ignored",
          requestMapping: {
            strategy: "tencent-vod-aigc-image",
            modelName: "OG",
            modelVersion: "image2_high",
            quantity: { max: 8, default: 1, reserveStrategy: "requested" }
          }
        }
      }
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().channel).toMatchObject({
      endpoint: "/",
      method: "POST",
      upstreamModelKey: "OG:image2_high",
      requestMapping: { action: "CreateAigcImageTask" },
      responseMapping: { taskIdPath: "$.Response.TaskId" },
      poll: { action: "DescribeTaskDetail" }
    });

    const pricing = await app.inject({
      method: "POST",
      url: "/admin/api/pricing-rules",
      headers: { cookie },
      payload: { model: "og-admin-image", capability: "video", pricingMode: "token", billingUnit: "second", baseCredits: 1, unitCredits: 2 }
    });
    expect(pricing.statusCode).toBe(200);
    expect(pricing.json()).toMatchObject({ capability: "image", pricingMode: "unit", billingUnit: "image" });
    expect((await store.getProvider(providerId))?.secretRef).toContain("tc3:v1:");
    await app.close();
  });

  it("reads the updated VOD concurrency from the admin source of truth during cache propagation", async () => {
    const { app, store } = await testServer();
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "admin@example.com", password: "ChangeMe123!" }
    });
    const cookie = String(login.headers["set-cookie"]);
    const created = await app.inject({
      method: "POST",
      url: "/admin/api/providers",
      headers: { cookie },
      payload: {
        name: "VOD concurrency",
        slug: "vod-concurrency",
        baseUrl: "https://vod.tencentcloudapi.com/",
        authMode: "tencent_tc3",
        secretId: "AKID_CONCURRENCY",
        secretKey: "CONCURRENCY_SECRET",
        config: { service: "vod", version: "2018-07-17", subAppId: 1500000999, region: "", requestConcurrency: 1 },
        status: "available"
      }
    });
    expect(created.statusCode).toBe(200);
    const providerId = created.json().id as string;
    const model = await app.inject({
      method: "POST",
      url: "/admin/api/models",
      headers: { cookie },
      payload: {
        modelKey: "vod-concurrency-image",
        displayName: "VOD concurrency image",
        capability: "image",
        enabled: true,
        channel: {
          providerId,
          upstreamModelKey: "ignored",
          requestMapping: {
            strategy: "tencent-vod-aigc-image",
            modelName: "OG",
            modelVersion: "image2_high",
            quantity: { max: 1, reserveStrategy: "requested" }
          }
        }
      }
    });
    expect(model.statusCode).toBe(200);
    const updated = await app.inject({
      method: "PATCH",
      url: `/admin/api/providers/${providerId}`,
      headers: { cookie },
      payload: {
        config: { service: "vod", version: "2018-07-17", subAppId: 1500000999, region: "", requestConcurrency: 7 }
      }
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().config.requestConcurrency).toBe(7);
    const refreshed = await app.inject({ method: "GET", url: "/admin/api/providers", headers: { cookie } });
    expect(refreshed.json().find((provider: { id: string }) => provider.id === providerId).config.requestConcurrency).toBe(7);
    expect((await store.getProviderFresh(providerId))?.config.requestConcurrency).toBe(7);
    await app.close();
  });

  it("passes through business fields, signs the final body, and settles by valid output count", async () => {
    const upstream = await createTencentUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createImageClient(store, upstream.baseUrl);
      const reference = Buffer.from("private image bytes").toString("base64");
      const referenceUrls = [
        "https://object.example.com/reference-1.png",
        "https://object.example.com/reference-2.png"
      ];
      const create = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: {
          authorization: `Bearer ${client.token.token}`,
          cookie: "must-not-forward=1",
          "x-api-key": "must-not-forward",
          "x-tc-action": "MustNotForward"
        },
        payload: {
          model: client.modelKey,
          SubAppId: 1,
          ModelName: "wrong",
          ModelVersion: "wrong",
          Prompt: "draw a product",
          reference_images: referenceUrls,
          FileInfos: [{ Type: "Base64", Base64: reference }],
          OutputConfig: { StorageMode: "Temporary", Resolution: "2K", OutputImageCount: 3 },
          ExtInfo: "{\"nested\":true}",
          UnknownBusinessField: { enabled: true, values: [1, false, "x"] }
        }
      });
      expect(create.statusCode).toBe(201);
      expect(create.headers["x-tencent-request"]).toBe("preserved");
      expect(create.json()).toEqual({ Response: { TaskId: "tencent-image-task-1", RequestId: "provider-request-1" } });

      const sent = upstream.requests[0];
      expect(sent.action).toBe("CreateAigcImageTask");
      expect(sent.version).toBe("2018-07-17");
      expect(sent.region).toBe("ap-guangzhou");
      expect(sent.cookie).toBe("");
      expect(sent.apiKey).toBe("");
      expect(sent.body).toMatchObject({
        SubAppId: 1500000123,
        ModelName: "OG",
        ModelVersion: "image2_high",
        Prompt: "draw a product",
        FileInfos: [
          { Type: "Url", Url: referenceUrls[0] },
          { Type: "Url", Url: referenceUrls[1] },
          { Type: "Base64", Base64: reference }
        ],
        OutputConfig: { StorageMode: "Temporary", Resolution: "2K", OutputImageCount: 3 },
        ExtInfo: "{\"nested\":true}",
        UnknownBusinessField: { enabled: true, values: [1, false, "x"] }
      });
      expect(sent.body.model).toBeUndefined();
      const expectedSignature = signTencentTc3Request({
        url: new URL(upstream.baseUrl),
        action: "CreateAigcImageTask",
        service: "vod",
        version: "2018-07-17",
        region: "ap-guangzhou",
        body: JSON.stringify(sent.body),
        credentials: { secretId: "AKID_IMAGE_TEST", secretKey: "SECRET_IMAGE_TEST" },
        timestamp: Number(sent.timestamp)
      });
      expect(sent.authorization).toBe(expectedSignature.authorization);

      const task = (await store.listTasks(client.account.id))[0];
      expect(task.providerTaskId).toBe("tencent-image-task-1");
      expect(task.estimatedCredits).toBe(20);
      expect(task.requestPayload.FileInfos).toEqual([
        { Type: "Url", Url: referenceUrls[0] },
        { Type: "Url", Url: referenceUrls[1] },
        { Type: "Base64", Base64: expect.objectContaining({ type: "base64", omitted: true, bytes: 19, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }) }
      ]);
      expect(JSON.stringify(task.requestPayload)).not.toContain(reference);
      expect((await store.getCreditAccount(client.account.id))?.reservedCredits).toBe(20);

      const processing = await app.inject({
        method: "GET",
        url: "/v1/tasks/tencent-image-task-1",
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(processing.statusCode).toBe(200);
      expect((await store.getTask(task.id))?.billingStatus).toBe("reserved");

      upstream.state.queryResponse = {
        statusCode: 200,
        body: {
          Response: {
            Status: "FINISH",
            AigcImageTask: {
              ErrCode: 0,
              Output: { FileInfos: [{ FileUrl: "https://cdn.example.com/1.png" }, { FileId: "vod-file-2" }, { Other: "ignored" }] }
            }
          }
        }
      };
      const completed = await app.inject({
        method: "GET",
        url: `/v1/tasks/${task.id}`,
        headers: { authorization: `Bearer ${client.token.token}` }
      });
      expect(completed.statusCode).toBe(200);
      expect(completed.json()).toEqual(upstream.state.queryResponse.body);
      const settled = (await store.getTask(task.id))!;
      expect(settled.status).toBe("completed");
      expect(settled.outputs).toHaveLength(2);
      expect(settled.capturedCredits).toBe(14);
      expect(settled.finishedAt).toBeTruthy();
      expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 86, reservedCredits: 0 });
      const ledger = await store.listLedger(client.account.id);
      expect(ledger.filter((entry) => entry.taskId === task.id && entry.entryType === "capture")).toHaveLength(1);
      expect(ledger).toContainEqual(expect.objectContaining({ taskId: task.id, entryType: "release", amountCredits: 6, reason: "reservation difference" }));

      const firstFinishedAt = settled.finishedAt;
      await app.inject({ method: "GET", url: "/v1/tasks/tencent-image-task-1", headers: { authorization: `Bearer ${client.token.token}` } });
      const repeated = (await store.getTask(task.id))!;
      expect(repeated.finishedAt).toBe(firstFinishedAt);
      expect((await store.listLedger(client.account.id)).filter((entry) => entry.taskId === task.id && entry.entryType === "capture")).toHaveLength(1);

      const otherAccount = await store.createAccount({
        name: "Other Customer",
        type: "customer",
        status: "active",
        billingMode: "prepaid",
        metadata: {},
        initialCredits: 100
      });
      const otherToken = await store.createApiToken(otherAccount.id, {
        name: "Other Token",
        scopes: Object.values(SCOPES),
        allowedAdapterKeys: [client.modelKey],
        allowedCapabilities: ["image"]
      });
      const denied = await app.inject({
        method: "GET",
        url: "/v1/tasks/tencent-image-task-1",
        headers: { authorization: `Bearer ${otherToken.token}` }
      });
      expect(denied.statusCode).toBe(404);
    } finally {
      await app.close();
      await upstream.close();
    }
  });

  it("releases the full reservation for every Tencent terminal failure shape", async () => {
    const cases = [
      { statusCode: 500, body: { Response: { Error: { Code: "InternalError", Message: "failed" } } }, code: "InternalError" },
      { body: { Response: { Status: "PROCESSING", AigcImageTask: { ErrCode: 1001, Message: "bad task" } } }, code: "provider_error_1001" },
      { body: { Response: { Status: "PROCESSING", AigcImageTask: { ErrCode: 0, ErrCodeExt: "MODEL_REJECTED", Message: "rejected" } } }, code: "MODEL_REJECTED" },
      { body: { Response: { Status: "ABORTED", AigcImageTask: { ErrCode: 0, Message: "aborted" } } }, code: "provider_task_aborted" },
      { body: { Response: { Status: "FINISH", AigcImageTask: { ErrCode: 0, Output: { FileInfos: [] } } } }, code: "provider_result_missing" }
    ];
    for (const [index, item] of cases.entries()) {
      const upstream = await createTencentUpstream();
      const { app, store } = await testServer();
      try {
        const client = await createImageClient(store, upstream.baseUrl, { reserveStrategy: "max", max: 2 });
        const create = await app.inject({
          method: "POST",
          url: "/v1/images/generations",
          headers: { authorization: `Bearer ${client.token.token}` },
          payload: { model: client.modelKey, Prompt: `failure ${index}`, OutputConfig: { Resolution: "2K" } }
        });
        expect(create.statusCode).toBe(201);
        const task = (await store.listTasks(client.account.id))[0];
        expect(task.estimatedCredits).toBe(14);
        upstream.state.queryResponse = { statusCode: item.statusCode ?? 200, body: item.body };
        const query = await app.inject({
          method: "GET",
          url: `/v1/tasks/${task.providerTaskId}`,
          headers: { authorization: `Bearer ${client.token.token}` }
        });
        expect(query.statusCode).toBe(item.statusCode ?? 200);
        expect(query.json()).toMatchObject({ Response: { Status: "ABORTED" } });
        expect(await store.getTask(task.id)).toMatchObject({ status: "failed", errorCode: item.code, billingStatus: "released", capturedCredits: 0 });
        expect(await store.getCreditAccount(client.account.id)).toMatchObject({ balanceCredits: 100, reservedCredits: 0 });
      } finally {
        await app.close();
        await upstream.close();
      }
    }
  }, 15_000);

  it("accepts a 7MB Base64 request, redacts it from storage, and rejects requests over 8MB", async () => {
    const upstream = await createTencentUpstream();
    const { app, store } = await testServer();
    try {
      const client = await createImageClient(store, upstream.baseUrl);
      const sevenMegabytes = Buffer.alloc(7 * 1024 * 1024, 7).toString("base64").slice(0, 7 * 1024 * 1024);
      const accepted = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: {
          model: client.modelKey,
          Prompt: "large",
          FileInfos: [{ Type: "Base64", Base64: sevenMegabytes }],
          OutputConfig: { OutputImageCount: 1, Resolution: "2K" }
        }
      });
      expect(accepted.statusCode).toBe(201);
      const task = (await store.listTasks(client.account.id))[0];
      expect(JSON.stringify(task.requestPayload)).not.toContain(sevenMegabytes.slice(0, 1000));
      expect((task.requestPayload.FileInfos as Array<Record<string, unknown>>)[0].Base64).toMatchObject({ omitted: true, bytes: 5_505_024 });

      const overEightMegabytes = "a".repeat(8 * 1024 * 1024);
      const rejected = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: `Bearer ${client.token.token}` },
        payload: { model: client.modelKey, Prompt: "too large", FileInfos: [{ Type: "Base64", Base64: overEightMegabytes }] }
      });
      expect(rejected.statusCode).toBe(413);
    } finally {
      await app.close();
      await upstream.close();
    }
  }, 30_000);
});
