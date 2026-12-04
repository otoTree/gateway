import { randomUUID } from "node:crypto";
import { VOD_STRATEGY, vodConfig, vodScope, vodVersions, vodPriceSchema, obj } from "../domain/vod.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppConfig } from "../config/env.js";
import { PublicApiError } from "../domain/errors.js";
import type { AdminRole, GatewayModel, ModelAdapter, PricingRule, Provider } from "../domain/types.js";
import type { DatabaseStore } from "../repositories/database-store.js";
import { SCOPES } from "../domain/scopes.js";
import { publicUser, type SessionService } from "../services/session-service.js";
import { isSupportedModelAdapter, resolveTokenModelAccess } from "../services/token-model-access.js";
import { resolveTokenAssetLibraryAccess } from "../services/asset-library-access.js";
import { encodeAliyunAccessKeyCredentials } from "../lib/aliyun-acs3.js";
import { encodeTencentTc3Credentials } from "../lib/tencent-tc3.js";
import { RIGHTAPI_IMAGE_STRATEGY } from "../adapters/rightapi-image-provider.js";
import { TIPTOTIP_IMAGES_SYNC_STRATEGY } from "../adapters/tiptotip-image-provider.js";
import { VOLCENGINE_IMAGES_SYNC_STRATEGY } from "../adapters/volcengine-image-provider.js";
import { videoUsageOutputTokensPath } from "../adapters/volcengine-seedance.js";
export const OPENAI_IMAGES_SYNC_STRATEGY = "openai-images-sync";
import { encodeVolcengineAccessKeyCredentials } from "../lib/volcengine-signature.js";
import { readVideoTokenPricing, videoReserveRate } from "../lib/video-token-pricing.js";
import { referenceAssetRules, type ReferenceAssetService } from "../services/reference-asset-service.js";
import type { BillingService } from "../services/billing-service.js";
import type { GatewayService } from "../services/gateway-service.js";
import {
  findTencentImageModelPreset,
  TENCENT_IMAGE_MODEL_PRESETS,
  tencentImageParameterSchema
} from "../domain/tencent-image-presets.js";

const accountInputSchema = z.object({
  name: z.string().min(1),
  type: z.string().default("customer"),
  status: z.enum(["active", "suspended", "deleted"]).default("active"),
  billingMode: z.enum(["prepaid", "postpaid"]).default("prepaid"),
  billingGroupId: z.string().min(1).nullable().optional(),
  metadata: z.record(z.unknown()).default({})
});

const providerInputSchema = z.object({
  name: z.string().min(1),
  slug: z.string().min(1),
  baseUrl: z.string().min(1),
  authMode: z.enum(["bearer", "api_key_header", "api_key_query", "basic", "custom_headers", "tencent_tc3", "aliyun_ak", "volcengine_ak", "none"]).default("none"),
  apiKey: z.string().optional(),
  secretId: z.string().optional(),
  secretKey: z.string().optional(),
  accessKeyId: z.string().optional(),
  accessKeySecret: z.string().optional(),
  secretRef: z.string().optional(),
  commonHeaders: z.record(z.string()).default({}),
  commonQuery: z.record(z.string()).default({}),
  config: z.record(z.unknown()).default({}),
  status: z.enum(["available", "degraded", "disabled"]).default("available")
});

const providerPatchSchema = z.object({
  name: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  baseUrl: z.string().min(1).optional(),
  authMode: z.enum(["bearer", "api_key_header", "api_key_query", "basic", "custom_headers", "tencent_tc3", "aliyun_ak", "volcengine_ak", "none"]).optional(),
  apiKey: z.string().optional(),
  secretId: z.string().optional(),
  secretKey: z.string().optional(),
  accessKeyId: z.string().optional(),
  accessKeySecret: z.string().optional(),
  secretRef: z.string().optional(),
  commonHeaders: z.record(z.string()).optional(),
  commonQuery: z.record(z.string()).optional(),
  config: z.record(z.unknown()).optional(),
  status: z.enum(["available", "degraded", "disabled"]).optional()
});

const tencentProviderConfigSchema = z.object({
  service: z.literal("vod").default("vod"),
  version: z.literal("2018-07-17").default("2018-07-17"),
  subAppId: z.number().int().positive(),
  region: z.string().trim().default(""),
  requestConcurrency: z.number().int().positive().max(100).default(1)
}).passthrough();

const aliyunYikeProviderConfigSchema = z.object({
  service: z.literal("yike").default("yike"),
  version: z.string().trim().min(1).default("2026-07-07"),
  regionId: z.string().trim().default(""),
  requestConcurrency: z.number().int().positive().max(100).default(1)
});

const rightApiProviderConfigSchema = z.object({
  kind: z.literal("image").default("image"),
  imageStrategy: z.literal(RIGHTAPI_IMAGE_STRATEGY).default(RIGHTAPI_IMAGE_STRATEGY),
  requestConcurrency: z.number().int().positive().max(100).default(4)
});

const openAiImageProviderConfigSchema = z.object({
  kind: z.literal("image").default("image"),
  imageStrategy: z.literal("openai-images-async").default("openai-images-async"),
  requestConcurrency: z.number().int().positive().max(100).default(4)
});
const openAiSyncImageProviderConfigSchema = z.object({
  kind: z.literal("image").default("image"),
  imageStrategy: z.literal(OPENAI_IMAGES_SYNC_STRATEGY).default(OPENAI_IMAGES_SYNC_STRATEGY),
  requestConcurrency: z.number().int().positive().max(100).default(4),
  requestTimeoutMs: z.number().int().min(1_000).max(30 * 60 * 1_000).default(10 * 60 * 1_000)
});
const volcengineSyncImageProviderConfigSchema = z.object({
  kind: z.literal("image").default("image"),
  imageStrategy: z.literal(VOLCENGINE_IMAGES_SYNC_STRATEGY).default(VOLCENGINE_IMAGES_SYNC_STRATEGY),
  requestConcurrency: z.number().int().positive().max(100).default(4)
});

const tiptotipImageProviderConfigSchema = z.object({
  kind: z.literal("image").default("image"),
  imageStrategy: z.literal(TIPTOTIP_IMAGES_SYNC_STRATEGY).default(TIPTOTIP_IMAGES_SYNC_STRATEGY),
  requestConcurrency: z.number().int().positive().max(100).default(4),
  requestTimeoutMs: z.number().int().min(1_000).max(30 * 60 * 1_000).default(10 * 60 * 1_000)
});

const assetLibraryInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  projectKey: z.string().trim().min(1).max(160),
  providerId: z.string().min(1),
  upstreamProjectName: z.string().trim().max(256).default(""),
  enabled: z.boolean().default(true),
  description: z.string().trim().max(500).default("")
});

const assetLibraryPatchSchema = assetLibraryInputSchema.omit({ projectKey: true }).partial();

const adapterInputSchema = z.object({
  gatewayModelId: z.string().min(1).optional(),
  providerId: z.string().min(1),
  adapterKey: z.string().min(1),
  modelKey: z.string().min(1),
  displayName: z.string().min(1),
  capability: z.enum(["text", "image", "video"]),
  enabled: z.boolean().default(true),
  endpoint: z.string().default("/"),
  method: z.enum(["GET", "POST"]).default("POST"),
  parameterSchema: z.record(z.unknown()).default({}),
  requestMapping: z.record(z.unknown()).default({}),
  responseMapping: z.record(z.unknown()).default({}),
  poll: z.record(z.unknown()).default({}),
  streaming: z.object({ mode: z.enum(["real", "pseudo"]).optional() }).default({}),
  rateLimit: z.record(z.unknown()).default({}),
  fallback: z.record(z.unknown()).default({}),
  assetLibraryId: z.string().min(1).nullable().optional()
});

const modelInputSchema = z.object({
  modelKey: z.string().min(1),
  displayName: z.string().min(1),
  capability: z.enum(["text", "image", "video"]),
  enabled: z.boolean().default(true),
  channel: z.object({
    providerId: z.string().min(1),
    upstreamModelKey: z.string().min(1),
    priority: z.number().int().min(0).optional(),
    endpoint: z.string().min(1).default("/"),
    method: z.enum(["GET", "POST"]).default("POST"),
    parameterSchema: z.record(z.unknown()).default({}),
    requestMapping: z.record(z.unknown()).default({ modelPath: "$.model" }),
    responseMapping: z.record(z.unknown()).default({}),
    poll: z.record(z.unknown()).default({}),
    assetLibraryId: z.string().min(1).nullable().optional()
  })
});

const modelChannelPatchSchema = modelInputSchema.shape.channel.partial();

const tokenInputSchema = z.object({
  name: z.string().min(1),
  modelAccessMode: z.enum(["all", "selected"]).default("selected"),
  scopes: z.array(z.string()).default(Object.values(SCOPES)),
  allowedAdapterKeys: z.array(z.string()).default([]),
  allowedCapabilities: z.array(z.enum(["text", "image", "video"])).default(["text", "image", "video"]),
  assetLibraryAccessMode: z.enum(["all", "selected"]).default("all"),
  allowedAssetLibraryKeys: z.array(z.string()).default([]),
  rateLimit: z.object({ rpm: z.number().positive().optional(), concurrency: z.number().positive().optional() }).default({ rpm: 60, concurrency: 4 }),
  budget: z.object({ perRequestCredits: z.number().min(0).optional(), dailyCredits: z.number().min(0).optional(), monthlyCredits: z.number().min(0).optional() }).default({}),
  ipAllowlist: z.array(z.string()).default([]),
  expiresAt: z.string().datetime().nullable().optional()
});

const userInputSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1),
  password: z.string().min(8),
  role: z.enum(["super_admin", "ops_admin", "account_admin"]).default("account_admin"),
  accountId: z.string().nullable().optional(),
  status: z.enum(["active", "disabled"]).default("active")
});

const customerInputSchema = z.object({
  accountName: z.string().min(1),
  billingMode: z.enum(["prepaid", "postpaid"]).default("prepaid"),
  billingGroupId: z.string().min(1).nullable().optional(),
  userEmail: z.string().email(),
  userName: z.string().min(1),
  password: z.string().min(8),
  initialCredits: z.number().min(0).default(0)
});

const creditAdjustmentSchema = z.object({
  amountCredits: z.number().refine((value) => value !== 0, "Balance adjustment cannot be zero."),
  reason: z.string().min(1).default("后台余额调整")
});

const passwordResetSchema = z.object({
  password: z.string().min(8)
});

const customerGroupInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  billingMultiplier: z.number().positive().max(10),
  status: z.enum(["active", "disabled"]).default("active"),
  description: z.string().trim().max(500).default("")
});

const customerGroupPatchSchema = customerGroupInputSchema.partial();

const directPresetSchema = z.object({
  adapterKey: z.string().min(1),
  displayName: z.string().min(1),
  modelKey: z.string().min(1),
  apiKey: z.string().min(1),
  baseUrl: z.string().min(1).optional()
});

const pricingRuleInputSchema = z.object({
  model: z.string().min(1),
  capability: z.enum(["text", "image", "video"]),
  pricingMode: z.enum(["token", "unit"]).optional(),
  modelAdapterKey: z.string().nullable().optional(),
  inputCreditsPerMillionTokens: z.number().min(0).default(0),
  outputCreditsPerMillionTokens: z.number().min(0).default(0),
  cachedInputCreditsPerMillionTokens: z.number().min(0).default(0),
  minimumCredits: z.number().min(0).default(0),
  billingUnit: z.enum(["request", "image", "second", "minute", "text_1k"]).default("request"),
  baseCredits: z.number().min(0).default(0),
  unitCredits: z.number().min(0).default(0),
  settingMultipliers: z.record(z.unknown()).default({}),
  currencyCost: z.number().min(0).default(0),
  marginPercent: z.number().default(0),
  status: z.enum(["active", "disabled"]).default("active"),
  metadata: z.record(z.unknown()).default({})
});

const pricingRulePatchSchema = pricingRuleInputSchema.omit({ model: true, capability: true }).partial();
const customerDetailQuerySchema = z.object({
  ledgerLimit: z.coerce.number().int().min(1).max(100).default(20),
  ledgerCursor: z.string().min(1).optional()
});
const adminLedgerQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).optional(),
  entryType: z.enum(["reserve", "capture", "release", "adjustment"]).optional(),
  status: z.enum(["pending", "applied", "ignored", "failed", "all"]).default("applied"),
  accountId: z.string().min(1).optional(),
  search: z.string().trim().max(200).optional(),
  query: z.string().trim().max(200).optional()
});
const adminRequestQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).optional(),
  type: z.enum(["model", "asset", "all"]).default("all"),
  status: z.enum(["received", "processing", "completed", "failed", "rejected", "error", "all"]).default("all"),
  model: z.string().trim().min(1).optional(),
  accountId: z.string().trim().min(1).optional(),
  search: z.string().trim().max(200).optional(),
  query: z.string().trim().max(200).optional()
});
const adminTaskQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).optional(),
  status: z.enum(["queued", "processing", "completed", "failed", "expired", "all"]).default("all"),
  model: z.string().trim().min(1).optional(),
  accountId: z.string().trim().min(1).optional(),
  search: z.string().trim().max(200).optional(),
  query: z.string().trim().max(200).optional()
});
const usageAnalyticsQuerySchema = z.object({
  range: z.enum(["7", "30", "all"]).default("7")
});

export async function registerAdminRoutes(
  app: FastifyInstance,
  store: DatabaseStore,
  config: AppConfig,
  sessions: SessionService,
  billing: BillingService,
  gateway: GatewayService,
  referenceAssets: ReferenceAssetService
) {
  const actors = new WeakMap<FastifyRequest, AdminActor>();
  app.addHook("preHandler", async (request) => {
    if (!isAdminApiUrl(request.url)) return;
    actors.set(request, await authorizeAdmin(request, config, sessions));
  });
  const actorFor = async (request: FastifyRequest) => actors.get(request) ?? authorizeAdmin(request, config, sessions);

  app.post("/admin/api/tasks/:id/resolve-submission", async (request) => {
    const actor = await actorFor(request);
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const input = z.object({ upstreamTaskId: z.string().min(1).nullable(), note: z.string().min(1).max(2000) }).parse(request.body);
    return gateway.resolveUnknownSubmission(id, input.upstreamTaskId, input.note, actor.id);
  });

  app.get("/admin/api/overview", async () => store.adminOverview());

  app.get("/admin/api/model-catalog", async () => modelCatalog(store));
  app.get("/admin/api/models", async () => modelCatalog(store));
  app.get("/admin/api/image-model-presets", async () => TENCENT_IMAGE_MODEL_PRESETS);
  app.post("/admin/api/models", async (request) => {
    const input = modelInputSchema.parse(request.body);
    if (input.enabled && input.channel.requestMapping?.strategy === VOD_STRATEGY) throw new PublicApiError(400, "vod_pricing_missing", "Create the VOD model disabled, configure pricing, then enable it.");
    const created = await createModelWithChannel(store, input);
    if (created.channel?.assetLibraryId) await referenceAssets.initializeLibrary(created.channel.assetLibraryId);
    return created;
  });
  app.delete("/admin/api/models/:modelKey", async (request) => {
    const { modelKey } = z.object({ modelKey: z.string().min(1) }).parse(request.params);
    const model = await store.deleteModel(modelKey);
    if (!model) throw new PublicApiError(404, "model_not_found", "Model was not found.");
    return { deleted: true, modelKey: model.modelKey };
  });
  app.post("/admin/api/models/:modelKey/channels", async (request) => {
    const { modelKey } = z.object({ modelKey: z.string().min(1) }).parse(request.params);
    const model = await store.getModel(modelKey);
    if (!model) throw new PublicApiError(404, "model_not_found", "Model was not found.");
    const input = modelInputSchema.shape.channel.extend({ enabled: z.boolean().default(true) }).parse(request.body);
    const provider = await store.getProvider(input.providerId);
    if (!provider) throw new PublicApiError(400, "provider_not_found", "Selected channel was not found.");
    await assertAssetLibraryBinding(store, model.capability, provider, input.assetLibraryId ?? null);
    const channel = normalizeModelChannel(model.capability, provider, input);
    await assertChannelPricingReady(store, model, channel, input.enabled);
    const created = await store.createModelAdapter({
      gatewayModelId: model.id, adapterKey: `route_${randomUUID()}`,
      providerId: channel.providerId, modelKey: channel.upstreamModelKey,
      displayName: model.displayName, capability: model.capability, enabled: input.enabled, priority: input.priority, assetLibraryId: channel.assetLibraryId ?? null,
      endpoint: channel.endpoint, method: channel.method, parameterSchema: channel.parameterSchema,
      requestMapping: channel.requestMapping, responseMapping: channel.responseMapping,
      poll: channel.poll, streaming: {}, rateLimit: {}, fallback: {}
    });
    return { ...await modelCatalogItem(store, model), createdAdapterKey: created.adapterKey };
  });
  app.put("/admin/api/models/:modelKey/channels/order", async (request) => {
    const { modelKey } = request.params as { modelKey: string };
    const model = await store.getModel(modelKey);
    if (!model) throw new PublicApiError(404, "model_not_found", "Model was not found.");
    const { adapterKeys } = z.object({ adapterKeys: z.array(z.string()) }).parse(request.body);
    await store.reorderModelRoutes(model.id, adapterKeys);
    return modelCatalogItem(store, model);
  });
  app.patch("/admin/api/models/:modelKey/channels/:adapterKey", async (request) => {
    const { modelKey, adapterKey } = z.object({ modelKey: z.string(), adapterKey: z.string() }).parse(request.params);
    const model = await store.getModel(modelKey);
    const adapter = await store.getModelAdapter(adapterKey);
    if (!model || adapter?.gatewayModelId !== model.id) throw new PublicApiError(404, "model_channel_not_found", "Model channel was not found.");
    const input = modelChannelPatchSchema.extend({ enabled: z.boolean().optional(), platformModelKey: z.string().trim().min(1).optional() }).parse(request.body);
    const target = input.platformModelKey ? await store.getModel(input.platformModelKey) : model;
    if (!target) throw new PublicApiError(404, "model_not_found", "Target platform model was not found.");
    if (target.capability !== model.capability) throw new PublicApiError(400, "model_capability_mismatch", "Target platform model must have the same capability.");
    const provider = await store.getProvider(input.providerId ?? adapter.providerId);
    if (!provider) throw new PublicApiError(400, "provider_not_found", "Selected channel was not found.");
    const existingChannel = { ...adapter, upstreamModelKey: adapter.modelKey };
    const configChanged = Object.keys(input).some((key) => !["platformModelKey", "priority", "enabled"].includes(key));
    const channel = configChanged ? normalizeModelChannel(model.capability, provider, { ...existingChannel, ...input }) : existingChannel;
    await assertAssetLibraryBinding(store, model.capability, provider, channel.assetLibraryId ?? null);
    await assertChannelPricingReady(store, model, channel, input.enabled ?? adapter.enabled, adapter.adapterKey);
    await store.updateModelAdapter(adapterKey, {
      gatewayModelId: target.id,
      providerId: channel.providerId, modelKey: channel.upstreamModelKey, endpoint: channel.endpoint,
      method: channel.method, parameterSchema: channel.parameterSchema, requestMapping: channel.requestMapping,
      responseMapping: channel.responseMapping, poll: channel.poll, assetLibraryId: channel.assetLibraryId ?? null,
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      ...(input.enabled === undefined ? {} : { enabled: input.enabled })
    }, model.id);
    return modelCatalogItem(store, target);
  });
  app.delete("/admin/api/models/:modelKey/channels/:adapterKey", async (request) => {
    const { modelKey, adapterKey } = z.object({ modelKey: z.string(), adapterKey: z.string() }).parse(request.params);
    const model = await store.getModel(modelKey);
    const adapter = await store.getModelAdapter(adapterKey);
    if (!model || adapter?.gatewayModelId !== model.id) throw new PublicApiError(404, "model_channel_not_found", "Model channel was not found.");
    await store.deleteModelAdapter(adapterKey, model.id);
    return await store.getModel(modelKey) ? modelCatalogItem(store, model) : { deleted: true, modelKey, channels: [] };
  });
  app.patch("/admin/api/models/:modelKey", async (request) => {
    const { modelKey } = z.object({ modelKey: z.string().min(1) }).parse(request.params);
    const input = modelInputSchema.pick({ displayName: true, enabled: true }).partial().parse(request.body);
    if (input.enabled === true) {
      const existing = await store.getModel(modelKey);
      if (existing) for (const adapter of await store.modelAdaptersForModel(existing.id)) if (adapter.enabled && adapter.requestMapping.strategy === VOD_STRATEGY) await assertChannelPricingReady(store, existing, { ...adapter, upstreamModelKey: adapter.modelKey }, true, adapter.adapterKey);
    }
    const model = await store.updateModel(modelKey, input);
    if (!model) throw new PublicApiError(404, "model_not_found", "Model was not found.");
    return modelCatalogItem(store, model);
  });
  app.patch("/admin/api/models/:modelKey/channel", async (request) => {
    const { modelKey } = z.object({ modelKey: z.string().min(1) }).parse(request.params);
    const model = await store.getModel(modelKey);
    if (!model) throw new PublicApiError(404, "model_not_found", "Model was not found.");
    const adapter = await store.modelAdapterForModel(model.id);
    if (!adapter) throw new PublicApiError(404, "model_channel_not_found", "Model channel was not found.");
    const input = modelChannelPatchSchema.parse(request.body);
    const provider = await store.getProvider(input.providerId ?? adapter.providerId);
    if (!provider) throw new PublicApiError(400, "provider_not_found", "Selected channel was not found.");
    const assetLibraryId = input.assetLibraryId !== undefined ? input.assetLibraryId : adapter.assetLibraryId ?? null;
    await assertAssetLibraryBinding(store, model.capability, provider, assetLibraryId);
    const normalized = normalizeModelChannel(model.capability, provider, {
      providerId: input.providerId ?? adapter.providerId,
      upstreamModelKey: input.upstreamModelKey ?? adapter.modelKey,
      endpoint: input.endpoint ?? adapter.endpoint,
      method: input.method ?? adapter.method,
      parameterSchema: input.parameterSchema ?? adapter.parameterSchema,
      requestMapping: input.requestMapping ?? adapter.requestMapping,
      responseMapping: input.responseMapping ?? adapter.responseMapping,
      poll: input.poll ?? adapter.poll,
      assetLibraryId
    });
    await assertChannelPricingReady(store, model, normalized, adapter.enabled, adapter.adapterKey);
    const updated = await store.updateModelAdapter(adapter.adapterKey, {
      providerId: normalized.providerId,
      assetLibraryId: normalized.assetLibraryId ?? null,
      modelKey: normalized.upstreamModelKey,
      endpoint: normalized.endpoint,
      method: normalized.method,
      parameterSchema: normalized.parameterSchema,
      requestMapping: normalized.requestMapping,
      responseMapping: normalized.responseMapping,
      poll: normalized.poll
    });
    if (adapter.assetLibraryId && adapter.assetLibraryId !== normalized.assetLibraryId) {
      await referenceAssets.initializeLibrary(adapter.assetLibraryId);
    }
    if (normalized.assetLibraryId) await referenceAssets.initializeLibrary(normalized.assetLibraryId);
    return updated ? modelCatalogItem(store, model) : null;
  });

  app.get("/admin/api/users", async (request) => {
    const actor = await actorFor(request);
    const users = await store.listUsers();
    return users.filter((user) => actor.role === "super_admin" || user.role === "account_admin").map(publicUser);
  });
  app.post("/admin/api/users", async (request) => {
    const input = userInputSchema.parse(request.body);
    const actor = await actorFor(request);
    assertUserManagementPermission(actor, null, input.role);
    await assertUserEmailAvailable(store, input.email);
    await assertUserAccountBinding(store, input.role, input.accountId ?? null);
    return publicUser(
      await store.createUser({
        email: input.email,
        name: input.name,
        password: input.password,
        role: input.role,
        accountId: input.accountId ?? null,
        status: input.status
      })
    );
  });
  app.patch("/admin/api/users/:userId", async (request) => {
    const { userId } = z.object({ userId: z.string() }).parse(request.params);
    const input = userInputSchema.partial().parse(request.body);
    return publicUser(await updateUserForAdmin(store, userId, input, await actorFor(request)));
  });

  app.get("/admin/api/customer-groups", async () => (await store.listCustomerGroups()).sort((left, right) => left.name.localeCompare(right.name, "zh-CN")));
  app.post("/admin/api/customer-groups", async (request) => createCustomerGroupForAdmin(store, customerGroupInputSchema.parse(request.body)));
  app.patch("/admin/api/customer-groups/:groupId", async (request) => {
    const { groupId } = z.object({ groupId: z.string() }).parse(request.params);
    return updateCustomerGroupForAdmin(store, groupId, customerGroupPatchSchema.parse(request.body));
  });
  app.delete("/admin/api/customer-groups/:groupId", async (request) => {
    const { groupId } = z.object({ groupId: z.string() }).parse(request.params);
    return deleteCustomerGroupForAdmin(store, groupId);
  });

  app.get("/admin/api/accounts", async () => store.listAccounts());
  app.post("/admin/api/accounts", async (request) => createAccountForAdmin(store, accountInputSchema.parse(request.body)));
  app.post("/admin/api/customers", async (request) => createCustomerForAdmin(store, billing, customerInputSchema.parse(request.body)));
  app.patch("/admin/api/accounts/:accountId", async (request) => {
    const { accountId } = z.object({ accountId: z.string() }).parse(request.params);
    return updateAccountForAdmin(store, accountId, accountInputSchema.partial().parse(request.body));
  });
  app.post("/admin/api/accounts/:accountId/credits", async (request) => {
    const { accountId } = z.object({ accountId: z.string() }).parse(request.params);
    const header = request.headers["idempotency-key"];
    const idempotencyKey = Array.isArray(header) ? header[0] : header;
    return adjustAccountCreditsForAdmin(store, billing, accountId, creditAdjustmentSchema.parse(request.body), idempotencyKey);
  });
  app.post("/admin/api/accounts/:accountId/users/:userId/reset-password", async (request) => {
    const { accountId, userId } = z.object({ accountId: z.string(), userId: z.string() }).parse(request.params);
    await assertAccountExists(store, accountId);
    const user = await store.getUser(userId);
    if (!user || user.accountId !== accountId) throw new PublicApiError(404, "user_not_found", "User was not found.");
    const input = passwordResetSchema.parse(request.body);
    return publicUser(await updateUserForAdmin(store, userId, { password: input.password }, await actorFor(request)));
  });

  app.get("/admin/api/providers", async () => sanitizeProviders(await store.listProvidersFresh()));
  app.post("/admin/api/providers", async (request) => sanitizeProvider(await createProviderForAdmin(store, providerPayload(providerInputSchema.parse(request.body)))));
  app.post("/admin/api/provider-presets/codex", async (request) => {
    const input = directPresetSchema.parse(request.body);
    return createDirectPreset(store, {
      providerName: "OpenAI Codex",
      providerSlug: "openai-codex",
      baseUrl: input.baseUrl ?? "https://api.openai.com/v1",
      apiKey: input.apiKey,
      adapterKey: input.adapterKey,
      modelKey: input.modelKey,
      displayName: input.displayName,
      strategy: "openai-responses"
    });
  });
  app.post("/admin/api/provider-presets/claude", async (request) => {
    const input = directPresetSchema.parse(request.body);
    return createDirectPreset(store, {
      providerName: "Anthropic Claude",
      providerSlug: "anthropic-claude",
      baseUrl: input.baseUrl ?? "https://api.anthropic.com/v1",
      apiKey: input.apiKey,
      adapterKey: input.adapterKey,
      modelKey: input.modelKey,
      displayName: input.displayName,
      strategy: "anthropic-messages"
    });
  });
  app.patch("/admin/api/providers/:providerId", async (request) => {
    const { providerId } = z.object({ providerId: z.string() }).parse(request.params);
    const current = await store.getProviderFresh(providerId);
    if (!current) throw new PublicApiError(404, "provider_not_found", "Provider was not found.");
    const patch = providerPatchPayload(providerPatchSchema.parse(request.body), current);
    await assertProviderBindingCompatibility(store, current, patch);
    const provider = await updateProviderForAdmin(store, providerId, patch);
    if (!provider) throw new PublicApiError(404, "provider_not_found", "Provider was not found.");
    const libraries = (await store.listAssetLibraries()).filter((library) => library.providerId === provider.id && library.enabled);
    for (const library of libraries) await referenceAssets.initializeLibrary(library.id);
    return sanitizeProvider(provider);
  });
  app.delete("/admin/api/providers/:providerId", async (request) => {
    const { providerId } = z.object({ providerId: z.string() }).parse(request.params);
    return sanitizeProvider(await disableProvider(store, providerId));
  });

  app.get("/admin/api/asset-libraries", async () => {
    const [libraries, stats] = await Promise.all([store.listAssetLibraries(), store.listAssetLibraryRequestStats()]);
    const statsById = new Map(stats.map((item) => [item.assetLibraryId, item]));
    return libraries.map((library) => ({
      ...library,
      ...(statsById.get(library.id) ?? { requestCount: 0, recentRequestCount: 0, recentFailureCount: 0, lastUsedAt: null })
    }));
  });
  app.post("/admin/api/asset-libraries", async (request) => {
    const input = assetLibraryInputSchema.parse(request.body);
    if (!(await store.getProvider(input.providerId))) throw new PublicApiError(400, "provider_not_found", "Selected channel was not found.");
    try {
      const library = await store.createAssetLibrary(input);
      return library.enabled ? referenceAssets.initializeLibrary(library.id) : library;
    } catch (error) {
      if (error instanceof Error && error.message === "asset_library_project_key_exists") {
        throw new PublicApiError(409, "asset_library_project_key_exists", "Platform ProjectName must be unique.");
      }
      throw error;
    }
  });
  app.patch("/admin/api/asset-libraries/:assetLibraryId", async (request) => {
    const { assetLibraryId } = z.object({ assetLibraryId: z.string().min(1) }).parse(request.params);
    const input = assetLibraryPatchSchema.parse(request.body);
    if (input.providerId && !(await store.getProvider(input.providerId))) {
      throw new PublicApiError(400, "provider_not_found", "Selected channel was not found.");
    }
    const library = await store.updateAssetLibrary(assetLibraryId, input);
    if (!library) throw new PublicApiError(404, "asset_library_not_found", "Asset library was not found.");
    return library.enabled ? referenceAssets.initializeLibrary(library.id) : library;
  });
  app.post("/admin/api/asset-libraries/:assetLibraryId/initialize", async (request) => {
    const { assetLibraryId } = z.object({ assetLibraryId: z.string().min(1) }).parse(request.params);
    const library = await store.getAssetLibrary(assetLibraryId);
    if (!library) throw new PublicApiError(404, "asset_library_not_found", "Asset library was not found.");
    if (!library.enabled) throw new PublicApiError(409, "asset_library_disabled", "Enable the asset library before initializing it.");
    return referenceAssets.initializeLibrary(assetLibraryId);
  });
  app.delete("/admin/api/asset-libraries/:assetLibraryId", async (request) => {
    const { assetLibraryId } = z.object({ assetLibraryId: z.string().min(1) }).parse(request.params);
    try {
      const library = await store.deleteAssetLibrary(assetLibraryId);
      if (!library) throw new PublicApiError(404, "asset_library_not_found", "Asset library was not found.");
      return { deleted: true, library };
    } catch (error) {
      if (error instanceof Error && error.message === "asset_library_enabled") {
        throw new PublicApiError(409, "asset_library_enabled", "Disable the asset library before deleting it.");
      }
      if (error instanceof Error && error.message === "asset_library_in_use") {
        throw new PublicApiError(409, "asset_library_in_use", "Asset libraries with request history cannot be deleted.");
      }
      throw error;
    }
  });

  app.get("/admin/api/model-adapters", async () => store.listModelAdapters());
  app.post("/admin/api/model-adapters", async (request) => createLegacyModelChannel(store, adapterInputSchema.parse(request.body)));
  app.patch("/admin/api/model-adapters/:adapterKey", async (request) => {
    const { adapterKey } = z.object({ adapterKey: z.string() }).parse(request.params);
    return updateLegacyModelChannel(store, adapterKey, adapterInputSchema.partial().parse(request.body));
  });
  app.delete("/admin/api/model-adapters/:adapterKey", async (request) => {
    const { adapterKey } = z.object({ adapterKey: z.string() }).parse(request.params);
    return disableLegacyModelChannel(store, adapterKey);
  });

  app.get("/admin/api/accounts/:accountId/api-tokens", async (request) => {
    const { accountId } = z.object({ accountId: z.string() }).parse(request.params);
    await assertAccountExists(store, accountId);
    return (await store.listApiTokens(accountId)).map(sanitizeToken);
  });
  app.get("/admin/api/customers/:accountId", async (request) => {
    const { accountId } = z.object({ accountId: z.string() }).parse(request.params);
    return customerSummary(store, accountId, customerDetailQuerySchema.parse(request.query));
  });
  app.post("/admin/api/accounts/:accountId/api-tokens", async (request) => {
    const { accountId } = z.object({ accountId: z.string() }).parse(request.params);
    await assertActiveAccount(store, accountId);
    const input = tokenInputSchema.parse(request.body);
    const access = await resolveTokenModelAccess(store, input.modelAccessMode, input.allowedAdapterKeys);
    const assetAccess = await resolveTokenAssetLibraryAccess(store, input.assetLibraryAccessMode, input.allowedAssetLibraryKeys);
    return sanitizeToken(
      await store.createApiToken(accountId, {
        ...input,
        ...access,
        ...assetAccess
      })
    );
  });
  app.patch("/admin/api/accounts/:accountId/api-tokens/:tokenId", async (request) => {
    const { accountId, tokenId } = z.object({ accountId: z.string(), tokenId: z.string() }).parse(request.params);
    await assertTokenBelongsToAccount(store, accountId, tokenId);
    const input = tokenInputSchema.parse(request.body);
    const access = await resolveTokenModelAccess(store, input.modelAccessMode, input.allowedAdapterKeys);
    const assetAccess = await resolveTokenAssetLibraryAccess(store, input.assetLibraryAccessMode, input.allowedAssetLibraryKeys);
    const token = await store.updateApiToken(tokenId, { ...input, ...access, ...assetAccess });
    if (!token) throw new PublicApiError(404, "token_not_found", "API token was not found.");
    return sanitizeToken(token);
  });
  app.delete("/admin/api/accounts/:accountId/api-tokens/:tokenId", async (request) => {
    const { accountId, tokenId } = z.object({ accountId: z.string(), tokenId: z.string() }).parse(request.params);
    await assertTokenBelongsToAccount(store, accountId, tokenId);
    const token = await store.revokeApiToken(tokenId);
    if (!token) throw new PublicApiError(404, "token_not_found", "API token was not found.");
    return sanitizeToken(token);
  });
  app.post("/admin/api/accounts/:accountId/api-tokens/:tokenId/rotate", async (request) => {
    const { accountId, tokenId } = z.object({ accountId: z.string(), tokenId: z.string() }).parse(request.params);
    await assertTokenBelongsToAccount(store, accountId, tokenId);
    const token = await store.rotateApiToken(tokenId);
    if (!token) throw new PublicApiError(404, "token_not_found", "API token was not found.");
    return sanitizeToken(token);
  });

  app.get("/admin/api/requests", async (request) => {
    const input = adminRequestQuerySchema.parse(request.query);
    return store.listRequestLogPage({
      ...input,
      type: input.type === "all" ? undefined : input.type,
      status: input.status === "all" ? undefined : input.status,
      search: input.search ?? input.query
    });
  });
  app.get("/admin/api/tasks", async (request) => {
    const input = adminTaskQuerySchema.parse(request.query);
    return store.listTaskPage({
      ...input,
      status: input.status === "all" ? undefined : input.status,
      search: input.search ?? input.query
    });
  });
  app.post("/admin/api/tasks/poll-processing", async (request) => {
    await actorFor(request);
    return gateway.pollProcessingMediaTasks();
  });
  app.get("/admin/api/usage", async (request) => {
    const { range } = usageAnalyticsQuerySchema.parse(request.query);
    return store.requestUsageAnalytics({ rangeDays: range === "all" ? undefined : Number(range) });
  });
  app.get("/admin/api/billing-ledger", async (request) => {
    const input = adminLedgerQuerySchema.parse(request.query);
    return store.listLedgerPage({ ...input, status: input.status === "all" ? undefined : input.status, search: input.search ?? input.query });
  });
  app.get("/admin/api/credit-accounts", async () => store.listCreditAccounts());
  app.get("/admin/api/pricing-rules", async () => store.listPricingRules());
  app.post("/admin/api/pricing-rules", async (request) => {
    const input = pricingRuleInputSchema.parse(request.body);
    const model = await store.getModel(input.model);
    const adapter = model ? (await store.modelAdaptersForModel(model.id)).find((item) => item.enabled && isSupportedModelAdapter(item)) : null;
    if (!model || !model.enabled || !adapter?.enabled || !isSupportedModelAdapter(adapter)) {
      throw new PublicApiError(400, "model_not_enabled", "Pricing can only be created for enabled models.");
    }
    const channels = await store.modelAdaptersForModel(model.id);
    const adapterKey = input.modelAdapterKey ?? (channels.length === 1 ? channels[0]!.adapterKey : null);
    if (!adapterKey) throw new PublicApiError(400, "pricing_channel_required", "Choose a channel model for pricing.");
    const price = { ...input, modelAdapterKey: adapterKey };
    await assertPricingRoute(store, model.modelKey, model.capability, price);
    return store.createPricingRule(normalizePricingRule(model.capability, price));
  });
  app.patch("/admin/api/pricing-rules/:ruleId", async (request) => {
    const { ruleId } = z.object({ ruleId: z.string() }).parse(request.params);
    const current = await store.getPricingRule(ruleId);
    if (!current) throw new PublicApiError(404, "pricing_rule_not_found", "Pricing rule was not found.");
    const input = pricingRulePatchSchema.parse(request.body);
    // A partial metadata update from older clients must not silently erase the model reservation.
    if (input.metadata && input.metadata.videoReserveCreditsPerSecond === undefined && current.metadata.videoReserveCreditsPerSecond !== undefined) input.metadata.videoReserveCreditsPerSecond = current.metadata.videoReserveCreditsPerSecond;
    if (input.status === "active") {
      const model = await store.getModel(current.model);
      const adapter = model ? (await store.modelAdaptersForModel(model.id)).find((item) => item.enabled && isSupportedModelAdapter(item)) : null;
      if (!model?.enabled || !adapter?.enabled) {
        throw new PublicApiError(400, "model_not_enabled", "Pricing can only be enabled for enabled models.");
      }
    }
    if (input.modelAdapterKey !== undefined && input.modelAdapterKey !== current.modelAdapterKey && current.modelAdapterKey) throw new PublicApiError(400, "pricing_link_immutable", "Create a new pricing rule to change its model or route.");
    const effective = { ...current, ...input };
    if (!effective.modelAdapterKey) {
      const model = await store.getModel(current.model);
      const channels = model ? (await store.modelAdaptersForModel(model.id)).filter((item) => item.enabled && isSupportedModelAdapter(item) && item.capability === current.capability) : [];
      if (channels.length === 1) effective.modelAdapterKey = channels[0]!.adapterKey;
    }
    await assertPricingRoute(store, current.model, current.capability, effective);
    if (!current.modelAdapterKey && effective.modelAdapterKey) input.modelAdapterKey = effective.modelAdapterKey;
    return store.updatePricingRule(ruleId, normalizePricingRulePatch(current.capability, input));
  });
  app.delete("/admin/api/pricing-rules/:ruleId", async (request) => {
    const { ruleId } = z.object({ ruleId: z.string() }).parse(request.params);
    const rule = await store.deletePricingRule(ruleId);
    if (!rule) throw new PublicApiError(404, "pricing_rule_not_found", "Pricing rule was not found.");
    return { deleted: true, rule };
  });

}

async function createCustomerGroupForAdmin(store: DatabaseStore, input: z.infer<typeof customerGroupInputSchema>) {
  try {
    return await store.createCustomerGroup(input);
  } catch (error) {
    if (error instanceof Error && error.message === "customer_group_name_exists") {
      throw new PublicApiError(409, "customer_group_name_exists", "Customer group name must be unique.");
    }
    throw error;
  }
}

async function updateCustomerGroupForAdmin(store: DatabaseStore, groupId: string, input: z.infer<typeof customerGroupPatchSchema>) {
  try {
    const group = await store.updateCustomerGroup(groupId, input);
    if (!group) throw new PublicApiError(404, "customer_group_not_found", "Customer group was not found.");
    return group;
  } catch (error) {
    if (error instanceof Error && error.message === "customer_group_name_exists") {
      throw new PublicApiError(409, "customer_group_name_exists", "Customer group name must be unique.");
    }
    throw error;
  }
}

async function deleteCustomerGroupForAdmin(store: DatabaseStore, groupId: string) {
  try {
    const group = await store.deleteCustomerGroup(groupId);
    if (!group) throw new PublicApiError(404, "customer_group_not_found", "Customer group was not found.");
    return { deleted: true, group };
  } catch (error) {
    if (error instanceof Error && error.message === "customer_group_in_use") {
      throw new PublicApiError(409, "customer_group_in_use", "Customer groups assigned to accounts cannot be deleted.");
    }
    throw error;
  }
}

async function createAccountForAdmin(store: DatabaseStore, input: z.infer<typeof accountInputSchema>) {
  await assertAssignableCustomerGroup(store, input.billingGroupId ?? null);
  return store.createAccount(input);
}

async function createCustomerForAdmin(store: DatabaseStore, billing: BillingService, input: z.infer<typeof customerInputSchema>) {
  await assertUserEmailAvailable(store, input.userEmail);
  await assertAssignableCustomerGroup(store, input.billingGroupId ?? null);
  const created = await store.transaction(async (tx) => {
    const account = await tx.createAccount({
      name: input.accountName,
      type: "customer",
      status: "active",
      billingMode: input.billingMode,
      billingGroupId: input.billingGroupId ?? null,
      metadata: {},
      initialCredits: 0
    });
    const user = await tx.createUser({
      email: input.userEmail,
      name: input.userName,
      password: input.password,
      role: "account_admin",
      accountId: account.id,
      status: "active"
    });
    return { account, user: publicUser(user) };
  });
  let credit = await store.getCreditAccount(created.account.id);
  if (input.initialCredits > 0) {
    credit = await billing.adjustCredits(created.account.id, input.initialCredits, "开户充值", {
      userId: created.user.id,
      source: "customer_create",
      idempotencyKey: `customer-opening:${created.account.id}`
    });
  }
  return { ...created, credit };
}

async function updateAccountForAdmin(store: DatabaseStore, accountId: string, input: Partial<z.infer<typeof accountInputSchema>>) {
  const current = await assertAccountExists(store, accountId);
  if (input.billingGroupId !== undefined) {
    await assertAssignableCustomerGroup(store, input.billingGroupId, current.billingGroupId);
  }
  const account = await store.updateAccount(accountId, input);
  if (!account) throw new PublicApiError(404, "account_not_found", "Account was not found.");
  return account;
}

async function adjustAccountCreditsForAdmin(
  store: DatabaseStore,
  billing: BillingService,
  accountId: string,
  input: z.infer<typeof creditAdjustmentSchema>,
  idempotencyKey?: string
) {
  await assertAccountExists(store, accountId);
  const adjusted = await billing.adjustCredits(accountId, input.amountCredits, input.reason, {
    source: "admin_balance_adjustment",
    operation: input.amountCredits > 0 ? "credit" : "debit",
    ...(idempotencyKey ? { idempotencyKey: `admin-adjust:${accountId}:${idempotencyKey}` } : {})
  });
  if (!adjusted) throw new PublicApiError(404, "credit_account_not_found", "Credit account was not found.");
  return adjusted;
}

async function assertAssignableCustomerGroup(store: DatabaseStore, groupId: string | null, currentGroupId: string | null = null) {
  if (!groupId) return null;
  const group = await store.getCustomerGroup(groupId);
  if (!group) throw new PublicApiError(400, "customer_group_not_found", "Customer group was not found.");
  if (group.status !== "active" && group.id !== currentGroupId) {
    throw new PublicApiError(400, "customer_group_disabled", "Disabled customer groups cannot accept new accounts.");
  }
  return group;
}

interface AdminActor {
  id: string | null;
  role: "super_admin" | "ops_admin";
}

async function authorizeAdmin(request: FastifyRequest, config: AppConfig, sessions: SessionService): Promise<AdminActor> {
  if (config.adminDevMode) {
    const key = request.headers["x-admin-key"];
    if (key === config.adminKey) return { id: null, role: "super_admin" };
  }
  const context = await sessions.requireRole(request, ["super_admin", "ops_admin"]);
  if (context.user.role !== "super_admin" && context.user.role !== "ops_admin") {
    throw new PublicApiError(403, "admin_forbidden", "User role cannot access this resource.");
  }
  return { id: context.user.id, role: context.user.role };
}

function sanitizeToken<T extends { tokenHash: string }>(token: T): Omit<T, "tokenHash"> {
  const { tokenHash: _tokenHash, ...rest } = token;
  return rest;
}

function sanitizeProvider<T extends { secretRef: string }>(provider: T): T {
  const config = obj((provider as unknown as {config?: unknown}).config);
  const { callbackToken: _callback, ...vod } = obj(config.vod);
  return { ...provider, ...(config.vod ? {config:{...config,vod}} : {}), secretRef: provider.secretRef ? "secret://redacted" : "" };
}

function sanitizeProviders<T extends { secretRef: string }>(providers: T[]): T[] {
  return providers.map(sanitizeProvider);
}

function providerPayload(
  input: Partial<z.infer<typeof providerInputSchema>>,
  existingSecretRef = ""
): {
  name: string;
  slug: string;
  baseUrl: string;
  authMode: "bearer" | "api_key_header" | "api_key_query" | "basic" | "custom_headers" | "tencent_tc3" | "aliyun_ak" | "volcengine_ak" | "none";
  secretRef: string;
  commonHeaders: Record<string, string>;
  commonQuery: Record<string, string>;
  config: Record<string, unknown>;
  status: "available" | "degraded" | "disabled";
} {
  const authMode = input.authMode ?? "none";
  const secretId = input.secretId?.trim() ?? "";
  const secretKey = input.secretKey?.trim() ?? "";
  const accessKeyId = input.accessKeyId?.trim() ?? "";
  const accessKeySecret = input.accessKeySecret?.trim() ?? "";
  if (authMode === "tencent_tc3" && Boolean(secretId) !== Boolean(secretKey)) {
    throw new PublicApiError(400, "tc3_credentials_incomplete", "Tencent SecretId and SecretKey must be provided together.");
  }
  if (authMode === "aliyun_ak" && Boolean(accessKeyId) !== Boolean(accessKeySecret)) {
    throw new PublicApiError(400, "aliyun_credentials_incomplete", "Alibaba AccessKey ID and AccessKey Secret must be provided together.");
  }
  if (authMode === "volcengine_ak" && Boolean(accessKeyId) !== Boolean(accessKeySecret)) {
    throw new PublicApiError(400, "volcengine_credentials_incomplete", "Volcengine AccessKey ID and AccessKey Secret must be provided together.");
  }
  const requestedImageStrategy = String(input.config?.imageStrategy ?? "");
  if ([RIGHTAPI_IMAGE_STRATEGY, "openai-images-async", OPENAI_IMAGES_SYNC_STRATEGY, VOLCENGINE_IMAGES_SYNC_STRATEGY, TIPTOTIP_IMAGES_SYNC_STRATEGY].includes(requestedImageStrategy) && authMode !== "bearer") {
    throw new PublicApiError(400, "image_provider_auth_invalid", "Bearer image channels must use Authorization Bearer authentication.");
  }
  const resolvedSecretRef =
    authMode === "tencent_tc3" && secretId && secretKey
      ? `plain:${encodeTencentTc3Credentials(secretId, secretKey)}`
      : authMode === "aliyun_ak" && accessKeyId && accessKeySecret
        ? `plain:${encodeAliyunAccessKeyCredentials(accessKeyId, accessKeySecret)}`
      : authMode === "volcengine_ak" && accessKeyId && accessKeySecret
        ? `plain:${encodeVolcengineAccessKeyCredentials(accessKeyId, accessKeySecret)}`
      : normalizeSecretRef(input.apiKey, input.secretRef, existingSecretRef);
  const secretRef = resolvedSecretRef;
  if (authMode !== "none" && !secretRef) throw new PublicApiError(400, "api_key_required", "Provider API key is required for authenticated providers.");
  const providerConfig =
    authMode === "tencent_tc3"
      ? tencentProviderConfigSchema.parse(input.config ?? {})
      : authMode === "aliyun_ak"
        ? aliyunYikeProviderConfigSchema.parse(input.config ?? {})
        : requestedImageStrategy === RIGHTAPI_IMAGE_STRATEGY
          ? rightApiProviderConfigSchema.parse(input.config ?? {})
          : requestedImageStrategy === "openai-images-async"
            ? openAiImageProviderConfigSchema.parse(input.config ?? {})
            : requestedImageStrategy === OPENAI_IMAGES_SYNC_STRATEGY
              ? openAiSyncImageProviderConfigSchema.parse(input.config ?? {})
            : requestedImageStrategy === VOLCENGINE_IMAGES_SYNC_STRATEGY
              ? volcengineSyncImageProviderConfigSchema.parse(input.config ?? {})
            : requestedImageStrategy === TIPTOTIP_IMAGES_SYNC_STRATEGY
              ? tiptotipImageProviderConfigSchema.parse(input.config ?? {})
            : input.config ?? {};
  return {
    name: input.name ?? "",
    slug: input.slug ?? "",
    baseUrl: authMode === "tencent_tc3" ? (obj(obj(providerConfig).vod).site === "international" ? "https://vod.intl.tencentcloudapi.com/" : "https://vod.tencentcloudapi.com/") : input.baseUrl ?? "",
    authMode,
    secretRef,
    commonHeaders: input.commonHeaders ?? {},
    commonQuery: input.commonQuery ?? {},
    config: providerConfig,
    status: input.status ?? "available"
  };
}

function providerPatchPayload(input: z.infer<typeof providerPatchSchema>, current: Provider): Partial<Provider> {
  const patch: Partial<Provider> = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.slug !== undefined) patch.slug = input.slug;
  if (input.baseUrl !== undefined) patch.baseUrl = input.baseUrl;
  if (input.authMode !== undefined) patch.authMode = input.authMode;
  if (input.commonHeaders !== undefined) patch.commonHeaders = input.commonHeaders;
  if (input.commonQuery !== undefined) patch.commonQuery = input.commonQuery;
  if (input.config !== undefined) patch.config = input.config;
  if (input.status !== undefined) patch.status = input.status;
  const secretId = input.secretId?.trim() ?? "";
  const secretKey = input.secretKey?.trim() ?? "";
  const accessKeyId = input.accessKeyId?.trim() ?? "";
  const accessKeySecret = input.accessKeySecret?.trim() ?? "";
  const effectiveAuthMode = patch.authMode ?? current.authMode;
  if (effectiveAuthMode === "tencent_tc3" && Boolean(secretId) !== Boolean(secretKey)) {
    throw new PublicApiError(400, "tc3_credentials_incomplete", "Tencent SecretId and SecretKey must be provided together.");
  }
  if (effectiveAuthMode === "aliyun_ak" && Boolean(accessKeyId) !== Boolean(accessKeySecret)) {
    throw new PublicApiError(400, "aliyun_credentials_incomplete", "Alibaba AccessKey ID and AccessKey Secret must be provided together.");
  }
  if (effectiveAuthMode === "volcengine_ak" && Boolean(accessKeyId) !== Boolean(accessKeySecret)) {
    throw new PublicApiError(400, "volcengine_credentials_incomplete", "Volcengine AccessKey ID and AccessKey Secret must be provided together.");
  }
  const nextSecretRef =
    effectiveAuthMode === "tencent_tc3" && secretId && secretKey
      ? `plain:${encodeTencentTc3Credentials(secretId, secretKey)}`
      : effectiveAuthMode === "aliyun_ak" && accessKeyId && accessKeySecret
        ? `plain:${encodeAliyunAccessKeyCredentials(accessKeyId, accessKeySecret)}`
        : effectiveAuthMode === "volcengine_ak" && accessKeyId && accessKeySecret
          ? `plain:${encodeVolcengineAccessKeyCredentials(accessKeyId, accessKeySecret)}`
        : normalizeSecretRef(input.apiKey, input.secretRef);
  if (nextSecretRef) patch.secretRef = nextSecretRef;
  const effectiveSecretRef = patch.secretRef ?? current.secretRef;
  if (effectiveAuthMode !== "none" && !effectiveSecretRef) {
    throw new PublicApiError(400, "api_key_required", "Provider API key is required for authenticated providers.");
  }
  const effectiveConfig = patch.config ?? current.config;
  const effectiveImageStrategy = String(effectiveConfig?.imageStrategy ?? "");
  if ([RIGHTAPI_IMAGE_STRATEGY, "openai-images-async", OPENAI_IMAGES_SYNC_STRATEGY, VOLCENGINE_IMAGES_SYNC_STRATEGY, TIPTOTIP_IMAGES_SYNC_STRATEGY].includes(effectiveImageStrategy) && effectiveAuthMode !== "bearer") {
    throw new PublicApiError(400, "image_provider_auth_invalid", "Bearer image channels must use Authorization Bearer authentication.");
  }
  if (effectiveAuthMode === "tencent_tc3") {
    if (current.authMode !== "tencent_tc3" && !secretId) {
      throw new PublicApiError(400, "tc3_credentials_incomplete", "Tencent SecretId and SecretKey are required when enabling TC3.");
    }
    patch.baseUrl = obj((patch.config ?? current.config).vod).site === "international" ? "https://vod.intl.tencentcloudapi.com/" : "https://vod.tencentcloudapi.com/";
    patch.config = tencentProviderConfigSchema.parse(patch.config ?? current.config);
  }
  if (effectiveAuthMode === "aliyun_ak") {
    if (current.authMode !== "aliyun_ak" && !(accessKeyId && accessKeySecret)) {
      throw new PublicApiError(400, "aliyun_credentials_incomplete", "Alibaba AccessKey ID and AccessKey Secret are required when enabling this channel.");
    }
    if (!patch.baseUrl && !current.baseUrl) {
      throw new PublicApiError(400, "provider_base_url_required", "Alibaba channel Base URL is required.");
    }
    patch.config = aliyunYikeProviderConfigSchema.parse(patch.config ?? current.config);
  }
  if (effectiveAuthMode === "volcengine_ak") {
    if (current.authMode !== "volcengine_ak" && !(accessKeyId && accessKeySecret)) {
      throw new PublicApiError(400, "volcengine_credentials_incomplete", "Volcengine AccessKey ID and AccessKey Secret are required when enabling this channel.");
    }
    if (!patch.baseUrl && !current.baseUrl) {
      throw new PublicApiError(400, "provider_base_url_required", "Volcengine channel Base URL is required.");
    }
  }
  if (effectiveImageStrategy === RIGHTAPI_IMAGE_STRATEGY) {
    patch.config = rightApiProviderConfigSchema.parse(effectiveConfig);
  } else if (effectiveImageStrategy === "openai-images-async") {
    patch.config = openAiImageProviderConfigSchema.parse(effectiveConfig);
  } else if (effectiveImageStrategy === OPENAI_IMAGES_SYNC_STRATEGY) {
    patch.config = openAiSyncImageProviderConfigSchema.parse(effectiveConfig);
  } else if (effectiveImageStrategy === TIPTOTIP_IMAGES_SYNC_STRATEGY) {
    patch.config = tiptotipImageProviderConfigSchema.parse(effectiveConfig);
  } else if (effectiveImageStrategy === VOLCENGINE_IMAGES_SYNC_STRATEGY) {
    patch.config = volcengineSyncImageProviderConfigSchema.parse(effectiveConfig);
  }
  return patch;
}

function normalizeSecretRef(apiKey?: string, secretRef?: string, existingSecretRef = ""): string {
  const rawApiKey = apiKey?.trim();
  if (rawApiKey) return rawApiKey.startsWith("plain:") || rawApiKey.startsWith("env:") ? rawApiKey : `plain:${rawApiKey}`;
  const rawSecretRef = secretRef?.trim();
  if (rawSecretRef && rawSecretRef !== "secret://redacted") {
    return rawSecretRef.startsWith("plain:") || rawSecretRef.startsWith("env:") ? rawSecretRef : `plain:${rawSecretRef}`;
  }
  return existingSecretRef;
}

async function createProviderForAdmin(store: DatabaseStore, input: Parameters<DatabaseStore["createProvider"]>[0]) {
  try {
    return await store.createProvider(input);
  } catch (error) {
    if (error instanceof Error && error.message === "provider_slug_exists") {
      throw new PublicApiError(409, "provider_slug_exists", "Channel identifier must be unique.");
    }
    throw error;
  }
}

async function updateProviderForAdmin(store: DatabaseStore, providerId: string, patch: Partial<Provider>) {
  try {
    return await store.updateProvider(providerId, patch);
  } catch (error) {
    if (error instanceof Error && error.message === "provider_slug_exists") {
      throw new PublicApiError(409, "provider_slug_exists", "Channel identifier must be unique.");
    }
    throw error;
  }
}

async function disableProvider(store: DatabaseStore, providerId: string): Promise<Provider> {
  const provider = await store.updateProvider(providerId, { status: "disabled" });
  if (!provider) throw new PublicApiError(404, "provider_not_found", "Provider was not found.");
  return provider;
}

function byCreatedDesc(a: { createdAt: string }, b: { createdAt: string }) {
  return Date.parse(b.createdAt) - Date.parse(a.createdAt);
}

async function createDirectPreset(
  store: DatabaseStore,
	input: {
	    providerName: string;
	    providerSlug: string;
	    baseUrl: string;
	    apiKey: string;
	    adapterKey: string;
	    modelKey: string;
	    displayName: string;
	    strategy: "anthropic-messages" | "openai-responses";
  }
) {
  const existingProvider = (await store.listProviders()).find((provider) => provider.slug === input.providerSlug);
  const provider =
    existingProvider
      ? await store.updateProvider(existingProvider.id, {
          name: input.providerName,
          baseUrl: input.baseUrl,
          authMode: "bearer",
          secretRef: normalizeSecretRef(input.apiKey),
          status: "available"
        })
      : await store.createProvider({
          name: input.providerName,
          slug: input.providerSlug,
          baseUrl: input.baseUrl,
          authMode: "bearer",
          secretRef: normalizeSecretRef(input.apiKey),
          commonHeaders: {},
          commonQuery: {},
          status: "available"
        });
  if (!provider) throw new PublicApiError(404, "provider_not_found", "Provider was not found.");
  const adapter = await store.createModelAdapter({
    providerId: provider.id,
    adapterKey: input.adapterKey,
    modelKey: input.modelKey,
    displayName: input.displayName,
    capability: "text",
    enabled: true,
    endpoint: input.strategy === "anthropic-messages" ? "/messages" : "/responses",
    method: "POST",
    parameterSchema: {},
    requestMapping: { strategy: input.strategy },
    responseMapping: {},
    poll: {},
    streaming: { mode: "pseudo" },
    rateLimit: {},
    fallback: {}
  });
  return { provider: sanitizeProvider(provider), adapter };
}

async function createModelWithChannel(store: DatabaseStore, input: z.infer<typeof modelInputSchema>) {
  try {
    return await store.transaction(async (tx) => {
      const provider = await tx.getProvider(input.channel.providerId);
      if (!provider) throw new PublicApiError(400, "provider_not_found", "Selected channel was not found.");
      await assertAssetLibraryBinding(tx, input.capability, provider, input.channel.assetLibraryId ?? null);
      const channel = normalizeModelChannel(input.capability, provider, input.channel);
      const model = await tx.createModel({
        modelKey: input.modelKey,
        displayName: input.displayName,
        capability: input.capability,
        enabled: input.enabled
      });
      await tx.createModelAdapter({
        gatewayModelId: model.id,
        providerId: channel.providerId,
        assetLibraryId: channel.assetLibraryId ?? null,
        adapterKey: await tx.getModelAdapter(model.modelKey) ? `route_${randomUUID()}` : model.modelKey,
        priority: channel.priority ?? 100,
        modelKey: channel.upstreamModelKey,
        displayName: model.displayName,
        capability: model.capability,
        enabled: model.capability === "text" ? true : model.enabled,
        endpoint: channel.endpoint,
        method: channel.method,
        parameterSchema: channel.parameterSchema,
        requestMapping: channel.requestMapping,
        responseMapping: channel.responseMapping,
        poll: channel.poll,
        streaming: {},
        rateLimit: {},
        fallback: {}
      });
      return modelCatalogItem(tx, model);
    });
  } catch (error) {
    if (error instanceof Error && error.message === "model_key_exists") {
      throw new PublicApiError(409, "model_id_exists", "Platform model ID must be unique.");
    }
    throw error;
  }
}

type ModelChannelInput = z.infer<typeof modelInputSchema>["channel"];

function normalizeModelChannel(capability: GatewayModel["capability"], provider: Provider, channel: ModelChannelInput): ModelChannelInput {
  channel = { ...channel, parameterSchema: Object.fromEntries(Object.entries(channel.parameterSchema ?? {}).filter(([key]) => key !== "reserveCreditsPerSecond")) };
  if (capability === "video" && channel.requestMapping.strategy === "volcengine-seedance") {
    if (provider.authMode !== "bearer") throw new PublicApiError(400, "seedance_auth_invalid", "Official Seedance inference requires a Bearer API Key channel.");
    return { ...channel, endpoint: "/contents/generations/tasks", method: "POST",
      requestMapping: { ...channel.requestMapping, modelPath: "$.model", referenceAssets: [{ path: "$.content[*].image_url.url", assetType: "Image" }, { path: "$.content[*].video_url.url", assetType: "Video" }, { path: "$.content[*].audio_url.url", assetType: "Audio" }] },
      responseMapping: { ...channel.responseMapping, taskIdPath: "$.id", statusPath: "$.status", outputPath: "$.content", usageOutputTokensPath: "$.usage.completion_tokens" },
      poll: { endpoint: "/contents/generations/tasks/{taskId}", method: "GET", statusPath: "$.status", outputPath: "$.content" } };
  }
  if (provider.authMode === "volcengine_ak") throw new PublicApiError(400, "inference_auth_invalid", "AK/SK control-plane channels cannot submit inference tasks.");
  const strategy = channel.requestMapping?.strategy;
  const providerImageStrategy = String(provider.config?.imageStrategy ?? "");
  if (channel.assetLibraryId && capability !== "video") {
    throw new PublicApiError(400, "asset_library_capability_mismatch", "Asset-library conversion can only be bound to video models.");
  }
  if (channel.assetLibraryId && strategy !== VOD_STRATEGY && !referenceAssetRules(channel.requestMapping ?? {}).length) {
    throw new PublicApiError(400, "reference_asset_mapping_required", "A bound video model must configure at least one reference asset path.");
  }
  if (capability !== "image" && [RIGHTAPI_IMAGE_STRATEGY, "openai-images-async", OPENAI_IMAGES_SYNC_STRATEGY, VOLCENGINE_IMAGES_SYNC_STRATEGY, TIPTOTIP_IMAGES_SYNC_STRATEGY].includes(providerImageStrategy)) {
    throw new PublicApiError(400, "provider_capability_mismatch", "Dedicated image channels can only be bound to image models.");
  }
  if (provider.authMode === "aliyun_ak" && (capability !== "video" || strategy !== "aliyun-yike-video")) {
    throw new PublicApiError(400, "provider_auth_mode_incompatible", "Alibaba AccessKey channels can only be used by Alibaba Yike video models.");
  }
  if (capability === "video" && provider.authMode === "tencent_tc3") {
    if (strategy !== VOD_STRATEGY) throw new PublicApiError(400, "video_provider_invalid", "Tencent video requires the VOD Vega strategy.");
    vodConfig(provider, false);
    const modelVersion = z.enum(vodVersions).parse(channel.requestMapping.modelVersion);
    return { ...channel, endpoint: "/", method: "POST", requestMapping: { ...channel.requestMapping, strategy: VOD_STRATEGY, modelName: "wand-vega-video", modelVersion, action: "CreateAigcVideoTask" }, responseMapping: { taskIdPath: "$.Response.TaskId" }, poll: { endpoint: "/", method: "POST", action: "DescribeTaskDetail" } };
  }
  if (strategy === VOD_STRATEGY) throw new PublicApiError(400, "video_provider_invalid", "VOD Vega requires Tencent TC3 authentication.");
  if (capability === "video" && channel.requestMapping?.strategy === "aliyun-yike-video") {
    if (provider.authMode !== "aliyun_ak") {
      throw new PublicApiError(400, "video_provider_invalid", "Alibaba Yike video models must use an Alibaba AccessKey channel.");
    }
    aliyunYikeProviderConfigSchema.parse(provider.config);
    const requestMapping = channel.requestMapping ?? {};
    const responseMapping = channel.responseMapping ?? {};
    const poll = channel.poll ?? {};
    return {
      ...channel,
      endpoint: configuredString(channel.endpoint, "/"),
      method: "POST",
      requestMapping: {
        ...requestMapping,
        strategy: "aliyun-yike-video",
        modelPath: "$.Model",
        action: "SubmitVideoGenerationJob"
      },
      responseMapping: {
        ...responseMapping,
        taskIdPath: "$.JobId",
        statusPath: "$.VideoGenerationJob.Status",
        outputPath: "$.VideoGenerationJob.Output",
        errorPath: "$.VideoGenerationJob.ErrorMessage"
      },
      poll: {
        ...poll,
        mode: "on_demand",
        endpoint: configuredString(poll.endpoint, channel.endpoint || "/"),
        method: "POST",
        action: "GetVideoGenerationJob",
        taskIdPath: "$.JobId",
        statusPath: "$.VideoGenerationJob.Status",
        outputPath: "$.VideoGenerationJob.Output",
        errorPath: "$.VideoGenerationJob.ErrorMessage",
        processingStatuses: ["created", "queuing", "executing"],
        successStatuses: ["finished"],
        failureStatuses: ["failed", "failure", "canceled", "cancelled", "aborted"]
      }
    };
  }
  if (capability !== "image") return channel;
  const mapping = channel.requestMapping ?? {};
  if (mapping.strategy === "tencent-vod-aigc-image") {
    if (provider.authMode !== "tencent_tc3") {
      throw new PublicApiError(400, "image_provider_invalid", "Tencent image models must use a Tencent VOD TC3 channel.");
    }
    tencentProviderConfigSchema.parse(provider.config);
    const preset = findTencentImageModelPreset(mapping.modelName, mapping.modelVersion);
    if (!preset) {
      throw new PublicApiError(400, "image_model_version_unsupported", "The Tencent ModelName and ModelVersion combination is not supported.", {
        allowed: TENCENT_IMAGE_MODEL_PRESETS.map((item) => ({ modelName: item.modelName, modelVersion: item.modelVersion }))
      });
    }
    const quantity = imageQuantityConfig(mapping.quantity, preset.quantity);
    return {
      ...channel,
      upstreamModelKey: `${preset.modelName}:${preset.modelVersion}`,
      endpoint: "/",
      method: "POST",
      parameterSchema: { ...channel.parameterSchema, ...tencentImageParameterSchema(preset) },
      requestMapping: {
        ...mapping,
        strategy: "tencent-vod-aigc-image",
        action: "CreateAigcImageTask",
        modelName: preset.modelName,
        modelVersion: preset.modelVersion,
        quantity
      },
      responseMapping: {
        ...channel.responseMapping,
        taskIdPath: "$.Response.TaskId"
      },
      poll: {
        ...channel.poll,
        mode: "on_demand",
        endpoint: "/",
        method: "POST",
        action: "DescribeTaskDetail",
        statusPath: "$.Response.Status",
        outputPath: "$.Response.AigcImageTask.Output.FileInfos"
      }
    };
  }

  if (mapping.strategy === RIGHTAPI_IMAGE_STRATEGY) {
    if (provider.authMode !== "bearer" || providerImageStrategy !== RIGHTAPI_IMAGE_STRATEGY) {
      throw new PublicApiError(400, "image_provider_invalid", "RightAPI image models must use a dedicated RightAPI Bearer channel.");
    }
    rightApiProviderConfigSchema.parse(provider.config);
    const quantity = openAiImageQuantityConfig(mapping.quantity);
    const referenceImages = rightApiReferenceImagesConfig(mapping.referenceImages);
    return {
      ...channel,
      endpoint: "/draw/v1/images/generations",
      method: "POST",
      parameterSchema: {
        ...channel.parameterSchema,
        maxOutputImages: quantity.max,
        maxReferenceImages: referenceImages.max
      },
      requestMapping: {
        ...mapping,
        strategy: RIGHTAPI_IMAGE_STRATEGY,
        modelPath: "$.model",
        quantity,
        referenceImages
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
        mode: "on_demand",
        endpoint: "/v1/tasks/{taskId}",
        method: "GET",
        statusPath: "$.status",
        outputPath: "$.data",
        errorPath: "$.error.message",
        successStatuses: ["completed", "succeeded", "success", "done"],
        failureStatuses: ["failed", "error", "aborted", "canceled", "cancelled"]
      }
    };
  }

  if (mapping.strategy === OPENAI_IMAGES_SYNC_STRATEGY) {
    if (provider.authMode !== "bearer" || providerImageStrategy !== OPENAI_IMAGES_SYNC_STRATEGY) {
      throw new PublicApiError(400, "image_provider_invalid", "Synchronous OpenAI image models must use a dedicated Bearer channel.");
    }
    openAiSyncImageProviderConfigSchema.parse(provider.config);
    const configuredReferenceMax = mapping.max;
    const maxReferenceImages = configuredReferenceMax == null
      ? null
      : positiveIntegerOrError(configuredReferenceMax, "image_reference_mapping_invalid", "Platform reference image limit must be a positive integer.");
    return {
      ...channel,
      endpoint: "/images/generations",
      method: "POST",
      upstreamModelKey: "gpt-image-2",
      parameterSchema: maxReferenceImages == null
        ? (({ maxReferenceImages: _maxReferenceImages, ...rest }) => ({ ...rest, maxOutputImages: 1 }))(channel.parameterSchema)
        : { ...channel.parameterSchema, maxOutputImages: 1, maxReferenceImages },
      requestMapping: { ...mapping, strategy: OPENAI_IMAGES_SYNC_STRATEGY, modelPath: "$.model", quantity: { default: 1, max: 1, reserveStrategy: "fixed" }, referenceImages: maxReferenceImages == null ? {} : { max: maxReferenceImages } },
      responseMapping: { ...channel.responseMapping, outputPath: "$.data", taskIdPath: "$.id" },
      poll: { mode: "none" }
    };
  }
  if (mapping.strategy === TIPTOTIP_IMAGES_SYNC_STRATEGY) {
    if (provider.authMode !== "bearer" || providerImageStrategy !== TIPTOTIP_IMAGES_SYNC_STRATEGY) {
      throw new PublicApiError(400, "image_provider_invalid", "Tiptotip image models must use a dedicated Bearer channel.");
    }
    tiptotipImageProviderConfigSchema.parse(provider.config);
    const quantity = openAiImageQuantityConfig(mapping.quantity);
    const references = mapping.referenceImages && typeof mapping.referenceImages === "object" && !Array.isArray(mapping.referenceImages)
      ? mapping.referenceImages as Record<string, unknown> : {};
    const maxReferences = positiveIntegerOrError(references.max ?? 8, "image_reference_mapping_invalid", "Maximum reference image count must be a positive integer.");
    if (maxReferences > 32) throw new PublicApiError(400, "image_reference_mapping_invalid", "Maximum reference image count cannot exceed 32.");
    return {
      ...channel,
      endpoint: "/images/generations",
      method: "POST",
      parameterSchema: { ...channel.parameterSchema, maxOutputImages: quantity.max, maxReferenceImages: maxReferences },
      requestMapping: { ...mapping, strategy: TIPTOTIP_IMAGES_SYNC_STRATEGY, modelPath: "$.model", quantity, referenceImages: { path: "$.image", format: "string_or_array", max: maxReferences } },
      responseMapping: { outputPath: "$.data" },
      poll: { mode: "none" }
    };
  }
  if (mapping.strategy === VOLCENGINE_IMAGES_SYNC_STRATEGY) {
    if (provider.authMode !== "bearer" || providerImageStrategy !== VOLCENGINE_IMAGES_SYNC_STRATEGY) {
      throw new PublicApiError(400, "image_provider_invalid", "Volcengine Ark image models must use a dedicated Bearer channel.");
    }
    volcengineSyncImageProviderConfigSchema.parse(provider.config);
    const quantity = openAiImageQuantityConfig(mapping.quantity);
    const references = mapping.referenceImages && typeof mapping.referenceImages === "object" && !Array.isArray(mapping.referenceImages)
      ? mapping.referenceImages as Record<string, unknown>
      : {};
    const referenceMax = positiveIntegerOrError(
      references.max ?? 14,
      "image_reference_mapping_invalid",
      "Maximum reference image count must be a positive integer."
    );
    return {
      ...channel,
      endpoint: "/images/generations",
      method: "POST",
      parameterSchema: {
        ...channel.parameterSchema,
        maxOutputImages: quantity.max,
        maxReferenceImages: referenceMax
      },
      requestMapping: {
        ...mapping,
        strategy: VOLCENGINE_IMAGES_SYNC_STRATEGY,
        modelPath: "$.model",
        quantity: { ...quantity, path: "", reserveStrategy: "max" },
        referenceImages: { path: "$.image", format: "string_or_array", max: referenceMax }
      },
      responseMapping: { outputPath: "$.data" },
      poll: { mode: "none" }
    };
  }
  if (mapping.strategy !== "openai-images-async") {
    throw new PublicApiError(400, "image_adapter_invalid", "Image models must use a supported image strategy.");
  }
  if (provider.authMode === "tencent_tc3") {
    throw new PublicApiError(400, "image_provider_invalid", "OpenAI-compatible image models cannot use a Tencent TC3 channel.");
  }
  if (provider.authMode !== "bearer" || providerImageStrategy !== "openai-images-async") {
    throw new PublicApiError(400, "image_provider_invalid", "OpenAI-compatible image models must use a dedicated generic Bearer image channel.");
  }
  const quantity = openAiImageQuantityConfig(mapping.quantity);
  const referenceImages = openAiReferenceImagesConfig(mapping.referenceImages);
  const responseMapping = channel.responseMapping ?? {};
  const poll = channel.poll ?? {};
  return {
    ...channel,
    endpoint: configuredString(channel.endpoint, "/images/generations"),
    method: "POST",
    parameterSchema: {
      ...channel.parameterSchema,
      maxOutputImages: quantity.max
    },
    requestMapping: {
      ...mapping,
      strategy: "openai-images-async",
      modelPath: "$.model",
      quantity,
      referenceImages
    },
    responseMapping: {
      ...responseMapping,
      taskIdPath: configuredString(responseMapping.taskIdPath, "$.task_id"),
      taskIdFallbackPath: configuredString(responseMapping.taskIdFallbackPath, "$.id"),
      statusPath: configuredString(responseMapping.statusPath, "$.status"),
      outputPath: configuredString(responseMapping.outputPath, "$.data"),
      errorPath: configuredString(responseMapping.errorPath, "$.error.message"),
      successStatuses: configuredStringArray(responseMapping.successStatuses, ["completed", "succeeded", "success", "done"]),
      failureStatuses: configuredStringArray(responseMapping.failureStatuses, ["failed", "error", "aborted", "canceled", "cancelled"])
    },
    poll: {
      ...poll,
      mode: "on_demand",
      endpoint: configuredString(poll.endpoint, "/images/{taskId}"),
      method: String(poll.method ?? "GET").toUpperCase() === "POST" ? "POST" : "GET",
      taskIdPath: configuredString(poll.taskIdPath, "$.task_id"),
      statusPath: configuredString(poll.statusPath, "$.status"),
      outputPath: configuredString(poll.outputPath, "$.data"),
      errorPath: configuredString(poll.errorPath, "$.error.message"),
      successStatuses: configuredStringArray(poll.successStatuses, ["completed", "succeeded", "success", "done"]),
      failureStatuses: configuredStringArray(poll.failureStatuses, ["failed", "error", "aborted", "canceled", "cancelled"])
    }
  };
}

async function assertAssetLibraryBinding(
  store: DatabaseStore,
  capability: GatewayModel["capability"],
  provider: Provider,
  assetLibraryId: string | null
): Promise<void> {
  if (!assetLibraryId) return;
  if (capability !== "video") {
    throw new PublicApiError(400, "asset_library_capability_mismatch", "Asset-library conversion can only be bound to video models.");
  }
  const library = await store.getAssetLibrary(assetLibraryId);
  if (!library) throw new PublicApiError(400, "asset_library_not_found", "Selected asset library was not found.");
  if (!library.enabled) throw new PublicApiError(400, "asset_library_disabled", "The selected asset library is disabled.");
  const assetProvider = await store.getProvider(library.providerId);
  if (!assetProvider) throw new PublicApiError(400, "asset_provider_invalid", "The selected asset library channel was not found.");
  if (assetProvider.status === "disabled") {
    throw new PublicApiError(400, "asset_provider_disabled", "The selected asset conversion channel is disabled.");
  }
  if (assetProvider.authMode === "volcengine_ak" && (!assetProvider.config.upstreamAccountKey || provider.config.upstreamAccountKey !== assetProvider.config.upstreamAccountKey || String(provider.config.projectName ?? "default") !== library.upstreamProjectName)) {
    throw new PublicApiError(400, "asset_account_project_mismatch", "Inference and control-plane channels must use the same upstream account and project.");
  }
  if (assetProvider.authMode === "tencent_tc3") {
    if (provider.authMode !== "tencent_tc3" || vodScope(assetProvider) !== vodScope(provider)) throw new PublicApiError(400, "asset_account_project_mismatch", "VOD inference and material libraries must have the same site, account and SubAppId.");
    return;
  }
  if (assetProvider.authMode === "aliyun_ak") {
    throw new PublicApiError(400, "asset_provider_invalid", "The selected channel authentication mode cannot be used for reference-asset conversion.");
  }
}

async function assertProviderBindingCompatibility(store: DatabaseStore, current: Provider, patch: Partial<Provider>): Promise<void> {
  if (current.authMode === "tencent_tc3" && current.config.vod) {
    const next = { ...current, ...patch };
    if (next.authMode !== "tencent_tc3" || vodScope(current) !== vodScope(next)) throw new PublicApiError(409, "vod_scope_immutable", "Create another channel to change a VOD upstream account, site or application.");
  }
  const nextAuthMode = patch.authMode ?? current.authMode;
  const nextConfig = patch.config ?? current.config;
  const currentImageStrategy = String(current.config?.imageStrategy ?? "");
  const nextImageStrategy = String(nextConfig?.imageStrategy ?? "");
  // A provider config patch replaces the config object. Only enforce image
  // strategy compatibility when the strategy is explicitly supplied, or when
  // the provider is already a dedicated image channel whose strategy must be
  // preserved by any config replacement.
  const imageStrategyRequested =
    patch.config !== undefined && Object.prototype.hasOwnProperty.call(patch.config, "imageStrategy");
  const shouldValidateImageStrategy =
    imageStrategyRequested || [RIGHTAPI_IMAGE_STRATEGY, "openai-images-async", OPENAI_IMAGES_SYNC_STRATEGY, VOLCENGINE_IMAGES_SYNC_STRATEGY, TIPTOTIP_IMAGES_SYNC_STRATEGY].includes(currentImageStrategy);
  const bindings = (await store.listModelAdapters()).filter((adapter) => adapter.providerId === current.id);
  const hasYikeBinding = bindings.some((adapter) => adapter.requestMapping?.strategy === "aliyun-yike-video");
  const hasNonYikeBinding = bindings.some((adapter) => adapter.requestMapping?.strategy !== "aliyun-yike-video");
  const imageStrategies = new Set(
    bindings
      .filter((adapter) => adapter.capability === "image")
      .map((adapter) => String(adapter.requestMapping?.strategy ?? ""))
  );
  if (hasYikeBinding && nextAuthMode !== "aliyun_ak") {
    throw new PublicApiError(409, "provider_auth_mode_in_use", "This channel is bound to Alibaba Yike video models and must keep Alibaba AccessKey authentication.");
  }
  if (nextAuthMode === "aliyun_ak" && hasNonYikeBinding) {
    throw new PublicApiError(409, "provider_auth_mode_in_use", "A channel with non-Yike model bindings cannot be changed to Alibaba AccessKey authentication.");
  }
  if (shouldValidateImageStrategy && imageStrategies.size > 0 && [...imageStrategies].some((strategy) => strategy !== nextImageStrategy)) {
    throw new PublicApiError(409, "provider_image_strategy_in_use", "This channel's image strategy is fixed while image models are bound to it.");
  }
  if (shouldValidateImageStrategy && [RIGHTAPI_IMAGE_STRATEGY, "openai-images-async", OPENAI_IMAGES_SYNC_STRATEGY, VOLCENGINE_IMAGES_SYNC_STRATEGY, TIPTOTIP_IMAGES_SYNC_STRATEGY].includes(nextImageStrategy)) {
    const incompatible = bindings.some(
      (adapter) => adapter.capability !== "image" || String(adapter.requestMapping?.strategy ?? "") !== nextImageStrategy
    );
    if (incompatible) {
      throw new PublicApiError(409, "provider_image_strategy_in_use", "A dedicated image channel cannot be reused by another model strategy.");
    }
  }
}

function openAiImageQuantityConfig(value: unknown) {
  const input = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const defaultQuantity = positiveInteger(input.default, 1);
  const maxQuantity = positiveInteger(input.max, 4);
  if (maxQuantity < defaultQuantity || maxQuantity > 32) {
    throw new PublicApiError(400, "image_quantity_invalid", "Image output count must be between the default count and 32.");
  }
  return { path: "$.n", default: defaultQuantity, max: maxQuantity, reserveStrategy: "requested" as const };
}

function openAiReferenceImagesConfig(value: unknown) {
  const input = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const path = configuredString(input.path, "$.reference_images");
  if (!path.startsWith("$.") || path === "$.model") {
    throw new PublicApiError(400, "image_reference_mapping_invalid", "Reference image path must be a JSONPath and cannot replace the model field.");
  }
  if (input.format === "data_url_array") {
    throw new PublicApiError(
      400,
      "image_reference_mapping_invalid",
      "Base64 Data URL conversion is only available through the dedicated RightAPI image strategy."
    );
  }
  const format = ["string_array", "url_object_array", "single_string"].includes(String(input.format)) ? String(input.format) : "string_array";
  const configuredMax = positiveInteger(input.max, 8);
  if (configuredMax > 32) {
    throw new PublicApiError(400, "image_reference_mapping_invalid", "Reference image count cannot exceed 32.");
  }
  const maxBytesPerImage = boundedPositiveInteger(input.maxBytesPerImage, 10 * 1024 * 1024, 20 * 1024 * 1024);
  const maxTotalBytes = boundedPositiveInteger(input.maxTotalBytes, 24 * 1024 * 1024, 32 * 1024 * 1024);
  const fetchTimeoutMs = boundedPositiveInteger(input.fetchTimeoutMs, 15_000, 60_000);
  return {
    path,
    format,
    max: format === "single_string" ? 1 : configuredMax,
    maxBytesPerImage,
    maxTotalBytes,
    fetchTimeoutMs
  };
}

function rightApiReferenceImagesConfig(value: unknown) {
  const input = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const maximum = positiveInteger(input.max, 8);
  if (maximum > 32) {
    throw new PublicApiError(400, "image_reference_mapping_invalid", "RightAPI reference image count cannot exceed 32.");
  }
  const maxBytesPerImage = boundedPositiveInteger(input.maxBytesPerImage, 10 * 1024 * 1024, 20 * 1024 * 1024);
  const maxTotalBytes = boundedPositiveInteger(input.maxTotalBytes, 24 * 1024 * 1024, 32 * 1024 * 1024);
  const fetchTimeoutMs = boundedPositiveInteger(input.fetchTimeoutMs, 15_000, 60_000);
  if (maxTotalBytes < maxBytesPerImage) {
    throw new PublicApiError(400, "image_reference_mapping_invalid", "The total reference image limit cannot be smaller than the per-image limit.");
  }
  return {
    path: "$.image",
    format: "data_url_array",
    max: maximum,
    maxBytesPerImage,
    maxTotalBytes,
    fetchTimeoutMs
  };
}

function configuredString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function configuredStringArray(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback;
  const items = value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim().toLowerCase());
  return items.length ? items : fallback;
}

function imageQuantityConfig(
  value: unknown,
  preset: { path: string; default: number; max: number; reserveStrategy: "requested" | "max" }
) {
  const input = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const reserveStrategy = input.reserveStrategy === "max" ? "max" : input.reserveStrategy === "requested" ? "requested" : preset.reserveStrategy;
  const defaultQuantity = positiveInteger(input.default, preset.default);
  const maxQuantity = positiveInteger(input.max, preset.max);
  if (maxQuantity < defaultQuantity || maxQuantity > 32) {
    throw new PublicApiError(400, "image_quantity_invalid", "Image reservation maximum must be between the default count and 32.");
  }
  if (preset.reserveStrategy === "max" && reserveStrategy !== "max") {
    throw new PublicApiError(400, "image_quantity_strategy_invalid", "This model has no reliable output-count field and must reserve its configured maximum.");
  }
  if (preset.reserveStrategy === "requested" && maxQuantity > preset.max) {
    throw new PublicApiError(400, "image_quantity_invalid", `This model supports at most ${preset.max} output images.`);
  }
  return {
    path: reserveStrategy === "requested" ? "$.OutputConfig.OutputImageCount" : "",
    default: defaultQuantity,
    max: maxQuantity,
    reserveStrategy
  };
}

function normalizePricingRule(capability: GatewayModel["capability"], input: z.infer<typeof pricingRuleInputSchema>) {
  if (capability === "text") return { ...input, capability, pricingMode: "token" as const, settingMultipliers: {} };
  if (capability === "image") {
    return { ...input, capability, pricingMode: "unit" as const, billingUnit: "image" as const };
  }
  return { ...input, capability, pricingMode: input.pricingMode ?? "unit" as const };
}

function normalizePricingRulePatch(capability: GatewayModel["capability"], input: z.infer<typeof pricingRulePatchSchema>) {
  if (capability === "text") return { ...input, pricingMode: "token" as const, settingMultipliers: {} };
  if (capability === "image") return { ...input, pricingMode: "unit" as const, billingUnit: "image" as const };
  return { ...input, pricingMode: input.pricingMode };
}

function positiveInteger(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function positiveIntegerOrError(value: unknown, code: string, message: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new PublicApiError(400, code, message);
  return number;
}

function boundedPositiveInteger(value: unknown, fallback: number, maximum: number): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number <= maximum ? number : fallback;
}

async function modelCatalog(store: DatabaseStore) {
  const [models, adapters, providers, rules] = await Promise.all([
    store.listModels(), store.listModelAdaptersFresh(), store.listProvidersFresh(), store.listPricingRules()
  ]);
  return models.sort(byCreatedDesc).map((model) => modelCatalogItemFromRecords(
    model, adapters.filter((adapter) => adapter.gatewayModelId === model.id), providers,
    null, rules
  ));
}

async function modelCatalogItem(store: DatabaseStore, model: GatewayModel) {
  const [adapters, providers, pricing, rules] = await Promise.all([
    store.listModelAdaptersFresh().then((adapters) => adapters.filter((adapter) => adapter.gatewayModelId === model.id)), store.listProvidersFresh(), store.findActivePricing(model.modelKey, model.capability), store.listPricingRules()
  ]);
  return modelCatalogItemFromRecords(model, adapters, providers, pricing, rules);
}

function modelCatalogItemFromRecords(model: GatewayModel, adapters: ModelAdapter[], providers: Provider[], pricing: PricingRule | null, rules: PricingRule[] = []) {
  const channels = adapters.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).map((adapter) => ({
    pricing: rules.find((rule) => rule.status === "active" && rule.modelAdapterKey === adapter.adapterKey && rule.model === model.modelKey) ?? null,
    ...adapter, upstreamModelKey: adapter.modelKey,
    provider: providers.find((provider) => provider.id === adapter.providerId)
      ? sanitizeProvider(providers.find((provider) => provider.id === adapter.providerId)!) : null
  }));
  const channel = channels.find((item) => item.enabled && item.provider && item.provider.status !== "disabled" && item.pricing)
    ?? channels.find((item) => item.enabled && item.provider && item.provider.status !== "disabled") ?? channels[0] ?? null;
  return {
    ...model, adapterKey: model.modelKey, upstreamModelKey: channel?.upstreamModelKey ?? null,
    provider: channel?.provider ?? null, channel, channels,
    routingMode: "priority",
    pricing: channel?.pricing ?? null, pricingStatus: channel?.pricing ? "priced" : "missing"
  };
}

async function disableLegacyModelChannel(store: DatabaseStore, adapterKey: string) {
  const channel = await store.getModelAdapter(adapterKey);
  const model = channel ? await store.modelById(channel.gatewayModelId) : null;
  if (!channel || !model) throw new PublicApiError(404, "model_not_found", "Model was not found.");
  const disabled = await store.updateModel(model.modelKey, { enabled: false });
  return disabled ? modelCatalogItem(store, disabled) : null;
}

async function createLegacyModelChannel(store: DatabaseStore, input: z.infer<typeof adapterInputSchema>) {
  try {
    const provider = await store.getProvider(input.providerId);
    if (!provider) throw new Error("provider_not_found");
    await assertAssetLibraryBinding(store, input.capability, provider, input.assetLibraryId ?? null);
    const channel = normalizeModelChannel(input.capability, provider, {
      providerId: input.providerId,
      upstreamModelKey: input.modelKey,
      endpoint: input.endpoint,
      method: input.method,
      parameterSchema: input.parameterSchema,
      requestMapping: input.requestMapping,
      responseMapping: input.responseMapping,
      poll: input.poll,
      assetLibraryId: input.assetLibraryId ?? null
    });
    return await store.createModelAdapter({
      ...input,
          providerId: channel.providerId,
          assetLibraryId: channel.assetLibraryId ?? null,
      modelKey: channel.upstreamModelKey,
      endpoint: channel.endpoint,
      method: channel.method,
      parameterSchema: channel.parameterSchema,
      requestMapping: channel.requestMapping,
      responseMapping: channel.responseMapping,
      poll: channel.poll
    });
  } catch (error) {
    if (error instanceof Error && ["model_key_exists", "adapter_key_exists", "model_channel_mapping_exists"].includes(error.message)) {
      throw new PublicApiError(409, "model_id_exists", "Platform model ID must be unique and can only have one channel.");
    }
    if (error instanceof Error && error.message === "provider_not_found") {
      throw new PublicApiError(400, "provider_not_found", "Selected channel was not found.");
    }
    if (error instanceof Error && error.message === "model_channel_key_mismatch") {
      throw new PublicApiError(400, "model_channel_key_mismatch", "Channel key must equal the platform model ID.");
    }
    throw error;
  }
}

async function updateLegacyModelChannel(store: DatabaseStore, adapterKey: string, input: Partial<z.infer<typeof adapterInputSchema>>) {
  const channel = await store.getModelAdapter(adapterKey);
  const currentModel = channel ? await store.modelById(channel.gatewayModelId) : null;
  if (!channel || !currentModel) throw new PublicApiError(404, "model_not_found", "Model was not found.");
  if (input.capability && input.capability !== currentModel.capability) {
    throw new PublicApiError(400, "model_capability_immutable", "Model capability cannot be changed.");
  }

  const target = input.gatewayModelId ? await store.modelById(input.gatewayModelId) : currentModel;
  if (!target) throw new PublicApiError(404, "model_not_found", "Target platform model was not found.");
  if (target.capability !== currentModel.capability) throw new PublicApiError(400, "model_capability_mismatch", "Target platform model must have the same capability.");
  const model =
    target.id === currentModel.id && (input.displayName !== undefined || input.enabled !== undefined)
      ? await store.updateModel(currentModel.modelKey, {
          displayName: input.displayName ?? currentModel.displayName,
          enabled: input.enabled ?? currentModel.enabled
        })
      : target;
  if (!model) throw new PublicApiError(404, "model_not_found", "Model was not found.");
  const patch: Partial<ModelAdapter> = { gatewayModelId: target.id };
  if (input.enabled !== undefined) patch.enabled = input.enabled;
  if (input.providerId !== undefined) patch.providerId = input.providerId;
  if (input.assetLibraryId !== undefined) patch.assetLibraryId = input.assetLibraryId;
  if (input.modelKey !== undefined) patch.modelKey = input.modelKey;
  if (input.endpoint !== undefined) patch.endpoint = input.endpoint;
  if (input.method !== undefined) patch.method = input.method;
  if (input.parameterSchema !== undefined) patch.parameterSchema = input.parameterSchema;
  if (input.requestMapping !== undefined) patch.requestMapping = input.requestMapping;
  if (input.responseMapping !== undefined) patch.responseMapping = input.responseMapping;
  if (input.poll !== undefined) patch.poll = input.poll;
  if (input.streaming !== undefined) patch.streaming = input.streaming;
  if (input.rateLimit !== undefined) patch.rateLimit = input.rateLimit;
  if (input.fallback !== undefined) patch.fallback = input.fallback;

  if (currentModel.capability !== "text") {
    const provider = await store.getProvider(patch.providerId ?? channel.providerId);
    if (!provider) throw new PublicApiError(400, "provider_not_found", "Selected channel was not found.");
    const assetLibraryId = patch.assetLibraryId !== undefined ? patch.assetLibraryId : channel.assetLibraryId ?? null;
    await assertAssetLibraryBinding(store, currentModel.capability, provider, assetLibraryId);
    const normalized = normalizeModelChannel(currentModel.capability, provider, {
      providerId: patch.providerId ?? channel.providerId,
      upstreamModelKey: patch.modelKey ?? channel.modelKey,
      endpoint: patch.endpoint ?? channel.endpoint,
      method: patch.method ?? channel.method,
      parameterSchema: patch.parameterSchema ?? channel.parameterSchema,
      requestMapping: patch.requestMapping ?? channel.requestMapping,
      responseMapping: patch.responseMapping ?? channel.responseMapping,
      poll: patch.poll ?? channel.poll,
      assetLibraryId
    });
    patch.providerId = normalized.providerId;
    patch.modelKey = normalized.upstreamModelKey;
    patch.endpoint = normalized.endpoint;
    patch.method = normalized.method;
    patch.parameterSchema = normalized.parameterSchema;
    patch.requestMapping = normalized.requestMapping;
    patch.responseMapping = normalized.responseMapping;
    patch.poll = normalized.poll;
  }

  try {
    await store.updateModelAdapter(adapterKey, patch);
  } catch (error) {
    if (error instanceof Error && error.message === "provider_not_found") {
      throw new PublicApiError(400, "provider_not_found", "Selected channel was not found.");
    }
    throw error;
  }
  return modelCatalogItem(store, model);
}

async function customerSummary(store: DatabaseStore, accountId: string, ledgerQuery: z.infer<typeof customerDetailQuerySchema>) {
  const [account, credit, allUsers, tokens, requests, tasks, ledgerPage, usageBuckets] = await Promise.all([
    store.getAccount(accountId),
    store.getCreditAccount(accountId),
    store.listUsers(),
    store.listApiTokens(accountId),
    store.listRequestLogs(accountId, 50),
    store.listTasks(accountId, 50),
    store.listLedgerPage({ accountId, status: "applied", limit: ledgerQuery.ledgerLimit, cursor: ledgerQuery.ledgerCursor }),
    store.listUsageBuckets(accountId)
  ]);
  if (!account) throw new PublicApiError(404, "account_not_found", "Account was not found.");
  const billingGroup = account.billingGroupId ? await store.getCustomerGroup(account.billingGroupId) : null;
  const users = allUsers.filter((user) => user.accountId === accountId).map(publicUser).sort(byCreatedDesc);
  const sanitizedTokens = tokens.map(sanitizeToken).sort(byCreatedDesc);
  const currentMonth = new Date().toISOString().slice(0, 7);
  const monthBuckets = usageBuckets.filter((bucket) => bucket.bucketType === "month" && bucket.bucketKey === currentMonth);
  const usageSummary = {
    requests: monthBuckets.reduce((sum, bucket) => sum + bucket.requestCount, 0),
    reservedCredits: monthBuckets.reduce((sum, bucket) => sum + bucket.reservedCredits, 0),
    capturedCredits: monthBuckets.reduce((sum, bucket) => sum + bucket.capturedCredits, 0)
  };
  return { account, billingGroup, credit, users, tokens: sanitizedTokens, requests, tasks, ledger: ledgerPage.items, ledgerPageInfo: ledgerPage.pageInfo, ledgerSummary: ledgerPage.summary, usageSummary };
}

async function assertActiveAccount(store: DatabaseStore, accountId: string) {
  const account = await assertAccountExists(store, accountId);
  if (account.status !== "active") throw new PublicApiError(400, "account_inactive", "API tokens can only be managed for active accounts.");
  return account;
}

async function assertAccountExists(store: DatabaseStore, accountId: string) {
  const account = await store.getAccount(accountId);
  if (!account) throw new PublicApiError(404, "account_not_found", "Account was not found.");
  return account;
}

async function assertTokenBelongsToAccount(store: DatabaseStore, accountId: string, tokenId: string) {
  await assertAccountExists(store, accountId);
  const token = await store.getApiToken(tokenId);
  if (!token) throw new PublicApiError(404, "token_not_found", "API token was not found.");
  if (token.accountId !== accountId) throw new PublicApiError(404, "token_not_found", "API token was not found.");
  return token;
}

async function updateUserForAdmin(store: DatabaseStore, userId: string, input: Partial<z.infer<typeof userInputSchema>>, actor: AdminActor) {
  const current = await store.getUser(userId);
  if (!current) throw new PublicApiError(404, "user_not_found", "User was not found.");
  assertUserManagementPermission(actor, current.role, input.role);
  if (actor.id === userId && (input.status === "disabled" || input.role === "account_admin")) {
    throw new PublicApiError(400, "cannot_disable_self", "不能停用当前登录账号或将自己改为客户登录账号。");
  }
  if (input.email) await assertUserEmailAvailable(store, input.email, userId);
  const nextRole = input.role ?? current.role;
  const nextAccountId = input.accountId !== undefined ? input.accountId : current.accountId;
  await assertUserAccountBinding(store, nextRole, nextAccountId, current.id);
  const activeSuperAdmins = (await store.listUsers()).filter((user) => user.role === "super_admin" && user.status === "active");
  const removesLastSuperAdmin =
    current.role === "super_admin" &&
    current.status === "active" &&
    activeSuperAdmins.length <= 1 &&
    (input.role !== undefined && input.role !== "super_admin" || input.status === "disabled");
  if (removesLastSuperAdmin) {
    throw new PublicApiError(400, "last_super_admin", "至少需要保留一个启用的超级管理员。");
  }
  const normalizedInput = nextRole === "account_admin" ? input : { ...input, accountId: null };
  let user;
  try {
    user = await store.updateUser(userId, normalizedInput);
  } catch (error) {
    if (error instanceof Error && error.message === "customer_login_exists") {
      throw new PublicApiError(409, "customer_login_exists", "每个客户只能有一个登录账号，请编辑或重置现有账号。");
    }
    throw error;
  }
  if (!user) throw new PublicApiError(404, "user_not_found", "User was not found.");
  if (input.password) await store.deleteSessionsForUser(userId);
  return user;
}

function assertUserManagementPermission(actor: AdminActor, currentRole: AdminRole | null, requestedRole?: AdminRole) {
  if (actor.role === "super_admin") return;
  if ((currentRole && currentRole !== "account_admin") || (requestedRole && requestedRole !== "account_admin")) {
    throw new PublicApiError(403, "ops_user_management_forbidden", "运营管理员只能创建和维护客户登录账号。");
  }
}

async function assertUserEmailAvailable(store: DatabaseStore, email: string, ignoredUserId?: string) {
  const normalized = email.trim().toLowerCase();
  const existing = await store.findUserByEmail(normalized);
  if (existing?.id === ignoredUserId) return;
  if (existing) throw new PublicApiError(400, "user_email_exists", "登录邮箱已存在。");
}

async function assertUserAccountBinding(store: DatabaseStore, role: AdminRole, accountId: string | null, ignoredUserId?: string) {
  if (role !== "account_admin") return;
  if (!accountId) throw new PublicApiError(400, "account_required", "客户登录账号必须绑定客户。");
  if (!(await store.getAccount(accountId))) throw new PublicApiError(400, "account_not_found", "绑定的客户不存在。");
  const existing = (await store.listUsers()).find(
    (user) => user.id !== ignoredUserId && user.role === "account_admin" && user.accountId === accountId
  );
  if (existing) throw new PublicApiError(409, "customer_login_exists", "每个客户只能有一个登录账号，请编辑或重置现有账号。");
}

function allowedParameterKeys(schema: Record<string, unknown>): string[] {
  if (Array.isArray(schema.allowedParams)) return schema.allowedParams.filter((item): item is string => typeof item === "string");
  if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) return Object.keys(schema.properties);
  return [];
}

function isAdminApiUrl(url: string): boolean {
  if (url.startsWith("/admin/api/")) return true;
  return /^\/admin\/(users|accounts|customers|providers|model-adapters|requests|tasks|usage|billing-ledger)(\/|\?|$)/.test(url);
}

async function assertPricingRoute(store: DatabaseStore, model: string, capability: GatewayModel["capability"], input: Partial<PricingRule>) {
  const reserve = input.metadata?.videoReserveCreditsPerSecond;
  if (reserve !== undefined && (capability !== "video" || typeof reserve !== "number" || !Number.isFinite(reserve) || reserve < 0)) throw new PublicApiError(400, "video_pricing_configuration_invalid", "The model's per-second reservation price must be a non-negative number.");
  if (input.metadata?.videoTokenPricing != null) {
    if (capability !== "video" || input.pricingMode !== "token") throw new PublicApiError(400, "video_pricing_configuration_invalid", "Input-based video prices require video token billing.");
    try { readVideoTokenPricing(input.metadata.videoTokenPricing); }
    catch { throw new PublicApiError(400, "video_pricing_configuration_invalid", "Configure paired video/non-video token prices for every listed resolution."); }
  }
  if (!input.modelAdapterKey) throw new PublicApiError(400, "pricing_channel_required", "Pricing belongs to a channel model.");
  const route = await store.getModelAdapter(input.modelAdapterKey);
  const target = await store.getModel(model);
  if (!route || route.gatewayModelId !== target?.id || route.capability !== capability) throw new PublicApiError(400, "pricing_route_invalid", "The pricing route must belong to the selected platform model.");
  if (route.requestMapping.strategy === VOD_STRATEGY) {
    const price = vodPriceSchema.parse(input.metadata?.vod);
    if (input.pricingMode !== (price.mode === "tokens" ? "token" : "unit")) throw new PublicApiError(400, "vod_pricing_invalid", "VOD pricing mode does not match the component profile.");
    return;
  }
  if (input.status !== "disabled" && capability === "video" && input.pricingMode === "token") {
    if (!(videoReserveRate(input) > 0)) throw new PublicApiError(400, "video_reserve_rate_missing", "Token-priced video requires a per-second reserve rate greater than 0.");
    if (!videoUsageOutputTokensPath(route)) throw new PublicApiError(400, "video_usage_mapping_missing", "This channel requires responseMapping.usageOutputTokensPath for actual output-token usage.");
  }
}

async function assertChannelPricingReady(store: DatabaseStore, model: GatewayModel, channel: ModelChannelInput, enabled: boolean, adapterKey?: string) {
  if (!enabled || model.capability !== "video") return;
  if (!adapterKey && channel.requestMapping?.strategy === VOD_STRATEGY) throw new PublicApiError(400, "vod_pricing_missing", "Create the VOD channel disabled, configure pricing, then enable it.");
  if (!adapterKey) return;
  const rule = await store.findActivePricing(model.modelKey, model.capability, adapterKey);
  if (channel.requestMapping?.strategy === VOD_STRATEGY) { if (!rule) throw new PublicApiError(400, "vod_pricing_missing", "Configure a VOD price before enabling this channel."); const price = vodPriceSchema.parse(rule.metadata.vod); if (!Object.keys(price.rates).length) throw new PublicApiError(400, "vod_pricing_missing", "At least one priced input tier is required."); return; }
  if (rule?.pricingMode === "token") {
    if (!(videoReserveRate(rule) > 0)) throw new PublicApiError(400, "video_reserve_rate_missing", "Configure a per-second reserve price greater than 0 before enabling this channel.");
    if (!videoUsageOutputTokensPath(channel)) throw new PublicApiError(400, "video_usage_mapping_missing", "Configure responseMapping.usageOutputTokensPath for this channel before enabling it.");
  }
}
