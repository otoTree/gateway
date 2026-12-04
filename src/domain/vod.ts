import { isIP } from "node:net";
import { isPublicAddress } from "../lib/remote-image.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { PublicApiError } from "./errors.js";
import type { ModelAdapter, Provider } from "./types.js";
import { creditsToNanos, nanosToCredits } from "../lib/credits.js";

export const VOD_STRATEGY = "tencent-vod-vega-video";
export const VOD_CONTRACT_VERSION = "2026-11-05.1";
export const vodVersions = ["1.0-lite", "1.5-lite", "1.0-pro", "1.0-pro-fast", "1.0-pro-mini", "1.5-pro"] as const;
export type VodVersion = typeof vodVersions[number];
export type Json = Record<string, unknown>;
export const obj = (v: unknown): Json => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Json : {};
export const fingerprint = (v: unknown): string => createHash("sha256").update(stable(v)).digest("hex");
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v !== null && typeof v === "object") return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable((v as Json)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}
export function vodError(code: string, message: string, status = 400): never { throw new PublicApiError(status, code, message); }
export const isVodAdapter = (a: ModelAdapter): boolean => a.capability === "video" && a.requestMapping.strategy === VOD_STRATEGY;

export const vodConfigSchema = z.object({
  site: z.enum(["domestic", "international"]).default("domestic"),
  upstreamAccountKey: z.string().min(1),
  subAppId: z.number().int().positive().safe(),
  enabled: z.boolean().default(false),
  internationalVerified: z.boolean().default(false),
  proEnabled: z.boolean().default(false),
  realPersonEnabled: z.boolean().default(false),
  materialsVerified: z.boolean().default(false),
  livenessVerified: z.boolean().default(false),
  verifiedVersions: z.array(z.enum(vodVersions)).default([]),
  verifiedFeatures: z.array(z.enum(["draft", "edit", "extend", "last_frame", "tokens"])).default([]),
  quotaGroup: z.string().min(1).default("vega"),
  generationConcurrency: z.number().int().min(1).max(100).default(1),
  actionQps: z.number().min(0.1).max(100).default(1),
  actionLimits: z.record(z.number().min(0.1).max(100)).default({}),
  pollIntervalMs: z.number().int().min(1000).max(300000).default(5000),
  requestTimeoutMs: z.number().int().min(1000).max(120000).default(30000),
  usagePaths: z.object({ inputImages: z.string().optional(), inputSeconds: z.string().optional(), outputSeconds: z.string().optional(), tokens: z.string().optional() }).default({}),
  inputSecondsAreBillable: z.boolean().default(true),
  maxBillableInputSeconds: z.number().positive().max(600).default(15),
  maxBillableTokens: z.number().int().positive().optional(),
  defaultStorageMode: z.enum(["temporary", "permanent"]).default("temporary"),
  costProfileId: z.string().optional(),
  callbackToken: z.string().min(32).optional()
});
export type VodConfig = z.infer<typeof vodConfigSchema>;
export function vodConfig(p: Provider, requireEnabled = true): VodConfig {
  const result = vodConfigSchema.safeParse({ ...p.config, ...obj(p.config.vod), subAppId: p.config.subAppId, upstreamAccountKey: p.config.upstreamAccountKey });
  if (p.authMode !== "tencent_tc3" || !result.success) return vodError("vod_configuration_invalid", "Configure VOD account, application and capability contract.", 503);
  if (requireEnabled && (!result.data.enabled || result.data.site === "international" && !result.data.internationalVerified)) return vodError("vod_capability_disabled", "This VOD site is not verified and enabled.", 503);
  return result.data;
}
export function vodScope(p: Provider): string {
  const c = vodConfig(p, false);
  return `${c.site}:${c.upstreamAccountKey}:${c.subAppId}`;
}
export function vodCapabilities(version: VodVersion) {
  const lite = version.endsWith("lite");
  const v15 = version.startsWith("1.5");
  return {
    version, contractVersion: VOD_CONTRACT_VERSION,
    minDuration: version === "1.5-lite" ? 2 : 4, maxDuration: v15 ? 30 : 15,
    autoDuration: version !== "1.0-lite",
    maxImages: version === "1.5-pro" ? 30 : v15 ? 10 : 9,
    maxVideos: version === "1.5-pro" ? 10 : v15 ? 5 : 3,
    maxAudios: version === "1.5-pro" ? 10 : v15 ? 5 : 3,
    maxReferences: version === "1.5-pro" ? 50 : v15 ? 20 : 12,
    resolutions: version === "1.0-lite" ? ["480p", "768p", "1080p"] : ["480p", "720p", "1080p"],
    maxInputVideoSeconds: 15, maxInputAudioSeconds: version === "1.5-pro" ? 30 : 15,
    enhancePromptDefault: lite, draft: version === "1.5-pro", pro: !lite,
    verificationRequired: true
  };
}

export function validateSourceUrl(value: string): string {
  let u: URL; try { u = new URL(value); } catch { return vodError("source_url_invalid", "A valid HTTP(S) source URL is required."); }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.hash) return vodError("source_url_invalid", "Only HTTP(S) URLs without credentials or fragments are supported.");
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicAddress(host)) return vodError("source_url_invalid", "Private or reserved network source URLs are not allowed.");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "::" || /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || /^(fc|fd|fe80):/i.test(host)) return vodError("source_url_invalid", "Private network source URLs are not allowed.");
  return value;
}
const sourceSchema = z.discriminatedUnion("type", [z.object({ type: z.literal("url"), url: z.string().max(8192) }).strict(), z.object({ type: z.literal("asset"), id: z.string().min(1) }).strict()]);
const referenceSchema = z.object({ kind: z.enum(["image", "video", "audio"]), role: z.enum(["reference", "first_frame", "last_frame"]).default("reference"), source: sourceSchema, group_id: z.string().optional() }).strict();
const outputSchema = z.object({ duration: z.union([z.number().int().positive(), z.literal("auto")]).default(5), resolution: z.string().default("720p"), aspect_ratio: z.enum(["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "adaptive"]).default("16:9"), audio: z.boolean().default(true), storage_mode: z.enum(["temporary", "permanent"]).optional(), watermark: z.boolean().optional() }).strict();
const optionsSchema = z.object({ mode: z.enum(["generate", "draft", "finalize", "edit", "extend"]).default("generate"), return_last_frame: z.boolean().default(false), enhance_prompt: z.boolean().optional(), draft_task_id: z.string().optional() }).strict();
export const platformVideoSchema = z.object({ model: z.string().min(1), input_format: z.literal("platform").default("platform"), prompt: z.string().max(20000).optional(), asset_library_key: z.string().optional(), references: z.array(referenceSchema).default([]), output: outputSchema.default({}), options: optionsSchema.default({}), metadata: z.record(z.unknown()).optional() }).strict();
export const vodValidationRequestSchema = z.object({ project_name: z.string().min(1).optional(), asset_library_key: z.string().min(1).optional(), end_user_id: z.string().min(1).max(256) }).refine(v => !!(v.project_name || v.asset_library_key) && (!v.project_name || !v.asset_library_key || v.project_name === v.asset_library_key), "Supply one consistent asset library key.");
export type VodVideoInput = z.infer<typeof platformVideoSchema>;
function parseJsonString(v: unknown, name: string): Json {
  if (typeof v !== "string" || v.length > 32768) return vodError("vod_extinfo_invalid", `${name} must be a bounded JSON string.`);
  try { const p: unknown = JSON.parse(v); if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error(); return p as Json; } catch { return vodError("vod_extinfo_invalid", `${name} must contain an object.`); }
}
function onlyKeys(o: Json, keys: string[], name: string) { if (Object.keys(o).some(k => !keys.includes(k))) vodError("vod_parameter_unsupported", `Unsupported ${name} parameter.`); }
export function normalizeVodVideo(body: Json, adapter: ModelAdapter, provider: Provider): VodVideoInput {
  const c = vodConfig(provider); const version = z.enum(vodVersions).parse(adapter.requestMapping.modelVersion);
  if (!c.verifiedVersions.includes(version) || vodCapabilities(version).pro && !c.proEnabled) return vodError("vod_model_disabled", "This model version has not been verified and enabled.", 503);
  let value: unknown = body;
  if (body.input_format === "vod") {
    onlyKeys(body, ["model", "input_format", "vod", "asset_library_key", "metadata"], "request");
    const v = obj(body.vod); onlyKeys(v, ["Prompt", "ModelName", "ModelVersion", "SubAppId", "FileInfos", "OutputConfig", "ExtInfo"], "VOD");
    if (v.ModelName !== undefined && v.ModelName !== "wand-vega-video" || v.ModelVersion !== undefined && v.ModelVersion !== version || v.SubAppId !== undefined && String(v.SubAppId) !== String(c.subAppId)) return vodError("vod_scope_mismatch", "Native model/application fields must match the selected route.");
    const out = obj(v.OutputConfig); onlyKeys(out, ["Duration", "Resolution", "AspectRatio", "AudioGeneration", "StorageMode", "LogoAdd"], "OutputConfig");
    const ext = v.ExtInfo === undefined ? {} : parseJsonString(v.ExtInfo, "ExtInfo"); onlyKeys(ext, ["WandVegaParameters", "AdditionalParameters"], "ExtInfo");
    const wand = ext.WandVegaParameters === undefined ? {} : parseJsonString(ext.WandVegaParameters, "WandVegaParameters");
    const extra = ext.AdditionalParameters === undefined ? {} : parseJsonString(ext.AdditionalParameters, "AdditionalParameters");
    onlyKeys(wand, ["enhance_prompt", "return_last_frame", "draft", "draft_task_id", "omni_reference_task_type"], "WandVegaParameters");
    onlyKeys(extra, [], "AdditionalParameters");
    if (v.FileInfos !== undefined && !Array.isArray(v.FileInfos)) return vodError("vod_references_invalid", "FileInfos must be an array.");
    const references = ((v.FileInfos ?? []) as unknown[]).map(file => {
      const f = obj(file); onlyKeys(f, ["Type", "Url", "Category", "Usage"], "FileInfo");
      if (f.Type !== "Url" || typeof f.Url !== "string") return vodError("unmanaged_vod_file", "Use an owned platform asset or a URL; unmanaged FileId references are denied.");
      const category = { Image: "image", Video: "video", Audio: "audio" }[String(f.Category)];
      const role = { Reference: "reference", FirstFrame: "first_frame", LastFrame: "last_frame" }[String(f.Usage ?? "Reference")];
      if (!category || !role) return vodError("vod_references_invalid", "Invalid reference category or usage.");
      return { kind: category, role, source: f.Url.startsWith("asset://") ? { type: "asset", id: f.Url } : { type: "url", url: f.Url } };
    });
    if (out.AudioGeneration !== undefined && !["Enabled", "Disabled"].includes(String(out.AudioGeneration)) || out.StorageMode !== undefined && !["Temporary", "Permanent"].includes(String(out.StorageMode))) return vodError("vod_output_invalid", "Invalid native output value.");
    value = { model: body.model, input_format: "platform", asset_library_key: body.asset_library_key, metadata: body.metadata, prompt: v.Prompt, references,
      output: { ...(out.Duration === undefined ? {} : { duration: out.Duration === -1 ? "auto" : out.Duration }), ...(out.Resolution === undefined ? {} : { resolution: String(out.Resolution).toLowerCase() }), ...(out.AspectRatio === undefined ? {} : { aspect_ratio: out.AspectRatio }), ...(out.AudioGeneration === undefined ? {} : { audio: out.AudioGeneration === "Enabled" }), ...(out.StorageMode === undefined ? {} : { storage_mode: String(out.StorageMode).toLowerCase() }), ...(out.LogoAdd === undefined ? {} : { watermark: out.LogoAdd }) },
      options: { mode: wand.draft_task_id ? "finalize" : wand.draft === true ? "draft" : wand.omni_reference_task_type ?? "generate", return_last_frame: wand.return_last_frame ?? false, enhance_prompt: wand.enhance_prompt, draft_task_id: wand.draft_task_id } };
  }
  const input = platformVideoSchema.parse(value); const cap = vodCapabilities(version);
  const final = input.options.mode === "finalize";
  if (final) {
    const raw = obj(value);
    if (!input.options.draft_task_id || input.prompt !== undefined || input.references.length || Object.keys(obj(raw.output)).some(k => k !== "resolution")) return vodError("vod_draft_invalid", "Finalize requires an owned draft ID and only an output resolution override.");
  } else if (!input.prompt?.trim()) return vodError("prompt_required", "A non-empty prompt is required.");
  if (version === "1.0-lite" && obj(obj(value).output).resolution === undefined) input.output.resolution = "768p";
  if (!cap.resolutions.includes(input.output.resolution)) return vodError("vod_resolution_invalid", "Resolution is not in the verified model capability matrix.");
  if (input.output.duration === "auto" ? !cap.autoDuration : input.output.duration < cap.minDuration || input.output.duration > cap.maxDuration) return vodError("vod_duration_invalid", "Duration is outside the model limits.");
  for (const [kind, max] of [["image", cap.maxImages], ["video", cap.maxVideos], ["audio", cap.maxAudios]] as const) if (input.references.filter(r => r.kind === kind).length > max) return vodError("vod_reference_limit", "Too many references for the selected version.");
  if (input.references.length > cap.maxReferences || input.references.some(r => r.kind !== "image" && r.role !== "reference") || input.references.filter(r => r.role === "first_frame").length > 1 || input.references.filter(r => r.role === "last_frame").length > 1) return vodError("vod_reference_limit", "Invalid reference count or frame roles.");
  if (version === "1.5-pro" && input.references.some(r => r.kind === "audio") && !input.references.some(r => r.kind !== "audio")) return vodError("vod_reference_invalid", "Audio references require an image or video.");
  for (const r of input.references) if (r.source.type === "url") validateSourceUrl(r.source.url);
  if (["draft", "finalize"].includes(input.options.mode) && (!cap.draft || !c.verifiedFeatures.includes("draft"))) return vodError("vod_feature_disabled", "Draft is not verified for this channel.");
  if (input.options.mode === "draft" && input.output.resolution !== "480p") return vodError("vod_draft_invalid", "Draft requires 480p output.");
  if (["edit", "extend"].includes(input.options.mode)) {
    if (!c.verifiedFeatures.includes(input.options.mode as "edit" | "extend")) return vodError("vod_feature_disabled", "This operation is not verified.");
    if (!input.references.some(r => r.kind === "video") || input.output.aspect_ratio !== "adaptive" || input.options.mode === "edit" && input.output.duration !== "auto") return vodError("vod_edit_invalid", "Edit/extend require reference video and adaptive ratio; edit requires auto duration.");
  }
  if (input.options.return_last_frame && !c.verifiedFeatures.includes("last_frame")) return vodError("vod_feature_disabled", "Last-frame output is not verified.");
  input.output.storage_mode ??= c.defaultStorageMode;
  input.options.enhance_prompt ??= cap.enhancePromptDefault;
  return input;
}

export function vodCreatePayload(input: VodVideoInput, version: VodVersion, subAppId: number, files: Json[], sessionId: string, draftId?: string): Json {
  const parameters: Json = {};
  if (draftId) parameters.draft_task_id = draftId;
  else { parameters.enhance_prompt = input.options.enhance_prompt; if (input.options.mode === "draft") parameters.draft = true; if (["edit", "extend"].includes(input.options.mode)) parameters.omni_reference_task_type = input.options.mode; }
  if (!draftId && input.options.return_last_frame) parameters.return_last_frame = true;
  return { SubAppId: subAppId, ModelName: "wand-vega-video", ModelVersion: version, SessionId: sessionId,
    ...(!draftId ? { Prompt: input.prompt, FileInfos: files } : {}),
    OutputConfig: draftId ? { Resolution: input.output.resolution.toUpperCase() } : { Duration: input.output.duration === "auto" ? -1 : input.output.duration, Resolution: input.output.resolution.toUpperCase(), AspectRatio: input.output.aspect_ratio, AudioGeneration: input.output.audio ? "Enabled" : "Disabled", StorageMode: input.output.storage_mode === "permanent" ? "Permanent" : "Temporary", ...(input.output.watermark === undefined ? {} : { LogoAdd: input.output.watermark }) },
    ExtInfo: JSON.stringify({ WandVegaParameters: JSON.stringify(parameters) }) };
}

const rate = z.union([z.string().regex(/^\d+(\.\d{1,9})?$/), z.number().finite().nonnegative()]);
export const vodPriceSchema = z.object({
  version: z.literal(1), mode: z.enum(["components", "tokens"]),
  rates: z.record(z.object({ image: rate.default("0"), inputSecond: rate.default("0"), outputSecond: rate.default("0"), tokenPerMillion: rate.default("0") }).strict()),
  freeImages: z.number().int().min(0).default(0), inputFloor: z.enum(["none", "two_thirds_output"]).default("none"),
  tokenField: z.enum(["completion", "total"]).default("completion")
}).strict();
export type VodPrice = z.infer<typeof vodPriceSchema>;
export interface VodUsage { inputImages: number | null; inputSeconds: number | null; outputSeconds: number | null; completionTokens: number | null; totalTokens: number | null; inputSecondsBillable: boolean; }
export function priceVod(price: VodPrice, resolution: string, hasVideo: boolean, usage: VodUsage, multiplier: number | string = 1): { credits: number; breakdown: Json } | null {
  const rates = price.rates[`${resolution}:${hasVideo ? "with_video" : "without_video"}`];
  if (!rates) return vodError("vod_pricing_missing", "No price is configured for this resolution/input tier.", 503);
  const nanos = (v: number | string) => creditsToNanos(v);
  const multiply = (amount: number, value: number | string): bigint => (nanos(amount) * nanos(value) + 999999999n) / 1000000000n;
  let total = 0n; const breakdown: Json = { resolution, hasVideo, mode: price.mode };
  if (price.mode === "tokens") {
    const tokens = price.tokenField === "total" ? usage.totalTokens : usage.completionTokens;
    if (tokens === null) return null;
    total = (BigInt(tokens) * nanos(rates.tokenPerMillion) + 999999n) / 1000000n;
    Object.assign(breakdown, { tokens, tokenField: price.tokenField });
  } else {
    if (usage.outputSeconds === null || usage.outputSeconds <= 0 || hasVideo && usage.inputSeconds === null && nanos(rates.inputSecond) > 0n || usage.inputImages === null && nanos(rates.image) > 0n) return null;
    const images = Math.max((usage.inputImages ?? 0) - price.freeImages, 0);
    let seconds = hasVideo ? usage.inputSeconds ?? 0 : 0;
    if (hasVideo && !usage.inputSecondsBillable && price.inputFloor === "two_thirds_output") seconds = Math.max(seconds, Math.ceil(usage.outputSeconds * 2 / 3));
    total = multiply(images, rates.image) + multiply(seconds, rates.inputSecond) + multiply(usage.outputSeconds, rates.outputSecond);
    Object.assign(breakdown, { chargedImages: images, inputSeconds: seconds, outputSeconds: usage.outputSeconds });
  }
  total = (total * nanos(multiplier) + 999999999n) / 1000000000n;
  return { credits: nanosToCredits(total), breakdown: { ...breakdown, rates, multiplier } };
}

/** Customer-facing rate table; procurement profiles never pass through this helper. */
export function effectiveVodPrice(value: unknown, multiplier: number | string) {
  const price = vodPriceSchema.parse(value);
  return { ...price, rates: Object.fromEntries(Object.entries(price.rates).map(([tier, rates]) => [tier, Object.fromEntries(Object.entries(rates).map(([key, rate]) => [key, nanosToCredits((creditsToNanos(rate) * creditsToNanos(multiplier) + 999999999n) / 1000000000n)]))])) };
}
