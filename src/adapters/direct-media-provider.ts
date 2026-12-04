import { rememberUpstreamResponse, upstreamErrorCode, upstreamErrorMessage } from "../lib/failure-record.js";
import type { ModelAdapter, Provider } from "../domain/types.js";
import { TIPTOTIP_IMAGES_SYNC_STRATEGY } from "./tiptotip-image-provider.js";
import { VOLCENGINE_IMAGES_SYNC_STRATEGY } from "./volcengine-image-provider.js";
import { getPath, setPath } from "../lib/json-path.js";
import { decodeTencentTc3Credentials, signTencentTc3Request } from "../lib/tencent-tc3.js";

export class DirectMediaProviderAdapter {
  async create(provider: Provider, adapter: ModelAdapter, payload: Record<string, unknown>) {
    if (isEchoProvider(provider)) return echoCreate(adapter, payload);
    return providerFetch(provider, adapter.endpoint, adapter.method || "POST", payload, stringValue(adapter.requestMapping?.action, ""));
  }

  async query(provider: Provider, adapter: ModelAdapter, providerTaskId: string) {
    if (isEchoProvider(provider)) return echoQuery(adapter, providerTaskId);
    const poll = adapter.poll ?? {};
    const endpoint = stringValue(poll.endpoint, `/tasks/{taskId}`);
    const method = stringValue(poll.method, "GET").toUpperCase();
    const url = endpoint.replaceAll("{taskId}", encodeURIComponent(providerTaskId));
    const body: Record<string, unknown> = {};
    if (!endpoint.includes("{taskId}") || method !== "GET") {
      setPath(body, stringValue(poll.taskIdPath, "$.id"), providerTaskId);
    }
    return providerFetch(provider, url, method, method === "GET" ? null : body, stringValue(poll.action, ""));
  }

  async forward(
    provider: Provider,
    endpoint: string,
    method: string,
    payload: Record<string, unknown> | null,
    action = ""
  ): Promise<Response> {
    if (isEchoProvider(provider)) return Response.json(payload ?? {}, { headers: { "content-type": "application/json" } });
    return providerRawFetch(provider, endpoint, method, payload, action);
  }

  async forwardMultipart(
    provider: Provider,
    endpoint: string,
    fields: Record<string, string>,
    input: { fieldName: string; filename: string; contentType: string; bytes: Buffer } | Array<{ fieldName: string; filename: string; contentType: string; bytes: Buffer }>
  ): Promise<Response> {
    if (isEchoProvider(provider)) return Response.json({ data: [{ b64_json: Buffer.from("echo-image").toString("base64") }], received: fields });
    const url = providerUrl(provider, endpoint);
    const headers = providerHeaders(provider, false);
    applyAuth(provider, url, headers);
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    const files = Array.isArray(input) ? input : [input];
    for (const file of files) form.append(file.fieldName, new Blob([new Uint8Array(file.bytes)], { type: file.contentType }), file.filename);
    return fetch(url, { method: "POST", headers, body: form, signal: AbortSignal.timeout(providerRequestTimeoutMs(provider)) });
  }

}

async function providerFetch(
  provider: Provider,
  endpoint: string,
  method: string,
  payload: Record<string, unknown> | null,
  action = ""
) {
  const response = await providerRawFetch(provider, endpoint, method, payload, action);
  const responsePayload = await parseProviderResponse(response);
  rememberUpstreamResponse(responsePayload, response, action || null);
  if (!response.ok) throw providerError(response.status, responsePayload);
  return responsePayload;
}

async function providerRawFetch(provider: Provider, endpoint: string, method: string, payload: Record<string, unknown> | null, action: string) {
  const url = providerUrl(provider, endpoint);
  const headers = providerHeaders(provider, true);
  const body = payload && method !== "GET" ? JSON.stringify(payload) : undefined;
  if (provider.authMode === "tencent_tc3") {
    if (method.toUpperCase() !== "POST" || !body || !action) throw new Error("Tencent TC3 requests require POST, a JSON body, and an Action.");
    Object.assign(
      headers,
      signTencentTc3Request({
        url,
        action,
        service: stringValue(provider.config?.service, "vod"),
        version: stringValue(provider.config?.version, "2018-07-17"),
        region: stringValue(provider.config?.region, ""),
        body,
        credentials: decodeTencentTc3Credentials(resolveSecret(provider.secretRef))
      })
    );
  } else {
    applyAuth(provider, url, headers);
  }

  return fetch(url, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(providerRequestTimeoutMs(provider))
  });
}

function providerRequestTimeoutMs(provider: Provider): number {
  const configured = Number(provider.config?.requestTimeoutMs);
  if (Number.isSafeInteger(configured) && configured >= 1_000 && configured <= 30 * 60 * 1_000) return configured;
  if (provider.config?.imageStrategy === VOLCENGINE_IMAGES_SYNC_STRATEGY) return 30 * 60 * 1_000;
  return ["openai-images-sync", TIPTOTIP_IMAGES_SYNC_STRATEGY].includes(String(provider.config?.imageStrategy)) ? 10 * 60 * 1_000 : 120_000;
}

function providerUrl(provider: Provider, endpoint: string): URL {
  const url = new URL(joinUrl(provider.baseUrl, endpoint));
  for (const [key, value] of Object.entries(provider.commonQuery ?? {})) url.searchParams.set(key, value);
  return url;
}

function providerHeaders(provider: Provider, json: boolean): Record<string, string> {
  const headers: Record<string, string> = { ...provider.commonHeaders };
  for (const key of Object.keys(headers)) {
    if (!json && key.toLowerCase() === "content-type") delete headers[key];
  }
  if (json) headers["content-type"] = "application/json";
  return headers;
}

async function parseProviderResponse(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    const payload: unknown = JSON.parse(text);
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : { data: payload };
  } catch {
    return { raw: text };
  }
}

function applyAuth(provider: Provider, url: URL, headers: Record<string, string>) {
  const secret = resolveSecret(provider.secretRef);
  if (!secret) return;
  if (provider.authMode === "bearer") headers.authorization = `Bearer ${secret}`;
  if (provider.authMode === "api_key_header") headers["x-api-key"] = secret;
  if (provider.authMode === "api_key_query") url.searchParams.set("api_key", secret);
  if (provider.authMode === "basic") headers.authorization = `Basic ${secret}`;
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

function providerError(status: number, payload: Record<string, unknown>) {
  const err = new Error(upstreamErrorMessage(payload, `Provider request failed with status ${status}.`)) as Error & { statusCode?: number; code?: string; payload?: Record<string, unknown> };
  err.statusCode = status;
  err.code = upstreamErrorCode(payload, "media_provider_error");
  err.payload = payload;
  return err;
}

function echoCreate(adapter: ModelAdapter, payload: Record<string, unknown>) {
  const providerTaskId = `${adapter.capability}_task_test`;
  const response: Record<string, unknown> = {
    id: providerTaskId,
    status: adapter.capability === "video" ? "processing" : "completed",
    data: adapter.capability === "video" ? { task_id: providerTaskId } : [{ url: `https://example.invalid/generated/${providerTaskId}.png` }],
    request: payload
  };
  const taskIdPath = stringValue(adapter.responseMapping?.taskIdPath, "$.id");
  if (getPath(response, taskIdPath) == null) setPath(response, taskIdPath, providerTaskId);
  return response;
}

function echoQuery(adapter: ModelAdapter, providerTaskId: string) {
  return {
    id: providerTaskId,
    status: "completed",
    data:
      adapter.capability === "video"
        ? [{ url: `https://example.invalid/generated/${providerTaskId}.mp4`, thumbnail_url: `https://example.invalid/generated/${providerTaskId}.jpg` }]
        : [{ url: `https://example.invalid/generated/${providerTaskId}.png` }]
  };
}

function joinUrl(baseUrl: string, endpoint: string) {
  if (/^https?:\/\//.test(endpoint)) return endpoint;
  const base = (baseUrl || "http://fake-provider.local").replace(/\/+$/, "");
  const path = endpoint === "/" ? "" : endpoint.replace(/^\/+/, "");
  return path ? `${base}/${path}` : `${base}/`;
}

function isEchoProvider(provider: Provider) {
  return process.env.NODE_ENV === "test" && (provider.slug === "echo" || provider.baseUrl.includes("fake-provider"));
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}
