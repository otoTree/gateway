import { textRequestTimeout } from "../lib/text-request-timeout.js";
import { textDispatcher } from "./text-request-transport.js";
import { VOLCENGINE_ASSET_ACTIONS, signControlRequest } from "./volcengine-control-plane.js";
import type { IncomingHttpHeaders } from "node:http";
import type { ModelAdapter, Provider } from "../domain/types.js";
import { decodeAliyunAccessKeyCredentials, signAliyunAcs3Request } from "../lib/aliyun-acs3.js";

const blockedRequestHeaders = new Set([
  "authorization",
  "connection",
  "content-length",
  "cookie",
  "host",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-api-key"
]);

export class DirectProviderProxy {
  async forward(
    provider: Provider,
    adapter: ModelAdapter,
    endpoint: string,
    method: string,
    downstreamHeaders: IncomingHttpHeaders,
    payload: Record<string, unknown> | null,
    actionOverride = ""
  ): Promise<Response> {
    if (isEchoProvider(provider)) return echoResponse(adapter, endpoint, method, payload ?? {});

    if (isAliyunYikeVideoAdapter(adapter)) {
      return forwardAliyunYike(provider, adapter, endpoint, method, downstreamHeaders, payload, actionOverride);
    }

    const url = new URL(adapter.capability === "video" ? configuredUrl(provider.baseUrl, endpoint) : textPassthroughUrl(provider.baseUrl, endpoint));
    for (const [key, value] of Object.entries(provider.commonQuery ?? {})) {
      url.searchParams.set(key, value);
    }

    const headers = forwardedHeaders(downstreamHeaders);
    Object.assign(headers, provider.commonHeaders);
    applyAuth(provider, url, headers);
    if (provider.authMode === "volcengine_ak") throw new Error("Control-plane AK/SK channels cannot be used for inference; configure a Bearer API Key channel.");

    return fetch(url, {
      method,
      headers,
      body: payload && method !== "GET" && method !== "HEAD" ? JSON.stringify(payload) : undefined,
      redirect: "manual",
      ...(adapter.capability === "text" ? { dispatcher: textDispatcher } : {}),
      signal: AbortSignal.timeout(adapter.capability === "text" ? textRequestTimeout(provider) : Number(provider.config.requestTimeoutMs ?? 120_000))
    });
  }

  async forwardTransparent(
    provider: Provider,
    endpoint: string,
    method: string,
    downstreamHeaders: IncomingHttpHeaders,
    payload: Record<string, unknown> | null
  ): Promise<Response> {
    if (isEchoProvider(provider)) return echoResponse(null, endpoint, method, payload ?? {});

    const url = new URL(transparentUrl(provider.baseUrl, endpoint));
    for (const [key, value] of Object.entries(provider.commonQuery ?? {})) url.searchParams.set(key, value);
    const headers = forwardedHeaders(downstreamHeaders);
    Object.assign(headers, provider.commonHeaders);
    applyAuth(provider, url, headers);
    if (provider.authMode === "volcengine_ak" && !VOLCENGINE_ASSET_ACTIONS.has(url.searchParams.get("Action") ?? "")) throw new Error("This control-plane Action is not allowed.");
    if (provider.authMode === "volcengine_ak") Object.assign(headers, signControlRequest(provider, url, method, headers, payload && method !== "GET" && method !== "HEAD" ? JSON.stringify(payload) : ""));
    const text = /\/(?:responses|chat\/completions|messages)(?:[/?]|$)/.test(endpoint);
    return fetch(url, {
      method,
      headers,
      body: payload && method !== "GET" && method !== "HEAD" ? JSON.stringify(payload) : undefined,
      redirect: "manual",
      ...(text ? { dispatcher: textDispatcher } : {}),
      signal: AbortSignal.timeout(text ? textRequestTimeout(provider) : Number(provider.config.requestTimeoutMs ?? 120_000))
    });
  }
}

function forwardedHeaders(source: IncomingHttpHeaders): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(source)) {
    const key = rawKey.toLowerCase();
    if (blockedRequestHeaders.has(key) || rawValue == null) continue;
    headers[key] = Array.isArray(rawValue) ? rawValue.join(", ") : String(rawValue);
  }
  headers["content-type"] = headers["content-type"] || "application/json";
  return headers;
}

function applyAuth(provider: Provider, url: URL, headers: Record<string, string>) {
  const secret = resolveSecret(provider.secretRef);
  if (provider.authMode === "none" || provider.authMode === "custom_headers") return;
  if (provider.authMode === "bearer") headers.authorization = `Bearer ${secret}`;
  if (provider.authMode === "api_key_header") headers["x-api-key"] = secret;
  if (provider.authMode === "api_key_query") url.searchParams.set("api_key", secret);
  if (provider.authMode === "basic") headers.authorization = `Basic ${secret}`;
  if (provider.authMode === "tencent_tc3") throw new Error("Tencent TC3 signing is not configured for transparent proxy channels.");
  if (provider.authMode === "aliyun_ak") throw new Error("Alibaba AccessKey signing requires the Yike video adapter.");
}

async function forwardAliyunYike(
  provider: Provider,
  adapter: ModelAdapter,
  endpoint: string,
  method: string,
  downstreamHeaders: IncomingHttpHeaders,
  payload: Record<string, unknown> | null,
  actionOverride: string
): Promise<Response> {
  if (provider.authMode !== "aliyun_ak") {
    throw new Error("Alibaba Yike video adapters require an Alibaba AccessKey channel.");
  }
  const url = new URL(configuredUrl(provider.baseUrl, endpoint));
  for (const [key, value] of Object.entries(provider.commonQuery ?? {})) url.searchParams.set(key, value);

  // Yike has a fixed RPC contract. Model rows only configure the target path;
  // using the official Actions here also keeps older, partially configured rows
  // callable after the adapter normalization was introduced.
  const isTaskQuery = Boolean(actionOverride.trim());
  const action = isTaskQuery ? "GetVideoGenerationJob" : "SubmitVideoGenerationJob";
  // Alibaba RPC endpoints accept business parameters in the query string. The
  // create call replaces only the platform model field; task queries must send
  // the provider task ID and must not inject a model again.
  const providerPayload = isTaskQuery ? cloneRecord(payload ?? {}) : aliyunYikePayload(adapter, payload ?? {});
  for (const [key, value] of Object.entries(providerPayload)) {
    if (value === undefined) continue;
    url.searchParams.set(key, rpcValue(value));
  }

  const headers = forwardedHeaders(downstreamHeaders);
  Object.assign(headers, provider.commonHeaders);
  removeSensitiveHeaders(headers);
  headers["content-type"] = "application/json";
  headers.accept = headers.accept || "application/json";

  const version = stringValue(provider.config.version, stringValue(adapter.requestMapping.version, "2026-07-07"));
  const credentials = decodeAliyunAccessKeyCredentials(resolveSecret(provider.secretRef));
  const requestMethod = method.toUpperCase();
  const requestBody = requestMethod === "GET" || requestMethod === "HEAD" ? "" : "{}";
  const signedHeaders = signAliyunAcs3Request({
    url,
    method: requestMethod,
    headers,
    body: requestBody,
    credentials,
    action,
    version,
    regionId: stringValue(provider.config.regionId, "")
  });

  return fetch(url, {
    method: requestMethod,
    headers: signedHeaders,
    body: requestBody || undefined,
    redirect: "manual", signal: AbortSignal.timeout(Number(provider.config.requestTimeoutMs ?? 120_000))
  });
}

function isAliyunYikeVideoAdapter(adapter: ModelAdapter): boolean {
  return adapter.capability === "video" && adapter.requestMapping?.strategy === "aliyun-yike-video";
}

function aliyunYikePayload(adapter: ModelAdapter, payload: Record<string, unknown>): Record<string, unknown> {
  const next = cloneRecord(payload);
  delete next.model;
  next.Model = adapter.modelKey;
  return next;
}

function cloneRecord(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function rpcValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  return JSON.stringify(value);
}

function removeSensitiveHeaders(headers: Record<string, string>): void {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (blockedRequestHeaders.has(lower) || lower.startsWith("x-acs-")) delete headers[key];
  }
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

function configuredUrl(baseUrl: string, endpoint: string): string {
  if (/^https?:\/\//.test(endpoint)) return endpoint;
  const target = new URL(baseUrl || "http://fake-provider.local");
  const downstream = new URL(endpoint.startsWith("/") ? endpoint : `/${endpoint}`, "http://gateway.invalid");
  if (downstream.pathname !== "/") {
    const basePath = target.pathname.replace(/\/+$/, "");
    const downstreamPath = downstream.pathname.replace(/^\/+/, "");
    target.pathname = `${basePath}/${downstreamPath}` || "/";
  } else if (!target.pathname) {
    target.pathname = "/";
  }
  downstream.searchParams.forEach((value, key) => target.searchParams.append(key, value));
  target.hash = "";
  return target.toString();
}

function transparentUrl(baseUrl: string, endpoint: string): string {
  if (/^https?:\/\//.test(endpoint)) return endpoint;
  const target = new URL(baseUrl);
  const downstream = new URL(endpoint.startsWith("/") ? endpoint : `/${endpoint}`, "http://gateway.invalid");
  if (downstream.pathname !== "/") target.pathname = `${target.pathname}${downstream.pathname}`;
  downstream.searchParams.forEach((value, key) => target.searchParams.append(key, value));
  target.hash = "";
  return target.toString();
}

function textPassthroughUrl(baseUrl: string, endpoint: string): string {
  if (/^https?:\/\//.test(endpoint)) return endpoint;
  const target = new URL(baseUrl);
  const downstream = new URL(endpoint.startsWith("/") ? endpoint : `/${endpoint}`, "http://gateway.invalid");
  if (downstream.pathname !== "/") {
    target.pathname = mergePathPrefix(target.pathname, downstream.pathname);
  }
  downstream.searchParams.forEach((value, key) => target.searchParams.append(key, value));
  target.hash = "";
  return target.toString();
}

function mergePathPrefix(basePath: string, downstreamPath: string): string {
  const baseSegments = basePath.split("/").filter(Boolean);
  const downstreamSegments = downstreamPath.split("/").filter(Boolean);
  let overlap = Math.min(baseSegments.length, downstreamSegments.length);
  while (overlap > 0) {
    const baseSuffix = baseSegments.slice(baseSegments.length - overlap);
    const downstreamPrefix = downstreamSegments.slice(0, overlap);
    if (baseSuffix.every((segment, index) => segment === downstreamPrefix[index])) break;
    overlap -= 1;
  }
  return `/${[...baseSegments, ...downstreamSegments.slice(overlap)].join("/")}`;
}

function isEchoProvider(provider: Provider): boolean {
  return process.env.NODE_ENV === "test" && (provider.slug === "echo" || provider.baseUrl.includes("fake-provider"));
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function echoResponse(adapter: ModelAdapter | null, endpoint: string, method: string, payload: Record<string, unknown>): Response {
  const headers = { "content-type": "application/json", "x-echo-endpoint": endpoint };
  if (adapter?.capability === "video") {
    const taskId = "video_task_test";
    if (method === "GET") {
      return Response.json(
        {
          id: taskId,
          status: "completed",
          data: [{ url: `https://example.invalid/generated/${taskId}.mp4` }]
        },
        { headers }
      );
    }
    return Response.json(
      {
        id: taskId,
        status: "processing",
        data: { task_id: taskId },
        request: payload
      },
      { headers }
    );
  }

  if (endpoint.split("?")[0].endsWith("/chat/completions")) {
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const lastMessage = messages[messages.length - 1] as Record<string, unknown> | undefined;
    return Response.json(
      {
        id: "chatcmpl_test",
        object: "chat.completion",
        model: adapter?.modelKey,
        choices: [{ index: 0, message: { role: "assistant", content: `Echo: ${String(lastMessage?.content ?? "")}` }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 }
      },
      { headers }
    );
  }

  if (endpoint.split("?")[0].endsWith("/messages")) {
    return Response.json(
      {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: adapter?.modelKey,
        content: [{ type: "text", text: "Echo response" }],
        usage: { input_tokens: 4, output_tokens: 4 }
      },
      { headers }
    );
  }

  return Response.json(
    {
      id: "resp_test",
      object: "response",
      model: adapter?.modelKey,
      output_text: `Echo: ${String(payload.input ?? payload.prompt ?? "")}`,
      usage: { input_tokens: 4, output_tokens: 4 },
      request: payload
    },
    { headers }
  );
}
