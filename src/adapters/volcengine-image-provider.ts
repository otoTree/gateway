import type { ModelAdapter } from "../domain/types.js";

export const VOLCENGINE_IMAGES_SYNC_STRATEGY = "volcengine-images-sync";

export function isVolcengineSyncImageAdapter(adapter: ModelAdapter): boolean {
  return adapter.capability === "image" && adapter.requestMapping?.strategy === VOLCENGINE_IMAGES_SYNC_STRATEGY;
}
