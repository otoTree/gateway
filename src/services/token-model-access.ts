import { vodConfig, vodCapabilities, vodVersions, type VodVersion } from "../domain/vod.js";
import { PublicApiError } from "../domain/errors.js";
import type { ApiToken, Capability, GatewayModel, ModelAccessMode, ModelAdapter, PricingRule } from "../domain/types.js";
import type { DatabaseStore } from "../repositories/database-store.js";
import { RIGHTAPI_IMAGE_STRATEGY } from "../adapters/rightapi-image-provider.js";
import { TIPTOTIP_IMAGES_SYNC_STRATEGY } from "../adapters/tiptotip-image-provider.js";
import { VOLCENGINE_IMAGES_SYNC_STRATEGY } from "../adapters/volcengine-image-provider.js";

export type SaleableGatewayModel = GatewayModel & { adapterKey: string; pricing: PricingRule; pricingOptions: PricingRule[]; protocol: string };

export async function saleableGatewayModels(store: DatabaseStore): Promise<SaleableGatewayModel[]> {
  const [models, adapters, providers, rules] = await Promise.all([store.listModels(), store.listModelAdapters(), store.listProviders(), store.listPricingRules()]);
  const providerMap = new Map(providers.map((p) => [p.id, p]));
  const result: SaleableGatewayModel[] = [];
  for (const model of models.filter((m) => m.enabled)) {
    const routes = adapters.filter((a) => a.gatewayModelId === model.id && a.enabled && isSupportedModelAdapter(a) && providerMap.has(a.providerId) && providerMap.get(a.providerId)?.status !== "disabled")
      .filter(a => {
        if (a.requestMapping.strategy !== "tencent-vod-vega-video") return true;
        try { const config = vodConfig(providerMap.get(a.providerId)!); const version = a.requestMapping.modelVersion as VodVersion; return vodVersions.includes(version) && config.verifiedVersions.includes(version) && (!vodCapabilities(version).pro || config.proEnabled); } catch { return false; }
      })
      .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const active = rules.filter((r) => r.status === "active" && r.model === model.modelKey && r.capability === model.capability);
    const options = routes.map((a) => active.find((r) => r.modelAdapterKey === a.adapterKey)).filter((r): r is PricingRule => Boolean(r));
    const pricingOptions = [...new Map(options.map((r) => [r.id, r])).values()];
    const pricedRoute = routes.find((route) => active.some((price) => price.modelAdapterKey === route.adapterKey));
    if (pricedRoute && pricingOptions.length) result.push({ ...model, adapterKey: model.modelKey, pricing: pricingOptions[0]!, pricingOptions, protocol: modelProtocolForAdapter(pricedRoute) });
  }
  return result;
}

export function isSupportedModelAdapter(adapter: ModelAdapter): boolean {
  if (adapter.capability !== "image") return true;
  return ["tencent-vod-aigc-image", "openai-images-async", "openai-images-sync", RIGHTAPI_IMAGE_STRATEGY, VOLCENGINE_IMAGES_SYNC_STRATEGY, TIPTOTIP_IMAGES_SYNC_STRATEGY].includes(
    String(adapter.requestMapping?.strategy ?? "")
  );
}

export function modelProtocolForAdapter(adapter: ModelAdapter): string {
  if (adapter.requestMapping?.strategy === "tencent-vod-vega-video") return "tencent-vod-vega-video";
  if (adapter.capability === "image") return "image-task";
  if (adapter.requestMapping?.strategy === "aliyun-yike-video") return "aliyun-yike-video";
  if (adapter.capability === "video") return "video-task";
  const strategy = String(adapter.requestMapping.strategy ?? "");
  if (["openai-responses", "anthropic-messages", "openai-chat-compatible"].includes(strategy)) return strategy;
  if (adapter.endpoint.includes("/messages")) return "anthropic-messages";
  if (adapter.endpoint.includes("/responses")) return "openai-responses";
  return "openai-chat-compatible";
}

export async function resolveTokenModelAccess(store: DatabaseStore, mode: ModelAccessMode, modelKeys: string[]) {
  const saleable = new Map((await saleableGatewayModels(store)).map((model) => [model.modelKey, model]));
  if (saleable.size === 0) {
    throw new PublicApiError(400, "models_required", "API token must allow at least one priced model.");
  }
  if (mode === "all") {
    return {
      modelAccessMode: mode,
      allowedAdapterKeys: [...saleable.keys()],
      allowedCapabilities: ["text", "image", "video"] as Capability[]
    };
  }
  if (modelKeys.length === 0) {
    throw new PublicApiError(400, "models_required", "API token must allow at least one priced model.");
  }
  const invalid = modelKeys.filter((key) => !saleable.has(key));
  if (invalid.length > 0) {
    throw new PublicApiError(400, "invalid_models", "API token can only allow enabled models with active pricing.", {
      invalid,
      allowed: [...saleable.keys()]
    });
  }
  const models = modelKeys.map((key) => saleable.get(key)!);
  return {
    modelAccessMode: mode,
    allowedAdapterKeys: modelKeys,
    allowedCapabilities: [...new Set(models.map((model) => model.capability))]
  };
}

export function tokenAllowsModel(token: ApiToken, modelKey: string): boolean {
  return token.modelAccessMode === "all" || token.allowedAdapterKeys.includes(modelKey);
}
