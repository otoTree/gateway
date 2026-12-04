import { afterEach, describe, expect, it, vi } from "vitest";
import { DirectMediaProviderAdapter } from "../src/adapters/direct-media-provider.js";
import { DirectTextProviderAdapter } from "../src/adapters/direct-text-provider.js";
import { failureRecord } from "../src/lib/failure-record.js";
import type { ModelAdapter, Provider } from "../src/domain/types.js";

function provider(config: Record<string, unknown>): Provider {
  return {
    id: "provider-timeout-test",
    name: "Timeout Test",
    slug: "timeout-test",
    baseUrl: "https://provider.example/v1",
    authMode: "none",
    secretRef: "",
    commonHeaders: {},
    commonQuery: {},
    config,
    status: "available",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString()
  };
}

describe("DirectMediaProviderAdapter request timeout", () => {
  afterEach(() => vi.restoreAllMocks());

  it("uses ten minutes for both JSON and multipart sync image requests", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [] })));
    const adapter = new DirectMediaProviderAdapter();
    const syncProvider = provider({ imageStrategy: "openai-images-sync" });

    await adapter.forward(syncProvider, "/images/generations", "POST", { prompt: "apple" });
    await adapter.forwardMultipart(syncProvider, "/images/edits", { prompt: "golden apple" }, {
      fieldName: "image",
      filename: "input.png",
      contentType: "image/png",
      bytes: Buffer.from("image")
    });

    expect(timeout).toHaveBeenNthCalledWith(1, 600_000);
    expect(timeout).toHaveBeenNthCalledWith(2, 600_000);
  });

  it("uses thirty minutes for Volcengine sync image requests", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [] })));
    const adapter = new DirectMediaProviderAdapter();

    await adapter.forward(provider({ imageStrategy: "volcengine-images-sync" }), "/images/generations", "POST", { prompt: "apple" });

    expect(timeout).toHaveBeenCalledWith(1_800_000);
  });

  it("honors a valid channel-specific timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [] })));
    const adapter = new DirectMediaProviderAdapter();

    await adapter.forward(provider({ imageStrategy: "openai-images-sync", requestTimeoutMs: 300_000 }), "/images/generations", "POST", {});

    expect(timeout).toHaveBeenCalledWith(300_000);
  });

  it("uses ten minutes by default and honors the configured Tiptotip timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [] })));
    const adapter = new DirectMediaProviderAdapter();
    await adapter.forward(provider({ imageStrategy: "tiptotip-images-sync" }), "/images/generations", "POST", {});
    await adapter.forward(provider({ imageStrategy: "tiptotip-images-sync", requestTimeoutMs: 900_000 }), "/images/generations", "POST", {});
    expect(timeout).toHaveBeenNthCalledWith(1, 600_000);
    expect(timeout).toHaveBeenNthCalledWith(2, 900_000);
  });

  it.each(["text", "media"])("keeps malformed JSON upstream error responses for %s diagnostics", async (kind) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{malformed upstream error", { status: 503,
      headers: { "content-type": "application/json", "x-request-id": "invalid-json-request" } })));
    const channel = { ...provider({}), authMode: "bearer" as const, secretRef: "plain:provider-secret" };
    const adapter = { endpoint: "/generate", method: "POST", requestMapping: {} } as ModelAdapter;
    const error = await (kind === "text" ? new DirectTextProviderAdapter().raw(channel, adapter, {})
      : new DirectMediaProviderAdapter().create(channel, adapter, {})).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(failureRecord({ stage: "generation_create", error })).toMatchObject({ source: "upstream", httpStatus: 503,
      upstreamRequestId: "invalid-json-request", response: { raw: "{malformed upstream error" }, responseUnavailable: false });
  });
});
