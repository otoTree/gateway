import type { VolcengineControlPlaneClient } from "./volcengine-control-plane.js";
import type { AssetLibrary, AssetConversionType, FailureRecord, Provider } from "../domain/types.js";
import { failureRecord, rememberUpstreamResponse, hasUpstreamError, upstreamErrorCode, upstreamErrorMessage, upstreamRequestId } from "../lib/failure-record.js";
import { decodeVolcengineAccessKeyCredentials, signVolcengineRequest } from "../lib/volcengine-signature.js";

export type VolcengineAssetStatus = "Processing" | "Active" | "Failed";

export interface VolcengineAssetProviderConfig {
  service: string;
  version: string;
  region: string;
  endpoint: string;
  createAssetGroupAction: string;
  createAssetAction: string;
  getAssetAction: string;
  fetchTimeoutMs: number;
}

export interface VolcengineAssetInfo {
  status: VolcengineAssetStatus;
  assetId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  raw: Record<string, unknown>;
  failure?: FailureRecord;
}

export class VolcengineAssetProvider {
  private readonly responseMetadata = new WeakMap<Record<string, unknown>, { httpStatus: number; requestId: string | null; action: string }>();
  constructor(private readonly fetchImpl: typeof fetch = fetch, private readonly control?: VolcengineControlPlaneClient) {}

  async createAssetGroup(provider: Provider, library: AssetLibrary): Promise<string> {
    const response = await this.call(provider, configFor(provider), "createAssetGroupAction", {
      Name: library.name,
      Description: library.description,
      GroupType: "AIGC",
      ProjectName: library.upstreamProjectName
    });
    const groupId = firstString(response, ["$.Id", "$.Result.Id", "$.GroupId", "$.Result.GroupId"]);
    if (!groupId) throw providerResponseError("asset_group_id_missing", "Volcengine did not return an asset group ID.", response);
    return groupId;
  }

  async createAsset(
    provider: Provider,
    library: AssetLibrary,
    groupId: string,
    sourceUrl: string,
    assetType: AssetConversionType
  ): Promise<string> {
    const response = await this.call(provider, configFor(provider), "createAssetAction", {
      GroupId: groupId,
      URL: sourceUrl,
      AssetType: assetType,
      ProjectName: library.upstreamProjectName
    });
    const assetId = firstString(response, ["$.Id", "$.Result.Id", "$.AssetId", "$.Result.AssetId"]);
    if (!assetId) throw providerResponseError("asset_id_missing", "Volcengine did not return an asset ID.", response);
    return assetId;
  }

  async getAsset(provider: Provider, library: AssetLibrary, assetId: string): Promise<VolcengineAssetInfo> {
    const response = await this.call(provider, configFor(provider), "getAssetAction", {
      Id: assetId,
      ProjectName: library.upstreamProjectName
    });
    const rawStatus = firstStringFromPaths(response, [
      "$.Status",
      "$.Result.Status",
      "$.Result.Asset.Status",
      "$.Asset.Status",
      "$.Data.Status",
      "$.Data.Asset.Status"
    ])?.toLowerCase() ?? "processing";
    if (rawStatus === "active" || rawStatus === "succeeded" || rawStatus === "success") {
      return { status: "Active", assetId, errorCode: null, errorMessage: null, raw: response };
    }
    if (rawStatus === "failed" || rawStatus === "error" || rawStatus === "rejected") {
      const code = upstreamErrorCode(response, "asset_processing_failed");
      const message = upstreamErrorMessage(response, `Volcengine returned asset status "${rawStatus}" without a readable failure reason; inspect the recorded upstream response.`);
      const metadata = this.responseMetadata.get(response);
      return {
        status: "Failed", assetId, errorCode: code, errorMessage: message, raw: response,
        failure: failureRecord({ stage: "asset_query", code, message, payload: response, assetId,
          httpStatus: metadata?.httpStatus, requestId: metadata?.requestId, action: metadata?.action })
      };
    }
    return { status: "Processing", assetId, errorCode: null, errorMessage: null, raw: response };
  }

  private async call(
    provider: Provider,
    config: VolcengineAssetProviderConfig,
    actionKey: "createAssetGroupAction" | "createAssetAction" | "getAssetAction",
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    if (provider.authMode === "volcengine_ak" && this.control) {
      const raw = await this.control.call(provider, config[actionKey], payload);
      const metadata = this.control.responses.get(raw);
      if (metadata) this.responseMetadata.set(raw, metadata);
      return raw;
    }
    const url = resolveEndpoint(provider.baseUrl, config.endpoint);
    // Volcengine's universal API takes Action and Version in the query string.
    // They must be present before signing so the signature covers the exact URL
    // that is sent on the wire.
    for (const [key, value] of Object.entries(provider.commonQuery ?? {})) {
      url.searchParams.set(key, value);
    }
    url.searchParams.set("Action", config[actionKey]);
    url.searchParams.set("Version", config.version);
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      "content-type": "application/json; charset=utf-8",
      accept: "application/json"
    };
    for (const [key, value] of Object.entries(provider.commonHeaders ?? {})) {
      const lower = key.toLowerCase();
      if (isBlockedHeader(lower)) continue;
      headers[lower] = value;
    }

    const action = config[actionKey];
    if (provider.authMode === "volcengine_ak") {
      Object.assign(
        headers,
        signVolcengineRequest({
          url,
          method: "POST",
          headers,
          body,
          service: config.service,
          region: config.region,
          credentials: decodeVolcengineAccessKeyCredentials(resolveSecret(provider.secretRef))
        })
      );
    } else if (provider.authMode === "bearer") {
      headers.authorization = `Bearer ${resolveSecret(provider.secretRef)}`;
    } else if (provider.authMode === "api_key_header") {
      headers["x-api-key"] = resolveSecret(provider.secretRef);
    } else if (provider.authMode === "api_key_query") {
      url.searchParams.set("api_key", resolveSecret(provider.secretRef));
    } else if (provider.authMode === "basic") {
      headers.authorization = `Basic ${resolveSecret(provider.secretRef)}`;
    } else if (!(["custom_headers", "none"] as string[]).includes(provider.authMode)) {
      throw providerResponseError("asset_provider_auth_invalid", "The selected authentication mode is not supported by the asset protocol.", {});
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.fetchTimeoutMs);
    timeout.unref?.();
    let requestId: string | null = null;
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(url, { method: "POST", headers, body, redirect: "manual", signal: controller.signal });
      } catch (error) {
        throw transportError(error, controller.signal, config.fetchTimeoutMs);
      }
      requestId = response.headers.get("x-request-id") ?? response.headers.get("x-tt-logid");
      let responseBody: string;
      try {
        responseBody = await response.text();
      } catch (error) {
        throw Object.assign(transportError(error, controller.signal, config.fetchTimeoutMs), { upstreamHttpStatus: response.status });
      }
      const payloadValue = parseJson(responseBody);
      requestId = upstreamRequestId(payloadValue) ?? response.headers.get("x-request-id") ?? response.headers.get("x-tt-logid");
      rememberUpstreamResponse(payloadValue, response, action);
      this.responseMetadata.set(payloadValue, { httpStatus: response.status, requestId, action });
      if (!response.ok) {
        const code = upstreamErrorCode(payloadValue, `provider_http_${response.status}`);
        const message = upstreamErrorMessage(payloadValue, `Volcengine returned HTTP ${response.status}.`);
        throw providerResponseError(code, message, payloadValue, response.status);
      }
      if (hasUpstreamError(payloadValue)) {
        throw providerResponseError(
          upstreamErrorCode(payloadValue, "asset_provider_error"),
          upstreamErrorMessage(payloadValue, "Volcengine asset request failed."),
          payloadValue,
          response.status
        );
      }
      return payloadValue;
    } catch (error) {
      if (error && typeof error === "object") Object.assign(error, { action, requestId });
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}

export function configFor(provider: Provider): VolcengineAssetProviderConfig {
  const nested = recordValue(provider.config?.assetApi);
  return {
    service: stringValue(nested.service ?? provider.config?.service, "ark"),
    version: stringValue(nested.version ?? provider.config?.version, "2024-01-01"),
    region: stringValue(nested.region ?? provider.config?.region, "cn-beijing"),
    endpoint: stringValue(nested.endpoint ?? provider.config?.assetEndpoint, "/"),
    createAssetGroupAction: stringValue(nested.createAssetGroupAction ?? provider.config?.createAssetGroupAction, "CreateAssetGroup"),
    createAssetAction: stringValue(nested.createAssetAction ?? provider.config?.createAssetAction, "CreateAsset"),
    getAssetAction: stringValue(nested.getAssetAction ?? provider.config?.getAssetAction, "GetAsset"),
    fetchTimeoutMs: boundedTimeout(nested.fetchTimeoutMs ?? provider.config?.fetchTimeoutMs, 30_000)
  };
}

export function assetProviderConcurrency(provider: Provider): number {
  const nested = recordValue(provider.config?.assetApi);
  const value = Number(nested.requestConcurrency ?? provider.config?.assetRequestConcurrency ?? provider.config?.requestConcurrency ?? 300);
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, 300) : 300;
}

function resolveEndpoint(baseUrl: string, endpoint: string): URL {
  if (/^https?:\/\//i.test(endpoint)) return new URL(endpoint);
  const base = new URL(baseUrl);
  const path = endpoint === "/" ? "" : endpoint.replace(/^\/+/, "");
  const basePath = base.pathname.replace(/\/+$/, "");
  base.pathname = path ? `${basePath}/${path}` || "/" : basePath || "/";
  base.hash = "";
  return base;
}

function resolveSecret(secretRef: string): string {
  if (!secretRef) return "";
  if (secretRef.startsWith("env:")) {
    const key = secretRef.slice("env:".length);
    const value = process.env[key];
    if (!value) throw new Error(`Provider secret env var is missing: ${key}`);
    return value;
  }
  if (secretRef.startsWith("plain:")) return secretRef.slice("plain:".length);
  return secretRef;
}

function parseJson(value: string): Record<string, unknown> {
  if (!value.trim()) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { data: parsed };
  } catch {
    return { raw: value };
  }
}

function firstString(source: Record<string, unknown>, paths: string[]): string | null {
  for (const path of paths) {
    const value = path === "$." ? source : getSimplePath(source, path);
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

function firstStringFromPaths(source: Record<string, unknown>, paths: string[]): string | null {
  for (const path of paths) {
    const value = getSimplePath(source, path);
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

function getSimplePath(source: Record<string, unknown>, path: string): unknown {
  let current: unknown = source;
  for (const segment of path.replace(/^\$\.?/, "").split(".").filter(Boolean)) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}


function providerResponseError(
  code: string,
  message: string,
  payload: Record<string, unknown>,
  statusCode?: number,
  retryable = Boolean(statusCode && (statusCode === 408 || statusCode === 429 || statusCode >= 500))
) {
  const error = new Error(message) as Error & { code?: string; statusCode?: number; payload?: Record<string, unknown>; retryable?: boolean };
  error.code = code;
  error.statusCode = statusCode;
  error.payload = payload;
  error.retryable = retryable;
  return error;
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function boundedTimeout(value: unknown, fallback: number): number {
  const timeout = Number(value);
  return Number.isSafeInteger(timeout) && timeout >= 1_000 && timeout <= 120_000 ? timeout : fallback;
}

function transportError(error: unknown, signal: AbortSignal, timeoutMs: number) {
  return Object.assign(new Error(signal.aborted ? `Volcengine asset request timed out after ${timeoutMs}ms.`
    : error instanceof Error ? error.message : "Volcengine asset service could not be reached.", { cause: error }), {
    code: signal.aborted ? "asset_provider_timeout" : "asset_provider_unreachable",
    statusCode: signal.aborted ? 408 : 503, retryable: true, failureSource: "transport"
  });
}

function isBlockedHeader(key: string): boolean {
  return key === "authorization" || key === "cookie" || key === "host" || key === "content-length" || key === "x-api-key" || key.startsWith("x-date") || key.startsWith("x-content-sha256");
}
