import { createHash, randomBytes } from "node:crypto";
import { PublicApiError } from "../domain/errors.js";
import type { AssetLibrary, Provider, ModelAdapter, GenerationTask } from "../domain/types.js";
import type { DatabaseStore } from "../repositories/database-store.js";
import { id } from "../lib/ids.js";
import { VOLCENGINE_ASSET_ACTIONS, VolcengineControlPlaneClient } from "../adapters/volcengine-control-plane.js";
import type { VodActor, VodService } from "./vod-service.js";

type Obj = { id: string; accountId: string; kind: string; data: Record<string, unknown> };
export class PersonAssetService {
  vod: VodService | null = null;
  constructor(readonly store: DatabaseStore, readonly control: VolcengineControlPlaneClient, private readonly baseUrl: string) {}
  async library(key: string, official = true): Promise<{ library: AssetLibrary; provider: Provider }> {
    const library = await this.store.getAssetLibraryByProjectKey(key);
    const provider = library ? await this.store.getProvider(library.providerId) : null;
    if (!library?.enabled || !provider || provider.status === "disabled") throw new PublicApiError(404, "asset_library_not_found", "The asset library is unavailable.");
    if (official && (provider.authMode !== "volcengine_ak" || !provider.config.upstreamAccountKey)) throw new PublicApiError(400, "portrait_provider_invalid", "Configure an AK/SK channel with an upstream account identifier.");
    return { library, provider };
  }
  async owned(accountId: string, objectId: string, kind?: string): Promise<Obj> {
    if (this.vod && /^(mat_|grp_|live_)/.test(objectId)) {
      const table = objectId.startsWith("mat_") ? "assets" : objectId.startsWith("grp_") ? "groups" : "sessions";
      const row = await this.vod.repo.owned(table, objectId, accountId);
      const objectKind = table === "assets" ? "asset" : table === "groups" ? "group" : "session";
      if (kind && kind !== objectKind) throw new PublicApiError(404, "asset_not_found", "The requested object was not found.");
      const library = await this.store.getAssetLibrary(row.libraryId!);
      return { id: row.id, accountId, kind: objectKind, data: { ...row.data, projectKey: library?.projectKey } };
    }
    const object = await this.store.getPortrait(objectId, accountId);
    if (!object || (kind && object.kind !== kind) || object.data.deleted) throw new PublicApiError(404, "asset_not_found", "The requested object was not found.");
    return object;
  }
  public(object: Obj): Record<string, unknown> & { id: string } {
    const { token, h5, stateHash, stateConsumedAt, ...data } = object.data;
    return { id: object.id, ...data, ...(object.kind === "session" && data.status === "awaiting_user" && typeof h5 === "string" ? { h5_link: this.store.unseal(h5) } : {}) };
  }
  async createSession(accountId: string, projectKey: string, endUserId: string, actor?: VodActor, idempotency?: string) {
    const selected = await this.store.getAssetLibraryByProjectKey(projectKey);
    if (this.vod && selected && (await this.store.getProvider(selected.providerId))?.authMode === "tencent_tc3") return this.vod.createSession(actor ?? localActor(accountId), projectKey, endUserId, idempotency);
    const { library, provider } = await this.library(projectKey);
    const sessionId = id("visual"); const state = randomBytes(32).toString("hex");
    const callback = new URL("/visual-validation/callback", this.baseUrl); callback.searchParams.set("session_id", sessionId); callback.searchParams.set("state", state);
    const raw = await this.control.call(provider, "CreateVisualValidateSession", { CallbackURL: callback.toString(), ProjectName: library.upstreamProjectName });
    const result = raw.Result as Record<string, unknown>;
    if (typeof result?.BytedToken !== "string" || typeof result.H5Link !== "string") throw new PublicApiError(502, "invalid_validation_response", "The provider did not return a validation link/token.");
    let h5Url: URL;
    try { h5Url = new URL(result.H5Link); } catch { throw new PublicApiError(502, "invalid_validation_response", "Invalid validation link."); }
    if (h5Url.protocol !== "https:" || h5Url.username || h5Url.password) throw new PublicApiError(502, "invalid_validation_response", "The validation link must use HTTPS.");
    const data = { projectKey, libraryId: library.id, providerId: provider.id, upstreamAccountKey: provider.config.upstreamAccountKey, projectName: library.upstreamProjectName,
      endUserId, token: this.store.seal(result.BytedToken), h5: this.store.seal(result.H5Link), stateHash: hash(state),
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(), status: "awaiting_user" };
    return this.public(await this.store.putPortrait(sessionId, accountId, "session", data));
  }
  async confirm(accountId: string, sessionId: string, actor?: VodActor) {
    if (this.vod && sessionId.startsWith("live_")) return this.vod.confirmSession(actor ?? localActor(accountId), sessionId);
    return this.store.transaction(async (tx) => {
      const session = await tx.getPortrait(sessionId, accountId, true);
      if (!session || session.kind !== "session") throw new PublicApiError(404, "session_not_found", "Validation session was not found.");
      if (session.data.status === "verified" || session.data.status === "failed") return this.public(session);
      if (Date.parse(String(session.data.expiresAt)) <= Date.now()) {
        session.data.status = "expired"; await tx.putPortrait(session.id, accountId, "session", session.data); return this.public(session);
      }
      const provider = await tx.getProvider(String(session.data.providerId));
      if (!provider || provider.config.upstreamAccountKey !== session.data.upstreamAccountKey) throw new PublicApiError(409, "portrait_project_changed", "The validation account configuration changed.");
      const raw = await this.control.call(provider, "GetVisualValidateResult", { BytedToken: tx.unseal(String(session.data.token)), ProjectName: session.data.projectName });
      const groupId = String((raw.Result as Record<string, unknown>)?.GroupId ?? "");
      if (!groupId) {
        const result = raw.Result as Record<string, unknown> | undefined;
        if (["Failed", "failed", "Expired", "expired"].includes(String(result?.Status))) {
          session.data.status = String(result?.Status).toLowerCase();
          await tx.putPortrait(session.id, accountId, "session", session.data);
          return this.public(session);
        }
        throw new PublicApiError(409, "validation_pending", "The validation result is not available yet.");
      }
      const localId = `person_${hash(`${accountId}:${session.data.upstreamAccountKey}:${session.data.projectName}:${groupId}`).slice(0, 32)}`;
      await tx.putPortrait(localId, accountId, "group", { projectKey: session.data.projectKey, libraryId: session.data.libraryId, providerId: provider.id,
        upstreamAccountKey: session.data.upstreamAccountKey, projectName: session.data.projectName, endUserId: session.data.endUserId, upstreamId: groupId, groupType: "LivenessFace", name: "", status: "active" });
      session.data.status = "verified"; session.data.personGroupId = localId; session.data.stateConsumedAt = new Date().toISOString(); delete session.data.h5;
      await tx.putPortrait(session.id, accountId, "session", session.data); return this.public(session);
    });
  }
  async callback(sessionId: string, state: string, token: string, resultCode: string) {
    const session = await this.store.getPortrait(sessionId);
    if (!session || session.kind !== "session" || !state || !token || hash(state) !== session.data.stateHash || token !== this.store.unseal(String(session.data.token))) throw new PublicApiError(400, "validation_callback_invalid", "Invalid validation callback.");
    // The saved token is authoritative. A browser result code cannot bind or invalidate an identity.
    if (session.data.stateConsumedAt) return this.getSession(session.accountId, session.id);
    if (Date.parse(String(session.data.expiresAt)) <= Date.now()) return this.getSession(session.accountId, session.id);
    const result = await this.confirm(session.accountId, session.id);
    if (["verified", "failed", "expired"].includes(String(result.status))) {
      const latest = await this.owned(session.accountId, session.id, "session");
      await this.store.putPortrait(latest.id, latest.accountId, "session", { ...latest.data, stateConsumedAt: new Date().toISOString() });
    }
    return result;
  }
  async getSession(accountId: string, sessionId: string, actor?: VodActor) {
    if (this.vod && sessionId.startsWith("live_")) return this.vod.public(await this.vod.resource(actor ?? localActor(accountId), "sessions", sessionId));
    const object = await this.owned(accountId, sessionId, "session");
    if (object.data.status === "awaiting_user" && Date.parse(String(object.data.expiresAt)) <= Date.now()) {
      object.data.status = "expired"; await this.store.putPortrait(object.id, accountId, "session", object.data);
    }
    return this.public(object);
  }
  async list(accountId: string, kind: "group" | "asset", groupId?: string, allowedProjects?: string[]) {
    if (this.vod && groupId?.startsWith("grp_")) return { object: "list", data: (await this.vod.list(localActor(accountId), "assets", { group_id: groupId, limit: 100, offset: 0 })).items };
    if (groupId) await this.owned(accountId, groupId, "group");
    const items = await this.store.listPortraits(accountId, kind);
    const allowedLibraryIds = allowedProjects ? new Set((await this.store.listAssetLibraries()).filter(l => allowedProjects.includes(l.projectKey)).map(l => l.id)) : null;
    const vodItems = this.vod ? (await this.vod.list(localActor(accountId), kind === "group" ? "groups" : "assets", { limit: 100, offset: 0 })).items.filter(r => !allowedLibraryIds || allowedLibraryIds.has(String(r.library_id))) : [];
    return { object: "list", data: [...vodItems, ...items.filter((o) => !o.data.deleted && (!allowedProjects || allowedProjects.includes(String(o.data.projectKey))) && (!groupId || o.data.personGroupId === groupId)).map((o) => this.public(o))] };
  }
  async createAsset(accountId: string, groupId: string, url: string, assetType: string, name = "", actor?: VodActor, idempotency?: string) {
    if (this.vod && groupId.startsWith("grp_")) return this.vod.createAsset(actor ?? localActor(accountId), groupId, url, assetType, name, idempotency);
    const group = await this.owned(accountId, groupId, "group");
    if (!["Image", "Video", "Audio"].includes(assetType)) throw new PublicApiError(400, "asset_type_invalid", "Invalid asset type.");
    if (!/^https?:\/\//i.test(url)) throw new PublicApiError(400, "asset_url_invalid", "Asset URLs must use HTTP or HTTPS.");
    const fingerprint = hash(`${accountId}:${group.data.upstreamAccountKey}:${group.data.projectName}:${groupId}:${assetType}:${url}`);
    // Deterministic ID plus a locked placeholder serializes concurrent uploads and preserves ambiguous submissions.
    const localId = `asset_${fingerprint.slice(0, 32)}`;
    await this.store.createPortraitIfAbsent(localId, accountId, "asset", { ...group.data, personGroupId: groupId, status: "pending", upstreamId: null });
    return this.store.transaction(async (tx) => {
      const existing = (await tx.getPortrait(localId, accountId, true))!;
      if (!existing.data.deleted && ["Processing", "Active", "submission_unknown"].includes(String(existing.data.status))) return this.public(existing);
      const provider = await tx.getProvider(String(group.data.providerId));
      if (!provider || (provider.config.upstreamAccountKey ?? provider.id) !== group.data.upstreamAccountKey) throw new PublicApiError(409, "portrait_project_changed", "The asset account configuration changed.");
      existing.data = { personGroupId: groupId, projectKey: group.data.projectKey, libraryId: group.data.libraryId, providerId: provider.id, upstreamAccountKey: group.data.upstreamAccountKey, projectName: group.data.projectName, assetType, name, fingerprint, status: "submission_unknown" };
      // Marking inside this transaction is committed for unknown transport results below.
      try {
        const raw = await this.control.call(provider, "CreateAsset", { GroupId: group.data.upstreamId, URL: url, AssetType: assetType, Name: name, ProjectName: group.data.projectName });
        const result = (raw.Result ?? raw) as Record<string, unknown>;
        const upstreamId = result.Id ?? result.AssetId;
        if (!upstreamId) throw new PublicApiError(502, "control_submission_unknown", "The asset submission result is unknown.");
        existing.data.upstreamId = upstreamId; existing.data.status = "Processing";
      } catch (error) {
        existing.data.error = error instanceof PublicApiError ? error.code : "control_submission_unknown";
        existing.data.status = error instanceof PublicApiError && error.code !== "control_submission_unknown" ? "Failed" : "submission_unknown";
      }
      await tx.putPortrait(localId, accountId, "asset", existing.data); return this.public(existing);
    });
  }
  async getAsset(accountId: string, assetId: string, actor?: VodActor) {
    if (this.vod && assetId.startsWith("mat_")) return this.vod.public(await this.vod.resource(actor ?? localActor(accountId), "assets", assetId));
    const asset = await this.owned(accountId, assetId, "asset");
    if (!asset.data.upstreamId) return this.public(asset);
    const provider = await this.store.getProvider(String(asset.data.providerId));
    if (!provider || (provider.config.upstreamAccountKey ?? provider.id) !== asset.data.upstreamAccountKey) throw new PublicApiError(409, "portrait_project_changed", "Asset account changed.");
    const raw = await this.control.call(provider, "GetAsset", { Id: asset.data.upstreamId, ProjectName: asset.data.projectName });
    const result = (raw.Result ?? raw) as Record<string, unknown>;
    const detail = (result.Asset ?? result) as Record<string, unknown>;
    asset.data.status = detail.Status ?? "Processing"; asset.data.error = detail.FailReason ?? detail.Error ?? detail.ErrorMessage ?? null;
    asset.data.lastInferenceTime = detail.LastInferenceTime ?? null;
    await this.store.putPortrait(asset.id, accountId, "asset", asset.data);
    return { ...this.public(asset), asset_uri: `asset://${asset.data.upstreamId}` };
  }
  async change(accountId: string, objectId: string, kind: "asset" | "group", remove: boolean, name?: string, actor?: VodActor, idempotency?: string) {
    if (this.vod && /^(mat_|grp_)/.test(objectId)) return this.vod.change(actor ?? localActor(accountId), kind === "asset" ? "assets" : "groups", objectId, remove ? null : name ?? "", idempotency);
    const object = await this.owned(accountId, objectId, kind);
    const library = await this.store.getAssetLibrary(String(object.data.libraryId));
    if (kind === "group" && (object.data.shared || object.data.upstreamId === library?.upstreamGroupId)) throw new PublicApiError(409, "shared_asset_group", "Shared automatic-reference groups are managed by the administrator.");
    const provider = await this.store.getProvider(String(object.data.providerId));
    if (!provider || (provider.config.upstreamAccountKey ?? provider.id) !== object.data.upstreamAccountKey) throw new PublicApiError(409, "portrait_project_changed", "Asset account changed.");
    if (!object.data.upstreamId) throw new PublicApiError(409, "asset_submission_unknown", "Confirm the upstream asset before modifying it.");
    const raw = await this.control.call(provider, `${remove ? "Delete" : "Update"}${kind === "asset" ? "Asset" : "AssetGroup"}`, { Id: object.data.upstreamId, ProjectName: object.data.projectName, ...(remove ? {} : { Name: name }) });
    object.data = { ...object.data, ...(remove ? { deleted: true } : { name }) };
    await this.store.putPortrait(object.id, accountId, kind, object.data);
    if (remove && kind === "group") for (const child of await this.store.listPortraits(accountId, "asset")) if (child.data.personGroupId === objectId) await this.store.putPortrait(child.id, accountId, "asset", { ...child.data, deleted: true });
    return remove ? { deleted: true, id: object.id } : this.public(object);
  }
  async rpc(accountId: string, projectKey: string, action: string, body: Record<string, unknown>) {
    if (!VOLCENGINE_ASSET_ACTIONS.has(action)) throw new PublicApiError(403, "asset_action_denied", "This control-plane Action is not allowed.");
    const { library, provider } = await this.library(projectKey, false);
    const objects = (await Promise.all([this.store.listPortraits(accountId, "group"), this.store.listPortraits(accountId, "asset")])).flat()
      .filter((o) => o.data.libraryId === library.id && !o.data.deleted);
    const ownedUpstream = (value: unknown, kind: string) => {
      const object = objects.find((o) => o.kind === kind && (o.data.upstreamId === value || o.id === value));
      if (!object) throw new PublicApiError(404, "asset_not_found", "The requested object was not found.");
      return object;
    };
    if (action === "CreateVisualValidateSession") return this.createSession(accountId, projectKey, String(body.EndUserId ?? accountId));
    if (action === "GetVisualValidateResult") {
      const session = (await this.store.listPortraits(accountId, "session")).find((o) => o.data.libraryId === library.id && this.store.unseal(String(o.data.token)) === body.BytedToken);
      if (!session) throw new PublicApiError(404, "session_not_found", "The validation session was not found.");
      return this.confirm(accountId, session.id);
    }
    if (action === "CreateAssetGroup") {
      if (body.GroupType && body.GroupType !== "AIGC") throw new PublicApiError(400, "group_type_invalid", "LivenessFace groups must be created through real-person validation.");
      const raw = await this.control.call(provider, action, { Name: String(body.Name ?? "素材组"), Description: String(body.Description ?? ""), GroupType: "AIGC", ProjectName: library.upstreamProjectName });
      const result = (raw.Result ?? raw) as Record<string, unknown>;
      const upstreamId = String(result.Id ?? result.GroupId ?? "");
      if (!upstreamId) throw new PublicApiError(502, "control_submission_unknown", "The asset group submission result is unknown.");
      await this.store.putPortrait(id("group"), accountId, "group", { projectKey, libraryId: library.id, providerId: provider.id,
        upstreamAccountKey: provider.config.upstreamAccountKey ?? provider.id, projectName: library.upstreamProjectName,
        upstreamId, groupType: "AIGC", name: String(body.Name ?? ""), status: "active" });
      return raw;
    }
    if (action === "ListAssetGroups") return { Result: { Items: objects.filter((o) => o.kind === "group").map((o) => ({ ...this.public(o), Id: o.data.upstreamId })) } };
    if (action === "ListAssets") {
      const group = body.GroupId ? ownedUpstream(body.GroupId, "group") : null;
      return { Result: { Items: objects.filter((o) => o.kind === "asset" && (!group || o.data.personGroupId === group.id)).map((o) => ({ ...this.public(o), Id: o.data.upstreamId })) } };
    }
    if (action === "CreateAsset") {
      const group = ownedUpstream(body.GroupId, "group");
      if (!["Image", "Video", "Audio"].includes(String(body.AssetType))) throw new PublicApiError(400, "asset_type_invalid", "Invalid AssetType.");
      return this.createAsset(accountId, group.id, String(body.URL ?? ""), String(body.AssetType), String(body.Name ?? ""));
    }
    const kind = action.endsWith("AssetGroup") ? "group" : "asset";
    const object = ownedUpstream(body.Id ?? body.GroupId, kind);
    if (action === "GetAsset") return this.getAsset(accountId, object.id);
    if (action === "GetAssetGroup") return this.control.call(provider, action, { Id: object.data.upstreamId, ProjectName: library.upstreamProjectName });
    return this.change(accountId, object.id, kind, action.startsWith("Delete"), String(body.Name ?? ""));
  }

  async recordPreparedAssets(task: GenerationTask) {
    if (!task.assetPreparation) return;
    const library = await this.store.getAssetLibrary(task.assetPreparation.libraryId);
    const provider = library ? await this.store.getProvider(library.providerId) : null;
    if (!library || !provider) throw new PublicApiError(503, "asset_library_unavailable", "Asset library is unavailable.");
    const groupId = `aigc_${hash(`${task.accountId}:${library.id}`).slice(0, 32)}`;
    const common = { projectKey: library.projectKey, libraryId: library.id, providerId: provider.id, upstreamAccountKey: provider.config.upstreamAccountKey ?? provider.id, projectName: library.upstreamProjectName };
    await this.store.createPortraitIfAbsent(groupId, task.accountId, "group", { ...common, upstreamId: library.upstreamGroupId, groupType: "AIGC", shared: true, name: "生成参考素材", status: "active" });
    for (const reference of task.assetPreparation.references) {
      if (!reference.assetId || reference.status !== "active") throw new PublicApiError(409, "asset_processing", "Reference asset is not Active.");
      const assetId = `asset_${hash(`${task.accountId}:${library.id}:${reference.assetId}`).slice(0, 32)}`;
      await this.store.createPortraitIfAbsent(assetId, task.accountId, "asset", { ...common, upstreamId: reference.assetId, personGroupId: groupId, assetType: reference.assetType, status: "Active", fingerprint: hash(reference.sourceUrl) });
    }
  }

  async prepare(accountId: string, adapter: ModelAdapter, provider: Provider, body: Record<string, unknown>) {
    const next = structuredClone(body);
    for (const item of (Array.isArray(next.content) ? next.content : []) as Record<string, unknown>[]) {
      const type = String(item.type); const source = item[type] as Record<string, unknown> | undefined;
      if (!source?.url) continue;
      const groupId = String(item.person_group_id ?? next.person_group_id ?? ""); delete item.person_group_id;
      let asset: Obj | undefined;
      if (String(source.url).startsWith("asset://")) {
        const upstreamId = String(source.url).slice(8);
        asset = (await this.store.listPortraits(accountId, "asset")).find((o) => o.data.upstreamId === upstreamId && !o.data.deleted);
        if (!asset) throw new PublicApiError(403, "asset_denied", "This private asset is not owned by this account.");
      } else if (groupId) {
        const group = await this.owned(accountId, groupId, "group");
        if (!adapter.assetLibraryId || group.data.libraryId !== adapter.assetLibraryId || (provider.config.upstreamAccountKey ?? provider.id) !== group.data.upstreamAccountKey || String(provider.config.projectName ?? "default") !== group.data.projectName) throw new PublicApiError(400, "asset_route_incompatible", "The route cannot access this person group.");
        const created = await this.createAsset(accountId, groupId, String(source.url), type === "image_url" ? "Image" : type === "video_url" ? "Video" : "Audio");
        asset = await this.owned(accountId, String(created.id), "asset");
      }
      if (!asset) continue;
      const expectedType = type === "image_url" ? "Image" : type === "video_url" ? "Video" : "Audio";
      if (asset.data.assetType !== expectedType) throw new PublicApiError(400, "asset_type_invalid", "Private asset type does not match the reference modality.");
      if (groupId && asset.data.personGroupId !== groupId) throw new PublicApiError(403, "asset_group_mismatch", "The private asset belongs to a different person group.");
      const library = adapter.assetLibraryId ? await this.store.getAssetLibrary(adapter.assetLibraryId) : null;
      if (!library || asset.data.libraryId !== library.id || (provider.config.upstreamAccountKey ?? provider.id) !== asset.data.upstreamAccountKey || String(provider.config.projectName ?? "default") !== asset.data.projectName) throw new PublicApiError(400, "asset_route_incompatible", "This route cannot access the private asset account/project.");
      const result = await this.getAsset(accountId, asset.id) as Record<string, unknown>;
      if (String(result.status) === "Failed") throw new PublicApiError(422, "asset_processing_failed", "The reference asset was rejected.");
      if (String(result.status) !== "Active") throw new PublicApiError(409, "asset_processing", "The reference asset is still being processed.");
      source.url = `asset://${asset.data.upstreamId}`;
    }
    delete next.person_group_id;
    return next;
  }
}
function hash(value: string) { return createHash("sha256").update(value).digest("hex"); }
function localActor(accountId: string): VodActor { return { accountId, token: null, userId: null, sourceIp: "internal" }; }
