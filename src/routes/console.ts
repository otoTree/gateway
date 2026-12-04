import { effectiveVodPrice, vodValidationRequestSchema } from "../domain/vod.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { SCOPES } from "../domain/scopes.js";
import { PublicApiError } from "../domain/errors.js";
import type { ApiRequestLog, GenerationTask, PricingRule } from "../domain/types.js";
import type { DatabaseStore } from "../repositories/database-store.js";
import { publicUser, type SessionService } from "../services/session-service.js";
import { resolveTokenModelAccess, saleableGatewayModels } from "../services/token-model-access.js";
import { enabledAssetLibraries, resolveTokenAssetLibraryAccess } from "../services/asset-library-access.js";
import { readVideoTokenPricing } from "../lib/video-token-pricing.js";

const tokenInputSchema = z.object({
  name: z.string().min(1),
  modelAccessMode: z.enum(["all", "selected"]).default("selected"),
  allowedAdapterKeys: z.array(z.string()).default([]),
  allowedCapabilities: z.array(z.enum(["text", "image", "video"])).default(["text"]),
  assetLibraryAccessMode: z.enum(["all", "selected"]).default("all"),
  allowedAssetLibraryKeys: z.array(z.string()).default([]),
  rateLimit: z.object({ rpm: z.number().positive().optional(), concurrency: z.number().positive().optional() }).default({ rpm: 60, concurrency: 4 }),
  budget: z.object({ perRequestCredits: z.number().min(0).optional(), dailyCredits: z.number().min(0).optional(), monthlyCredits: z.number().min(0).optional() }).default({}),
  ipAllowlist: z.array(z.string()).default([]),
  expiresAt: z.string().datetime().nullable().optional()
});

const consoleLedgerQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).optional(),
  entryType: z.enum(["reserve", "capture", "release", "adjustment"]).optional(),
  status: z.literal("applied").optional(),
  search: z.string().trim().max(200).optional(),
  query: z.string().trim().max(200).optional()
});
const usageAnalyticsQuerySchema = z.object({
  range: z.enum(["7", "30", "all"]).default("7")
});
const consoleRequestQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).optional(),
  type: z.enum(["model", "asset", "all"]).default("all"),
  status: z.enum(["received", "processing", "completed", "failed", "rejected", "error", "all"]).default("all"),
  model: z.string().trim().min(1).optional(),
  search: z.string().trim().max(200).optional(),
  query: z.string().trim().max(200).optional()
});
const consoleTaskQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).optional(),
  status: z.enum(["queued", "processing", "completed", "failed", "expired", "all"]).default("all"),
  model: z.string().trim().min(1).optional(),
  search: z.string().trim().max(200).optional(),
  query: z.string().trim().max(200).optional()
});

export async function registerConsoleRoutes(app: FastifyInstance, store: DatabaseStore, sessions: SessionService, people: import("../services/person-asset-service.js").PersonAssetService) {
  app.addHook("preHandler", async (request) => {
    if (!request.url.startsWith("/console/api/")) return;
    const context = await sessions.requireSession(request);
    if (context.user.accountId && ["/visual-validation/", "/person-groups", "/assets/"].some((path) => request.url.includes(path)) && ["POST", "PATCH", "DELETE"].includes(request.method)) await assertActiveConsoleAccount(store, context.user.accountId);
    if (context.user.role !== "account_admin" && context.user.role !== "super_admin") {
      throw new PublicApiError(403, "console_forbidden", "User cannot access account console.");
    }
  });

  app.post("/console/api/visual-validation/sessions", async (request) => { const c=await sessions.requireSession(request); if(!c.user.accountId) throw new PublicApiError(403,"account_required","Account required."); const b=vodValidationRequestSchema.parse(request.body); return people.createSession(c.user.accountId,(b.asset_library_key ?? b.project_name)!,b.end_user_id,{accountId:c.user.accountId,token:null,userId:c.user.id,sourceIp:request.ip}, z.string().min(1).max(200).optional().parse(request.headers["idempotency-key"])); });
  app.get("/console/api/visual-validation/sessions/:id", async (request) => { const c=await sessions.requireSession(request); if(!c.user.accountId) throw new PublicApiError(403,"account_required","Account required."); return people.getSession(c.user.accountId,(request.params as {id:string}).id); });
  app.post("/console/api/visual-validation/sessions/:id/confirm", async (request) => { const c=await sessions.requireSession(request); if(!c.user.accountId) throw new PublicApiError(403,"account_required","Account required."); return people.confirm(c.user.accountId,(request.params as {id:string}).id); });
  app.get("/console/api/person-groups", async (request) => { const c=await sessions.requireSession(request); if(!c.user.accountId) throw new PublicApiError(403,"account_required","Account required."); return people.list(c.user.accountId,"group"); });
  app.get("/console/api/person-groups/:id/assets", async (request) => { const c=await sessions.requireSession(request); if(!c.user.accountId) throw new PublicApiError(403,"account_required","Account required."); return people.list(c.user.accountId,"asset",(request.params as {id:string}).id); });
  app.post("/console/api/person-groups/:id/assets", async (request) => { const c=await sessions.requireSession(request); if(!c.user.accountId) throw new PublicApiError(403,"account_required","Account required."); const b=z.object({url:z.string().url(),asset_type:z.enum(["Image","Video","Audio"]),name:z.string().max(256).optional()}).parse(request.body); return people.createAsset(c.user.accountId,(request.params as {id:string}).id,b.url,b.asset_type,b.name,{accountId:c.user.accountId,token:null,userId:c.user.id,sourceIp:request.ip}, z.string().min(1).max(200).optional().parse(request.headers["idempotency-key"])); });
  app.get("/console/api/assets/:id", async (request) => { const c=await sessions.requireSession(request); if(!c.user.accountId) throw new PublicApiError(403,"account_required","Account required."); return people.getAsset(c.user.accountId,(request.params as {id:string}).id); });
  for (const [resource, kind] of [["assets", "asset"], ["person-groups", "group"]] as const) {
    app.patch(`/console/api/${resource}/:id`, async (request) => {
      const c = await sessions.requireSession(request);
      if (!c.user.accountId) throw new PublicApiError(403, "account_required", "Account required.");
      await assertActiveConsoleAccount(store, c.user.accountId);
      const b = z.object({ name: z.string().min(1).max(256) }).parse(request.body);
      return people.change(c.user.accountId, (request.params as { id: string }).id, kind, false, b.name, {accountId:c.user.accountId,token:null,userId:c.user.id,sourceIp:request.ip}, z.string().min(1).max(200).optional().parse(request.headers["idempotency-key"]));
    });
    app.delete(`/console/api/${resource}/:id`, async (request) => {
      const c = await sessions.requireSession(request);
      if (!c.user.accountId) throw new PublicApiError(403, "account_required", "Account required.");
      await assertActiveConsoleAccount(store, c.user.accountId);
      return people.change(c.user.accountId, (request.params as { id: string }).id, kind, true, undefined, {accountId:c.user.accountId,token:null,userId:c.user.id,sourceIp:request.ip}, z.string().min(1).max(200).optional().parse(request.headers["idempotency-key"]));
    });
  }
  app.get("/console/api/overview", async (request) => {
    const context = await sessions.requireSession(request);
    const accountId = context.user.accountId;
    if (!accountId) throw new PublicApiError(403, "account_required", "User is not bound to an account.");
    const [account, credit, tokens, tasks, requests] = await Promise.all([
      store.getAccount(accountId),
      store.getCreditAccount(accountId),
      store.listApiTokens(accountId),
      store.listTasks(accountId, 50),
      store.listRequestLogs(accountId, 50)
    ]);
    const billingGroup = account?.billingGroupId ? await store.getCustomerGroup(account.billingGroupId) : null;
    return {
      user: publicUser(context.user),
      account,
      billingGroup,
      credit,
      tokens: tokens.map(sanitizeToken),
      tasks: tasks.map(consoleTask),
      requests: requests.map(consoleRequest)
    };
  });

  app.get("/console/api/models", async (request) => {
    const context = await sessions.requireSession(request);
    if (!context.user.accountId) throw new PublicApiError(403, "account_required", "User is not bound to an account.");
    const account = await store.getAccount(context.user.accountId);
    const billingGroup = account?.billingGroupId ? await store.getCustomerGroup(account.billingGroupId) : null;
    const billingMultiplier = billingGroup?.billingMultiplier ?? 1;
    return (await saleableGatewayModels(store)).map((model) => ({
      ...model,
      billingMultiplier,
      pricingOptions: model.pricingOptions.map((r) => effectivePricing(r, billingMultiplier)),
      pricing: effectivePricing(model.pricing, billingMultiplier)
    }));
  });

  app.get("/console/api/asset-libraries", async (request) => {
    const context = await sessions.requireSession(request);
    if (!context.user.accountId) throw new PublicApiError(403, "account_required", "User is not bound to an account.");
    return (await enabledAssetLibraries(store)).map((library) => ({
      id: library.id,
      name: library.name,
      projectKey: library.projectKey,
      description: library.description,
      providerType: library.providerType,
      readiness: library.readiness,
      enabled: library.enabled
    }));
  });

  app.get("/console/api/usage-summary", async (request) => {
    const context = await sessions.requireSession(request);
    if (!context.user.accountId) throw new PublicApiError(403, "account_required", "User is not bound to an account.");
    const currentMonth = new Date().toISOString().slice(0, 7);
    const buckets = (await store.listUsageBuckets(context.user.accountId)).filter((bucket) => bucket.bucketType === "month" && bucket.bucketKey === currentMonth);
    return {
      requests: buckets.reduce((sum, bucket) => sum + bucket.requestCount, 0),
      reservedCredits: buckets.reduce((sum, bucket) => sum + bucket.reservedCredits, 0),
      capturedCredits: buckets.reduce((sum, bucket) => sum + bucket.capturedCredits, 0)
    };
  });

  app.get("/console/api/usage-analytics", async (request) => {
    const context = await sessions.requireSession(request);
    const accountId = requireConsoleAccountId(context.user.accountId);
    const { range } = usageAnalyticsQuerySchema.parse(request.query);
    return store.requestUsageAnalytics({ accountId, rangeDays: range === "all" ? undefined : Number(range) });
  });

  app.get("/console/api/api-tokens", async (request) => {
    const context = await sessions.requireSession(request);
    if (!context.user.accountId) throw new PublicApiError(403, "account_required", "User is not bound to an account.");
    return (await store.listApiTokens(context.user.accountId)).map(sanitizeToken);
  });

  app.post("/console/api/api-tokens", async (request) => {
    const context = await sessions.requireSession(request);
    if (!context.user.accountId) throw new PublicApiError(403, "account_required", "User is not bound to an account.");
    await assertActiveConsoleAccount(store, context.user.accountId);
    const input = tokenInputSchema.parse(request.body);
    const access = await resolveTokenModelAccess(store, input.modelAccessMode, input.allowedAdapterKeys);
    const assetAccess = await resolveTokenAssetLibraryAccess(store, input.assetLibraryAccessMode, input.allowedAssetLibraryKeys);
    return sanitizeToken(
      await store.createApiToken(context.user.accountId, {
        name: input.name,
        scopes: Object.values(SCOPES),
        ...access,
        ...assetAccess,
        rateLimit: input.rateLimit,
        budget: input.budget,
        ipAllowlist: input.ipAllowlist,
        expiresAt: input.expiresAt,
        createdByAdminId: context.user.id
      })
    );
  });

  app.patch("/console/api/api-tokens/:tokenId", async (request) => {
    const context = await sessions.requireSession(request);
    if (context.user.accountId) await assertActiveConsoleAccount(store, context.user.accountId);
    const { tokenId } = z.object({ tokenId: z.string() }).parse(request.params);
    const current = await assertConsoleTokenOwner(store, context.user.accountId, tokenId);
    const input = tokenInputSchema.parse(request.body);
    const access = await resolveTokenModelAccess(store, input.modelAccessMode, input.allowedAdapterKeys);
    const assetAccess = await resolveTokenAssetLibraryAccess(store, input.assetLibraryAccessMode, input.allowedAssetLibraryKeys);
    const token = await store.updateApiToken(current.id, {
      name: input.name,
      scopes: Object.values(SCOPES),
      ...access,
      ...assetAccess,
      rateLimit: input.rateLimit,
      budget: input.budget,
      ipAllowlist: input.ipAllowlist,
      expiresAt: input.expiresAt ?? null
    });
    if (!token) throw new PublicApiError(404, "token_not_found", "API token was not found.");
    return sanitizeToken(token);
  });

  app.delete("/console/api/api-tokens/:tokenId", async (request) => {
    const context = await sessions.requireSession(request);
    const { tokenId } = z.object({ tokenId: z.string() }).parse(request.params);
    const token = await assertConsoleTokenOwner(store, context.user.accountId, tokenId);
    const revoked = await store.revokeApiToken(token.id);
    if (!revoked) throw new PublicApiError(404, "token_not_found", "API token was not found.");
    return sanitizeToken(revoked);
  });

  app.post("/console/api/api-tokens/:tokenId/rotate", async (request) => {
    const context = await sessions.requireSession(request);
    if (context.user.accountId) await assertActiveConsoleAccount(store, context.user.accountId);
    const { tokenId } = z.object({ tokenId: z.string() }).parse(request.params);
    const token = await assertConsoleTokenOwner(store, context.user.accountId, tokenId);
    const rotated = await store.rotateApiToken(token.id);
    if (!rotated) throw new PublicApiError(404, "token_not_found", "API token was not found.");
    return sanitizeToken(rotated);
  });

  app.get("/console/api/requests", async (request) => {
    const context = await sessions.requireSession(request);
    const accountId = requireConsoleAccountId(context.user.accountId);
    const input = consoleRequestQuerySchema.parse(request.query);
    const page = await store.listRequestLogPage({
      ...input,
      accountId,
      type: input.type === "all" ? undefined : input.type,
      status: input.status === "all" ? undefined : input.status,
      search: input.search ?? input.query
    });
    return { ...page, items: page.items.map(consoleRequest) };
  });

  app.get("/console/api/tasks", async (request) => {
    const context = await sessions.requireSession(request);
    const accountId = requireConsoleAccountId(context.user.accountId);
    const input = consoleTaskQuerySchema.parse(request.query);
    const page = await store.listTaskPage({
      ...input,
      accountId,
      status: input.status === "all" ? undefined : input.status,
      search: input.search ?? input.query
    });
    return { ...page, items: page.items.map(consoleTask) };
  });

  app.get("/console/api/billing-ledger", async (request) => {
    const context = await sessions.requireSession(request);
    const accountId = requireConsoleAccountId(context.user.accountId);
    const input = consoleLedgerQuerySchema.parse(request.query);
    return store.listLedgerPage({ ...input, accountId, status: "applied", search: input.search ?? input.query });
  });
}

function sanitizeToken<T extends { tokenHash: string }>(token: T): Omit<T, "tokenHash"> {
  const { tokenHash: _tokenHash, ...rest } = token;
  return rest;
}

function consoleRequest(request: ApiRequestLog) {
  const {
    failureRecords: _failureRecords,
    provider: _provider,
    assetLibraryId: _assetLibraryId,
    pricingRuleId: _pricingRuleId,
    ...visible
  } = request;
  return {
    ...visible,
    protocol: request.protocol === "gateway" ? "video" : request.protocol,
    usageSource: request.usageSource === "provider" ? "reported" : request.usageSource
  };
}

function consoleTask(task: GenerationTask) {
  const {
    routeSnapshot: _routeSnapshot,
    failureRecords: _failureRecords,
    provider: _provider,
    providerTaskId,
    modelAdapterKey: _modelAdapterKey,
    pricingRuleId: _pricingRuleId,
    pricingRuleSnapshot: _pricingRuleSnapshot,
    billingLedgerId: _billingLedgerId,
    pollCount: _pollCount,
    nextPollAt: _nextPollAt,
    ...visible
  } = task;
  return {
    ...visible,
    actualModel: { model: task.model, upstreamModel: (task.routeSnapshot?.adapter as Record<string, unknown> | undefined)?.modelKey ?? null, pricing: task.pricingRuleSnapshot ? customerTaskPricing(task.pricingRuleSnapshot, task.billingMultiplier) : null },
    assetPreparation: task.assetPreparation ? { ...task.assetPreparation, references: task.assetPreparation.references.map(({ failureRecords: _failures, ...reference }) => reference) } : null,
    taskId: providerTaskId ?? task.id,
    usageSource: task.usageSource === "provider" ? "reported" : task.usageSource
  };
}

function customerTaskPricing(rule: PricingRule, multiplier: number) {
  const price = effectivePricing(rule, multiplier);
  return { pricingMode: price.pricingMode, billingUnit: price.billingUnit, inputCreditsPerMillionTokens: price.inputCreditsPerMillionTokens, outputCreditsPerMillionTokens: price.outputCreditsPerMillionTokens, cachedInputCreditsPerMillionTokens: price.cachedInputCreditsPerMillionTokens, minimumCredits: price.minimumCredits, baseCredits: price.baseCredits, unitCredits: price.unitCredits, settingMultipliers: price.settingMultipliers, ...(price.metadata?.vod ? { vod: price.metadata.vod } : {}),
    ...(price.metadata?.videoTokenPricingSelection ? { videoTokenPricingSelection: {
      ...price.metadata.videoTokenPricingSelection as Record<string, unknown>, outputCreditsPerMillionTokens: price.outputCreditsPerMillionTokens
    } } : {}) };
}

async function assertConsoleTokenOwner(store: DatabaseStore, accountId: string | null, tokenId: string) {
  if (!accountId) throw new PublicApiError(403, "account_required", "User is not bound to an account.");
  const token = await store.getApiToken(tokenId);
  if (!token || token.accountId !== accountId) throw new PublicApiError(404, "token_not_found", "API token was not found.");
  return token;
}

function requireConsoleAccountId(accountId: string | null): string {
  if (!accountId) throw new PublicApiError(403, "account_required", "User is not bound to an account.");
  return accountId;
}

async function assertActiveConsoleAccount(store: DatabaseStore, accountId: string) {
  const account = await store.getAccount(accountId);
  if (!account) throw new PublicApiError(404, "account_not_found", "Account was not found.");
  if (account.status !== "active") throw new PublicApiError(400, "account_inactive", "客户当前已暂停，无法管理 API 密钥。");
  return account;
}

function effectivePricing(pricing: PricingRule, multiplier: number): PricingRule {
  const table = pricing.capability === "video" && pricing.pricingMode === "token" ? readVideoTokenPricing(pricing.metadata?.videoTokenPricing) : null;
  return {
    ...pricing,
    ...(pricing.metadata?.vod ? { metadata: { ...pricing.metadata, vod: effectiveVodPrice(pricing.metadata.vod, multiplier) } } : {}),
    inputCreditsPerMillionTokens: multipliedValue(pricing.inputCreditsPerMillionTokens, multiplier),
    outputCreditsPerMillionTokens: multipliedValue(pricing.outputCreditsPerMillionTokens, multiplier),
    cachedInputCreditsPerMillionTokens: multipliedValue(pricing.cachedInputCreditsPerMillionTokens, multiplier),
    minimumCredits: multipliedValue(pricing.minimumCredits, multiplier),
    baseCredits: multipliedValue(pricing.baseCredits, multiplier),
    unitCredits: multipliedValue(pricing.unitCredits, multiplier),
    ...(table ? { metadata: { ...pricing.metadata, videoTokenPricing: Object.fromEntries(Object.entries(table).map(([resolution, pair]) => [resolution, {
      withoutVideoInput: multipliedValue(pair.withoutVideoInput, multiplier), withVideoInput: multipliedValue(pair.withVideoInput, multiplier)
    }])) } } : {})
  };
}

function multipliedValue(value: unknown, multiplier: number): number {
  return Math.round((Number(value ?? 0) * multiplier + Number.EPSILON) * 1_000_000_000) / 1_000_000_000;
}
