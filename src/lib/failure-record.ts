import type { FailureRecord } from "../domain/types.js";
import { PublicApiError } from "../domain/errors.js";
import { getPath } from "./json-path.js";

const containers = ["", "Result.Asset", "Result", "Asset", "Data.Asset", "Data", "Response", "ResponseMetadata", "VideoGenerationJob", "data", "output", "response"];
const errorKeys = ["error", "Error", "FailureReason", "FailReason", "failure_reason", "fail_reason"];

function records(payload: Record<string, unknown>): Record<string, unknown>[] {
  const values = containers.map((path) => path ? getPath(payload, `$.${path}`) : payload)
    .filter((value): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value));
  return [...values.flatMap((value) => errorKeys.map((key) => value[key]))
    .filter((value): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value)), ...values];
}

function firstValue(values: Record<string, unknown>[], keys: string[], skipSuccess = false): string | null {
  for (const value of values) {
    for (const key of keys) {
      const candidate = value[key];
      if (typeof candidate !== "string" && typeof candidate !== "number") continue;
      const text = String(candidate).trim();
      if (!text || (skipSuccess && ["0", "200", "ok", "success"].includes(text.toLowerCase()))) continue;
      return text;
    }
  }
  return null;
}

export function upstreamErrorCode(payload: Record<string, unknown>, fallback: string): string {
  return firstValue(records(payload), ["ErrorCode", "error_code", "code", "Code"], true) ?? fallback;
}

export function upstreamErrorMessage(payload: Record<string, unknown>, fallback: string): string {
  const values = records(payload);
  return firstValue(values, ["ErrorMessage", "error_message", ...errorKeys, "Reason", "reason"])
    ?? firstValue(values, ["message", "Message", "msg", "raw"], true) ?? fallback;
}

export function upstreamRequestId(payload: Record<string, unknown>): string | null {
  return firstValue(records(payload), ["RequestId", "RequestID", "request_id", "requestId", "req_id"]);
}

export function hasUpstreamError(payload: Record<string, unknown>): boolean {
  return containers.some((path) => {
    const value = path ? getPath(payload, `$.${path}`) : payload;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    return ["error", "Error"].some((key) => {
      const error = (value as Record<string, unknown>)[key];
      return hasErrorContent(error);
    });
  });
}

function hasErrorContent(value: unknown): boolean {
  if (typeof value === "string") return Boolean(value.trim());
  if (value && typeof value === "object") return Object.values(value).some(hasErrorContent);
  return Boolean(value);
}

// Diagnostics retain the response shape, but never credentials or media bodies.
export function redactFailureValue(value: unknown, depth = 0): unknown {
  if (depth > 20) return "[depth limit]";
  if (typeof value === "string") {
    return value.replace(/data:[^;\s]+;base64,[A-Za-z0-9+/=]+/gi, "[media omitted]")
      .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, "$1 [redacted]")
      .replace(/https?:\/\/[^\s"<>]+/gi, (url) => {
        try {
          const parsed = new URL(url);
          if (parsed.username || parsed.password) { parsed.username = "redacted"; parsed.password = "redacted"; }
          for (const key of [...parsed.searchParams.keys()]) parsed.searchParams.set(key, "[redacted]");
          return parsed.toString();
        } catch { return url; }
      });
  }
  if (Array.isArray(value)) return value.map((item) => redactFailureValue(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      /authorization|cookie|secret|password|credential|api.?key|access.?key|security.?token|byted.?token|access.?token|refresh.?token|session.?token|signature|^(token|b64_json|base64)$/i.test(key)
        ? "[redacted]" : redactFailureValue(item, depth + 1)
    ]));
  }
  return value;
}

export function failureRecord(input: {
  stage: string;
  code?: string | null;
  message?: string | null;
  payload?: Record<string, unknown> | null;
  error?: unknown;
  httpStatus?: number | null;
  requestId?: string | null;
  source?: FailureRecord["source"];
  action?: string | null;
  assetId?: string | null;
}): FailureRecord {
  const chain: Record<string, unknown>[] = [];
  let cause = input.error;
  while (cause && typeof cause === "object" && chain.length < 8 && !chain.includes(cause as Record<string, unknown>)) {
    chain.push(cause as Record<string, unknown>);
    cause = (cause as Record<string, unknown>).cause;
  }
  const payloadError = chain.find((error) => error.payload && typeof error.payload === "object");
  const payload = input.payload ?? (payloadError?.payload as Record<string, unknown> | undefined) ?? null;
  const metadata = payload ? responseMetadata.get(payload) : undefined;
  const field = (key: string) => [...chain].reverse().find((error) => error[key] != null)?.[key];
  // Public errors carry a gateway status. Only provider errors represent an upstream HTTP response.
  const statusError = [...chain].reverse().find((error) => !(error instanceof PublicApiError)
    && error.name !== "SyncImageError" && error.failureSource !== "transport" && typeof error.statusCode === "number");
  const status = input.httpStatus ?? metadata?.httpStatus ?? (typeof field("upstreamHttpStatus") === "number" ? field("upstreamHttpStatus") as number : null)
    ?? (statusError?.statusCode as number | undefined) ?? null;
  const fallbackCode = input.code ?? (typeof field("code") === "string" ? field("code") as string : "upstream_failure");
  const fallbackMessage = input.message ?? (typeof field("message") === "string" ? field("message") as string
    : typeof input.error === "string" ? input.error : "Failure reason was not provided.");
  const declaredSource = field("failureSource");
  return redactFailureValue({
    occurredAt: new Date().toISOString(),
    stage: input.stage,
    source: input.source ?? (declaredSource === "transport" || declaredSource === "platform" || declaredSource === "upstream" ? declaredSource
      : payload || status ? "upstream" : input.error instanceof PublicApiError && chain.length === 1 ? "platform" : "transport"),
    code: payload ? upstreamErrorCode(payload, fallbackCode) : fallbackCode,
    message: payload ? upstreamErrorMessage(payload, fallbackMessage) : fallbackMessage,
    httpStatus: status,
    upstreamRequestId: input.requestId ?? (metadata?.requestId ?? (typeof field("requestId") === "string" ? field("requestId") as string : null)) ?? (payload ? upstreamRequestId(payload) : null),
    action: input.action ?? (metadata?.action ?? (typeof field("action") === "string" ? field("action") as string : null)),
    assetId: input.assetId ?? null,
    response: payload,
    responseUnavailable: payload === null
  }) as FailureRecord;
}

const responseMetadata = new WeakMap<Record<string, unknown>, { httpStatus: number; requestId: string | null; action: string | null }>();

// Keep transport metadata beside the payload without changing the public response.
export function rememberUpstreamResponse(payload: Record<string, unknown>, response: Response, action: string | null = null): void {
  responseMetadata.set(payload, { httpStatus: response.status,
    requestId: response.headers.get("x-request-id") ?? response.headers.get("x-tt-logid") ?? upstreamRequestId(payload), action });
}
