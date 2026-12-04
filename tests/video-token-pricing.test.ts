import { describe, expect, it } from "vitest";
import { MemoryStore } from "../src/repositories/memory-store.js";
import { readVideoTokenPricing, resolveVideoTokenPricing, videoReserveRate } from "../src/lib/video-token-pricing.js";
import { BillingService } from "../src/services/billing-service.js";

// Use the same pricing entity shape as JSON exports and database snapshots.
function pricing() {
  const store = new MemoryStore("test-pepper");
  return store.createPricingRule({ model: "seedance", capability: "video", pricingMode: "token", outputCreditsPerMillionTokens: 99,
    metadata: { videoTokenPricing: { "480p": { withoutVideoInput: 70, withVideoInput: 42 } } } });
}

describe("video token pricing by reference input", () => {
  it.each(["720P", "720p", " 720P "])("matches %s to the lowercase pricing tier", (resolution) => {
    const rule = { ...pricing(), metadata: { videoTokenPricing: { "720p": { withoutVideoInput: 100, withVideoInput: 60 } } } };
    const selected = resolveVideoTokenPricing(rule, { resolution });
    expect(selected.outputCreditsPerMillionTokens).toBe(100);
    expect(selected.metadata.videoTokenPricingSelection).toMatchObject({ resolution: "720p" });
  });
  it("keeps each model's reserve rate with its pricing snapshot and never reads a reservation from the channel connection", () => {
    const first = { ...pricing(), metadata: { videoReserveCreditsPerSecond: 0.8 } };
    const second = { ...pricing(), model: "another-video", metadata: { videoReserveCreditsPerSecond: 2 } };
    expect(videoReserveRate(first)).toBe(0.8);
    expect(videoReserveRate(second)).toBe(2);
    expect(videoReserveRate({ ...first, metadata: { videoReserveCreditsPerSecond: 0 } })).toBe(0);
    expect(videoReserveRate({ ...first, metadata: {} })).toBeNaN();
  });
  it.each([
    { name: "text only", content: [{ type: "text", text: "reference_video video.mp4" }], price: 70 },
    { name: "image", content: [{ type: "image_url", image_url: { url: "https://cdn.example/clip.mp4" } }], price: 70 },
    { name: "audio", content: [{ type: "audio_url", audio_url: { url: "https://cdn.example/audio.mp3" } }], price: 70 },
    { name: "video URL", content: [{ type: "video_url", video_url: { url: "https://cdn.example/reference" } }], price: 42 },
    { name: "private video", content: [{ type: "video_url", video_url: { url: "asset://video" } }], price: 42 },
    { name: "empty video URL", content: [{ type: "video_url", video_url: { url: " " } }], price: 70 }
  ])("classifies $name from content modality, not filename or client tier flags", ({ content, price }) => {
    const original = pricing();
    const selected = resolveVideoTokenPricing(original, { resolution: "480p", content, hasVideoInput: price !== 42, outputCreditsPerMillionTokens: 0 });
    expect(selected.outputCreditsPerMillionTokens).toBe(price);
    expect(selected.metadata.videoTokenPricingSelection).toEqual({ resolution: "480p", hasVideoInput: price === 42, outputCreditsPerMillionTokens: price });
    expect(original.outputCreditsPerMillionTokens).toBe(99);
    expect(original.metadata.videoTokenPricingSelection).toBeUndefined();
  });

  it("uses actual tokens, minimum price and customer multiplier with the selected tier", () => {
    const billing = new BillingService(null as never);
    const image = resolveVideoTokenPricing(pricing(), { resolution: "480p", content: [{ type: "image_url" }] });
    const video = resolveVideoTokenPricing(pricing(), { resolution: "480p", content: [{ type: "video_url", video_url: { url: "asset://video" } }] });
    expect(billing.calculateCreditsWithMultiplier(image, { outputTokens: 38_830 }, 1)).toBe(2.7181);
    expect(billing.calculateCreditsWithMultiplier(video, { outputTokens: 77_260 }, 1)).toBe(3.24492);
    expect(billing.calculateCreditsWithMultiplier({ ...video, minimumCredits: 2 }, { outputTokens: 1 }, 0.8)).toBe(1.6);
  });

  it("keeps legacy flat pricing and non-token billing unchanged", () => {
    const legacy = { ...pricing(), metadata: {} };
    expect(resolveVideoTokenPricing(legacy, {})).toBe(legacy);
    const unit = { ...pricing(), pricingMode: "unit" as const };
    expect(resolveVideoTokenPricing(unit, {})).toBe(unit);
  });

  it("rejects unknown resolutions and concealed draft inputs instead of choosing a guessed price", () => {
    expect(() => resolveVideoTokenPricing(pricing(), { resolution: "720p" })).toThrow(/resolution/);
    expect(() => resolveVideoTokenPricing(pricing(), { resolution: "480p", content: [{ type: "draft_task" }] })).toThrow(/draft/);
  });

  it.each([{}, { "480p": { withoutVideoInput: 70 } }, { "480p": { withoutVideoInput: 70, withVideoInput: -1 } },
    { "480p": { withoutVideoInput: "70", withVideoInput: 42 } }, { unknown: { withoutVideoInput: 70, withVideoInput: 42 } }])("rejects incomplete or invalid administrator price tables: %j", (table) => {
    expect(() => readVideoTokenPricing(table)).toThrow();
  });
});
