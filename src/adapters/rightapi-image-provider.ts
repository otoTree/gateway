import { hasUpstreamError, upstreamErrorCode, upstreamErrorMessage } from "../lib/failure-record.js";
import { PublicApiError } from "../domain/errors.js";
import type { GenerationTask, ModelAdapter } from "../domain/types.js";
import { getPath } from "../lib/json-path.js";
import { imageUrlsToDataUrls } from "../lib/remote-image.js";

export const RIGHTAPI_IMAGE_STRATEGY = "rightapi-images";

export interface RightApiImageResult {
  status: GenerationTask["status"];
  providerTaskId: string | null;
  outputs: Array<Record<string, unknown>>;
  errorCode: string | null;
  errorMessage: string | null;
}

export function isRightApiImageAdapter(adapter: ModelAdapter): boolean {
  return adapter.capability === "image" && adapter.requestMapping?.strategy === RIGHTAPI_IMAGE_STRATEGY;
}

export async function rightApiImageCreatePayload(
  adapter: ModelAdapter,
  body: Record<string, unknown>,
  options: { allowPrivateNetwork?: boolean } = {}
): Promise<Record<string, unknown>> {
  const payload = cloneRecord(body);
  const references = rightApiReferenceImages(payload, adapter);
  delete payload.reference_images;
  delete payload.image;
  payload.model = adapter.modelKey;
  if (references !== null && references.length > 0) {
    const mapping = recordValue(adapter.requestMapping.referenceImages);
    payload.image = await imageUrlsToDataUrls(references, {
      maxBytesPerImage: boundedPositiveInteger(mapping.maxBytesPerImage, 10 * 1024 * 1024, 20 * 1024 * 1024),
      maxTotalBytes: boundedPositiveInteger(mapping.maxTotalBytes, 24 * 1024 * 1024, 32 * 1024 * 1024),
      timeoutMs: boundedPositiveInteger(mapping.fetchTimeoutMs, 15_000, 60_000),
      allowPrivateNetwork: Boolean(options.allowPrivateNetwork)
    });
  }
  return payload;
}

export function rightApiImageTaskResult(
  payload: Record<string, unknown> | null,
  mapping: Record<string, unknown>,
  responseOk: boolean,
  statusCode: number,
  hasKnownProviderTaskId: boolean
): RightApiImageResult {
  if (!payload) {
    return failure(null, "provider_response_invalid", "RightAPI returned a non-JSON response.");
  }

  const providerTaskId =
    extractString(payload, stringValue(mapping.taskIdPath, "$.task_id")) ??
    extractString(payload, stringValue(mapping.taskIdFallbackPath, "$.id"));
  const outputs = rightApiOutputs(payload, mapping);

  // RightAPI's terminal success payload has no status field. A valid result
  // URL is therefore the authoritative success signal.
  if (outputs.length > 0) {
    return { status: "completed", providerTaskId, outputs, errorCode: null, errorMessage: null };
  }

  const rateLimit = rightApiRateLimit(payload, statusCode);
  if (hasKnownProviderTaskId && rateLimit) {
    return {
      status: "processing",
      providerTaskId,
      outputs: [],
      errorCode: rateLimit.code,
      errorMessage: rateLimit.message
    };
  }

  const status = extractString(payload, stringValue(mapping.statusPath, "$.status"))?.toLowerCase() ?? "";
  const failureStatuses = stringArray(mapping.failureStatuses, ["failed", "error", "aborted", "canceled", "cancelled"]);
  const successStatuses = stringArray(mapping.successStatuses, ["completed", "succeeded", "success", "done"]);
  const errorMessage = mappedErrorMessage(payload, mapping);
  const hasError = Boolean(errorMessage) || hasUpstreamError(payload);

  if (!responseOk) {
    return failure(providerTaskId, responseErrorCode(payload, `provider_http_${statusCode}`), errorMessage ?? `RightAPI returned HTTP ${statusCode}.`);
  }
  if (failureStatuses.includes(status) || hasError) {
    return failure(providerTaskId, responseErrorCode(payload, "provider_task_failed"), errorMessage ?? "RightAPI image task failed.");
  }
  if (successStatuses.includes(status)) {
    return failure(providerTaskId, "provider_result_missing", "RightAPI image task completed without a valid image URL.");
  }
  if (!providerTaskId && !hasKnownProviderTaskId) {
    return failure(null, "provider_response_invalid", "RightAPI did not return task_id or an immediate image result.");
  }
  return { status: "processing", providerTaskId, outputs: [], errorCode: null, errorMessage: null };
}

function rightApiReferenceImages(payload: Record<string, unknown>, adapter: ModelAdapter): string[] | null {
  const hasPlatformField = Object.prototype.hasOwnProperty.call(payload, "reference_images");
  const hasNativeField = Object.prototype.hasOwnProperty.call(payload, "image");
  if (!hasPlatformField && !hasNativeField) return null;
  if (hasPlatformField && hasNativeField) {
    throw new PublicApiError(400, "reference_image_fields_conflict", "Use either reference_images or image, not both.");
  }
  const fieldName = hasPlatformField ? "reference_images" : "image";
  const sourceValue = payload[fieldName];
  if (!Array.isArray(sourceValue)) {
    throw new PublicApiError(400, "invalid_reference_images", `${fieldName} must be an array of HTTP(S) image URLs.`);
  }
  const images = sourceValue.map((value) => {
    if (typeof value !== "string" || !value.trim()) {
      throw new PublicApiError(400, "invalid_reference_images", "Every reference image must be an HTTP(S) URL string.");
    }
    const source = value.trim();
    if (/^data:image\/[^;]+;base64,/i.test(source)) {
      throw new PublicApiError(
        400,
        "direct_reference_payload_forbidden",
        "Submit HTTP(S) reference image URLs; the platform creates RightAPI image Data URLs."
      );
    }
    try {
      const url = new URL(source);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("unsupported_protocol");
    } catch {
      throw new PublicApiError(400, "invalid_reference_images", "Every reference image must be a valid HTTP(S) URL.");
    }
    return source;
  });
  const mapping = recordValue(adapter.requestMapping.referenceImages);
  const maximum = boundedPositiveInteger(mapping.max, 8, 32);
  if (images.length > maximum) {
    throw new PublicApiError(400, "too_many_reference_images", `This RightAPI image model accepts at most ${maximum} reference images.`);
  }
  return images;
}

function rightApiOutputs(payload: Record<string, unknown>, mapping: Record<string, unknown>): Array<Record<string, unknown>> {
  const value = getPath(payload, stringValue(mapping.outputPath, "$.data"));
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const url = (item as Record<string, unknown>).url;
    return typeof url === "string" && /^https?:\/\/\S+$/i.test(url.trim());
  });
}

function rightApiRateLimit(payload: Record<string, unknown>, statusCode: number): { code: string; message: string } | null {
  const code = responseErrorCode(payload, statusCode === 429 ? "rate_limited" : "");
  const message = mappedErrorMessage(payload, {}) ?? "";
  const normalized = code.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const knownCodes = new Set(["rate_limited", "rate_limit_exceeded", "too_many_requests", "request_limit_exceeded", "throttled", "throttling"]);
  if (statusCode !== 429 && !knownCodes.has(normalized) && !/too many requests|rate[ -]?limit|throttl/i.test(message)) return null;
  return { code: code || "rate_limited", message: message || "RightAPI rate limit reached." };
}

function mappedErrorMessage(payload: Record<string, unknown>, mapping: Record<string, unknown>): string | null {
  const mapped = getPath(payload, stringValue(mapping.errorPath, "$.error.message"));
  if (typeof mapped === "string" && mapped.trim()) return mapped.trim();
  if (typeof payload.error === "string" && payload.error.trim()) return payload.error.trim();
  const error = recordValue(payload.error);
  const fallback = error.message ?? error.error_message ?? error.msg;
  return typeof fallback === "string" && fallback.trim() ? fallback.trim() : hasUpstreamError(payload) ? upstreamErrorMessage(payload, "RightAPI image task failed.") : null;
}

function responseErrorCode(payload: Record<string, unknown>, fallback: string): string {
  const error = recordValue(payload.error);
  const value = error.code ?? error.type ?? payload.code;
  return upstreamErrorCode(payload, typeof value === "string" && value.trim() ? value.trim() : fallback);
}

function failure(providerTaskId: string | null, errorCode: string, errorMessage: string): RightApiImageResult {
  return { status: "failed", providerTaskId, outputs: [], errorCode, errorMessage };
}

function cloneRecord(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function extractString(payload: Record<string, unknown>, path: string): string | null {
  const value = getPath(payload, path);
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number") return String(value);
  return null;
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function stringArray(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback;
  const items = value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim().toLowerCase());
  return items.length ? items : fallback;
}

function boundedPositiveInteger(value: unknown, fallback: number, maximum: number): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number <= maximum ? number : fallback;
}
