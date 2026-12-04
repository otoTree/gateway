import { PublicApiError } from "../domain/errors.js";
import type { PricingRule } from "../domain/types.js";

export interface VideoInputTokenPrices {
  withoutVideoInput: number;
  withVideoInput: number;
}

export type VideoTokenPricing = Record<string, VideoInputTokenPrices>;

/** Reservation rates are owned exclusively by the channel model price snapshot. */
export function videoReserveRate(rule: Partial<PricingRule>): number {
  return Number(rule.metadata?.videoReserveCreditsPerSecond);
}

/** Administrator-owned configuration; never read prices or tier flags from a generation request. */
export function readVideoTokenPricing(value: unknown): VideoTokenPricing | null {
  if (value === undefined || value === null) return null;
  const invalid = (): never => { throw new PublicApiError(503, "video_pricing_configuration_invalid", "Video token pricing requires paired non-negative prices for each configured resolution."); };
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) return invalid();
  const result: VideoTokenPricing = {};
  for (const [resolution, prices] of Object.entries(value)) {
    if (!["480p", "720p", "1080p", "4k"].includes(resolution) || !prices || typeof prices !== "object" || Array.isArray(prices)) return invalid();
    const pair = prices as Record<string, unknown>;
    if (Object.keys(pair).some((key) => !["withoutVideoInput", "withVideoInput"].includes(key))) return invalid();
    for (const key of ["withoutVideoInput", "withVideoInput"] as const) {
      if (typeof pair[key] !== "number" || !Number.isFinite(pair[key]) || pair[key] < 0) return invalid();
    }
    result[resolution] = { withoutVideoInput: pair.withoutVideoInput as number, withVideoInput: pair.withVideoInput as number };
  }
  return result;
}

export function resolveVideoTokenPricing(rule: PricingRule, request: Record<string, unknown>): PricingRule {
  if (rule.capability !== "video" || rule.pricingMode !== "token") return rule;
  const table = readVideoTokenPricing(rule.metadata?.videoTokenPricing);
  if (!table) return rule;
  const resolution = String(request.resolution ?? "").trim().toLowerCase();
  const prices = table[resolution];
  if (!prices) throw new PublicApiError(400, "video_pricing_resolution_missing", "No video token prices are configured for the requested resolution.");
  // A draft can conceal video references from its original request. Do not guess a tier.
  if (Array.isArray(request.content) && request.content.some((item) => item?.type === "draft_task")) {
    throw new PublicApiError(400, "video_pricing_input_unknown", "Input-based video pricing requires explicit references; draft task references cannot be classified.");
  }
  const hasVideoInput = Array.isArray(request.content) && request.content.some((item) =>
    item?.type === "video_url" && typeof item.video_url?.url === "string" && item.video_url.url.trim().length > 0);
  const tier = hasVideoInput ? "withVideoInput" : "withoutVideoInput";
  return { ...rule, outputCreditsPerMillionTokens: prices[tier], metadata: { ...rule.metadata,
    videoTokenPricingSelection: { resolution, hasVideoInput, outputCreditsPerMillionTokens: prices[tier] } } };
}
