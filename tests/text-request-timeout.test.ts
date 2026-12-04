import { afterEach, expect, it, vi } from "vitest";
import { DirectProviderProxy } from "../src/adapters/direct-provider-proxy.js";
import { textRequestTimeout, TEXT_REQUEST_TIMEOUT_MS, REQUEST_CONCURRENCY_LEASE_MS } from "../src/lib/text-request-timeout.js";
import type { Provider, ModelAdapter } from "../src/domain/types.js";
const provider = { slug: "test", baseUrl: "https://upstream.invalid/v1", authMode: "none", commonHeaders: {}, commonQuery: {}, config: {} } as Provider;
const adapter = { capability: "text" } as ModelAdapter;
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it("allows large text beyond the former two-minute cutoff on routed and transparent paths", async () => {
  const budgets: number[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => { budgets.push(ms); return new AbortController().signal; });
  const large = "长文本".repeat(100_000);
  const fetcher = vi.fn(async (_url, init) => {
    expect(init.dispatcher).toBeDefined();
    return Response.json({ output_text: large, usage: { input_tokens: 50000, output_tokens: 100000 } });
  });
  vi.stubGlobal("fetch", fetcher);
  const proxy = new DirectProviderProxy();
  for (const response of [await proxy.forward(provider, adapter, "/responses", "POST", {}, { input: "script" }),
    await proxy.forwardTransparent(provider, "/responses", "POST", {}, { input: "script" })]) {
    expect((await response.json()).output_text).toBe(large);
  }
  expect(budgets).toEqual([1_800_000, 1_800_000]);
  expect(REQUEST_CONCURRENCY_LEASE_MS).toBeGreaterThan(TEXT_REQUEST_TIMEOUT_MS);
});
it("honors an explicit text budget and leaves media defaults at two minutes", async () => {
  expect(textRequestTimeout({ ...provider, config: { requestTimeoutMs: 600000 } })).toBe(600000);
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => { expect(init.dispatcher).toBeUndefined(); return Response.json({ id: "video" }); }));
  await new DirectProviderProxy().forward(provider, { ...adapter, capability: "video" }, "/videos", "POST", {}, {});
  expect(timeout).toHaveBeenCalledWith(120000);
});
it.each([0, -1, "bad", 1800001])("bounds malformed text timeout %s", value => {
  expect(textRequestTimeout({ ...provider, config: { requestTimeoutMs: value } })).toBe(TEXT_REQUEST_TIMEOUT_MS);
});

it("does not reclaim a valid long text request after five minutes", async () => {
  const { TextBillingRecoveryWorker } = await import("../src/services/text-billing-recovery-worker.js");
  const claim = vi.fn(async () => []);
  const now = Date.now();
  const store = { claimStaleTextTasks: claim } as unknown as import("../src/repositories/database-store.js").DatabaseStore;
  await new TextBillingRecoveryWorker(store, async () => undefined, async () => undefined).flush();
  const cutoff = Date.parse((claim.mock.calls as unknown as [string, number][])[0][0]);
  expect(now - cutoff).toBeGreaterThanOrEqual(32 * 60_000 - 100);
});

it("holds Redis token and provider concurrency until the long request budget has passed", async () => {
  const { RateLimitService } = await import("../src/services/rate-limit-service.js");
  const acquireConcurrency = vi.fn(async () => ({ member: "token" }));
  const acquireResourceConcurrency = vi.fn(async () => ({ member: "provider" }));
  const releaseConcurrency = vi.fn(async () => undefined), releaseResourceConcurrency = vi.fn(async () => undefined);
  const redis = { acquireConcurrency, acquireResourceConcurrency, releaseConcurrency, releaseResourceConcurrency } as unknown as import("../src/redis/redis-service.js").RedisService;
  const limit = new RateLimitService(redis);
  await (await limit.enterConcurrency("token", "account", 1))();
  await (await limit.enterProviderConcurrency("provider", 1))();
  expect(acquireConcurrency).toHaveBeenCalledWith("token", "account", 1, 64, 1860000);
  expect(acquireResourceConcurrency).toHaveBeenCalledWith("provider", "provider", 1, 1860000);
  expect(releaseConcurrency).toHaveBeenCalledOnce();
  expect(releaseResourceConcurrency).toHaveBeenCalledOnce();
});
