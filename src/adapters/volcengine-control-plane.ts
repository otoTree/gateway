import type { Provider } from "../domain/types.js";
import { PublicApiError } from "../domain/errors.js";
import { decodeVolcengineAccessKeyCredentials, signVolcengineRequest } from "../lib/volcengine-signature.js";
import type { RateLimitService } from "../services/rate-limit-service.js";

export const VOLCENGINE_ASSET_ACTIONS = new Set([
  "CreateVisualValidateSession", "GetVisualValidateResult", "CreateAssetGroup", "ListAssetGroups", "GetAssetGroup", "UpdateAssetGroup", "DeleteAssetGroup",
  "CreateAsset", "ListAssets", "GetAsset", "UpdateAsset", "DeleteAsset"
]);
export const CONTROL_QPS: Record<string, number> = { CreateVisualValidateSession: 3, GetVisualValidateResult: 3, GetAsset: 100, DeleteAssetGroup: 5 };

export function signControlRequest(provider: Provider, url: URL, method: string, headers: Record<string, string>, body: string) {
  const secret = provider.secretRef.startsWith("plain:") ? provider.secretRef.slice(6) : provider.secretRef.startsWith("env:") ? process.env[provider.secretRef.slice(4)] ?? "" : provider.secretRef;
  const config = provider.config.assetApi as Record<string, unknown> | undefined;
  return signVolcengineRequest({ url, method, headers, body, credentials: decodeVolcengineAccessKeyCredentials(secret),
    service: String(config?.service ?? provider.config.service ?? "ark"), region: String(config?.region ?? provider.config.region ?? "cn-beijing") });
}

export class VolcengineControlPlaneClient {
  readonly responses = new WeakMap<Record<string, unknown>, { httpStatus: number; requestId: string | null; action: string }>();
  constructor(private readonly limits: RateLimitService, private readonly fetchImpl: typeof fetch = fetch) {}
  async call(provider: Provider, action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!VOLCENGINE_ASSET_ACTIONS.has(action)) throw new PublicApiError(403, "asset_action_denied", "This control-plane Action is not allowed.");
    if (["CreateVisualValidateSession", "GetVisualValidateResult"].includes(action) && provider.authMode !== "volcengine_ak") throw new PublicApiError(400, "volcengine_ak_required", "Real-person validation requires AK/SK authentication.");
    if (!["volcengine_ak", "bearer", "api_key_header", "none", "custom_headers"].includes(provider.authMode)) throw new PublicApiError(400, "asset_auth_invalid", "Unsupported asset authentication.");
    const account = String(provider.config.upstreamAccountKey ?? provider.id);
    await this.limits.checkQps(`volcengine:${account}:${action}`, Number(action === "CreateAsset" ? provider.config.createAssetQps ?? 3 : CONTROL_QPS[action] ?? 10));
    const api = provider.config.assetApi as Record<string, unknown> | undefined;
    const url = new URL(String(api?.endpoint ?? provider.config.assetEndpoint ?? "/"), provider.baseUrl.endsWith("/") ? provider.baseUrl : `${provider.baseUrl}/`);
    for (const [k, v] of Object.entries(provider.commonQuery ?? {})) url.searchParams.set(k, v);
    url.searchParams.set("Action", action); url.searchParams.set("Version", String(api?.version ?? provider.config.version ?? "2024-01-01"));
    const body = JSON.stringify(payload);
    let headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    for (const [key, value] of Object.entries(provider.commonHeaders ?? {})) if (!["host", "authorization", "content-length", "x-date", "x-content-sha256"].includes(key.toLowerCase())) headers[key.toLowerCase()] = value;
    if (provider.authMode === "volcengine_ak") headers = signControlRequest(provider, url, "POST", headers, body);
    else {
      const secret = provider.secretRef.startsWith("plain:") ? provider.secretRef.slice(6) : provider.secretRef.startsWith("env:") ? process.env[provider.secretRef.slice(4)] ?? "" : provider.secretRef;
      if (provider.authMode === "bearer") headers.authorization = `Bearer ${secret}`;
      if (provider.authMode === "api_key_header") headers[String(provider.config.apiKeyHeader ?? "x-api-key")] = secret;
    }
    let response: Response;
    try { response = await this.fetchImpl(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(Number(api?.fetchTimeoutMs ?? provider.config.fetchTimeoutMs ?? 30_000)) }); }
    catch { throw new PublicApiError(502, "control_submission_unknown", "Control-plane response was not received; do not blindly repeat create operations."); }
    let raw: Record<string, unknown>;
    try { raw = await response.json() as Record<string, unknown>; }
    catch { throw new PublicApiError(502, "control_submission_unknown", "The control-plane response could not be read."); }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PublicApiError(502, "control_submission_unknown", "The control-plane response is not an object.");
    this.responses.set(raw, { httpStatus: response.status, requestId: response.headers.get("x-request-id") ?? response.headers.get("x-tt-logid"), action });
    const metadata = raw.ResponseMetadata as Record<string, unknown> | undefined;
    const error = metadata?.Error as Record<string, unknown> | undefined;
    if (!response.ok || error) throw new PublicApiError(response.ok ? 502 : response.status, String(error?.Code ?? "control_plane_error"), String(error?.Message ?? "The control-plane request failed."), { requestId: metadata?.RequestId });
    return raw;
  }
}
