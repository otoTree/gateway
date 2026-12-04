import { describe, expect, it } from "vitest";
import fastify from "fastify";
import type { AddressInfo } from "node:net";
import { buildServer } from "../src/server.js";
import { loadConfig } from "../src/config/env.js";
import { SCOPES } from "../src/domain/scopes.js";
import { encodeVolcengineAccessKeyCredentials } from "../src/lib/volcengine-signature.js";

async function waitFor<T>(read: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!predicate(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    value = await read();
  }
  return value;
}

describe("reference asset gateway flow", () => {
  it.each(["active", "failed"])("persists reference asset results and upstream failures: %s", async (outcome) => {
    const requests: Array<{ action: string; url: string; body: Record<string, unknown> }> = [];
    let assetNumber = 0;
    const upstream = fastify({ logger: false });
    upstream.all("/*", async (request, reply) => {
      const body = request.body && typeof request.body === "object" && !Array.isArray(request.body)
        ? (request.body as Record<string, unknown>)
        : {};
      const action = String((request.query as Record<string, unknown>).Action ?? "");
      requests.push({ action, url: request.url, body });
      if (action === "CreateAssetGroup") return { Id: "group-1" };
      if (action === "CreateAsset") return { Id: `asset-${++assetNumber}` };
      if (action === "GetAsset") {
        reply.header("x-request-id", `upstream-${body.Id}`);
        if (outcome === "failed" && body.Id !== "asset-3") return { Result: { Asset: { Id: body.Id, Status: "Failed", FailReason: { Code: "SourceDownloadFailed", Message: `Cannot download ${body.Id}` } } } };
        return { Id: body.Id, Status: "Active" };
      }
      if (request.url.includes("/video/create")) {
        return reply.status(202).send({ id: "video-task-1", status: "processing" });
      }
      if (request.url.includes("/video/tasks/video-task-1")) {
        return { id: "video-task-1", status: "completed", data: [{ url: "https://cdn.example/video.mp4" }] };
      }
      return reply.status(404).send({ error: { code: "not_found", message: "unknown test endpoint" } });
    });
    await upstream.listen({ host: "127.0.0.1", port: 0 });
    const address = upstream.server.address() as AddressInfo;
    const built = await buildServer({
      ...loadConfig(),
      tokenPepper: "asset-test-pepper",
      sessionPepper: "asset-test-session-pepper",
      databaseUrl: "pglite://memory",
      autoMigrate: true,
      nodeEnv: "test"
    });

    try {
      const provider = await built.store.createProvider({
        name: "Test Volcengine Asset Provider",
        slug: "test-volcengine-assets",
        baseUrl: `http://127.0.0.1:${address.port}/api/`,
        authMode: "volcengine_ak",
        secretRef: `plain:${encodeVolcengineAccessKeyCredentials("AKID_TEST", "secret-test")}`,
        commonHeaders: {},
        commonQuery: {},
        config: {
          upstreamAccountKey: "test-official-account",
          projectName: "default",
          service: "ark",
          version: "2024-01-01",
          region: "cn-beijing",
          requestConcurrency: 3
        },
        status: "available"
      });
      const library = await built.store.createAssetLibrary({
        name: "Test reference assets",
        projectKey: "test-reference-assets",
        providerId: provider.id,
        upstreamProjectName: "default",
        enabled: true,
        description: ""
      });
      const inference = await built.store.createProvider({ ...provider, id: undefined, slug: "inference", authMode: "bearer", secretRef: "plain:inference-key" });
      const adapter = await built.store.createModelAdapter({
        providerId: inference.id,
        adapterKey: "asset-video-model",
        modelKey: "upstream-video-model",
        displayName: "Asset video model",
        capability: "video",
        enabled: true,
        endpoint: "/video/create",
        method: "POST",
        parameterSchema: {},
        requestMapping: {
          strategy: "generic-async-video",
          modelPath: "$.model",
          referenceAssets: [
            { path: "$.content[*].image_url.url", assetType: "Image" },
            { path: "$.content[*].video_url.url", assetType: "Video" },
            { path: "$.content[*].audio_url.url", assetType: "Audio" }
          ]
        },
        responseMapping: { taskIdPath: "$.id", statusPath: "$.status", outputPath: "$.data" },
        poll: { endpoint: "/video/tasks/{taskId}", method: "GET", taskIdPath: "$.id", statusPath: "$.status", outputPath: "$.data" },
        streaming: {},
        rateLimit: {},
        fallback: {},
        assetLibraryId: library.id
      });
      await built.store.createPricingRule({
        model: adapter.adapterKey,
        capability: "video",
        pricingMode: "unit",
        inputCreditsPerMillionTokens: 0,
        outputCreditsPerMillionTokens: 0,
        cachedInputCreditsPerMillionTokens: 0,
        minimumCredits: 0,
        billingUnit: "second",
        baseCredits: 1,
        unitCredits: 1,
        settingMultipliers: {},
        currencyCost: 0,
        marginPercent: 0,
        status: "active",
        metadata: {}
      });
      const account = await built.store.createAccount({
        name: "Asset test account",
        type: "developer",
        status: "active",
        billingMode: "prepaid",
        billingGroupId: null,
        metadata: {},
        initialCredits: 100
      });
      const token = await built.store.createApiToken(account.id, {
        name: "Asset test token",
        scopes: Object.values(SCOPES),
        allowedAdapterKeys: [adapter.adapterKey],
        allowedCapabilities: ["video"],
        rateLimit: { rpm: 120, concurrency: 4 },
        budget: {},
        ipAllowlist: []
      });

      await built.referenceAssetWorker.initialize();
      expect((await built.store.getAssetLibrary(library.id))?.upstreamGroupId).toBe("group-1");

      const create = await built.app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: { authorization: `Bearer ${token.token}` },
        payload: {
          model: adapter.adapterKey,
          content: [
            { type: "image_url", image_url: { url: "https://cdn.example/image.png" } },
            { type: "image_url", image_url: { url: "https://cdn.example/image.png" } },
            { type: "video_url", video_url: { url: "https://cdn.example/video-reference.mp4" } },
            { type: "audio_url", audio_url: { url: "https://cdn.example/audio.mp3" } }
          ],
          duration: 2
        }
      });
      expect(create.statusCode).toBe(202);
      const platformTaskId = String(create.json().id);
      expect(platformTaskId).toMatch(/^task_/);

      if (outcome === "failed") {
        const failed = await waitFor(() => built.store.getTask(platformTaskId), (task) => task?.status === "failed");
        expect(failed?.errorMessage).toContain("Cannot download asset-1");
        expect(failed?.errorMessage).toContain("Cannot download asset-2");
        expect(failed?.billingStatus).toBe("released");
        expect(failed?.failureRecords).toEqual(expect.arrayContaining(["asset-1", "asset-2"].map((assetId) => expect.objectContaining({
          code: "SourceDownloadFailed", message: `Cannot download ${assetId}`, httpStatus: 200,
          upstreamRequestId: `upstream-${assetId}`, action: "GetAsset", assetId,
          response: { Result: { Asset: { Id: assetId, Status: "Failed", FailReason: { Code: "SourceDownloadFailed", Message: `Cannot download ${assetId}` } } } }
        }))));
        expect((await built.store.getRequestLog(failed!.apiRequestId!))?.failureRecords).toEqual(failed?.failureRecords);
        expect(requests.some((request) => request.url.includes("/video/create"))).toBe(false);
        return;
      }

      const submittedTask = await waitFor(
        () => built.store.getTask(platformTaskId),
        (task): task is NonNullable<typeof task> => Boolean(task && task.providerTaskId === "video-task-1")
      );
      if (!submittedTask) throw new Error("reference asset task was not submitted before the timeout");
      expect(submittedTask.providerTaskId).toBe("video-task-1");
      const videoRequest = requests.find((request) => request.url.includes("/video/create"));
      expect(videoRequest?.body.content).toEqual([
        { type: "image_url", image_url: { url: "asset://asset-1" } },
        { type: "image_url", image_url: { url: "asset://asset-1" } },
        { type: "video_url", video_url: { url: "asset://asset-2" } },
        { type: "audio_url", audio_url: { url: "asset://asset-3" } }
      ]);
      expect(requests.filter((request) => request.action === "CreateAsset")).toHaveLength(3);

      const query = await built.app.inject({
        method: "GET",
        url: "/v1/tasks/video-task-1",
        headers: { authorization: `Bearer ${token.token}` }
      });
      expect(query.statusCode).toBe(200);
      expect(query.json().status).toBe("completed");
      const finished = await built.store.getTask(platformTaskId);
      expect(finished).toMatchObject({ status: "completed", billingStatus: "captured", capturedCredits: 3 });
    } finally {
      await built.app.close();
      await upstream.close();
    }
  }, 15_000);
});
