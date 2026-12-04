import { PublicApiError } from "../domain/errors.js";
import type { ModelAdapter } from "../domain/types.js";

type VideoUsageMapping = Pick<ModelAdapter, "requestMapping" | "responseMapping">;

export function isSeedance(adapter: Pick<ModelAdapter, "requestMapping">): boolean { return adapter.requestMapping.strategy === "volcengine-seedance"; }
/** Seedance has a fixed completion-token usage contract; generic adapters must configure a JSONPath. */
export function videoUsageOutputTokensPath(adapter: VideoUsageMapping): string | null {
  if (isSeedance(adapter)) return "$.usage.completion_tokens";
  const path = adapter.responseMapping.usageOutputTokensPath;
  return typeof path === "string" && path.trim() ? path : null;
}
export function seedanceVersion(adapter: ModelAdapter): string {
  return String(adapter.parameterSchema.seedanceVersion ?? (adapter.modelKey.includes("2-5") ? "2.5" : adapter.modelKey.includes("fast") ? "2.0-fast" : adapter.modelKey.includes("mini") ? "2.0-mini" : "2.0"));
}
export function seedancePayload(adapter: ModelAdapter, body: Record<string, unknown>): Record<string, unknown> {
  const next = structuredClone(body); next.model = adapter.modelKey;
  const version = seedanceVersion(adapter); const modern = version === "2.5";
  const fail = (message: string): never => { throw new PublicApiError(400, "seedance_parameter_invalid", message); };
  if (!Array.isArray(next.content) || !next.content.length) fail("content must be a non-empty array.");
  const content = next.content as Record<string, unknown>[];
  const counts = { image_url: 0, video_url: 0, audio_url: 0 };
  let frames = false; let references = false;
  for (const item of content) {
    if (!item || typeof item !== "object") fail("Invalid content item.");
    const type = String(item.type);
    if (type === "text") { if (typeof item.text !== "string") fail("Text content requires text."); continue; }
    if (type === "draft_task" && modern) continue;
    if (!(type in counts)) fail("Unsupported content type.");
    counts[type as keyof typeof counts]++;
    const value = item[type] as Record<string, unknown> | undefined;
    const url = String(value?.url ?? "");
    if (!/^(https?:\/\/|asset:\/\/)/i.test(url) && !(type !== "video_url" && /^data:/i.test(url))) fail("Invalid reference source.");
    const role = String(item.role ?? (type === "image_url" ? "first_frame" : type === "video_url" ? "reference_video" : "reference_audio"));
    if (["first_frame", "last_frame"].includes(role)) frames = true;
    else if (["reference_image", "reference_video", "reference_audio"].includes(role)) references = true;
    else fail("Invalid reference role.");
  }
  if (frames && references) fail("First/last frame and multimodal reference modes cannot be mixed.");
  if (counts.image_url > (modern ? 30 : 9) || counts.video_url > (modern ? 10 : 3) || counts.audio_url > (modern ? 10 : 3)) fail("Reference count exceeds this model's limit.");
  if (!modern && counts.audio_url && !counts.image_url && !counts.video_url) fail("Audio-only input requires Seedance 2.5.");
  if (frames && (counts.image_url > 2 || (content.some((i) => i.role === "last_frame") && !content.some((i) => i.role === "first_frame")))) fail("First/last frame inputs are invalid.");
  const max = modern ? 30 : 15;
  const duration = Number(next.duration ?? (modern ? -1 : 5));
  if (!Number.isInteger(duration) || (duration !== -1 && (duration < 4 || duration > max))) fail(`duration must be -1 or 4–${max}.`);
  next.duration = duration;
  const resolution = String(next.resolution ?? "720p").trim();
  // Match supported resolutions case-insensitively without changing the upstream value.
  const res = resolution.toLowerCase();
  if (!(version === "2.0" ? ["480p", "720p", "1080p", "4k"] : modern ? ["480p", "720p", "1080p"] : ["480p", "720p"]).includes(res)) fail("Unsupported resolution for this model.");
  next.resolution = resolution;
  if (next.frames !== undefined) fail("frames is not supported by Seedance 2.0/2.5.");
  if (next.service_tier && next.service_tier !== "default") fail("flex is not supported by Seedance 2.0/2.5.");
  if (next.draft && (!modern || res !== "480p")) fail("Draft requires Seedance 2.5 at 480p.");
  const taskType = String(next.omni_reference_task_type ?? "auto");
  if (!modern && next.omni_reference_task_type !== undefined) fail("Explicit task types require Seedance 2.5.");
  if (modern && !["auto", "reference", "edit", "extend"].includes(taskType)) fail("Invalid task type.");
  if (modern && ["edit", "extend"].includes(taskType) && !counts.video_url) fail("Edit/extend requires a reference video.");
  if (modern && taskType === "edit" && duration !== -1) fail("Edit requires duration=-1.");
  if (modern && (frames || ["edit", "extend"].includes(taskType)) && next.ratio && next.ratio !== "adaptive") fail("This mode requires ratio=adaptive.");
  if (next.execution_expires_after !== undefined && (!Number.isInteger(next.execution_expires_after) || Number(next.execution_expires_after) < 3600 || Number(next.execution_expires_after) > 259200)) fail("execution_expires_after must be 3600–259200.");
  if (next.priority !== undefined && (!Number.isInteger(next.priority) || Number(next.priority) < 0 || Number(next.priority) > 9)) fail("priority must be 0–9.");
  // Weak prompt suffixes can change billable specifications outside the normalized request.
  if (content.some((i) => typeof i.text === "string" && /--(?:dur|rs|rt|frames|fps|resolution|duration)\b/i.test(i.text))) fail("Use JSON parameters for duration/resolution instead of prompt suffixes.");
  for (const item of content) delete item.person_group_id;
  delete next.metadata; delete next.person_group_id;
  return next;
}

export function videoReservationSeconds(adapter: ModelAdapter, body: Record<string, unknown>): number {
  const duration = Number(body.durationSec ?? body.duration_seconds ?? body.duration ?? (isSeedance(adapter) ? seedanceVersion(adapter) === "2.5" ? -1 : 5 : 1));
  return duration === -1 ? isSeedance(adapter) ? seedanceVersion(adapter) === "2.5" ? 30 : 15 : Number(adapter.parameterSchema.maxDurationSeconds ?? 15) : duration;
}
