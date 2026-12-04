import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { vodCapabilities, vodConfig, vodConfigSchema, vodScope, vodVersions, vodPriceSchema, obj, vodError, type Json } from "../domain/vod.js";
import { SCOPES } from "../domain/scopes.js";
import { id, nowIso } from "../lib/ids.js";
import type { VodActor, VodService } from "../services/vod-service.js";
import type { SessionService } from "../services/session-service.js";
import { VodRepository, type VodTable } from "../repositories/vod-repository.js";

const pagination = z.object({ library_key: z.string().optional(), group_id: z.string().optional(), limit: z.coerce.number().int().min(1).max(100).default(20), offset: z.coerce.number().int().min(0).default(0) });
const paramId = (request: FastifyRequest) => z.object({ id: z.string().min(1) }).parse(request.params).id;
const idem = (r: FastifyRequest) => z.string().min(1).max(200).optional().parse(r.headers["idempotency-key"]);
export async function consoleVodActor(service: VodService, sessions: SessionService, request: FastifyRequest): Promise<VodActor> {
  const c = await sessions.requireRole(request, ["account_admin", "super_admin"]);
  if (!c.user.accountId) return vodError("account_required", "A customer account is required.", 403);
  const actor = { accountId: c.user.accountId, token: null, userId: c.user.id, sourceIp: request.ip };
  await service.active(actor, false); return actor;
}
export async function registerVodRoutes(app: FastifyInstance, service: VodService, sessions: SessionService) {
  for (const prefix of ["/v1", "/console/api"]) {
    const actor = (r: FastifyRequest) => prefix === "/v1" ? service.actor(r) : consoleVodActor(service, sessions, r);
    app.post(`${prefix}/asset-groups`, async (request, reply) => {
      const a = await actor(request); const b = z.object({ asset_library_key: z.string().min(1), name: z.string().trim().min(1).max(256) }).strict().parse(request.body);
      return reply.code(202).send(await service.createGroup(a, b.asset_library_key, b.name, idem(request)));
    });
    app.get(`${prefix}/asset-groups`, async request => service.list(await actor(request), "groups", pagination.parse(request.query)));
    app.get(`${prefix}/asset-groups/:id`, async request => service.public(await service.resource(await actor(request), "groups", paramId(request))));
    app.patch(`${prefix}/asset-groups/:id`, async (request, reply) => { const a = await actor(request); const b = z.object({ name: z.string().trim().min(1).max(256) }).strict().parse(request.body); return reply.code(202).send(await service.change(a, "groups", paramId(request), b.name, idem(request))); });
    app.post(`${prefix}/asset-groups/:id/archive`, async request => service.archive(await actor(request), paramId(request)));
    app.get(`${prefix}/asset-groups/:id/assets`, async request => { const a = await actor(request); const groupId = paramId(request); await service.resource(a, "groups", groupId); return service.list(a, "assets", { ...pagination.parse(request.query), group_id: groupId }); });
    app.post(`${prefix}/asset-groups/:id/assets`, async (request, reply) => { const a = await actor(request); const b = z.object({ url: z.string().max(8192), asset_type: z.enum(["Image", "Video", "Audio"]), name: z.string().max(256).default("") }).strict().parse(request.body); return reply.code(202).send(await service.createAsset(a, paramId(request), b.url, b.asset_type, b.name, idem(request))); });
    app.get(`${prefix}/asset-operations`, async request => service.list(await actor(request), "operations", pagination.parse(request.query)));
    app.get(`${prefix}/asset-operations/:id`, async request => service.public(await service.resource(await actor(request), "operations", paramId(request))));
    app.get(`${prefix}/vod/capabilities`, async request => { return service.availableCapabilities(await actor(request)); });
  }
  app.post("/v1/videos/estimates", async request => service.estimateVideo(await service.actor(request, SCOPES.videoGenerate), z.record(z.unknown()).parse(request.body)));
  app.post("/console/api/videos/generations", async (request, reply) => reply.code(202).send(await service.createVideo(await consoleVodActor(service, sessions, request), z.record(z.unknown()).parse(request.body), idem(request), request.id)));
  app.post("/console/api/videos/estimates", async request => service.estimateVideo(await consoleVodActor(service, sessions, request), z.record(z.unknown()).parse(request.body)));
  app.get("/console/api/vod/tasks/:id", async request => service.task(await consoleVodActor(service, sessions, request), paramId(request)));
  app.post("/callbacks/vod/:id", async (request, reply) => reply.code(202).send(await service.receiveEvent(paramId(request), String(request.headers["x-vod-callback-token"] ?? ""), z.record(z.unknown()).parse(request.body))));

  app.get("/admin/api/vod/capabilities", async request => { await sessions.requireRole(request, ["super_admin", "ops_admin"]); return vodVersions.map(vodCapabilities); });
  app.get("/admin/api/vod/providers/:id", async request => {
    await sessions.requireRole(request, ["super_admin", "ops_admin"]); const provider = await service.store.getProvider(paramId(request));
    if (!provider) return vodError("provider_not_found", "The provider was not found.", 404);
    const { callbackToken: _token, ...config } = vodConfig(provider, false); return { provider_id: provider.id, scope: vodScope(provider), config };
  });
  app.patch("/admin/api/vod/providers/:id", async request => {
    const actor = await sessions.requireRole(request, ["super_admin"]); const provider = await service.store.getProvider(paramId(request));
    if (!provider) return vodError("provider_not_found", "The provider was not found.", 404);
    const current = vodConfig(provider, false); const input = vodConfigSchema.partial().strict().parse(request.body);
    const next = vodConfigSchema.parse({ ...current, ...input });
    if (next.site !== current.site || next.subAppId !== current.subAppId || next.upstreamAccountKey !== current.upstreamAccountKey) return vodError("vod_scope_immutable", "Create a new provider to change the upstream scope.", 409);
    const updated = await service.store.updateProvider(provider.id, { config: { ...provider.config, vod: next }, baseUrl: next.site === "domestic" ? "https://vod.tencentcloudapi.com/" : "https://vod.intl.tencentcloudapi.com/" });
    await service.repo.audit(null, actor.user.id, "vod.config", { providerId: provider.id, enabled: next.enabled, verifiedVersions: next.verifiedVersions });
    return { id: updated!.id, configured: true };
  });
  app.get("/admin/api/vod/metrics", async request => { await sessions.requireRole(request, ["super_admin", "ops_admin"]); return service.repo.metrics(); });
  app.get("/admin/api/vod/operations", async request => {
    await sessions.requireRole(request, ["super_admin", "ops_admin"]); const q = z.object({ status: z.string().optional(), limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(request.query);
    return (await service.repo.list("operations", { statuses: q.status ? [q.status] : undefined, limit: q.limit, offset: q.offset })).map(r => ({ ...service.public(r), account_id: r.accountId, action: r.data.action }));
  });
  app.post("/admin/api/vod/operations/:id/resolve", async request => {
    const actor = await sessions.requireRole(request, ["super_admin"]); const b = z.object({ upstream_task_id: z.string().min(1).nullable(), note: z.string().trim().min(8).max(2000) }).strict().parse(request.body);
    return service.resolveOperation(paramId(request), b.upstream_task_id, b.note, actor.user.id);
  });
  app.post("/admin/api/vod/tasks/:id/usage", async request => {
    const actor = await sessions.requireRole(request, ["super_admin"]); const quantity = z.number().finite().nonnegative().nullable();
    const b = z.object({ note: z.string().trim().min(8).max(2000), usage: z.object({ inputImages: quantity, inputSeconds: quantity, outputSeconds: quantity, completionTokens: z.number().int().nonnegative().nullable(), totalTokens: z.number().int().nonnegative().nullable(), inputSecondsBillable: z.boolean() }).strict() }).strict().parse(request.body);
    return service.correctUsage(paramId(request), b.usage, b.note, actor.user.id);
  });
  for (const [resource, table] of [["cost-profiles", "costs"], ["operation-prices", "prices"]] as const) {
    app.get(`/admin/api/vod/${resource}`, async request => { await sessions.requireRole(request, ["super_admin", "ops_admin"]); const q = z.object({ scope: z.string().optional() }).parse(request.query); return service.repo.list(table, { scope: q.scope, limit: 1000 }); });
    app.post(`/admin/api/vod/${resource}`, async request => {
      const actor = await sessions.requireRole(request, ["super_admin"]);
      const b = table === "costs" ? z.object({ provider_id: z.string(), currency: z.enum(["CNY", "USD"]), pricing: vodPriceSchema }).strict().parse(request.body) : z.object({ provider_id: z.string(), action: z.enum(["group.create", "group.rename", "asset.create", "asset.rename", "asset.delete", "liveness.verify"]), credits: z.string().regex(/^\d+(\.\d{1,9})?$/) }).strict().parse(request.body);
      const p = await service.store.getProvider(b.provider_id); if (!p) return vodError("provider_not_found", "The provider was not found.", 404);
      const scope = vodScope(p); const data: Json = { ...b }; delete data.provider_id;
      if (table === "costs" && data.currency !== (vodConfig(p, false).site === "domestic" ? "CNY" : "USD")) return vodError("vod_cost_currency_invalid", "The cost currency must match the site.");
      const kind = table === "costs" ? "procurement" : String(data.action);
      const row = await service.store.transaction(async tx => {
        const repo = new VodRepository(tx.connection());
        for (const old of await repo.list(table, { scope, statuses: ["active"], limit: 1000 })) if (old.kind === kind) await repo.patch(table, old.id, { status: "disabled" });
        return repo.put(table, { id: id(table === "costs" ? "cost" : "opprice"), scope, kind, status: "active", data });
      });
      await service.repo.audit(null, actor.user.id, `vod.${table}.create`, { id: row.id, scope }); return row;
    });
  }
}
