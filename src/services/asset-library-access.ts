import { PublicApiError } from "../domain/errors.js";
import type { ApiToken, AssetLibrary, ModelAccessMode } from "../domain/types.js";
import type { DatabaseStore } from "../repositories/database-store.js";

export async function enabledAssetLibraries(store: DatabaseStore): Promise<AssetLibrary[]> {
  return (await store.listAssetLibraries()).filter((library) => library.enabled);
}

export async function resolveTokenAssetLibraryAccess(store: DatabaseStore, mode: ModelAccessMode, projectKeys: string[]) {
  if (mode === "all") {
    return { assetLibraryAccessMode: mode, allowedAssetLibraryKeys: [] };
  }
  const enabled = new Set((await enabledAssetLibraries(store)).map((library) => library.projectKey));
  const normalized = [...new Set(projectKeys.map((key) => key.trim()).filter(Boolean))];
  const invalid = normalized.filter((key) => !enabled.has(key));
  if (invalid.length) {
    throw new PublicApiError(400, "invalid_asset_libraries", "API token can only allow enabled asset libraries.", {
      invalid,
      allowed: [...enabled]
    });
  }
  return { assetLibraryAccessMode: mode, allowedAssetLibraryKeys: normalized };
}

export function tokenAllowsAssetLibrary(token: ApiToken, projectKey: string): boolean {
  return token.assetLibraryAccessMode === "all" || token.allowedAssetLibraryKeys.includes(projectKey);
}
