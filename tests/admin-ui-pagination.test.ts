import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";

class Button {
  disabled = false;
  listeners = new Map<string, () => Promise<void>>();
  addEventListener(event: string, listener: () => Promise<void>) {
    this.listeners.set(event, listener);
  }
  async click() {
    await this.listeners.get("click")?.();
  }
}

function loadUi() {
  const background = new Button();
  const document = {
    querySelector: () => background,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };
  const context = createContext({ document, URLSearchParams });
  const source = readFileSync(new URL("../src/admin-ui/app.js", import.meta.url), "utf8")
    .replace('bootstrap().catch((error) => renderLogin(error.message));', "");
  runInContext(source, context);
  return { context, background };
}

function routeRow(key: string, target: string, source?: string) {
  const values: Record<string, string> = { platformModelKey: target, providerId: "provider", upstreamModelKey: "upstream", enabled: "true" };
  return { dataset: { key, modelKey: source }, querySelector: (selector: string) => ({ value: values[selector.match(/name="([^"]+)"/)?.[1] ?? ""] ?? "" }) };
}

describe("task timeline", () => {
  it("shows the upstream ID without claiming the last reconciliation was its acquisition time", () => {
    const { context } = loadUi();
    context.task = { providerTaskId: "upstream-accepted", taskType: "video", status: "completed", capturedCredits: 0,
      createdAt: "2026-11-22T16:14:05Z", finishedAt: "2026-11-22T16:16:08Z", updatedAt: "2026-11-22T17:08:08Z" };
    runInContext('formatDate = (value) => String(value)', context);
    const html = runInContext("taskTimelineHtml(task, true)", context);
    expect(html).toContain("upstream-accepted");
    expect(html).toContain("上游任务 ID");
    expect(html).not.toContain("获得上游任务 ID");
    expect(html).not.toContain(context.task.updatedAt);
    expect(html).toContain(context.task.finishedAt);
  });
});

describe("platform model association UI", () => {
  it("offers existing IDs of the same capability and allows changing a saved association", () => {
    const { context } = loadUi();
    runInContext('state.models = [{ modelKey: "video-a", capability: "video", displayName: "A" }, { modelKey: "video-b", capability: "video", displayName: "B" }, { modelKey: "image", capability: "image" }]', context);
    const html = runInContext('platformModelField("video", state.models[0])', context);
    expect(html).toContain('list="platform-model-options"');
    expect(html).toContain('<option value="video-b">');
    expect(html).not.toContain('<option value="image">');
    expect(html).not.toContain("readonly");
    const routes = runInContext('modelRouteRow(state.models[0])', context);
    expect(routes).toContain('<select name="platformModelKey">');
    expect(routes).toContain('<option value="video-b"');
    expect(routes).not.toContain('<option value="image"');
  });

  it("adds to an existing platform ID and migrates the selected channel without changing either model's metadata", async () => {
    const { context } = loadUi();
    context.calls = [];
    context.values = { adapterKey: "target", displayName: "Ignored", enabled: "false" };
    runInContext(`state.models = [{ modelKey: "source", capability: "video", channel: { adapterKey: "selected-channel" } }, { modelKey: "target", capability: "video" }];
      api = async (path, options) => { calls.push({ path, method: options.method, body: JSON.parse(options.body) }); return {}; };`, context);
    await runInContext('saveConfiguredModel(null, { get: (key) => values[key] }, "video", { upstreamModelKey: "upstream" })', context);
    expect(context.calls).toEqual([{ path: "/admin/api/models/target/channels", method: "POST", body: { upstreamModelKey: "upstream", enabled: false } }]);
    context.calls = [];
    await runInContext('saveConfiguredModel(state.models[0], { get: (key) => values[key] }, "video", { upstreamModelKey: "upstream" })', context);
    expect(context.calls).toEqual([{ path: "/admin/api/models/source/channels/selected-channel", method: "PATCH", body: { upstreamModelKey: "upstream", platformModelKey: "target" } }]);
  });

  it("allows deleting all channels and skips sorting the automatically deleted platform ID", async () => {
    const { context } = loadUi();
    Object.assign(context, { calls: [], model: { modelKey: "source" }, known: [{ adapterKey: "one" }, { adapterKey: "two" }], form: { querySelectorAll: () => [] } });
    runInContext('api = async (path, options) => { calls.push({ path, method: options.method }); return {}; }', context);
    await runInContext("saveModelRoutes(model, form, known)", context);
    expect(context.calls).toEqual([{ path: "/admin/api/models/source/channels/one", method: "DELETE" }, { path: "/admin/api/models/source/channels/two", method: "DELETE" }]);
    expect(context.known).toEqual([]);
  });

  it("saves new retained routes before migrating the last old route and sorts only retained keys", async () => {
    const { context } = loadUi();
    const moved = routeRow("old", "target");
    const added = routeRow("", "source");
    Object.assign(context, { calls: [], model: { modelKey: "source", capability: "text" }, known: [{ adapterKey: "old" }], form: { querySelectorAll: () => [moved, added] } });
    runInContext(`api = async (path, options) => {
      calls.push({ path, method: options.method, body: JSON.parse(options.body) });
      return { createdAdapterKey: "new", channels: [{ adapterKey: "new" }, { adapterKey: "old" }] };
    }`, context);
    await runInContext("saveModelRoutes(model, form, known)", context);
    expect(context.calls.map((c: { path: string; method: string }) => [c.method, c.path])).toEqual([
      ["POST", "/admin/api/models/source/channels"], ["PATCH", "/admin/api/models/source/channels/old"], ["PUT", "/admin/api/models/source/channels/order"]
    ]);
    expect(context.calls[2].body).toEqual({ adapterKeys: ["new"] });
    expect(moved.dataset.modelKey).toBe("target");
    expect(added.dataset.key).toBe("new");
  });

  it("retries through the new owner after a successful migration and a later save failure", async () => {
    const { context } = loadUi();
    const row = routeRow("old", "target");
    Object.assign(context, { calls: [], row, model: { modelKey: "source", capability: "text" }, known: [{ adapterKey: "old" }], form: { querySelectorAll: () => [row] } });
    runInContext('api = async (path, options) => { calls.push({ path, method: options.method }); return {}; }', context);
    await runInContext("saveModelRoutes(model, form, known)", context);
    await runInContext("saveModelRoutes(model, form, known)", context);
    expect(context.calls.map((c: { path: string }) => c.path)).toEqual(["/admin/api/models/source/channels/old", "/admin/api/models/target/channels/old"]);
  });
});

function ledgerFixture() {
  return {
    account: { id: "customer-a", name: "客户 A", status: "active", billingMode: "prepaid" },
    credit: { balanceCredits: 120, reservedCredits: 0 },
    users: [], tokens: [], requests: [], tasks: [],
    ledger: Array.from({ length: 20 }, (_, index) => ({
      id: `entry-${index}`, accountId: "customer-a", entryType: "adjustment", amountCredits: 1,
      balanceAfterCredits: 120 - index, reason: "recharge", status: "applied",
      createdAt: new Date(Date.UTC(2026, 9, 16, 0, 0, 20 - index)).toISOString()
    })),
    ledgerPageInfo: { limit: 20, hasMore: true, nextCursor: "second-page" },
    ledgerSummary: { consumption: { timezone: "Asia/Shanghai", day: "2026-10-17", month: "2026-10", dailyCredits: 1.25, monthlyCredits: 22.5, lifetimeCredits: 123.75 } }
  };
}

describe("customer ledger pagination UI", () => {
  it("renders the entire server page with one paginator and no misleading total", () => {
    const { context } = loadUi();
    context.detail = ledgerFixture();
    const html: string = runInContext('customerDetailHtml(detail, "ledger")', context);
    expect(html.match(/data-ledger-detail=/g)).toHaveLength(20);
    expect(html).not.toContain("data-table-page=");
    expect(html).toContain("全部历史流水");
    expect(html).toContain("第 1 页 · 本页 20 条");
    expect(html).not.toContain("账本 20");
    expect(html).toMatch(/data-cursor-direction="previous" disabled/);
    expect(html).toMatch(/data-cursor-direction="next" >/);
    for (const text of ["今日消耗积分", "本月消耗积分", "历史累计消耗积分", "1.25", "22.5", "123.75", "北京时间"]) expect(html).toContain(text);
  });

  it("sends the ledger cursor, retains it across tabs, and resets it for another customer", async () => {
    const { context } = loadUi();
    context.detail = ledgerFixture();
    context.paths = [];
    runInContext(`
      api = async (path) => { paths.push(path); return detail; };
      showContentModal = () => {};
    `, context);
    await runInContext('openCustomerDetail("customer-a", "ledger")', context);
    runInContext('state.customerLedgerPaging.cursor = "second/page+cursor"; state.customerLedgerPaging.history.push(null)', context);
    await runInContext('openCustomerDetail("customer-a", "ledger")', context);
    await runInContext('openCustomerDetail("customer-a", "overview")', context);
    await runInContext('openCustomerDetail("customer-a", "ledger")', context);
    await runInContext('openCustomerDetail("customer-b", "ledger")', context);
    const paths = context.paths as string[];
    expect(new URL(paths[1]!, "http://localhost").searchParams.get("ledgerCursor")).toBe("second/page+cursor");
    expect(new URL(paths[2]!, "http://localhost").searchParams.has("ledgerCursor")).toBe(false);
    expect(paths[3]).toBe(paths[1]);
    expect(paths[4]).toBe("/admin/api/customers/customer-b?ledgerLimit=20");
    expect(runInContext("state.customerLedgerPaging", context)).toMatchObject({ accountId: "customer-b", cursor: null, history: [] });
  });

  it("binds modal controls independently and ignores duplicate clicks during loading", async () => {
    const { context, background } = loadUi();
    const previous = new Button();
    const next = new Button();
    const paging = { cursor: null as string | null, history: [] as Array<string | null> };
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => { complete = resolve; });
    let renderCount = 0;
    Object.assign(context, {
      root: { querySelector: (selector: string) => selector.includes("previous") ? previous : next },
      paging, pageInfo: { hasMore: true, nextCursor: "page-two" },
      renderPage: () => { renderCount += 1; return pending; }
    });
    runInContext("bindCursorPagination(paging, pageInfo, renderPage, root)", context);
    const click = next.click();
    await next.click();
    expect(renderCount).toBe(1);
    expect(paging).toEqual({ cursor: "page-two", history: [null] });
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(true);
    expect(background.listeners.size).toBe(1); // Only the initial refresh listener.
    complete();
    await click;
    expect(previous.disabled).toBe(false);
  });

  it("restores the current page and controls if fetching the next page fails", async () => {
    const { context } = loadUi();
    const previous = new Button();
    const next = new Button();
    const paging = { cursor: null, history: [] };
    Object.assign(context, {
      root: { querySelector: (selector: string) => selector.includes("previous") ? previous : next },
      paging, pageInfo: { hasMore: true, nextCursor: "page-two" },
      renderPage: async () => { throw new Error("connection failed"); }
    });
    runInContext("bindCursorPagination(paging, pageInfo, renderPage, root)", context);
    await expect(next.click()).rejects.toThrow("connection failed");
    expect(paging).toEqual({ cursor: null, history: [] });
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(false);
  });
});

describe("video token pricing editor", () => {
  it.each(["$.usage.completion_tokens", "$.result.usage.output_tokens"])("keeps %s when editing a generic video channel", (usagePath) => {
    const { context } = loadUi();
    context.usagePath = usagePath;
    runInContext(`state.providers = [{ id: "provider", authMode: "bearer", name: "Generic" }];
      model = { modelKey: "video", provider: { id: "provider" }, channel: { requestMapping: { strategy: "generic-async-video" }, responseMapping: { usageOutputTokensPath: usagePath } } };
      values = { providerId: "provider", strategy: "generic-async-video", responseUsageOutputTokensPath: usagePath };`, context);
    expect(runInContext('adapterFormHtml(model)', context)).toContain(`name="responseUsageOutputTokensPath" value="${usagePath}"`);
    const payload = runInContext('modelChannelPayload({ get: (key) => values[key], getAll: () => [] })', context);
    expect(payload.responseMapping.usageOutputTokensPath).toBe(usagePath);
    expect(runInContext('localizedErrorMessage({ code: "video_usage_mapping_missing" }, 400)', context)).toContain("实际输出 token 字段");
    expect(runInContext('localizedErrorMessage({ code: "video_reserve_rate_missing" }, 400)', context)).toContain("模型预扣");
  });

  it("creates a price for the selected channel model and offers only channels without an active price", () => {
    const { context } = loadUi();
    runInContext(`state.models = [{ modelKey: "platform", displayName: "Video", capability: "video", enabled: true, channels: [
      { adapterKey: "main", enabled: true, providerId: "a", modelKey: "upstream-a" },
      { adapterKey: "backup", enabled: true, providerId: "b", modelKey: "upstream-b" }
    ] }]; state.pricingRules = [{ model: "platform", modelAdapterKey: "main", status: "active" }];`, context);
    const html = runInContext('pricingFormHtml("video")', context);
    expect(html).toContain('<select name="modelAdapterKey" required>');
    expect(html).toContain('<option value="backup">');
    expect(html).not.toContain('<option value="main">');
    context.values = { modelAdapterKey: "backup", pricingMode: "token", outputCreditsPerMillionTokens: "42", videoReserveCreditsPerSecond: "0.5" };
    const payload = runInContext('pricingPayload({ get: (key) => values[key], getAll: () => [] }, "video")', context);
    expect(payload).toMatchObject({ model: "platform", modelAdapterKey: "backup", pricingMode: "token", outputCreditsPerMillionTokens: 42, metadata: { videoReserveCreditsPerSecond: 0.5 } });
  });

  it("round-trips model reservation and token prices without putting billing fields in channel settings", async () => {
    const { context } = loadUi();
    context.model = { modelKey: "seedance", displayName: "Seedance", capability: "video", enabled: true,
      channel: { enabled: true }, channels: [{ adapterKey: "official", upstreamModelKey: "seedance-2.5", parameterSchema: { reserveCreditsPerSecond: 0.4 }, requestMapping: { strategy: "volcengine-seedance" } }] };
    context.rule = { id: "price", modelAdapterKey: "official", model: "seedance", capability: "video", pricingMode: "unit", status: "active", metadata: {} };
    runInContext('state.models = [model]; state.pricingRules = [rule]', context);
    const html = runInContext('pricingFormHtml("video", rule)', context);
    expect(html).toContain("模型预扣");
    expect(html).toContain('name="videoReserveCreditsPerSecond"');
    context.form = new FormData();
    for (const [key, value] of Object.entries({ model: "seedance", modelAdapterKey: "official", pricingMode: "token", outputCreditsPerMillionTokens: "70", minimumCredits: "0.1", videoTokenPricingEnabled: "true", videoWithout480p: "70", videoWith480p: "42", videoReserveCreditsPerSecond: "0.8" })) context.form.append(key, value);
    const payload = runInContext('pricingPayload(form, "video", rule.metadata)', context);
    expect(payload.metadata.videoReserveCreditsPerSecond).toBe(0.8);
    expect(payload.videoChannelReservations).toBeUndefined();
    Object.assign(context, { saved: { ...context.rule, ...payload } });
    const refreshed = runInContext('pricingFormHtml("video", saved)', context);
    expect(refreshed).toContain('<option value="token" selected>');
    for (const [name, value] of [["outputCreditsPerMillionTokens", "70"], ["videoWithout480p", "70"], ["videoWith480p", "42"], ["videoReserveCreditsPerSecond", "0.8"]]) {
      expect(refreshed).toContain(`name="${name}" type="number" min="0" step="0.000001" value="${value}"`);
    }
    const channelHtml = runInContext('modelRouteRow(model, model.channels[0])', context);
    for (const name of ["priceMode", "inputPrice", "outputPrice", "minimumCredits", "reserveCreditsPerSecond", "settingMultipliers"]) expect(channelHtml).not.toContain(`name="${name}"`);
    expect(channelHtml).not.toContain('&quot;reserveCreditsPerSecond&quot;');
    // Saving channel configuration performs no pricing mutation.
    context.calls = [];
    context.row = { dataset: { key: "official" }, querySelector: () => ({ value: "" }) };
    runInContext('api = async (path, options) => { calls.push({ path, options }); return {}; }', context);
    await runInContext('saveRouteRow(model, row, model.channels)', context);
    expect(context.calls).toHaveLength(1);
    expect(context.calls[0].path).toContain("/channels/official");
    expect(runInContext('localizedErrorMessage({ code: "video_reservation_rule_missing" }, 400)', context)).toContain("保存未完成");
  });

  it("preserves paired prices and unrelated metadata when editing a token rule", () => {
    const { context } = loadUi();
    context.values = { model: "seedance", pricingMode: "token", videoTokenPricingEnabled: "true", videoWithout480p: "70", videoWith480p: "42" };
    context.existing = { note: "keep", videoTokenPricingSelection: { hasVideoInput: false } };
    const payload = runInContext('pricingPayload({ get: (key) => values[key], getAll: () => [] }, "video", existing)', context);
    expect(payload).toMatchObject({ pricingMode: "token", metadata: { note: "keep", videoTokenPricing: { "480p": { withoutVideoInput: 70, withVideoInput: 42 } } } });
    expect(payload.metadata.videoTokenPricingSelection).toBeUndefined();
    const html = runInContext('videoTokenPricingFields(payloadMetadata)', Object.assign(context, { payloadMetadata: payload.metadata }));
    expect(html).toContain('name="videoWithout480p"');
    expect(html).toContain('value="70"');
    expect(html).toContain('value="42"');
  });

  it("switches a unit-priced Seedance rule to token pricing when automatic tiers are enabled", () => {
    const { context } = loadUi();
    context.values = { model: "seedance-2-0", modelAdapterKey: "seedance-2-0", pricingMode: "unit", outputCreditsPerMillionTokens: "690", unitCredits: "7.5", videoReserveCreditsPerSecond: "15", videoTokenPricingEnabled: "true", videoWithout480p: "70", videoWith480p: "42" };
    const payload = runInContext('pricingPayload({ get: (key) => values[key], getAll: () => [] }, "video")', context);
    expect(payload).toMatchObject({ pricingMode: "token", outputCreditsPerMillionTokens: 690, unitCredits: 7.5, metadata: { videoReserveCreditsPerSecond: 15, videoTokenPricing: { "480p": { withoutVideoInput: 70, withVideoInput: 42 } } } });
    context.values.videoWith480p = "";
    expect(() => runInContext('pricingPayload({ get: (key) => values[key], getAll: () => [] }, "video")', context)).toThrow(/成对/);
  });

  it("links billing mode and tiers while retaining unsaved prices when switching modes", () => {
    const { context } = loadUi();
    const control = (value: string) => ({ value, disabled: false, listeners: new Map<string, () => void>(), addEventListener(event: string, listener: () => void) { this.listeners.set(event, listener); } });
    const mode = control("unit");
    const tiers = control("false");
    const price = control("70");
    context.document.querySelector = () => ({ querySelector: (selector: string) => selector.includes('"pricingMode"') ? mode : selector.includes('"videoTokenPricingEnabled"') ? tiers : price });
    runInContext("bindVideoPricingEditor()", context);
    expect(price.disabled).toBe(true);
    tiers.value = "true";
    tiers.listeners.get("change")!();
    expect(mode.value).toBe("token");
    expect(price.disabled).toBe(false);
    mode.value = "unit";
    mode.listeners.get("change")!();
    expect(tiers.value).toBe("false");
    expect(price.disabled).toBe(true);
    expect(price.value).toBe("70");
    tiers.value = "true";
    tiers.listeners.get("change")!();
    expect(mode.value).toBe("token");
    expect(price.disabled).toBe(false);
  });

  it("refuses incomplete or inconsistent tiers and removes them only when explicitly disabled", () => {
    const { context } = loadUi();
    context.values = { videoTokenPricingEnabled: "true", videoWithout480p: "70", videoWith480p: "" };
    expect(() => runInContext('videoTokenPricingMetadata((key) => values[key])', context)).toThrow(/成对/);
    context.existing = { note: "keep", videoTokenPricing: { "480p": { withoutVideoInput: 70, withVideoInput: 42 } } };
    expect(() => runInContext('videoTokenPricingMetadata((key) => values[key], existing, "unit")', context)).toThrow(/自动分档需要/);
    context.values.videoTokenPricingEnabled = "false";
    expect(runInContext('videoTokenPricingMetadata((key) => values[key], existing, "unit")', context)).toEqual({ note: "keep" });
  });
});
