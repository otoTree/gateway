import { VodGatewayClient } from "../examples/vod/client.js";
import { afterEach, describe, expect, it } from "vitest";
import fastify from "fastify";
import type { AddressInfo } from "node:net";
import { eq, inArray } from "drizzle-orm";
import { buildServer } from "../src/server.js";
import { loadConfig } from "../src/config/env.js";
import { encodeTencentTc3Credentials } from "../src/lib/tencent-tc3.js";
import { SCOPES } from "../src/domain/scopes.js";
import { normalizeVodVideo, priceVod, vodPriceSchema, vodScope, vodCapabilities, validateSourceUrl, obj } from "../src/domain/vod.js";
import { parseVodTask } from "../src/adapters/tencent-vod.js";
import { providerEventInbox, assetOperations, generationTasks } from "../src/db/schema.js";
import type { VodActor } from "../src/services/vod-service.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const pricing = { version: 1, mode: "components", rates: { "720p:without_video": { image: "0.1", outputSecond: "1", inputSecond: "0" }, "720p:with_video": { image: "0.1", inputSecond: "1.58", outputSecond: "1.58" }, "1080p:with_video": { inputSecond: "1.58", outputSecond: "1.58" } }, freeImages: 0, inputFloor: "two_thirds_output" };
async function fixture() {
  let assetNo = 0; let videoNo = 0; let groupNo = 0;
  const calls: Array<{ action: string; body: Record<string, unknown>; auth: string }> = [];
  const state = { missingUsage: false, rejectVideo: false, missingTaskId: false, materialFail: false, videoFail: false, rejectModify: false, livenessPending: false };
  const upstream = fastify({ logger: false });
  upstream.post("/", async request => {
    const action = String(request.headers["x-tc-action"]); const body = request.body as Record<string, unknown>;
    calls.push({ action, body, auth: String(request.headers.authorization) });
    const response = (data: Record<string, unknown>) => ({ Response: { RequestId: "req-upstream", ...data } });
    if (action === "ModifyAigcMaterial" && state.rejectModify) return response({ Error: { Code: "InvalidParameter.AssetName", Message: "bad" } });
    if (action === "CreateAigcMaterialGroup") return response({ GroupId: `group-${++groupNo}` });
    if (action === "CreateAigcMaterial") return response({ TaskId: `material-${++assetNo}` });
    if (action === "CreateAigcLivenessValidate") return response({ H5Link: "https://verify.example.com/h5?token=sensitive", LivenessToken: "liveness-secret" });
    if (action === "DescribeAigcLivenessValidateResult") return response(state.livenessPending ? { Status: "PROCESSING" } : { Status: "DONE", GroupId: "person-group-1", Message: "ok" });
    if (action === "CreateAigcVideoTask") {
      if (state.rejectVideo) return response({ Error: { Code: "InvalidParameter.Prompt", Message: "bad" } });
      ++videoNo;
      return response(state.missingTaskId ? {} : { TaskId: `video-${videoNo}` });
    }
    if (action === "DescribeTaskDetail") {
      if (String(body.TaskId).startsWith("material-")) return response({ Status: "FINISH", CreateAigcMaterialTask: { ErrCode: state.materialFail ? 1 : 0, ErrCodeExt: state.materialFail ? "FaceMismatch" : "", Output: { AssetId: `asset-${body.TaskId}` } } });
      return response({ Status: "FINISH", AigcVideoTask: { ErrCode: state.videoFail ? 1 : 0, Output: { FileInfos: [{ FileUrl: "https://result.example.com/movie.mp4", UsageType: "", ExpireTime: "2026-11-10T00:00:00Z" }, { FileUrl: "https://result.example.com/last.png", UsageType: "last_frame_url" }], ...(state.missingUsage ? {} : { OutputSeconds: 5, InputSeconds: 2 }) } } });
    }
    return response({});
  });
  await upstream.listen({ host: "127.0.0.1", port: 0 }); cleanups.push(() => upstream.close());
  const built = await buildServer({ ...loadConfig(), tokenPepper: "vod-tests", sessionPepper: "vod-sessions", databaseUrl: "pglite://memory", redisUrl: "memory://", billingEngine: "postgres", autoMigrate: true, nodeEnv: "test" });
  cleanups.push(() => built.app.close()); await built.vod.stop();
  const { store, vod, app } = built;
  const provider = await store.createProvider({ name: "Vega", slug: "vega", authMode: "tencent_tc3", baseUrl: `http://127.0.0.1:${(upstream.server.address() as AddressInfo).port}/`, secretRef: `plain:${encodeTencentTc3Credentials("AKID_VOD", "SECRET_VOD")}`, commonHeaders: {}, commonQuery: {}, status: "available", config: { service: "vod", version: "2018-07-17", subAppId: 1500000001, upstreamAccountKey: "vod-account", vod: { enabled: true, materialsVerified: true, livenessVerified: true, realPersonEnabled: true, proEnabled: true, verifiedVersions: ["1.0-lite", "1.5-lite", "1.5-pro"], verifiedFeatures: ["draft", "last_frame"], callbackToken: "vod-test-callback-token-at-least-32-characters", actionQps: 100, usagePaths: { outputSeconds: "$.Response.AigcVideoTask.Output.OutputSeconds", inputSeconds: "$.Response.AigcVideoTask.Output.InputSeconds" } } } });
  const library = await store.createAssetLibrary({ name: "VOD", projectKey: "vod-main", providerId: provider.id, upstreamProjectName: "", enabled: true, description: "" });
  const adapter = await store.createModelAdapter({ providerId: provider.id, adapterKey: "vod-model", modelKey: "wand-vega-video", displayName: "Vega", capability: "video", enabled: true, endpoint: "/", method: "POST", assetLibraryId: library.id, parameterSchema: {}, requestMapping: { strategy: "tencent-vod-vega-video", modelVersion: "1.5-lite" }, responseMapping: {}, poll: {}, streaming: {}, rateLimit: {}, fallback: {} });
  await store.createPricingRule({ model: adapter.adapterKey, modelAdapterKey: adapter.adapterKey, capability: "video", pricingMode: "unit", billingUnit: "second", baseCredits: 0, unitCredits: 0, metadata: { vod: pricing }, status: "active" });
  const account = await store.createAccount({ name: "VOD Customer", type: "customer", status: "active", billingMode: "prepaid", initialCredits: 1000, metadata: {} });
  const token = await store.createApiToken(account.id, { name: "VOD token", scopes: Object.values(SCOPES), modelAccessMode: "all", allowedAdapterKeys: [], allowedCapabilities: ["video"], assetLibraryAccessMode: "selected", allowedAssetLibraryKeys: [library.projectKey], budget: { perRequestCredits: 200, dailyCredits: 500 }, rateLimit: { rpm: 1000, concurrency: 10 }, ipAllowlist: [] });
  const actor: VodActor = { accountId: account.id, token, userId: null, sourceIp: "127.0.0.1" };
  const headers = { authorization: `Bearer ${token.token}` };
  async function tick(count = 1) { for (let i = 0; i < count; i++) {
    await store.connection().update(providerEventInbox).set({ data: {} }).where(eq(providerEventInbox.kind, "rate"));
    await store.connection().update(assetOperations).set({ nextPollAt: null, leaseUntil: null });
    await store.connection().update(generationTasks).set({ nextPollAt: null, workerLeaseUntil: null });
    await vod.tick();
  } }
  // stop() deliberately drains and disables a worker; tests drive its public tick.
  vod.start(); await vod.stop(); (vod as unknown as { stopped: boolean }).stopped = false;
  return { ...built, provider, library, adapter, actor, account, token, headers, calls, state, tick, input: { model: adapter.adapterKey, input_format: "platform", prompt: "A quiet scene", output: { duration: 5, resolution: "720p" } } };
}

describe("VOD protocol and billing", () => {
  it("rejects private IPv4-mapped IPv6 and local IPv6 source addresses", () => {
    for (const url of ["http://[::ffff:127.0.0.1]/a", "http://[fc00::1]/a", "http://[fe80::1]/a", "http://2130706433/a"]) expect(() => validateSourceUrl(url)).toThrow();
    expect(validateSourceUrl("https://example.com/a?sig=preserved")).toBe("https://example.com/a?sig=preserved");
  });
  it("charges exact components and does not apply an upstream billing floor twice", () => {
    const p = vodPriceSchema.parse(pricing);
    expect(priceVod(p, "1080p", true, { inputImages: 0, inputSeconds: 2, outputSeconds: 10, completionTokens: null, totalTokens: null, inputSecondsBillable: false })?.credits).toBe(26.86);
    expect(priceVod(p, "1080p", true, { inputImages: 0, inputSeconds: 7, outputSeconds: 10, completionTokens: null, totalTokens: null, inputSecondsBillable: true })?.credits).toBe(26.86);
    expect(priceVod(p, "720p", false, { inputImages: 0, inputSeconds: 0, outputSeconds: null, completionTokens: null, totalTokens: null, inputSecondsBillable: true })).toBeNull();
  });
  it("treats FINISH with an internal error as failure and checks task types", () => {
    expect(parseVodTask({ Response: { Status: "FINISH", AigcVideoTask: { ErrCode: 17 } } }, "video").status).toBe("failed");
    expect(() => parseVodTask({ Response: { Status: "FINISH", CreateAigcMaterialTask: { ErrCode: 0 } } }, "video")).toThrow();
    expect(vodCapabilities("1.0-lite").resolutions).toContain("768p");
  });
  it("normalizes native requests and denies uncontrolled extensions/application changes", async () => {
    const f = await fixture();
    const v = normalizeVodVideo({ model: "vod-model", input_format: "vod", vod: { Prompt: "A quiet scene", OutputConfig: { Duration: 5, Resolution: "720P" } } }, f.adapter, f.provider);
    expect(v.prompt).toBe("A quiet scene"); expect(v.output.duration).toBe(5);
    expect(() => normalizeVodVideo({ model: "vod-model", input_format: "vod", vod: { Prompt: "x", SubAppId: 99 } }, f.adapter, f.provider)).toThrow();
    expect(() => normalizeVodVideo({ model: "vod-model", input_format: "vod", vod: { Prompt: "x", ExtInfo: JSON.stringify({ AdditionalParameters: JSON.stringify({ asset_group_id: "foreign" }) }) } }, f.adapter, f.provider)).toThrow();
  });
  it("creates video through the real gateway route, replays idempotently and settles once", async () => {
    const f = await fixture();
    const send = () => f.app.inject({ method: "POST", url: "/v1/videos/generations", headers: { ...f.headers, "idempotency-key": "video-one" }, payload: f.input });
    const response = await send(); expect(response.statusCode, response.body).toBe(202); const taskId = response.json().id;
    expect((await send()).json().id).toBe(taskId);
    await f.tick(3);
    const query = await f.app.inject({ method: "GET", url: `/v1/tasks/${taskId}`, headers: f.headers });
    expect(query.statusCode, query.body).toBe(200);
    expect(query.json()).toMatchObject({ status: "completed", billing: { status: "captured", captured_credits: 5, reconciliation: "settled" } });
    expect(query.json().outputs).toHaveLength(2);
    expect(f.calls.filter(c => c.action === "CreateAigcVideoTask")).toHaveLength(1);
    expect(f.calls.every(c => c.body.SubAppId === 1500000001 && c.auth.startsWith("TC3-HMAC-SHA256"))).toBe(true);
    expect((await f.store.getCreditAccount(f.account.id))?.balanceCredits).toBe(995);
    expect((await f.app.inject({ method: "POST", url: "/v1/videos/generations", headers: { ...f.headers, "idempotency-key": "video-one" }, payload: { ...f.input, prompt: "changed" } })).statusCode).toBe(409);
  });
  it("persists material TaskId separately and only exposes an active AssetId", async () => {
    const f = await fixture();
    const group = await f.vod.createGroup(f.actor, f.library.projectKey, "Props", "props"); await f.tick(2);
    const asset = await f.vod.createAsset(f.actor, String(group.id), "https://source.example.com/a.png?sig=one", "Image", "Prop", "material-one");
    const duplicate = await f.vod.createAsset(f.actor, String(group.id), "https://source.example.com/a.png?sig=one", "Image", "Prop", "material-one"); expect(duplicate.id).toBe(asset.id);
    await f.tick(3);
    const record = await f.vod.resource(f.actor, "assets", String(asset.id));
    expect(record.status).toBe("active"); expect(record.data.taskId).toBe("material-1"); expect(record.data.assetId).toBe("asset-material-1");
    const result = await f.app.inject({ method: "GET", url: `/v1/assets/${asset.id}`, headers: f.headers }); expect(result.statusCode, result.body).toBe(200); expect(result.json().upstream_asset_id).toBe("asset-material-1");
    expect(f.calls.filter(c => c.action === "CreateAigcMaterial")).toHaveLength(1);
  });
  it("auto-registers URL references before generating and charges independent material fees", async () => {
    const f = await fixture();
    await f.vod.repo.put("prices", { id: "material-price", scope: vodScope(f.provider), kind: "asset.create", status: "active", data: { credits: "2" } });
    const task = await f.vod.createVideo(f.actor, { ...f.input, references: [{ kind: "image", source: { type: "url", url: "https://source.example.com/photo.png" } }] }, "automatic");
    await f.tick(12);
    const result = await f.vod.task(f.actor, String(task.id)); expect(result.status).toBe("completed");
    const call = f.calls.find(c => c.action === "CreateAigcVideoTask"); expect(call?.body.FileInfos).toEqual([{ Type: "Url", Url: "asset://asset-material-1", Category: "Image", Usage: "Reference" }]);
    const ledger = await f.store.listLedger(f.account.id);
    expect(ledger.filter(e => e.assetOperationId && e.entryType === "capture")).toHaveLength(1);
    expect((await f.store.getCreditAccount(f.account.id))?.balanceCredits).toBe(992.9);
  });
  it("keeps missing usage reserved and supports audited reconciliation", async () => {
    const f = await fixture(); f.state.missingUsage = true;
    const task = await f.vod.createVideo(f.actor, f.input, "no-usage"); await f.tick(4);
    expect(await f.vod.task(f.actor, String(task.id))).toMatchObject({ status: "completed", billing: { status: "reserved", reconciliation: "pending_usage" } });
    await f.vod.correctUsage(String(task.id), { inputImages: 0, inputSeconds: 0, outputSeconds: 5, completionTokens: null, totalTokens: null, inputSecondsBillable: true }, "Supplier bill confirmed", "admin"); await f.tick(2);
    expect(await f.vod.task(f.actor, String(task.id))).toMatchObject({ billing: { status: "captured", captured_credits: 5 } });
  });
  it("does not resubmit ambiguous creations and holds their shared quota", async () => {
    const f = await fixture(); f.state.missingTaskId = true;
    const task = await f.vod.createVideo(f.actor, f.input, "unknown"); await f.tick(4);
    expect(await f.vod.task(f.actor, String(task.id))).toMatchObject({ stage: "submission_unknown", billing: { status: "reserved" } });
    await f.vod.createVideo(f.actor, f.input, "blocked-by-quota"); await f.tick(3);
    expect(f.calls.filter(c => c.action === "CreateAigcVideoTask")).toHaveLength(1);
  });
  it("verifies liveness server-side and binds the resulting real-person group", async () => {
    const f = await fixture(); const session = await f.vod.createSession(f.actor, f.library.projectKey, "person-a", "live-one"); await f.tick(3);
    const row = await f.vod.resource(f.actor, "sessions", session.id); expect(row.status).toBe("verified"); expect(row.data.token).toBeNull();
    const group = await f.vod.resource(f.actor, "groups", String(row.data.verifiedGroupId)); expect(group.data.isRealPerson).toBe(true);
    await f.vod.createAsset(f.actor, group.id, "https://source.example.com/person.png", "Image", "Face", "face"); await f.tick(3);
    expect(f.calls.find(c => c.action === "CreateAigcMaterial")?.body.IsRealPerson).toBe("True");
  });
  it("rejects foreign accounts, tokens without library access and private URLs", async () => {
    const f = await fixture(); const group = await f.vod.createGroup(f.actor, f.library.projectKey, "Mine", "mine"); await f.tick(2);
    await expect(f.vod.resource({ ...f.actor, accountId: "another" }, "groups", String(group.id))).rejects.toMatchObject({ statusCode: 404 });
    await expect(f.vod.library({ ...f.actor, token: { ...f.token, allowedAssetLibraryKeys: [] } }, f.library.projectKey)).rejects.toMatchObject({ statusCode: 403 });
    await expect(f.vod.createAsset(f.actor, String(group.id), "http://127.0.0.1/private", "Image", "Private")).rejects.toMatchObject({ code: "source_url_invalid" });
    await expect(f.vod.createVideo(f.actor, { ...f.input, references: [{ kind: "image", source: { type: "asset", id: "asset://foreign" } }] })).rejects.toMatchObject({ code: "asset_denied" });
  });
  it("locks accepted dependencies against deletion and rejects deleting materials", async () => {
    const f = await fixture(); const group = await f.vod.createGroup(f.actor, f.library.projectKey, "Props"); await f.tick(2);
    const material = await f.vod.createAsset(f.actor, group.id, "https://source.example.com/prop.png", "Image", "Prop"); await f.tick(3);
    const input = { ...f.input, references: [{ kind: "image", source: { type: "asset", id: material.id } }] };
    await f.vod.createVideo(f.actor, input, "depends");
    await expect(f.vod.change(f.actor, "assets", material.id, null)).rejects.toMatchObject({ code: "asset_in_use" });
    await f.tick(4);
    await f.vod.change(f.actor, "assets", material.id, null, "delete");
    await expect(f.vod.createVideo(f.actor, input)).rejects.toMatchObject({ code: "asset_processing_failed" });
  });
  it("preserves active material when rename fails and releases its operation fee", async () => {
    const f = await fixture(); const group = await f.vod.createGroup(f.actor, f.library.projectKey, "Props"); await f.tick(2);
    const material = await f.vod.createAsset(f.actor, group.id, "https://source.example.com/prop.png", "Image", "Original"); await f.tick(3);
    await f.vod.repo.put("prices", { id: "rename-price", scope: vodScope(f.provider), kind: "asset.rename", status: "active", data: { credits: "2" } });
    f.state.rejectModify = true;
    const renamed = await f.vod.change(f.actor, "assets", material.id, "Changed", "rename"); await f.tick(3);
    expect(await f.vod.resource(f.actor, "assets", material.id)).toMatchObject({ status: "active", data: { name: "Original" } });
    expect(await f.vod.repo.get("operations", String(renamed.operation_id))).toMatchObject({ status: "failed", data: { billingStatus: "released" } });
    expect((await f.store.getCreditAccount(f.account.id))?.reservedCredits).toBe(0);
  });
  it("checks the aggregate video and automatic import per-request budget before mutation", async () => {
    const f = await fixture();
    await f.vod.repo.put("prices", { id: "expensive-import", scope: vodScope(f.provider), kind: "asset.create", status: "active", data: { credits: "201" } });
    const input = { ...f.input, references: [{ kind: "image", source: { type: "url", url: "https://source.example.com/photo.png" } }] };
    await expect(f.vod.createVideo(f.actor, input)).rejects.toMatchObject({ code: "per_request_budget_exceeded" });
    expect(await f.vod.repo.videoTasks()).toHaveLength(0);
    expect(f.calls).toHaveLength(0);
  });
  it("drains accepted auto-import work with its tariff snapshot after intake is disabled", async () => {
    const f = await fixture();
    await f.vod.repo.put("prices", { id: "frozen-import", scope: vodScope(f.provider), kind: "asset.create", status: "active", data: { credits: "2" } });
    const input = { ...f.input, references: [{ kind: "image", source: { type: "url", url: "https://source.example.com/photo.png" } }] };
    const estimate = await f.vod.estimateVideo(f.actor, input); expect(estimate).toMatchObject({ estimated_credits: 7.1, material_estimated_credits: 2 });
    const task = await f.vod.createVideo(f.actor, input);
    await f.vod.repo.patch("prices", "frozen-import", { data: { credits: "20" } });
    await f.store.updateProvider(f.provider.id, { config: { ...f.provider.config, vod: { ...obj(f.provider.config.vod), enabled: false } } });
    await expect(f.vod.createVideo(f.actor, f.input)).rejects.toMatchObject({ code: "vod_capability_disabled" });
    await f.tick(12);
    expect(await f.vod.task(f.actor, String(task.id))).toMatchObject({ status: "completed", billing: { captured_credits: 5.1 } });
    expect((await f.store.getCreditAccount(f.account.id))?.balanceCredits).toBe(992.9);
  });
  it("inherits draft classification and omits original prompt and files when finalizing", async () => {
    const f = await fixture();
    await f.store.updateModelAdapter(f.adapter.adapterKey, { requestMapping: { ...f.adapter.requestMapping, modelVersion: "1.5-pro" } });
    const rule = await f.billing.findActivePricingRule(f.adapter.adapterKey, "video", f.adapter.adapterKey);
    await f.store.updatePricingRule(rule.id, { metadata: { vod: { ...pricing, rates: { ...pricing.rates, "480p:without_video": { outputSecond: "0.5" } } } } });
    const draft = await f.vod.createVideo(f.actor, { ...f.input, output: { duration: 5, resolution: "480p" }, options: { mode: "draft" } }); await f.tick(3);
    const final = await f.vod.createVideo(f.actor, { model: f.adapter.adapterKey, output: { resolution: "720p" }, options: { mode: "finalize", draft_task_id: draft.id } }); await f.tick(3);
    expect(await f.vod.task(f.actor, String(final.id))).toMatchObject({ status: "completed" });
    const calls = f.calls.filter(c => c.action === "CreateAigcVideoTask"); expect(calls).toHaveLength(2);
    const payload = calls[1]!.body; expect(payload).not.toHaveProperty("Prompt"); expect(payload).not.toHaveProperty("FileInfos");
    expect(JSON.parse(JSON.parse(String(payload.ExtInfo)).WandVegaParameters)).toEqual({ draft_task_id: "video-1" });
    await expect(f.vod.createVideo(f.actor, { model: f.adapter.adapterKey, prompt: "override", options: { mode: "finalize", draft_task_id: draft.id } })).rejects.toMatchObject({ code: "vod_draft_invalid" });
  });
  it("requeries missing usage and excludes unknown submissions from scheduled polling", async () => {
    const f = await fixture(); f.state.missingUsage = true;
    const task = await f.vod.createVideo(f.actor, f.input); await f.tick(3);
    expect(await f.vod.task(f.actor, String(task.id))).toMatchObject({ billing: { reconciliation: "pending_usage" } });
    f.state.missingUsage = false; await f.tick(2);
    expect(await f.vod.task(f.actor, String(task.id))).toMatchObject({ billing: { status: "captured" } });
    f.state.missingTaskId = true; const unknown = await f.vod.createVideo(f.actor, f.input); await f.tick(2);
    expect((await f.vod.repo.videoTasks(true)).some(t => t.id === unknown.id)).toBe(false);
  });

  it("serves the complete public API lifecycle through the Node TypeScript client", async () => {
    const f = await fixture(); await f.app.listen({host:"127.0.0.1",port:0});
    const port = (f.app.server.address() as AddressInfo).port; const client = new VodGatewayClient(`http://127.0.0.1:${port}`,f.token.token);
    const group = await client.createGroup(f.library.projectKey,"API props","api-group");
    expect((await client.createGroup(f.library.projectKey,"API props","api-group")).id).toBe(group.id); await f.tick(2);
    const material = await client.importAsset(group.id,"https://source.example.com/api.png?sig=private","Image","API prop","api-import"); await f.tick(3);
    expect((await client.asset(material.id)).status).toBe("active");
    const request = { ...f.input, input_format: "platform" as const, references: [{kind:"image" as const,source:{type:"asset" as const,id:material.id}}] };
    expect((await client.estimate(request)).estimated_credits).toBe(5.1);
    const task = await client.generate(request,"api-video"); await f.tick(3);
    expect(await client.wait(task.id,AbortSignal.timeout(1000))).toMatchObject({ status:"completed",billing:{status:"captured",captured_credits:5.1} });
    const operation = await client.operation(material.operation_id!); expect(operation.status).toBe("completed");
    expect(JSON.stringify(operation)).not.toContain("sig=private");
    const native = await f.app.inject({method:"POST",url:"/v1/videos/generations",headers:{...f.headers,"idempotency-key":"native-api"},payload:{model:f.adapter.adapterKey,input_format:"vod",vod:{Prompt:"Native API reference",FileInfos:[{Type:"Url",Url:"asset://asset-material-1",Category:"Image"}],OutputConfig:{Duration:5,Resolution:"720P"}}}});
    expect(native.statusCode,native.body).toBe(202); await f.tick(3);
    expect((await client.task(native.json().id)).status).toBe("completed");
  });
  it("accepts an API liveness library key, replays creation and queries verification server-side", async () => {
    const f = await fixture(); f.state.livenessPending = true;
    const send = () => f.app.inject({method:"POST",url:"/v1/visual-validation/sessions",headers:{...f.headers,"idempotency-key":"api-liveness"},payload:{asset_library_key:f.library.projectKey,end_user_id:"api-person"}});
    const created = await send(); expect(created.statusCode,created.body).toBe(200); expect((await send()).json().id).toBe(created.json().id);
    await f.tick(2);
    const get = () => f.app.inject({method:"GET",url:`/v1/visual-validation/sessions/${created.json().id}`,headers:f.headers});
    expect((await get()).json()).toMatchObject({status:"awaiting_user",h5_link:"https://verify.example.com/h5?token=sensitive"});
    f.state.livenessPending = false;
    expect((await f.app.inject({method:"POST",url:`/v1/visual-validation/sessions/${created.json().id}/confirm`,headers:f.headers,payload:{}})).statusCode).toBe(200);
    await f.tick(2); expect((await get()).json()).toMatchObject({status:"verified"});
    expect(f.calls.filter(c=>c.action==="CreateAigcLivenessValidate")).toHaveLength(1);
  });

  it("persists authenticated duplicate callbacks once and treats their body only as a wakeup", async () => {
    const f = await fixture(); const task = await f.vod.createVideo(f.actor,f.input); await f.tick(1);
    await f.store.updateTask(String(task.id),{nextPollAt:new Date(Date.now()+3600000).toISOString()});
    const callback = (token:string) => f.app.inject({method:"POST",url:`/callbacks/vod/${f.provider.id}`,headers:{"x-vod-callback-token":token},payload:{TaskId:"video-1",Status:"FAILED",Message:"untrusted event body"}});
    expect((await callback("incorrect")).statusCode).toBe(404);
    expect((await callback("vod-test-callback-token-at-least-32-characters")).statusCode).toBe(202);
    expect((await callback("vod-test-callback-token-at-least-32-characters")).statusCode).toBe(202);
    await f.vod.tick();
    expect(await f.vod.task(f.actor,String(task.id))).toMatchObject({status:"completed",billing:{captured_credits:5}});
    expect((await f.vod.repo.list("events",{scope:vodScope(f.provider),limit:100})).filter(e=>e.kind==="provider_event")).toHaveLength(1);
    expect((await f.store.listLedger(f.account.id)).filter(e=>e.entryType==="capture")).toHaveLength(1);
  });

});
