import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";

function appContext() {
  const node = { addEventListener() {}, querySelectorAll: () => [], selectedOptions: [] };
  const context = createContext({ document: { querySelector: () => node, querySelectorAll: () => [], addEventListener() {} }, URLSearchParams });
  const source = readFileSync(new URL("../src/admin-ui/app.js", import.meta.url), "utf8").replace('bootstrap().catch((error) => renderLogin(error.message));', "");
  runInContext(source, context);
  return context;
}

const provider = { id: "vod", name: "VOD", authMode: "tencent_tc3", config: { upstreamAccountKey: "account" } };
const channel = (key: string) => ({ adapterKey: key, providerId: "vod", enabled: false, upstreamModelKey: "wand-vega-video", requestMapping: { strategy: "tencent-vod-vega-video", modelVersion: "1.5-pro" } });

describe("VOD follows the existing admin boundaries", () => {
  it("opens channel configuration inside models without a supplier navigation page", async () => {
    const context = appContext();
    runInContext('state.page = "models"; openVodAdminModal = (area, options) => ({ area, options });', context);
    expect(runInContext('adminPages.some(([key]) => key === "vod")', context)).toBe(false);
    expect(await runInContext("openVodProviderSetup()", context)).toBeUndefined();
    expect(runInContext("state.page", context)).toBe("models");
    expect(runInContext('openProviderModal({ id: "vod", authMode: "tencent_tc3", config: { upstreamAccountKey: "account" } })', context)).toEqual({ area: "channel", options: { providerId: "vod" } });
  });

  it("allows pricing disabled VOD channels before enabling and keeps every route separate", () => {
    const context = appContext();
    context.models = [{ modelKey: "vega", capability: "video", enabled: false, channels: [channel("one"), channel("two")] }, { modelKey: "generic", capability: "video", enabled: false, channels: [{ adapterKey: "other", enabled: false }] }];
    runInContext("state.models = models", context);
    expect(runInContext('pricingChannelModels("video").map(({ channel }) => channel.adapterKey)', context)).toEqual(["one", "two"]);
  });

  it("creates a disabled VOD model through the shared model service with its native version", async () => {
    const context = appContext();
    Object.assign(context, { provider, calls: [], FormData: class { constructor(form: object) { return form; } } });
    runInContext(`state.providers = [provider]; state.assetLibraries = []; state.models = [];
      showModal = (title, html, submit) => { captured = { title, html, submit }; };
      api = async (path, init) => { calls.push({ path, body: JSON.parse(init.body) }); };
      render = async () => {}; closeModal = () => {};`, context);
    runInContext("openVideoModelModal(null, 'tencent-vod-vega-video')", context);
    const html = runInContext("captured.html", context);
    expect(html).toContain('name="modelVersion"');
    expect(html).not.toContain('name="responseTaskIdPath"');
    context.form = { get: (key: string) => (({ adapterKey: "vega", displayName: "Vega", providerId: "vod", modelVersion: "1.5-pro", enabled: "false" } as Record<string, string>)[key]) };
    await runInContext("captured.submit(form)", context);
    expect(context.calls).toEqual([{ path: "/admin/api/models", body: { modelKey: "vega", displayName: "Vega", capability: "video", enabled: false, channel: { providerId: "vod", upstreamModelKey: "wand-vega-video", endpoint: "/", method: "POST", enabled: false, assetLibraryId: null, requestMapping: { strategy: "tencent-vod-vega-video", modelVersion: "1.5-pro" } } } }]);
  });

  it("preserves VOD strategy and version when saving an existing shared route", async () => {
    const context = appContext();
    const values: Record<string, string> = { platformModelKey: "vega", providerId: "vod", strategy: "tencent-vod-vega-video", enabled: "false", upstreamModelKey: "wand-vega-video", endpoint: "/", requestMapping: JSON.stringify({ strategy: "tencent-vod-vega-video", modelVersion: "1.5-pro" }), parameterSchema: "{}", responseMapping: "{}", poll: "{}" };
    Object.assign(context, { calls: [], model: { modelKey: "vega", capability: "video" }, row: { dataset: { key: "one" }, querySelector: (selector: string) => ({ value: values[selector.match(/name="([^"]+)"/)?.[1] ?? ""] ?? "" }) } });
    runInContext('api = async (path, init) => { calls.push(JSON.parse(init.body)); return {}; };', context);
    await runInContext("saveRouteRow(model, row, [])", context);
    const payload = (context.calls as Array<Record<string, unknown>>)[0];
    expect(payload.requestMapping).toEqual({ strategy: "tencent-vod-vega-video", modelVersion: "1.5-pro" });
    expect(payload.parameterSchema).toEqual({});
    expect(runInContext('modelRouteRow(model, { requestMapping: { strategy: "tencent-vod-vega-video" } })', context)).toContain('value="tencent-vod-vega-video" selected');
  });

  it("renders only the requested functional form and prices by adapter rather than platform model", async () => {
    const source = readFileSync(new URL("../src/admin-ui/vod-ui.js", import.meta.url), "utf8").replaceAll("export async function", "async function");
    const config = { site: "domestic", upstreamAccountKey: "account", subAppId: 1, usagePaths: {}, verifiedVersions: [], verifiedFeatures: [] };
    for (const area of ["channel", "pricing", "operations"]) {
      const view = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
      const paths: string[] = [];
      const context = createContext({ view, area, api: async (path: string) => {
        paths.push(path);
        if (path === "/admin/api/providers") return [provider];
        if (path.startsWith("/admin/api/vod/providers/")) return { config };
        if (path === "/admin/api/models") return [{ modelKey: "vega", displayName: "Vega", channels: [channel("one"), channel("two")] }];
        return [];
      } });
      runInContext(source, context);
      await runInContext('renderVodAdmin({api, view, area, providerId: "vod", adapterKey: "two"})', context);
      expect(view.innerHTML.includes('id="vod-provider-create"')).toBe(area === "channel");
      expect(view.innerHTML.includes('id="vod-price"')).toBe(area === "pricing");
      expect(view.innerHTML.includes('id="vod-usage"')).toBe(area === "operations");
      expect(view.innerHTML).not.toContain('id="vod-model-create"');
      if (area === "pricing") {
        expect(view.innerHTML).toContain('option value="two"');
        expect(view.innerHTML).not.toContain('option value="one"');
      } else {
        expect(paths).not.toContain("/admin/api/models");
      }
    }
  });
});
