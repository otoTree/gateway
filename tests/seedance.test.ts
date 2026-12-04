import { describe, expect, it } from "vitest";
import { seedancePayload, videoReservationSeconds } from "../src/adapters/volcengine-seedance.js";
import type { ModelAdapter } from "../src/domain/types.js";

function channel(version: string): ModelAdapter {
  return { id: "adapter", gatewayModelId: "model", providerId: "provider", adapterKey: "seedance", assetLibraryId: null, modelKey: `doubao-seedance-${version}`, displayName: "Seedance", capability: "video", enabled: true, priority: 10, endpoint: "/contents/generations/tasks", method: "POST", parameterSchema: { seedanceVersion: version }, requestMapping: { strategy: "volcengine-seedance" }, responseMapping: {}, poll: {}, streaming: {}, rateLimit: {}, fallback: {}, createdAt: "2026-10-16T00:00:00Z", updatedAt: "2026-10-16T00:00:00Z" };
}
const text = [{ type: "text", text: "A person walks through a garden." }];
const video = { type: "video_url", video_url: { url: "asset://reference" }, role: "reference_video" };

describe("Seedance model capabilities", () => {
  it.each(["2.0", "2.0-fast", "2.0-mini", "2.5"])("preserves resolution casing while validating on %s", (version) => {
    const body = { content: text, resolution: " 720P " };
    expect(seedancePayload(channel(version), body).resolution).toBe("720P");
    expect(seedancePayload(channel(version), { ...body, resolution: "720p" }).resolution).toBe("720p");
    expect(body.resolution).toBe(" 720P ");
  });
  it.each(["2.0", "2.0-fast", "2.0-mini", "2.5"])("reserves the maximum for adaptive duration on %s", (version) => {
    const adapter = channel(version);
    const payload = seedancePayload(adapter, { content: text, duration: -1 });
    expect(payload.duration).toBe(-1);
    expect(videoReservationSeconds(adapter, payload)).toBe(version === "2.5" ? 30 : 15);
    expect(() => seedancePayload(adapter, { content: text, duration: version === "2.5" ? 31 : 16 })).toThrow();
  });
  it("enforces resolution by version and rejects prompt overrides of billable parameters", () => {
    expect(seedancePayload(channel("2.0"), { content: text, resolution: "4k" }).resolution).toBe("4k");
    for (const version of ["2.0-fast", "2.0-mini", "2.5"]) expect(() => seedancePayload(channel(version), { content: text, resolution: "4k" })).toThrow();
    expect(() => seedancePayload(channel("2.0"), { content: [{ type: "text", text: "scene --dur 15" }] })).toThrow();
  });
  it("accepts an uppercase draft resolution without changing it", () => {
    const adapter = channel("2.5");
    expect(seedancePayload(adapter, { content: text, draft: true, resolution: "480P" }).resolution).toBe("480P");
    expect(() => seedancePayload(adapter, { content: text, draft: true, resolution: "720P" })).toThrow(/Draft requires/);
  });
  it("validates edit and extend independently from first/last frame inputs", () => {
    const adapter = channel("2.5");
    expect(seedancePayload(adapter, { content: [...text, video], duration: -1, ratio: "adaptive", omni_reference_task_type: "edit" }).omni_reference_task_type).toBe("edit");
    expect(() => seedancePayload(adapter, { content: [...text, video], duration: 10, omni_reference_task_type: "edit" })).toThrow();
    expect(() => seedancePayload(adapter, { content: text, omni_reference_task_type: "extend" })).toThrow();
    expect(() => seedancePayload(adapter, { content: [...text, video], ratio: "16:9", omni_reference_task_type: "extend" })).toThrow();
    expect(() => seedancePayload(channel("2.0"), { content: [...text, video], omni_reference_task_type: "edit" })).toThrow();
    const frames = [{ type: "image_url", image_url: { url: "https://cdn.example/frame.png" }, role: "first_frame" }];
    expect(() => seedancePayload(adapter, { content: [...frames, video] })).toThrow();
    expect(() => seedancePayload(adapter, { content: frames, ratio: "16:9" })).toThrow();
  });
});
