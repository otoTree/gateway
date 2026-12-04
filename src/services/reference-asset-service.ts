import { vodConfig } from "../domain/vod.js";
import { failureRecord } from "../lib/failure-record.js";
import { createHash } from "node:crypto";
import { PublicApiError } from "../domain/errors.js";
import type {
  AssetConversion,
  AssetConversionStatus,
  AssetConversionType,
  AssetPreparationReference,
  AssetPreparationState,
  AssetLibrary,
  GenerationTask,
  ModelAdapter,
  Provider,
  ReferenceAssetRule
} from "../domain/types.js";
import { expandPaths, setPath } from "../lib/json-path.js";
import { id, nowIso } from "../lib/ids.js";
import {
  assetProviderConcurrency,
  configFor,
  VolcengineAssetProvider
} from "../adapters/volcengine-asset-provider.js";
import type { DatabaseStore } from "../repositories/database-store.js";

const DEFAULT_LEASE_MS = 60_000;
const MAX_TRANSIENT_ATTEMPTS = 3;

export interface AssetPreparationBuild {
  state: AssetPreparationState;
  hasReferences: boolean;
}

export interface AssetPreparationAdvance {
  state: AssetPreparationState;
  status: "waiting" | "ready" | "failed";
  replacedPayload?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
}

interface ReferenceTarget {
  path: string;
  assetType: AssetConversionType;
  sourceUrl: string;
  normalizedUrl: string;
}

export class ReferenceAssetService {
  private readonly groupInitialization = new Map<string, Promise<AssetLibrary>>();

  constructor(
    private readonly store: DatabaseStore,
    private readonly upstream = new VolcengineAssetProvider(),
    private readonly workerOwner = id("asset-worker")
  ) {}

  /** Initialize every configured Volcengine library without blocking unrelated libraries. */
  async initialize(): Promise<void> {
    const libraries = await this.store.listAssetLibraries();
    for (const library of libraries) await this.initializeLibrary(library.id);
  }

  async initializeLibrary(assetLibraryId: string): Promise<AssetLibrary> {
    const library = await this.store.getAssetLibrary(assetLibraryId);
    if (!library) throw new PublicApiError(404, "asset_library_not_found", "Asset library was not found.");
    if (!library.enabled) {
      return (
        (await this.store.updateAssetLibrary(library.id, {
          readiness: "disabled",
          readinessError: null,
          lastCheckedAt: nowIso()
        })) ?? library
      );
    }

    const boundProvider = await this.store.getProvider(library.providerId);
    if (boundProvider?.authMode === "tencent_tc3") {
      const c = vodConfig(boundProvider, false);
      return (await this.store.updateAssetLibrary(library.id, { readiness: c.enabled && c.materialsVerified ? "ready" : "disabled", readinessError: c.materialsVerified ? null : "VOD material contract is not verified", lastCheckedAt: nowIso() })) ?? library;
    }

    const requiresConversion = (await this.store.listModelAdapters()).some(
      (adapter) => adapter.capability === "video" && adapter.assetLibraryId === library.id
    );
    if (!requiresConversion) {
      return (
        (await this.store.updateAssetLibrary(library.id, {
          readiness: "ready",
          readinessError: null,
          lastCheckedAt: nowIso()
        })) ?? library
      );
    }

    const provider = await this.store.getProvider(library.providerId);
    if (!provider) return this.markInitializationError(library, "The bound asset provider no longer exists.");
    if (provider.status === "disabled") return this.markInitializationError(library, "The bound asset provider is disabled.");
    try {
      return await this.ensureAssetGroup(provider, library);
    } catch (error) {
      return (await this.store.getAssetLibrary(library.id)) ?? this.initializationError(library, truncateError(error));
    }
  }

  async buildPreparation(adapter: ModelAdapter, payload: Record<string, unknown>, accountId = "legacy"): Promise<AssetPreparationBuild | null> {
    if (!adapter.assetLibraryId || adapter.capability !== "video") return null;
    const library = await this.store.getAssetLibrary(adapter.assetLibraryId);
    if (!library) throw new PublicApiError(503, "asset_library_unavailable", "The model asset library is no longer available.");
    if (!library.enabled) throw new PublicApiError(503, "asset_library_disabled", "The model asset library is disabled.");

    const provider = await this.store.getProvider(library.providerId);
    if (!provider) throw new PublicApiError(503, "asset_provider_unavailable", "The model asset provider is no longer available.");

    const rules = referenceAssetRules(adapter.requestMapping);
    if (!rules.length) return null;
    const targets = collectReferenceTargets(payload, rules);
    if (!targets.length) return null;
    if (provider.status === "disabled") {
      throw new PublicApiError(503, "asset_provider_disabled", "The model asset provider is disabled.");
    }

    const references: AssetPreparationReference[] = [];
    const seenConversion = new Map<string, AssetConversion>();
    for (const target of targets) {
      const conversionKey = `${target.assetType}:${target.normalizedUrl}`;
      let conversion = seenConversion.get(conversionKey);
      if (!conversion) {
        conversion = await this.store.getOrCreateAssetConversion({
          assetLibraryId: library.id,
          assetType: target.assetType,
          sourceUrl: target.sourceUrl,
          sourceFingerprint: fingerprint(target.assetType, `${accountId}:${target.normalizedUrl}`)
        });
        seenConversion.set(conversionKey, conversion);
      }
      references.push({
        path: target.path,
        assetType: target.assetType,
        sourceUrl: target.sourceUrl,
        normalizedUrl: target.normalizedUrl,
        conversionId: conversion.id,
        status: conversion.status,
        assetId: conversion.upstreamAssetId,
        errorCode: conversion.errorCode,
        errorMessage: conversion.errorMessage,
        failureRecords: conversion.failureRecords ?? []
      });
    }
    return {
      hasReferences: references.length > 0,
      state: {
        libraryId: library.id,
        references,
        submissionAttempts: 0,
        lastError: null,
        updatedAt: nowIso()
      }
    };
  }

  async advanceTask(task: GenerationTask, owner: string): Promise<AssetPreparationAdvance> {
    const preparation = task.assetPreparation;
    if (!preparation || !preparation.references.length) {
      return { state: preparation ?? { libraryId: "", references: [], updatedAt: nowIso() }, status: "ready", replacedPayload: task.requestPayload };
    }
    const adapter = task.modelAdapterKey ? await this.store.getModelAdapter(task.modelAdapterKey) : null;
    const library = await this.store.getAssetLibrary(preparation.libraryId);
    const provider = library ? await this.store.getProvider(library.providerId) : null;
    if (!adapter || !library || !provider) {
      return this.failedAdvance(preparation, "asset_provider_invalid", "The bound model asset provider is not available.");
    }
    if (provider.status === "disabled") {
      return this.failedAdvance(preparation, "asset_provider_disabled", "The bound model asset provider is disabled.");
    }

    const uniqueIds = [...new Set(preparation.references.map((reference) => reference.conversionId).filter(Boolean))];
    const conversions = await mapWithConcurrency(uniqueIds, assetProviderConcurrency(provider), async (conversionId) => {
      const current = await this.store.getAssetConversion(conversionId);
      if (!current || current.status === "active" || current.status === "failed") return current;
      // Group initialization and asset creation can each use the full provider
      // timeout. Keep the lease until both requests can finish.
      const leaseMs = conversionLeaseMs(provider);
      const claimed = await this.store.claimAssetConversion(conversionId, owner, leaseMs);
      if (!claimed) return current;
      return this.advanceConversion(claimed, library, provider);
    });
    const conversionById = new Map(conversions.filter((item): item is AssetConversion => Boolean(item)).map((item) => [item.id, item]));
    const nextReferences = preparation.references.map((reference) => {
      const conversion = conversionById.get(reference.conversionId);
      if (!conversion) {
        return {
          ...reference,
          status: "failed" as const,
          errorCode: "asset_conversion_missing",
          errorMessage: "The reference asset conversion record no longer exists."
        };
      }
      if (conversion.status === "active" && !conversion.upstreamAssetId) {
        return {
          ...reference,
          status: "failed" as const,
          assetId: null,
          errorCode: "asset_conversion_missing_id",
          errorMessage: "The active asset conversion has no upstream asset ID."
        };
      }
      return {
        ...reference,
        status: conversion.status,
        assetId: conversion.upstreamAssetId,
        errorCode: conversion.errorCode,
        errorMessage: conversion.errorMessage,
        failureRecords: conversion.failureRecords ?? []
      };
    });
    const nextState: AssetPreparationState = { ...preparation, references: nextReferences, updatedAt: nowIso() };
    const allTerminal = nextReferences.every((reference) => reference.status === "active" || reference.status === "failed");
    const failed = nextReferences.filter((reference) => reference.status === "failed");
    if (failed.length && allTerminal) {
      return {
        state: nextState,
        status: "failed",
        errorCode: "reference_asset_conversion_failed",
        errorMessage: `Reference asset conversion failed for ${failed.length} item(s): ${failed.map((item) => `${item.path} [${item.errorCode ?? "unknown_error"}] ${item.errorMessage ?? "Failure reason unavailable"}`).join("; ")}`
      };
    }
    if (nextReferences.every((reference) => reference.status === "active" && Boolean(reference.assetId))) {
      const replacedPayload = replaceReferenceAssets(task.requestPayload, nextReferences);
      return { state: nextState, status: "ready", replacedPayload };
    }
    return { state: nextState, status: "waiting" };
  }

  private async advanceConversion(conversion: AssetConversion, library: AssetLibrary, provider: Provider): Promise<AssetConversion> {
    let stage = "asset_group_create";
    try {
      library = await this.ensureAssetGroup(provider, library);
      if (!conversion.upstreamAssetId) {
        stage = "asset_create";
        const assetId = await this.upstream.createAsset(provider, library, library.upstreamGroupId!, conversion.sourceUrl, conversion.assetType);
        return (
          (await this.store.updateAssetConversion(conversion.id, {
            upstreamAssetId: assetId,
            status: "processing",
            errorCode: null,
            errorMessage: null,
            leaseOwner: null,
            leaseUntil: null,
            lastCheckedAt: nowIso()
          })) ?? conversion
        );
      }
      stage = "asset_query";
      const info = await this.upstream.getAsset(provider, library, conversion.upstreamAssetId);
      return (
        (await this.store.updateAssetConversion(conversion.id, {
          status: info.status === "Active" ? "active" : info.status === "Failed" ? "failed" : "processing",
          upstreamAssetId: info.assetId,
          errorCode: info.errorCode,
          errorMessage: info.errorMessage,
          ...(info.status === "Failed" ? { failureRecords: [info.failure ?? failureRecord({
            stage, code: info.errorCode, message: info.errorMessage, payload: info.raw, assetId: conversion.upstreamAssetId
          })] } : {}),
          leaseOwner: null,
          leaseUntil: null,
          lastCheckedAt: nowIso()
        })) ?? conversion
      );
    } catch (error) {
      const nextAttemptCount = conversion.attemptCount + 1;
      const retryable = isRetryable(error) && nextAttemptCount < MAX_TRANSIENT_ATTEMPTS;
      return (
        (await this.store.updateAssetConversion(conversion.id, {
          status: retryable ? (conversion.upstreamAssetId ? "processing" : "pending") : "failed",
          errorCode: errorCode(error, retryable ? "asset_provider_retryable" : "asset_conversion_failed"),
          errorMessage: truncateError(error),
          failureRecords: [failureRecord({ stage, error, assetId: conversion.upstreamAssetId })],
          attemptCount: nextAttemptCount,
          leaseOwner: null,
          leaseUntil: null,
          lastCheckedAt: nowIso()
        })) ?? conversion
      );
    }
  }

  private async ensureAssetGroup(provider: Provider, library: AssetLibrary): Promise<AssetLibrary> {
    if (library.upstreamGroupId) {
      if (library.readiness === "ready" && !library.readinessError) return library;
      return (
        (await this.store.updateAssetLibrary(library.id, {
          readiness: "ready",
          readinessError: null,
          lastCheckedAt: nowIso()
        })) ?? library
      );
    }
    const existing = this.groupInitialization.get(library.id);
    if (existing) return existing;

    const initialization = (async () => {
      const latest = (await this.store.getAssetLibrary(library.id)) ?? library;
      if (latest.upstreamGroupId) {
        return (
          (await this.store.updateAssetLibrary(latest.id, {
            readiness: "ready",
            readinessError: null,
            lastCheckedAt: nowIso()
          })) ?? latest
        );
      }
      try {
        const groupId = await this.upstream.createAssetGroup(provider, latest);
        const updated = await this.store.updateAssetLibrary(latest.id, {
          upstreamGroupId: groupId,
          readiness: "ready",
          readinessError: null,
          lastCheckedAt: nowIso()
        });
        return updated ?? { ...latest, upstreamGroupId: groupId, readiness: "ready", readinessError: null, lastCheckedAt: nowIso() };
      } catch (error) {
        await this.store.updateAssetLibrary(latest.id, {
          readiness: "error",
          readinessError: truncateError(error),
          lastCheckedAt: nowIso()
        });
        throw error;
      }
    })();
    this.groupInitialization.set(library.id, initialization);
    try {
      return await initialization;
    } finally {
      if (this.groupInitialization.get(library.id) === initialization) this.groupInitialization.delete(library.id);
    }
  }

  private async markInitializationError(library: AssetLibrary, message: string): Promise<AssetLibrary> {
    return (
      (await this.store.updateAssetLibrary(library.id, {
        readiness: "error",
        readinessError: message,
        lastCheckedAt: nowIso()
      })) ?? this.initializationError(library, message)
    );
  }

  private initializationError(library: AssetLibrary, message: string): AssetLibrary {
    return { ...library, readiness: "error", readinessError: message, lastCheckedAt: nowIso() };
  }

  private failedAdvance(state: AssetPreparationState, code: string, message: string): AssetPreparationAdvance {
    const references = state.references.map((reference) =>
      reference.status === "active" && reference.assetId
        ? reference
        : { ...reference, status: "failed" as const, errorCode: code, errorMessage: message }
    );
    return { state: { ...state, references, lastError: message, updatedAt: nowIso() }, status: "failed", errorCode: code, errorMessage: message };
  }
}

export class ReferenceAssetWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;

  constructor(
    private readonly store: DatabaseStore,
    private readonly assets: ReferenceAssetService,
    private readonly onReady: (taskId: string, payload: Record<string, unknown>) => Promise<void>,
    private readonly onFailed: (taskId: string, code: string, message: string, state: AssetPreparationState) => Promise<void>,
    private readonly intervalMs = 250,
    private readonly owner = id("asset-worker"),
    private readonly onError: (error: unknown) => void = () => undefined
  ) {}

  async initialize(): Promise<void> {
    await this.assets.initialize();
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.runOnce().catch(this.onError), Math.max(100, this.intervalMs));
    void this.runOnce().catch(this.onError);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    while (this.running) await new Promise((resolve) => setTimeout(resolve, 10));
  }

  async runOnce(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const tasks = await this.store.listReferencePreparationTasks(100);
      for (const candidate of tasks) {
        const task = await this.store.claimReferencePreparationTask(candidate.id, this.owner, DEFAULT_LEASE_MS);
        if (!task) continue;
        try {
          if (task.stage === "submitting") {
            await this.store.updateTask(task.id, { stage: "submission_unknown", errorCode: "submission_unknown", errorMessage: "Submission was interrupted. Confirm the upstream result before closing this task.", workerLeaseOwner: null, workerLeaseUntil: null });
            continue;
          }
          const result = await this.assets.advanceTask(task, this.owner);
          await this.store.updateTask(task.id, {
            assetPreparation: result.state,
            ...(result.status === "ready" ? { stage: "submitting" as const } : {}),
            ...(result.status === "ready" ? {} : { workerLeaseOwner: null, workerLeaseUntil: null }),
            nextPollAt: result.status === "waiting" ? new Date(Date.now() + 1_000).toISOString() : null
          });
          if (result.status === "ready" && result.replacedPayload) {
            await this.onReady(task.id, result.replacedPayload);
            await this.store.updateTask(task.id, { workerLeaseOwner: null, workerLeaseUntil: null });
          }
          if (result.status === "failed") {
            await this.onFailed(
              task.id,
              result.errorCode ?? "reference_asset_conversion_failed",
              result.errorMessage ?? "Reference asset conversion failed.",
              result.state
            );
          }
        } catch (error) {
          await this.onFailed(task.id, errorCode(error, "reference_asset_worker_failed"), truncateError(error), task.assetPreparation!);
        }
      }
    } finally {
      this.running = false;
    }
  }
}

export function referenceAssetRules(mapping: Record<string, unknown>): ReferenceAssetRule[] {
  const rules: ReferenceAssetRule[] = [];
  const add = (path: unknown, assetType: unknown, urlPath?: unknown) => {
    if (typeof path !== "string" || !path.trim()) return;
    const normalizedType = normalizeAssetType(assetType);
    if (!normalizedType) return;
    rules.push({ path: path.trim(), assetType: normalizedType, ...(typeof urlPath === "string" && urlPath.trim() ? { urlPath: urlPath.trim() } : {}) });
  };
  const addValue = (value: unknown, defaultType?: AssetConversionType, defaultUrlPath?: unknown) => {
    if (typeof value === "string") {
      add(value, defaultType ?? "Image", defaultUrlPath);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) addValue(item, defaultType, defaultUrlPath);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    const type = normalizeAssetType(record.assetType ?? record.type) ?? defaultType;
    const urlPath = record.urlPath ?? defaultUrlPath;
    if (record.path !== undefined) add(record.path, type, urlPath);
    if (record.paths !== undefined) addValue(record.paths, type, urlPath);
  };
  const configured = mapping.referenceAssets;
  if (Array.isArray(configured)) {
    for (const item of configured) addValue(item, "Image");
  } else if (configured && typeof configured === "object") {
    const record = configured as Record<string, unknown>;
    if (record.path !== undefined || record.paths !== undefined || record.assetType !== undefined || record.type !== undefined) {
      addValue(record, "Image");
    } else {
      for (const [key, value] of Object.entries(record)) {
        const type = normalizeAssetType(key);
        if (!type) continue;
        addValue(value, type);
      }
    }
  }
  const aliases: Array<[string, AssetConversionType]> = [
    ["referenceImages", "Image"],
    ["referenceVideos", "Video"],
    ["referenceAudios", "Audio"]
  ];
  for (const [key, type] of aliases) {
    addValue(mapping[key], type);
  }
  return dedupeRules(rules);
}

function collectReferenceTargets(payload: Record<string, unknown>, rules: ReferenceAssetRule[]): ReferenceTarget[] {
  const targets: ReferenceTarget[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    for (const match of expandPaths(payload, rule.path)) {
      const nested = rule.urlPath ? expandPaths(match.value, rule.urlPath) : [{ path: "$", value: match.value }];
      for (const child of nested) {
        const values = rule.urlPath
          ? [{ path: joinConcretePaths(match.path, child.path), value: child.value }]
          : Array.isArray(child.value)
            ? child.value.map((value, index) => ({ path: `${match.path}[${index}]`, value }))
            : [{ path: match.path, value: child.value }];
        for (const item of values) {
          const targetPath = item.path;
          const source = normalizeSourceUrl(item.value);
          if (source.kind === "asset") continue;
          if (source.kind === "invalid") {
            throw new PublicApiError(400, "invalid_reference_asset", `Reference asset at ${targetPath} must be an HTTP(S) URL or asset:// URI.`);
          }
          const key = `${rule.assetType}:${targetPath}`;
          if (seen.has(key)) continue;
          seen.add(key);
          targets.push({
            path: targetPath,
            assetType: rule.assetType,
            sourceUrl: source.sourceUrl,
            normalizedUrl: source.normalizedUrl
          });
        }
      }
    }
  }
  return targets;
}

function replaceReferenceAssets(payload: Record<string, unknown>, references: AssetPreparationReference[]): Record<string, unknown> {
  const next = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  for (const reference of references) {
    if (reference.assetId) setPath(next, reference.path, `asset://${reference.assetId}`);
  }
  return next;
}

function normalizeSourceUrl(value: unknown):
  | { kind: "asset"; sourceUrl: string; normalizedUrl: string }
  | { kind: "http"; sourceUrl: string; normalizedUrl: string }
  | { kind: "invalid" } {
  if (typeof value !== "string" || !value.trim()) return { kind: "invalid" };
  const sourceUrl = value.trim();
  if (/^asset:\/\/[A-Za-z0-9._:-]+$/i.test(sourceUrl)) return { kind: "asset", sourceUrl, normalizedUrl: sourceUrl };
  try {
    const parsed = new URL(sourceUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { kind: "invalid" };
    const normalizedUrl = parsed.toString();
    return { kind: "http", sourceUrl, normalizedUrl };
  } catch {
    return { kind: "invalid" };
  }
}

function fingerprint(type: AssetConversionType, normalizedUrl: string): string {
  return createHash("sha256").update(`${type}\0${normalizedUrl}`, "utf8").digest("hex");
}

function conversionLeaseMs(provider: Provider): number {
  // Leave a handoff margin for persisting the provider result.
  return Math.max(DEFAULT_LEASE_MS, 2 * configFor(provider).fetchTimeoutMs + 30_000);
}

function normalizeAssetType(value: unknown): AssetConversionType | null {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (["image", "images", "image_url", "imageurl"].includes(normalized)) return "Image";
  if (["video", "videos", "video_url", "videourl"].includes(normalized)) return "Video";
  if (["audio", "audios", "audio_url", "audiourl"].includes(normalized)) return "Audio";
  return null;
}

function dedupeRules(rules: ReferenceAssetRule[]): ReferenceAssetRule[] {
  const seen = new Set<string>();
  return rules.filter((rule) => {
    const key = `${rule.assetType}:${rule.path}:${rule.urlPath ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function joinConcretePaths(parent: string, child: string): string {
  if (child === "$" || child === "$." || child === "") return parent;
  if (child.startsWith("$")) {
    const relative = child.replace(/^\$\.?/, "");
    return relative ? `${parent}.${relative}`.replace(/\.\[/g, "[") : parent;
  }
  return `${parent}.${child}`.replace(/\.\[/g, "[");
}

function recordValue(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {};
}

function isRetryable(error: unknown): boolean {
  if (error && typeof error === "object" && (error as { retryable?: unknown }).retryable === true) return true;
  if (error && typeof error === "object") {
    const code = String((error as { code?: unknown }).code ?? "").toLowerCase();
    if (["aborterror", "econnreset", "econnrefused", "etimedout", "enotfound", "fetch_failed"].includes(code)) return true;
  }
  return false;
}

function errorCode(error: unknown, fallback: string): string {
  if (error instanceof PublicApiError) return error.code;
  if (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string") return String((error as { code: string }).code);
  return fallback;
}

function truncateError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "Unknown asset provider error.");
  return message.slice(0, 1000);
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}
