import type { GatewayModel, ModelAdapter, PricingRule } from "../domain/types.js";

export function channelPriceMetadata(rule: Pick<PricingRule, "capability" | "metadata">, adapter: ModelAdapter) {
  const metadata = { ...rule.metadata };
  const legacyRate = Number(adapter.parameterSchema.reserveCreditsPerSecond);
  if (rule.capability === "video" && metadata.videoReserveCreditsPerSecond === undefined && Number.isFinite(legacyRate) && legacyRate > 0) metadata.videoReserveCreditsPerSecond = legacyRate;
  return metadata;
}

/** Preserve historical IDs and snapshots; only active legacy defaults are expanded into channel prices. */
export function migrateChannelPrices(rules: PricingRule[], adapters: ModelAdapter[], models: GatewayModel[]): PricingRule[] {
  const result = rules.map((rule) => {
    const adapter = adapters.find((a) => a.adapterKey === rule.modelAdapterKey);
    return adapter ? { ...rule, metadata: channelPriceMetadata(rule, adapter) } : { ...rule };
  });
  for (const legacy of rules.filter((rule) => !rule.modelAdapterKey && rule.status === "active")) {
    const model = models.find((m) => m.modelKey === legacy.model);
    for (const adapter of adapters.filter((a) => a.gatewayModelId === model?.id && a.capability === legacy.capability)) {
      if (result.some((r) => r.modelAdapterKey === adapter.adapterKey && r.status === "active")) continue;
      result.push({ ...legacy, id: `${legacy.id}:channel:${adapter.id}`, modelAdapterKey: adapter.adapterKey, metadata: channelPriceMetadata(legacy, adapter) });
    }
    result.find((r) => r.id === legacy.id)!.status = "disabled";
  }
  return result;
}
