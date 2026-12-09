import { describe, expect, it, vi } from "vitest";
import { failureRecord } from "../src/lib/failure-record.js";
import type { AssetConversion, AssetLibrary, GenerationTask, ModelAdapter, Provider } from "../src/domain/types.js";
import { ReferenceAssetService, ReferenceAssetWorker, referenceAssetRules } from "../src/services/reference-asset-service.js";
import { VolcengineAssetProvider } from "../src/adapters/volcengine-asset-provider.js";
import { encodeVolcengineAccessKeyCredentials } from "../src/lib/volcengine-signature.js";
import { DatabaseStore } from "../src/repositories/database-store.js";
import { openDatabase } from "../src/db/client.js";
import type { RedisService } from "../src/redis/redis-service.js";

const timestamp = "2026-08-25T10:00:00.000Z";

function provider(): Provider {
  return {
    id: "provider-volc",
    name: "Volcengine Assets",
    slug: "volc-assets",
    baseUrl: "https://ark.cn-beijing.volcengineapi.com/",
    authMode: "volcengine_ak",
    secretRef: `plain:${encodeVolcengineAccessKeyCredentials("AKIDEXAMPLE", "secret-example")}`,
    commonHeaders: {},
    commonQuery: { Project: "platform" },
    config: {
      service: "ark",
      version: "2024-01-01",
      region: "cn-beijing",
      requestConcurrency: 2
    },
    status: "available",
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function library(): AssetLibrary {
  return {
    id: "library-1",
    name: "Reference assets",
    projectKey: "reference-assets",
    providerId: "provider-volc",
    upstreamProjectName: "default",
    enabled: true,
    description: "",
    upstreamGroupId: null,
    readiness: "pending",
    readinessError: null,
    lastCheckedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function adapter(): ModelAdapter {
  return {
    id: "adapter-1",
    gatewayModelId: "model-1",
    providerId: "provider-volc",
    assetLibraryId: "library-1",
    adapterKey: "video-model",
    modelKey: "seedance-2-0",
    displayName: "Video model",
    capability: "video",
    enabled: true,
    endpoint: "/v1/videos/generations",
    method: "POST",
    parameterSchema: {},
    requestMapping: {
      referenceAssets: [
        { path: "$.content[*].image_url.url", assetType: "Image" },
        { path: "$.content[*].video_url.url", assetType: "Video" },
        { path: "$.content[*].audio_url.url", assetType: "Audio" }
      ]
    },
    responseMapping: {},
    poll: {},
    streaming: {},
    rateLimit: {},
    fallback: {},
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function task(preparation: GenerationTask["assetPreparation"]): GenerationTask {
  return {
    id: "task-1",
    accountId: "account-1",
    apiTokenId: "token-1",
    apiRequestId: "request-1",
    requestId: "request-1",
    taskType: "video",
    provider: "volc-assets",
    model: "video-model",
    modelAdapterKey: "video-model",
    status: "processing",
    stage: "asset_preparing",
    providerTaskId: null,
    requestPayload: {
      model: "video-model",
      content: [
        { type: "image_url", image_url: { url: "https://cdn.example/image.png" } },
        { type: "image_url", image_url: { url: "https://cdn.example/image.png" } },
        { type: "video_url", video_url: { url: "https://cdn.example/video.mp4" } },
        { type: "audio_url", audio_url: { url: "https://cdn.example/audio.mp3" } }
      ]
    },
    responsePayload: null,
    assetPreparation: preparation,
    workerLeaseOwner: null,
    workerLeaseUntil: null,
    outputs: [],
    errorCode: null,
    errorMessage: null,
    estimatedCredits: 1,
    capturedCredits: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    usageSource: null,
    pricingRuleId: null,
    pricingRuleSnapshot: null,
    billingGroupId: null,
    billingMultiplier: 1,
    billingStatus: "reserved",
    billingLedgerId: null,
    pollCount: 0,
    nextPollAt: null,
    startedAt: timestamp,
    finishedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function fakeStore(options: { failUrl?: string; providerStatus?: Provider["status"] } = {}) {
  const libraries = new Map([["library-1", library()]]);
  const conversions = new Map<string, AssetConversion>();
  let conversionSequence = 0;
  const store = {
    async listAssetLibraries() {
      return [...libraries.values()];
    },
    async getProvider(id: string) {
      return id === "provider-volc" ? { ...provider(), status: options.providerStatus ?? "available" } : null;
    },
    async getModelAdapter(key: string) {
      return key === "video-model" ? adapter() : null;
    },
    async listModelAdapters() {
      return [adapter()];
    },
    async getAssetLibrary(id: string) {
      return libraries.get(id) ?? null;
    },
    async updateAssetLibrary(id: string, patch: Partial<AssetLibrary>) {
      const current = libraries.get(id);
      if (!current) return null;
      const updated = { ...current, ...patch, updatedAt: new Date().toISOString() };
      libraries.set(id, updated);
      return updated;
    },
    async getOrCreateAssetConversion(input: Omit<AssetConversion, "id" | "upstreamAssetId" | "status" | "errorCode" | "errorMessage" | "attemptCount" | "leaseOwner" | "leaseUntil" | "lastCheckedAt" | "createdAt" | "updatedAt">) {
      const existing = [...conversions.values()].find(
        (item) => item.assetLibraryId === input.assetLibraryId && item.assetType === input.assetType && item.sourceFingerprint === input.sourceFingerprint
      );
      if (existing) return existing;
      const now = new Date().toISOString();
      const created: AssetConversion = {
        ...input,
        id: `conversion-${++conversionSequence}`,
        upstreamAssetId: null,
        status: "pending",
        errorCode: null,
        errorMessage: null,
        attemptCount: 0,
        leaseOwner: null,
        leaseUntil: null,
        lastCheckedAt: null,
        createdAt: now,
        updatedAt: now
      };
      conversions.set(created.id, created);
      return created;
    },
    async getAssetConversion(id: string) {
      return conversions.get(id) ?? null;
    },
    async claimAssetConversion(id: string, owner: string, leaseMs = 60_000) {
      const current = conversions.get(id);
      if (!current || (current.status !== "pending" && current.status !== "processing")) return null;
      if (current.leaseUntil && new Date(current.leaseUntil).getTime() > Date.now()) return null;
      const claimed = { ...current, status: "processing" as const, leaseOwner: owner, leaseUntil: new Date(Date.now() + leaseMs).toISOString() };
      conversions.set(id, claimed);
      return claimed;
    },
    async updateAssetConversion(id: string, patch: Partial<AssetConversion>) {
      const current = conversions.get(id);
      if (!current) return null;
      const updated = { ...current, ...patch, updatedAt: new Date().toISOString() };
      conversions.set(id, updated);
      return updated;
    },
    conversions,
    libraries,
    failUrl: options.failUrl
  };
  return store;
}

function upstreamFor(store: ReturnType<typeof fakeStore>) {
  const calls = { groups: 0, creates: [] as Array<{ url: string; type: string }>, gets: [] as string[] };
  const upstream = {
    async createAssetGroup() {
      calls.groups += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return "group-1";
    },
    async createAsset(_provider: Provider, _library: AssetLibrary, _groupId: string, url: string, type: string) {
      calls.creates.push({ url, type });
      if (store.failUrl === url) throw new Error("asset rejected");
      return `asset-${type.toLowerCase()}-${calls.creates.length}`;
    },
    async getAsset(_provider: Provider, _library: AssetLibrary, assetId: string) {
      calls.gets.push(assetId);
      return { status: "Active" as const, assetId, errorCode: null, errorMessage: null, raw: {} };
    }
  };
  return { upstream, calls };
}

describe("reference asset preparation", () => {
  it("accepts single-object, grouped-object, and alias rule configurations", () => {
    expect(
      referenceAssetRules({
        referenceAssets: { path: "$.content[*].image_url", assetType: "Image", urlPath: "$.url" }
      })
    ).toEqual([{ path: "$.content[*].image_url", assetType: "Image", urlPath: "$.url" }]);

    expect(
      referenceAssetRules({
        referenceAssets: {
          images: { paths: ["$.images[*]", "$.cover"], urlPath: "$.url" },
          videos: ["$.video_url.url"],
          audios: { path: "$.audio_url.url" }
        },
        referenceImages: { path: "$.fallback.url", urlPath: "$.value" }
      })
    ).toEqual([
      { path: "$.images[*]", assetType: "Image", urlPath: "$.url" },
      { path: "$.cover", assetType: "Image", urlPath: "$.url" },
      { path: "$.video_url.url", assetType: "Video" },
      { path: "$.audio_url.url", assetType: "Audio" },
      { path: "$.fallback.url", assetType: "Image", urlPath: "$.value" }
    ]);
  });

  it("does not prepare reference assets when the video model has no asset-library binding", async () => {
    const store = fakeStore();
    const service = new ReferenceAssetService(store as unknown as DatabaseStore);
    const unboundAdapter = { ...adapter(), assetLibraryId: null };

    await expect(service.buildPreparation(unboundAdapter, task(null).requestPayload)).resolves.toBeNull();
    expect(store.conversions.size).toBe(0);
  });

  it("initializes one library on demand and allows a failed initialization to be retried", async () => {
    const store = fakeStore();
    let attempts = 0;
    const upstream = {
      async createAssetGroup() {
        attempts += 1;
        if (attempts === 1) throw new Error("temporary initialization failure");
        return "group-retried";
      }
    };
    const service = new ReferenceAssetService(store as unknown as DatabaseStore, upstream as unknown as VolcengineAssetProvider);

    const failed = await service.initializeLibrary("library-1");
    expect(failed).toMatchObject({ readiness: "error", readinessError: "temporary initialization failure", upstreamGroupId: null });

    const ready = await service.initializeLibrary("library-1");
    expect(ready).toMatchObject({ readiness: "ready", readinessError: null, upstreamGroupId: "group-retried" });
    expect(attempts).toBe(2);
  });

  it("creates one conversion per library/type/URL and replaces image, video, and audio paths in order", async () => {
    const store = fakeStore();
    const { upstream, calls } = upstreamFor(store);
    const service = new ReferenceAssetService(store as unknown as DatabaseStore, upstream as unknown as VolcengineAssetProvider);

    await Promise.all([service.initialize(), service.initialize()]);
    expect(calls.groups).toBe(1);
    expect(store.libraries.get("library-1")?.upstreamGroupId).toBe("group-1");

    const preparation = await service.buildPreparation(adapter(), task(null).requestPayload);
    expect(preparation?.state.references).toHaveLength(4);
    expect(new Set(preparation?.state.references.map((item) => item.conversionId)).size).toBe(3);

    const first = await service.advanceTask(task(preparation!.state), "worker-1");
    expect(first.status).toBe("waiting");
    expect(calls.creates).toEqual([
      { url: "https://cdn.example/image.png", type: "Image" },
      { url: "https://cdn.example/video.mp4", type: "Video" },
      { url: "https://cdn.example/audio.mp3", type: "Audio" }
    ]);

    const second = await service.advanceTask(task(first.state), "worker-1");
    expect(second.status).toBe("ready");
    expect(second.replacedPayload?.content).toEqual([
      { type: "image_url", image_url: { url: "asset://asset-image-1" } },
      { type: "image_url", image_url: { url: "asset://asset-image-1" } },
      { type: "video_url", video_url: { url: "asset://asset-video-2" } },
      { type: "audio_url", audio_url: { url: "asset://asset-audio-3" } }
    ]);
    expect(calls.gets).toHaveLength(3);
  });

  it.each(["worker-1", "worker-2"])("shares an in-flight conversion with a concurrent task owned by %s", async (secondOwner) => {
    const store = fakeStore();
    const { calls } = upstreamFor(store);
    let createStarted = false;
    let releaseCreate!: () => void;
    const upstream = {
      async createAssetGroup() { return "group-1"; },
      async createAsset(_provider: Provider, _library: AssetLibrary, _groupId: string, url: string, type: string) {
        calls.creates.push({ url, type });
        createStarted = true;
        await new Promise<void>((resolve) => { releaseCreate = resolve; });
        return "asset-shared";
      },
      async getAsset(_provider: Provider, _library: AssetLibrary, assetId: string) {
        return { status: "Active" as const, assetId, errorCode: null, errorMessage: null, raw: {} };
      }
    };
    const service = new ReferenceAssetService(store as unknown as DatabaseStore, upstream as unknown as VolcengineAssetProvider);
    await service.initialize();
    const payload = { content: [{ image_url: { url: "https://cdn.example/shared.png" } }] };
    const preparation = await service.buildPreparation(adapter(), payload);
    const firstTask = { ...task(preparation!.state), requestPayload: payload };
    const secondTask = { ...firstTask, id: "task-2" };
    const first = service.advanceTask(firstTask, "worker-1");
    while (!createStarted) await new Promise((resolve) => setTimeout(resolve, 1));
    const second = await service.advanceTask(secondTask, secondOwner);
    expect(second.status).toBe("waiting");
    expect(calls.creates).toHaveLength(1);
    releaseCreate();
    await first;
    const completed = await service.advanceTask(secondTask, secondOwner);
    expect(completed.status).toBe("ready");
    expect(completed.replacedPayload).toEqual({ content: [{ image_url: { url: "asset://asset-shared" } }] });
    const reused = await service.buildPreparation(adapter(), payload);
    expect(reused?.state.references[0].conversionId).toBe(preparation?.state.references[0].conversionId);
    expect(calls.creates).toHaveLength(1);
  });

  it("holds the upload lease through group initialization and the configured asset request timeout", async () => {
    const store = fakeStore();
    store.getProvider = async () => ({ ...provider(), config: { assetApi: { fetchTimeoutMs: 120_000 } } });
    const claim = vi.spyOn(store, "claimAssetConversion");
    const { upstream } = upstreamFor(store);
    const service = new ReferenceAssetService(store as unknown as DatabaseStore, upstream as unknown as VolcengineAssetProvider);
    const preparation = await service.buildPreparation(adapter(), { content: [{ image_url: { url: "https://cdn.example/shared.png" } }] });
    await service.advanceTask(task(preparation!.state), "worker-1");
    expect(claim.mock.calls[0]?.[2]).toBe(270_000);
  });

  it("waits for the rest of a batch before reporting a failed reference", async () => {
    const store = fakeStore({ failUrl: "https://cdn.example/video.mp4" });
    const { upstream } = upstreamFor(store);
    const service = new ReferenceAssetService(store as unknown as DatabaseStore, upstream as unknown as VolcengineAssetProvider);
    await service.initialize();
    const preparation = await service.buildPreparation(adapter(), task(null).requestPayload);

    const first = await service.advanceTask(task(preparation!.state), "worker-1");
    expect(first.status).toBe("waiting");
    expect(first.state.references.find((item) => item.assetType === "Video")?.status).toBe("failed");

    const second = await service.advanceTask(task(first.state), "worker-1");
    expect(second.status).toBe("failed");
    expect(second.errorCode).toBe("reference_asset_conversion_failed");
    expect(second.state.references.filter((item) => item.status === "failed")).toHaveLength(1);
  });

  it("does not start preparation when the bound provider is disabled", async () => {
    const store = fakeStore({ providerStatus: "disabled" });
    const { upstream, calls } = upstreamFor(store);
    const service = new ReferenceAssetService(store as unknown as DatabaseStore, upstream as unknown as VolcengineAssetProvider);

    await service.initialize();
    expect(store.libraries.get("library-1")).toMatchObject({
      readiness: "error",
      readinessError: "The bound asset provider is disabled."
    });
    await expect(service.buildPreparation(adapter(), task(null).requestPayload)).rejects.toMatchObject({
      code: "asset_provider_disabled",
      statusCode: 503
    });
    expect(calls.groups).toBe(0);
  });

  it("runs a task through the worker and submits only after every media asset is active", async () => {
    const store = fakeStore();
    const { upstream, calls } = upstreamFor(store);
    const service = new ReferenceAssetService(store as unknown as DatabaseStore, upstream as unknown as VolcengineAssetProvider);
    await service.initialize();
    const preparation = await service.buildPreparation(adapter(), task(null).requestPayload);
    const initialTask = task(preparation!.state);
    const tasks = new Map([[initialTask.id, initialTask]]);

    Object.assign(store, {
      async listReferencePreparationTasks() {
        return [...tasks.values()].filter((candidate) => candidate.status === "processing" && candidate.stage === "asset_preparing");
      },
      async claimReferencePreparationTask(taskId: string, owner: string) {
        const current = tasks.get(taskId);
        if (!current || current.workerLeaseOwner) return null;
        const claimed = { ...current, workerLeaseOwner: owner, workerLeaseUntil: new Date(Date.now() + 60_000).toISOString() };
        tasks.set(taskId, claimed);
        return claimed;
      },
      async updateTask(taskId: string, patch: Partial<GenerationTask>) {
        const current = tasks.get(taskId);
        if (!current) return null;
        const updated = { ...current, ...patch, updatedAt: new Date().toISOString() };
        tasks.set(taskId, updated);
        return updated;
      }
    });

    const submitted: Array<Record<string, unknown>> = [];
    const failed: string[] = [];
    const worker = new ReferenceAssetWorker(
      store as unknown as DatabaseStore,
      service,
      async (taskId, payload) => {
        submitted.push(payload);
        await (store as unknown as { updateTask: (id: string, patch: Partial<GenerationTask>) => Promise<GenerationTask | null> }).updateTask(taskId, {
          stage: "provider_processing",
          providerTaskId: "provider-task-1"
        });
      },
      async (taskId) => {
        failed.push(taskId);
      },
      100,
      "worker-1"
    );

    await worker.runOnce();
    expect(submitted).toHaveLength(0);
    expect(calls.creates).toHaveLength(3);

    const waiting = tasks.get(initialTask.id)!;
    tasks.set(initialTask.id, { ...waiting, nextPollAt: null });
    await worker.runOnce();

    expect(failed).toHaveLength(0);
    expect(submitted).toHaveLength(1);
    expect((submitted[0]?.content as Array<Record<string, unknown>>).map((item) => {
      const key = Object.keys(item).find((candidate) => candidate.endsWith("_url"));
      return key ? (item[key] as Record<string, unknown>).url : null;
    })).toEqual([
      "asset://asset-image-1",
      "asset://asset-image-1",
      "asset://asset-video-2",
      "asset://asset-audio-3"
    ]);
  });
});

describe("reference asset database leases", () => {
  it("persists every asset failure and retains a transient upstream rejection after recovery", async () => {
    const connection = await openDatabase({ databaseUrl: "pglite://memory", databaseMaxConnections: 1, autoMigrate: true });
    try {
      const store = new DatabaseStore(connection.db, "failure-test-pepper");
      await store.createProvider(provider());
      await store.createAssetLibrary({ ...library(), upstreamGroupId: "group-1", readiness: "ready" });
      await store.createModelAdapter({ ...adapter(), gatewayModelId: undefined });
      let rejectCreate = true;
      let rejectQuery = true;
      const upstream = new VolcengineAssetProvider(async (input, init) => {
        const action = new URL(String(input)).searchParams.get("Action");
        const body = JSON.parse(String(init?.body));
        if (action === "CreateAsset" && rejectCreate) {
          rejectCreate = false;
          return Response.json({ ResponseMetadata: { RequestId: "create-429", Error: { Code: "Throttled", Message: "Asset quota busy" } } }, { status: 429 });
        }
        if (action === "CreateAsset") return Response.json({ Id: `asset-${String(body.AssetType)}` });
        if (rejectQuery) return Response.json({ Result: { Asset: { Status: "Failed", FailReason: { Code: "UnsupportedMedia", Message: `Invalid ${body.Id}` } } } }, { headers: { "x-request-id": `query-${body.Id}` } });
        return Response.json({ Status: "Active" });
      });
      const service = new ReferenceAssetService(store, upstream);
      const payload = { content: [{ image_url: { url: "https://cdn.example/one.png" } }, { video_url: { url: "https://cdn.example/two.mp4" } }] };
      const preparation = (await service.buildPreparation(adapter(), payload))!;
      let state = preparation.state;
      for (let index = 0; index < 3; index++) {
        state = (await service.advanceTask({ ...task(state), requestPayload: payload }, "failure-worker")).state;
      }
      const failed = await service.advanceTask({ ...task(state), requestPayload: payload }, "failure-worker");
      expect(failed.status).toBe("failed");
      expect(failed.errorMessage).toContain("Invalid asset-Image");
      expect(failed.errorMessage).toContain("Invalid asset-Video");
      const image = failed.state.references[0];
      expect(image.failureRecords).toHaveLength(2);
      expect(image.failureRecords?.[0]).toMatchObject({ stage: "asset_create", source: "upstream", code: "Throttled", message: "Asset quota busy", httpStatus: 429, upstreamRequestId: "create-429", action: "CreateAsset" });
      expect(image.failureRecords?.[1]).toMatchObject({ stage: "asset_query", code: "UnsupportedMedia", message: "Invalid asset-Image", httpStatus: 200, upstreamRequestId: "query-asset-Image", action: "GetAsset", assetId: "asset-Image" });
      expect((await store.getAssetConversion(image.conversionId))?.failureRecords).toEqual(image.failureRecords);

      // A retry creates a fresh conversion, and its own temporary failure survives success.
      rejectCreate = true;
      rejectQuery = false;
      const retryPayload = { content: [{ image_url: { url: "https://cdn.example/one.png" } }] };
      let retry = (await service.buildPreparation(adapter(), retryPayload))!.state;
      for (let index = 0; index < 3; index++) retry = (await service.advanceTask({ ...task(retry), requestPayload: retryPayload }, "retry-worker")).state;
      expect(retry.references[0]).toMatchObject({ status: "active", errorCode: null, failureRecords: [expect.objectContaining({ code: "Throttled" })] });
      expect(retry.references[0].conversionId).not.toBe(image.conversionId);
      expect((await store.getAssetConversion(image.conversionId))?.failureRecords).toHaveLength(2);

      // Parallel diagnostic writes must append atomically, including after errors are cleared.
      await Promise.all(["parallel-1", "parallel-2"].map((code) => store.updateAssetConversion(retry.references[0].conversionId, { errorCode: code })));
      await store.updateAssetConversion(retry.references[0].conversionId, { errorCode: null, errorMessage: null, failureRecords: [] });
      expect((await store.getAssetConversion(retry.references[0].conversionId))?.failureRecords?.map((record) => record.code).sort()).toEqual(["Throttled", "parallel-1", "parallel-2"]);
    } finally {
      await connection.close();
    }
  }, 15_000);

  it("records HTTP 200 asset creation errors as upstream failures", async () => {
    const connection = await openDatabase({ databaseUrl: "pglite://memory", databaseMaxConnections: 1, autoMigrate: true });
    try {
      const store = new DatabaseStore(connection.db, "failure-test-pepper");
      await store.createProvider(provider());
      await store.createAssetLibrary({ ...library(), upstreamGroupId: "group-1", readiness: "ready" });
      await store.createModelAdapter({ ...adapter(), gatewayModelId: undefined });
      const response = { ResponseMetadata: { RequestId: "asset-business-error", Error: { Code: "InvalidURL", Message: "Source cannot be downloaded" } } };
      const service = new ReferenceAssetService(store, new VolcengineAssetProvider(async () => Response.json(response)));
      const preparation = (await service.buildPreparation(adapter(), { content: [{ image_url: { url: "https://cdn.example/broken.png" } }] }))!;
      const failed = await service.advanceTask(task(preparation.state), "failure-worker");
      expect(failed.status).toBe("failed");
      expect(await store.getAssetConversion(preparation.state.references[0].conversionId)).toMatchObject({ status: "failed", errorCode: "InvalidURL", failureRecords: [expect.objectContaining({ stage: "asset_create", httpStatus: 200, upstreamRequestId: "asset-business-error", code: "InvalidURL", response })] });
    } finally {
      await connection.close();
    }
  }, 15_000);

  it.each(["disabled", "enabled", "unavailable"] as const)(
    "retries failed sources with a new conversion and preserves the failed task with Redis %s",
    async (cacheMode) => {
      const connection = await openDatabase({ databaseUrl: "pglite://memory", databaseMaxConnections: 1, autoMigrate: true });
      try {
        const setupStore = new DatabaseStore(connection.db, "asset-test-pepper");
        await setupStore.createProvider(provider());
        await setupStore.createAssetLibrary(library());
        await setupStore.createModelAdapter({ ...adapter(), gatewayModelId: undefined });
        const entries = new Map<string, unknown>();
        const redis = {
          key: (...parts: Array<string | number>) => parts.join(":"),
          cacheTtlSeconds: 60,
          getJson: vi.fn(async (key: string) => {
            if (cacheMode === "unavailable") throw new Error("Redis unavailable");
            return entries.get(key) ?? null;
          }),
          setJson: vi.fn(async (key: string, value: unknown) => {
            if (cacheMode === "unavailable") throw new Error("Redis unavailable");
            entries.set(key, structuredClone(value));
          }),
          delete: vi.fn(async (...keys: string[]) => {
            if (cacheMode === "unavailable") throw new Error("Redis unavailable");
            for (const key of keys) entries.delete(key);
          })
        };
        const store = new DatabaseStore(connection.db, "asset-test-pepper", cacheMode === "disabled" ? null : redis as unknown as RedisService);
        let createCount = 0;
        const upstream = {
          createAssetGroup: async () => "group-1",
          createAsset: async () => `asset-${++createCount}`,
          getAsset: async (_provider: Provider, _library: AssetLibrary, assetId: string) => ({
            status: assetId === "asset-1" ? "Failed" : "Active",
            assetId,
            errorCode: assetId === "asset-1" ? "asset_processing_failed" : null,
            errorMessage: assetId === "asset-1" ? "Source download failed" : null,
            raw: {}
          })
        };
        const service = new ReferenceAssetService(store, upstream as unknown as VolcengineAssetProvider);
        const payload = { content: [{ image_url: { url: "https://cdn.example/retry.png" } }] };
        const preparation = (await service.buildPreparation(adapter(), payload))!;
        const failedId = preparation.state.references[0].conversionId;
        const pending = (await store.getAssetConversion(failedId))!;
        const sourceKey = redis.key("cache", "asset-conversion", "source", pending.assetLibraryId, pending.assetType, pending.sourceFingerprint);
        const failedIdKey = redis.key("cache", "asset-conversion", "id", failedId);
        if (cacheMode === "enabled") {
          // Simulate pending entries left by an older application version.
          entries.set(sourceKey, pending);
          entries.set(failedIdKey, pending);
        }
        const firstTask = { ...task(preparation.state), requestPayload: payload };
        const uploaded = await service.advanceTask(firstTask, "worker-1");
        const failed = await service.advanceTask({ ...firstTask, assetPreparation: uploaded.state }, "worker-1");
        expect(failed.status).toBe("failed");
        expect(createCount).toBe(1);
        expect(entries.has(sourceKey)).toBe(false);
        expect(entries.has(failedIdKey)).toBe(false);

        if (cacheMode === "enabled") {
          // Legacy failed cache entries must also be ignored on the next request.
          const oldFailure = await store.getAssetConversion(failedId);
          entries.set(sourceKey, oldFailure);
          entries.set(failedIdKey, oldFailure);
        }
        const retries = await Promise.all(Array.from({ length: 4 }, () => service.buildPreparation(adapter(), payload)));
        const retryIds = retries.map((retry) => retry!.state.references[0].conversionId);
        expect(new Set(retryIds).size).toBe(1);
        expect(retryIds[0]).not.toBe(failedId);
        expect(await store.getAssetConversion(retryIds[0])).toMatchObject({
          status: "pending", upstreamAssetId: null, errorCode: null, errorMessage: null, attemptCount: 0
        });
        expect(await store.getAssetConversion(failedId)).toMatchObject({
          status: "failed", upstreamAssetId: "asset-1", errorMessage: "Source download failed"
        });
        expect(entries.has(failedIdKey)).toBe(false);
        expect((await service.advanceTask({ ...firstTask, assetPreparation: failed.state }, "worker-1")).status).toBe("failed");

        const retryTask = { ...task(retries[0]!.state), id: "task-retry", requestPayload: payload };
        const retryUploaded = await service.advanceTask(retryTask, "worker-2");
        const ready = await service.advanceTask({ ...retryTask, assetPreparation: retryUploaded.state }, "worker-2");
        expect(ready.status).toBe("ready");
        expect(ready.replacedPayload).toEqual({ content: [{ image_url: { url: "asset://asset-2" } }] });
        expect((await service.buildPreparation(adapter(), payload))!.state.references[0]).toMatchObject({
          conversionId: retryIds[0], status: "active", assetId: "asset-2"
        });
        expect(createCount).toBe(2);
        if (cacheMode === "enabled") {
          expect(entries.get(sourceKey)).toMatchObject({ id: retryIds[0], status: "active" });
          const conversionWrites = redis.setJson.mock.calls.filter(([key]) => key.startsWith("cache:asset-conversion:"));
          expect(conversionWrites.length).toBeGreaterThan(0);
          for (const [, value] of conversionWrites) expect(value).toMatchObject({ status: "active" });
        }
      } finally {
        await connection.close();
      }
    }, 15_000
  );

  it("deduplicates concurrent submissions and excludes all claimants until release or expiry", async () => {
    const connection = await openDatabase({ databaseUrl: "pglite://memory", databaseMaxConnections: 1, autoMigrate: true });
    try {
      const store = new DatabaseStore(connection.db, "asset-test-pepper");
      await store.createProvider(provider());
      await store.createAssetLibrary(library());
      const input = { assetLibraryId: "library-1", assetType: "Image" as const, sourceUrl: "https://cdn.example/shared.png", sourceFingerprint: "shared-fingerprint" };
      const submissions = await Promise.all(Array.from({ length: 4 }, () => store.getOrCreateAssetConversion(input)));
      expect(new Set(submissions.map((conversion) => conversion.id)).size).toBe(1);
      const conversionId = submissions[0].id;
      const claims = await Promise.all(Array.from({ length: 4 }, () => store.claimAssetConversion(conversionId, "same-worker", 270_000)));
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await store.claimAssetConversion(conversionId, "other-worker")).toBeNull();

      // Polling an already uploaded asset also remains exclusive.
      await store.updateAssetConversion(conversionId, { upstreamAssetId: "asset-shared" });
      expect(await store.claimAssetConversion(conversionId, "same-worker")).toBeNull();
      await store.updateAssetConversion(conversionId, { leaseUntil: new Date(Date.now() - 1_000).toISOString() });
      expect(await store.claimAssetConversion(conversionId, "other-worker")).toMatchObject({ upstreamAssetId: "asset-shared", leaseOwner: "other-worker" });
      await store.updateAssetConversion(conversionId, { leaseOwner: null, leaseUntil: null });
      expect(await store.claimAssetConversion(conversionId, "third-worker")).toMatchObject({ leaseOwner: "third-worker" });
      await store.updateAssetConversion(conversionId, { status: "active", leaseOwner: null, leaseUntil: null });
      expect(await store.claimAssetConversion(conversionId, "same-worker")).toBeNull();
      expect(await store.getOrCreateAssetConversion(input)).toMatchObject({ id: conversionId, upstreamAssetId: "asset-shared", status: "active" });
    } finally {
      await connection.close();
    }
  }, 15_000);
});

describe("video preparation worker ownership", () => {
  async function fixture() {
    const connection = await openDatabase({ databaseUrl: "pglite://memory", databaseMaxConnections: 1, autoMigrate: true });
    const store = new DatabaseStore(connection.db, "test-pepper");
    const account = await store.createAccount({ name: "worker ownership", initialCredits: 10 });
    const create = (id: string, preparation: GenerationTask["assetPreparation"] = null) => store.createTask({
      ...task(preparation), id, accountId: account.id, apiTokenId: null, apiRequestId: null, modelAdapterKey: null, stage: "submitting"
    });
    return { connection, store, create };
  }

  it("never claims a person video as an interrupted reference conversion", async () => {
    const f = await fixture();
    try {
      await f.create("person-video");
      await f.create("reference-video", { references: [] } as unknown as NonNullable<GenerationTask["assetPreparation"]>);
      expect((await f.store.listReferencePreparationTasks()).map((t) => t.id)).toEqual(["reference-video"]);
      expect(await f.store.claimReferencePreparationTask("person-video", "reference-worker")).toBeNull();
      const worker = new ReferenceAssetWorker(f.store, {} as ReferenceAssetService, vi.fn(), vi.fn());
      await worker.runOnce();
      expect(await f.store.getTask("person-video")).toMatchObject({ stage: "submitting", errorCode: null });
      expect(await f.store.getTask("reference-video")).toMatchObject({ stage: "submission_unknown" });
    } finally { await f.connection.close(); }
  });

  it("fences concurrent and expired person workers before any upstream submission", async () => {
    const f = await fixture();
    try {
      await f.create("person-video");
      const claims = await Promise.all([f.store.claimPersonVideoTask("person-video", "worker-a"), f.store.claimPersonVideoTask("person-video", "worker-b")]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      const previousOwner = claims.find(Boolean)!.workerLeaseOwner!;
      await f.store.updateTask("person-video", { workerLeaseUntil: new Date(Date.now() - 1000).toISOString() });
      expect(await f.store.claimPersonVideoTask("person-video", "replacement")).toMatchObject({ stage: "submitting", workerLeaseOwner: "replacement" });
      expect(await f.store.beginTaskSubmission("person-video", previousOwner)).toBe(false);
      await f.store.releasePersonVideoTask("person-video", previousOwner, true);
      expect(await f.store.getTask("person-video")).toMatchObject({ stage: "submitting", workerLeaseOwner: "replacement" });
      await f.store.releasePersonVideoTask("person-video", "replacement", true);
      expect(await f.store.getTask("person-video")).toMatchObject({ stage: "person_preparing", workerLeaseOwner: null });
      await f.store.claimPersonVideoTask("person-video", "final-worker");
      expect(await f.store.beginTaskSubmission("person-video", "final-worker")).toBe(true);
      expect(await f.store.beginTaskSubmission("person-video", "final-worker")).toBe(false);
      expect(await f.store.claimPersonVideoTask("person-video", "third-worker")).toBeNull();
    } finally { await f.connection.close(); }
  });
});

describe("Volcengine asset requests", () => {
  it("polls Processing then accepts Active when the upstream includes an empty Error object", async () => {
    const statuses = ["Processing", "Active"];
    const fetchImpl: typeof fetch = async () => Response.json({
      Result: { Id: "asset-empty-error", Status: statuses.shift(), Error: { Code: "", Message: "" } },
      ResponseMetadata: { Action: "GetAsset", RequestId: "empty-error-response" }
    });
    const client = new VolcengineAssetProvider(fetchImpl);
    const bearerProvider = { ...provider(), authMode: "bearer" as const, secretRef: "plain:test-token" };
    await expect(client.getAsset(bearerProvider, library(), "asset-empty-error")).resolves.toMatchObject({ status: "Processing", errorCode: null });
    await expect(client.getAsset(bearerProvider, library(), "asset-empty-error")).resolves.toMatchObject({ status: "Active", errorCode: null });
  });

  it("keeps Failed asset status terminal even when its Error object is empty", async () => {
    const client = new VolcengineAssetProvider(async () => Response.json({
      Result: { Status: "Failed", Error: { Code: "", Message: "" } }
    }));
    await expect(client.getAsset(provider(), library(), "failed-asset")).resolves.toMatchObject({ status: "Failed", errorCode: "asset_processing_failed" });
  });

  it("uses Authorization Bearer when a Volcengine asset channel uses bearer authentication", async () => {
    let capturedAuthorization = "";
    const fetchImpl: typeof fetch = async (_input, init) => {
      capturedAuthorization = new Headers(init?.headers).get("authorization") ?? "";
      return Response.json({ Id: "group-bearer" });
    };
    const client = new VolcengineAssetProvider(fetchImpl);
    const bearerProvider = { ...provider(), authMode: "bearer" as const, secretRef: "plain:bearer-token" };

    await expect(client.createAssetGroup(bearerProvider, library())).resolves.toBe("group-bearer");
    expect(capturedAuthorization).toBe("Bearer bearer-token");
  });

  it("puts Action and Version in the signed query and keeps the body business-only", async () => {
    let capturedUrl = "";
    let capturedBody = "";
    const fetchImpl: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = String(init?.body ?? "");
      return Response.json({ Id: "group-1" });
    };
    const client = new VolcengineAssetProvider(fetchImpl);
    const currentLibrary = library();
    const result = await client.createAssetGroup(provider(), currentLibrary);
    expect(result).toBe("group-1");
    const url = new URL(capturedUrl);
    expect(url.searchParams.get("Action")).toBe("CreateAssetGroup");
    expect(url.searchParams.get("Version")).toBe("2024-01-01");
    expect(url.searchParams.get("Project")).toBe("platform");
    expect(JSON.parse(capturedBody)).toEqual({ Name: "Reference assets", Description: "", GroupType: "AIGC", ProjectName: "default" });
    expect(JSON.parse(capturedBody).Action).toBeUndefined();
    expect(JSON.parse(capturedBody).Version).toBeUndefined();
  });

  it("reads nested asset status responses and aborts unreachable requests", async () => {
    let callCount = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      callCount += 1;
      if (callCount === 1) return Response.json({ Result: { Asset: { Status: "Active" } } });
      await new Promise<void>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      });
      return Response.json({ Result: { Asset: { Status: "Active" } } });
    };
    const client = new VolcengineAssetProvider(fetchImpl);
    const currentProvider = { ...provider(), config: { ...provider().config, fetchTimeoutMs: 1_000 } };

    await expect(client.getAsset(currentProvider, library(), "asset-1")).resolves.toMatchObject({ status: "Active" });
    const timeoutError = await client.getAsset(currentProvider, library(), "asset-1").catch((error: unknown) => error);
    expect(failureRecord({ stage: "asset_query", error: timeoutError })).toMatchObject({ source: "transport", httpStatus: null, response: null, responseUnavailable: true, action: "GetAsset" });
    expect(timeoutError).toMatchObject({
      code: "asset_provider_timeout",
      retryable: true
    });
  });
});
