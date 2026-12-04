import { PublicApiError } from "../domain/errors.js";
import type { ModelAdapter } from "../domain/types.js";

export const TIPTOTIP_IMAGES_SYNC_STRATEGY = "tiptotip-images-sync";

export function isTiptotipImageAdapter(adapter: ModelAdapter): boolean {
  return adapter.capability === "image" && adapter.requestMapping?.strategy === TIPTOTIP_IMAGES_SYNC_STRATEGY;
}

export function tiptotipImageCreatePayload(adapter: ModelAdapter, body: Record<string, unknown>): Record<string, unknown> {
  if (typeof body.prompt !== "string" || !body.prompt.trim()) {
    throw new PublicApiError(400, "prompt_required", "Image requests must include a prompt.");
  }
  if (body.size != null && body.resolution != null) {
    throw new PublicApiError(400, "image_size_conflict", "Use either size or resolution.");
  }
  if (body.mask != null) {
    throw new PublicApiError(400, "image_mask_not_supported", "This channel supports URL reference images through the generations endpoint; mask uploads are not supported.");
  }
  if (body.response_format != null && !["url", "b64_json"].includes(String(body.response_format))) {
    throw new PublicApiError(400, "invalid_response_format", "response_format must be url or b64_json.");
  }
  const quantity = adapter.requestMapping.quantity as { default?: number; max?: number } | undefined;
  const n = body.n ?? quantity?.default ?? 1;
  const maximum = quantity?.max ?? 4;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new PublicApiError(400, "invalid_image_count", "Image output count must be a positive integer.");
  }
  if (n > maximum) throw new PublicApiError(400, "image_count_exceeded", `Image output count cannot exceed ${maximum}.`);

  const fields = ["reference_images", "image", "image_urls"].filter((key) => body[key] !== undefined);
  if (fields.length > 1) {
    throw new PublicApiError(400, "reference_image_fields_conflict", "Use only one of reference_images, image, or image_urls.");
  }
  const payload = structuredClone(body);
  delete payload.reference_images;
  delete payload.image;
  delete payload.image_urls;
  delete payload.metadata;
  delete payload.async;
  payload.model = adapter.modelKey;
  payload.n = n;
  payload.response_format = body.response_format ?? "url";
  if (fields.length) {
    const field = fields[0]!;
    const value = body[field];
    const urls = field === "image" && typeof value === "string" ? [value] : value;
    if (!Array.isArray(urls)) throw new PublicApiError(400, "invalid_reference_images", `${field} must be an array of HTTP(S) image URLs.`);
    const references = urls.map((value: unknown) => {
      if (typeof value !== "string" || !value.trim()) throw new PublicApiError(400, "invalid_reference_images", "Reference images must be HTTP(S) URL strings.");
      try {
        const url = new URL(value.trim());
        if (!["http:", "https:"].includes(url.protocol)) throw new Error("unsupported_protocol");
      } catch {
        throw new PublicApiError(400, "invalid_reference_images", "Reference images must be valid HTTP(S) URLs.");
      }
      return value.trim();
    });
    const mapping = adapter.requestMapping.referenceImages as { max?: number } | undefined;
    const maxReferences = mapping?.max ?? 8;
    if (references.length > maxReferences) throw new PublicApiError(400, "too_many_reference_images", `This image model accepts at most ${maxReferences} reference images.`);
    if (references.length) payload.image = references.length === 1 ? references[0] : references;
  }
  return payload;
}

export interface TiptotipImageOutput {
  url?: string;
  b64?: string;
  size?: string;
}

export function tiptotipImageOutputs(payload: Record<string, unknown> | null): TiptotipImageOutput[] {
  if (!Array.isArray(payload?.data)) return [];
  return payload.data.flatMap((entry): TiptotipImageOutput[] => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const item = entry as Record<string, unknown>;
    const url = typeof item.url === "string" ? item.url.trim() : "";
    const b64 = typeof item.b64_json === "string" ? item.b64_json.trim() : "";
    if (!url && !b64) return [];
    const size = typeof item.size === "string" ? item.size :
      typeof item.width === "number" && typeof item.height === "number" ? `${item.width}x${item.height}` : undefined;
    return [{ ...(url ? { url } : { b64 }), size }];
  });
}
