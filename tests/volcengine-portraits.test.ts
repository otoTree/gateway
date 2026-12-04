import { describe, expect, it, vi } from "vitest";
import fastify from "fastify";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { buildServer } from "../src/server.js";
import { loadConfig } from "../src/config/env.js";
import { encodeVolcengineAccessKeyCredentials, signVolcengineRequest } from "../src/lib/volcengine-signature.js";
import { SCOPES } from "../src/domain/scopes.js";

async function fixture() {
  let active = false;
  let verified = true;
  let businessError = false;
  let assetCounter = 0;
  let groupCounter = 0;
  const videoCalls: Array<Record<string, unknown>> = [];
  const callbacks: URL[] = [];
  const signedBodies: Array<{ hash: string; actual: string; authorization: string }> = [];
  const upstream = fastify();
  upstream.post("/contents/generations/tasks", async (req) => {
    videoCalls.push(req.body as Record<string, unknown>);
    return { id: "person-video-1", status: "queued" };
  });
  upstream.get("/contents/generations/tasks/:id", async () => ({ id: "person-video-1", status: "succeeded", duration: 4,
    usage: { completion_tokens: 1234 }, content: { video_url: "https://cdn.example/person-video.mp4" } }));
  upstream.post("/", async (req) => {
    const b = req.body as Record<string, unknown>;
    signedBodies.push({ hash: String(req.headers["x-content-sha256"]), actual: createHash("sha256").update(JSON.stringify(b)).digest("hex"), authorization: String(req.headers.authorization) });
    if (businessError) return { ResponseMetadata: { Error: { Code: "AccessDenied", Message: "denied" } } };
    const action = (req.query as { Action: string }).Action;
    if (action === "CreateVisualValidateSession") { callbacks.push(new URL(String(b.CallbackURL))); return { Result: { BytedToken: `token-${callbacks.length}`, H5Link: "https://official.example/validate" } }; }
    if (action === "GetVisualValidateResult") return { Result: verified ? { GroupId: `group-${b.BytedToken}` } : { Status: "Failed" } };
    if (action === "CreateAsset") return { Result: { Id: `asset-${++assetCounter}` } };
    if (action === "GetAsset") return { Result: { Asset: { Id: b.Id, Status: active ? "Active" : "Processing" } } };
    if (action === "CreateAssetGroup") return { Result: { Id: `aigc-${++groupCounter}` } };
    return { Result: {} };
  });
  await upstream.listen({ host: "127.0.0.1", port: 0 });
  const port = (upstream.server.address() as AddressInfo).port;
  const built = await buildServer({ ...loadConfig(), nodeEnv: "test", databaseUrl: "pglite://memory", redisUrl: "memory://", autoMigrate: true, publicBaseUrl: "https://gateway.example" });
  const { store, app } = built;
  const provider = await store.createProvider({ name: "control", slug: "control", baseUrl: `http://127.0.0.1:${port}/`, authMode: "volcengine_ak", secretRef: `plain:${encodeVolcengineAccessKeyCredentials("AKID_TEST", "test-secret")}`, commonHeaders: {}, commonQuery: {}, config: { upstreamAccountKey: "official-account", projectName: "private" }, status: "available" });
  const library = await store.createAssetLibrary({ name: "People", projectKey: "people", providerId: provider.id, upstreamProjectName: "private", enabled: true, description: "" });
  const account = await store.createAccount({ name: "Customer", initialCredits: 100 });
  const other = await store.createAccount({ name: "Other", initialCredits: 100 });
  const token = await store.createApiToken(account.id, { name: "People", scopes: Object.values(SCOPES), allowedAdapterKeys: [], allowedCapabilities: ["video"], assetLibraryAccessMode: "selected", allowedAssetLibraryKeys: [library.projectKey], rateLimit: { rpm: 200, concurrency: 10 }, budget: {}, ipAllowlist: [] });
  const headers = { authorization: `Bearer ${token.token}` };
  const create = () => app.inject({ method: "POST", url: "/v1/visual-validation/sessions", headers, payload: { project_name: "people", end_user_id: "person-1" } });
  const confirm = (id: string) => app.inject({ method: "POST", url: `/v1/visual-validation/sessions/${id}/confirm`, headers });
  return { ...built, account, other, provider, library, token, headers, callbacks, signedBodies, videoCalls, create, confirm, assetCount: () => assetCounter, activate: () => { active = true; }, failValidation: () => { verified = false; }, error: () => { businessError = true; }, close: async () => { await app.close(); await upstream.close(); } };
}

describe("managed Volcengine real-person assets", () => {
  it.each(["Image", "Video"])("submits private AIGC %s references once and freezes the correct token tier", async (assetType) => {
    const f = await fixture();
    try {
      await f.store.putPortrait("aigc-test", f.account.id, "group", { libraryId: f.library.id, projectKey: f.library.projectKey,
        providerId: f.provider.id, upstreamAccountKey: "official-account", projectName: "private", upstreamId: "aigc-upstream", groupType: "AIGC" });
      const image = await f.personAssets.createAsset(f.account.id, "aigc-test", "https://cdn.example/person", assetType);
      f.activate();
      const inference = await f.store.createProvider({ ...f.provider, id: undefined, slug: "video-inference", authMode: "bearer", secretRef: "plain:test" });
      const model = await f.store.createModel({ modelKey: "person-video", displayName: "Person video", capability: "video", enabled: true });
      await f.store.createModelAdapter({ gatewayModelId: model.id, providerId: inference.id, assetLibraryId: f.library.id,
        adapterKey: "person-video-official", modelKey: "doubao-seedance-2-5-260628", displayName: "Person video", capability: "video", enabled: true,
        endpoint: "/contents/generations/tasks", method: "POST", parameterSchema: { seedanceVersion: "2.5", reserveCreditsPerSecond: 1 }, requestMapping: { strategy: "volcengine-seedance" },
        responseMapping: { taskIdPath: "$.id", statusPath: "$.status", outputPath: "$.content" },
        poll: { endpoint: "/contents/generations/tasks/{taskId}", method: "GET", statusPath: "$.status", outputPath: "$.content" }, streaming: {}, rateLimit: {}, fallback: {} });
      await f.store.createPricingRule({ model: model.modelKey, capability: "video", pricingMode: "token", outputCreditsPerMillionTokens: 99,
        metadata: { videoTokenPricing: { "480p": { withoutVideoInput: 70, withVideoInput: 42 } } } });
      await f.store.updateApiToken(f.token.id, { allowedAdapterKeys: [model.modelKey] });
      const created = await f.app.inject({ method: "POST", url: "/v1/videos/generations", headers: f.headers,
        payload: { model: model.modelKey, duration: 4, resolution: "480p", content: [assetType === "Image"
          ? { type: "image_url", image_url: { url: `asset://${image.upstreamId}` }, role: "reference_image" }
          : { type: "video_url", video_url: { url: `asset://${image.upstreamId}` }, role: "reference_video" }] } });
      expect(created.statusCode).toBe(202);
      // Yield to the competing reference worker after every person-asset lookup,
      // including the window immediately before beginTaskSubmission.
      const prepare = f.personAssets.prepare.bind(f.personAssets);
      const originalPrepare = vi.spyOn(f.personAssets, "prepare").mockImplementation(async (...args) => {
        const result = await prepare(...args);
        await f.referenceAssetWorker.runOnce();
        return result;
      });
      await Promise.all([f.gateway.processPersonVideos(), f.gateway.processPersonVideos()]);
      originalPrepare.mockRestore();
      const [task] = await f.store.listTasks(f.account.id);
      expect(task).toMatchObject({ providerTaskId: "person-video-1", stage: "provider_processing", billingStatus: "reserved",
        pricingRuleSnapshot: { outputCreditsPerMillionTokens: assetType === "Image" ? 70 : 42 } });
      expect(f.videoCalls).toHaveLength(1);
      await f.gateway.reconcileUnsettledMediaTasks();
      expect(await f.store.getTask(task.id)).toMatchObject({ status: "completed", billingStatus: "captured", capturedCredits: assetType === "Image" ? 0.08638 : 0.051828 });
      expect(f.videoCalls).toHaveLength(1);
    } finally { await f.close(); }
  });

  it("matches the official volcengine Python SDK 1.0.229 signing vector", () => {
    const signed = signVolcengineRequest({ url: new URL("https://ark.cn-beijing.volcengineapi.com/?Action=CreateVisualValidateSession&Version=2024-01-01"), method: "POST", headers: { "content-type": "application/json" }, body: '{"CallbackURL":"https://gateway.example/visual-validation/callback?state=test","ProjectName":"private"}', credentials: { accessKeyId: "AKID_TEST", accessKeySecret: "test-secret" }, service: "ark", region: "cn-beijing", timestamp: "20261016T120000Z" });
    expect(signed["x-content-sha256"]).toBe("60efd37953ac23abda52d39c926b6b541346264a005807d76676e6aad5da183e");
    expect(signed.authorization).toBe("HMAC-SHA256 Credential=AKID_TEST/20261016/cn-beijing/ark/request, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature=95c72d3f3b804c431ae55e120c669fea150d743576bdda404a86e18bf320ebfb");
  });
  it("protects shared automatic-reference groups from tenant mutation", async () => {
    const f = await fixture();
    try {
      await f.store.putPortrait("shared", f.account.id, "group", { libraryId: f.library.id, providerId: f.provider.id, upstreamId: f.library.upstreamGroupId, shared: true });
      await expect(f.personAssets.change(f.account.id, "shared", "group", true)).rejects.toMatchObject({ code: "shared_asset_group" });
      await expect(f.personAssets.change(f.account.id, "shared", "group", false, "rename")).rejects.toMatchObject({ code: "shared_asset_group" });
      expect(f.signedBodies).toHaveLength(0);
    } finally { await f.close(); }
  });
  it("signs the final body, binds only a server-confirmed identity, and makes repeated callbacks idempotent", async () => {
    const f = await fixture();
    try {
      const response = await f.create();
      expect(response.statusCode).toBe(200);
      const session = response.json();
      expect(session.h5_link).toBe("https://official.example/validate");
      expect(JSON.stringify(session)).not.toContain("token-1");
      const cb = f.callbacks[0]!;
      const callbackPath = `${cb.pathname}${cb.search}&bytedToken=token-1&resultCode=10000`;
      expect((await f.app.inject({ method: "GET", url: callbackPath.replace("state=", "state=forged") })).statusCode).toBe(400);
      expect((await f.app.inject({ method: "GET", url: callbackPath })).statusCode).toBe(200);
      expect((await f.app.inject({ method: "GET", url: callbackPath })).statusCode).toBe(200);
      const groups = await f.personAssets.list(f.account.id, "group");
      expect(groups.data).toHaveLength(1);
      expect(groups.data[0]).toMatchObject({ groupType: "LivenessFace" });
      expect((await f.confirm(session.id)).json().status).toBe("verified");
      expect(f.signedBodies.every((b) => b.hash === b.actual && b.authorization.startsWith("HMAC-SHA256 Credential=AKID_TEST/"))).toBe(true);
      await expect(f.personAssets.getSession(f.other.id, session.id)).rejects.toMatchObject({ statusCode: 404 });
    } finally { await f.close(); }
  });
  it("keeps failed/expired sessions unverified and recognizes HTTP 200 business errors", async () => {
    const f = await fixture();
    try {
      const session = (await f.create()).json();
      f.failValidation();
      expect((await f.confirm(session.id)).json().status).toBe("failed");
      expect((await f.personAssets.list(f.account.id, "group")).data).toHaveLength(0);
      const second = (await f.create()).json();
      const row = (await f.store.getPortrait(second.id, f.account.id))!;
      await f.store.putPortrait(row.id, row.accountId, row.kind, { ...row.data, expiresAt: new Date(0).toISOString() });
      expect((await f.confirm(second.id)).json().status).toBe("expired");
      f.error();
      const rejected = await f.create();
      expect(rejected.statusCode).toBe(502);
      expect(rejected.json().error.code).toBe("AccessDenied");
    } finally { await f.close(); }
  });
  it("deduplicates within each person, keeps the same URL separate between people, and gates inference on Active", async () => {
    const f = await fixture();
    try {
      const first = (await f.confirm((await f.create()).json().id)).json();
      const second = (await f.confirm((await f.create()).json().id)).json();
      const url = "https://cdn.example/person.png";
      const a = await f.personAssets.createAsset(f.account.id, first.personGroupId, url, "Image");
      const duplicate = await f.personAssets.createAsset(f.account.id, first.personGroupId, url, "Image");
      const b = await f.personAssets.createAsset(f.account.id, second.personGroupId, url, "Image");
      expect(a.id).toBe(duplicate.id); expect(a.id).not.toBe(b.id); expect(f.assetCount()).toBe(2);
      await expect(f.personAssets.getAsset(f.other.id, a.id)).rejects.toMatchObject({ statusCode: 404 });
      const infer = await f.store.createProvider({ ...f.provider, id: undefined, slug: "inference", authMode: "bearer", secretRef: "plain:test" });
      const adapter = await f.store.createModelAdapter({ providerId: infer.id, assetLibraryId: f.library.id, adapterKey: "seedance", modelKey: "seedance-2-0", displayName: "Seedance", capability: "video", enabled: true, endpoint: "/create", method: "POST", parameterSchema: {}, requestMapping: { strategy: "volcengine-seedance" }, responseMapping: {}, poll: {}, streaming: {}, rateLimit: {}, fallback: {} });
      const body = { model: "seedance", person_group_id: first.personGroupId, content: [{ type: "image_url", image_url: { url }, role: "reference_image" }] };
      await expect(f.personAssets.prepare(f.account.id, adapter, infer, body)).rejects.toMatchObject({ code: "asset_processing" });
      f.activate();
      const prepared = await f.personAssets.prepare(f.account.id, adapter, infer, body);
      expect(prepared).not.toHaveProperty("person_group_id");
      expect((prepared.content as Array<{ image_url: { url: string } }>)[0]!.image_url.url).toMatch(/^asset:\/\//);
      await expect(f.personAssets.prepare(f.account.id, adapter, { ...infer, config: { ...infer.config, upstreamAccountKey: "other" } }, body)).rejects.toMatchObject({ code: "asset_route_incompatible" });
      await f.store.updateApiToken(f.token.id, { allowedAssetLibraryKeys: [] });
      expect((await f.app.inject({ method: "GET", url: `/v1/assets/${a.id}`, headers: f.headers })).statusCode).toBe(403);
    } finally { await f.close(); }
  });
});
