import type { Capability } from "./types.js";

export const SCOPES = {
  modelsRead: "models:read",
  textGenerate: "text:generate",
  imageGenerate: "image:generate",
  videoGenerate: "video:generate",
  tasksRead: "tasks:read",
  usageRead: "usage:read",
  assetsAccess: "assets:access"
} as const;

export function scopeForCapability(capability: Capability): string {
  if (capability === "text") return SCOPES.textGenerate;
  if (capability === "image") return SCOPES.imageGenerate;
  return SCOPES.videoGenerate;
}
