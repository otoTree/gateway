import { randomBytes } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { obj, fingerprint, isVodAdapter, normalizeVodVideo, vodCapabilities, vodConfig, vodScope, vodError, vodPriceSchema, priceVod, vodCreatePayload, validateSourceUrl, type Json, type VodVideoInput, type VodVersion, type VodUsage } from "../domain/vod.js";
import type { ApiToken, AssetLibrary, GenerationTask, ModelAdapter, Provider } from "../domain/types.js";
import { PublicApiError } from "../domain/errors.js";
import { SCOPES } from "../domain/scopes.js";
import { TencentVodClient, VodRequestError, parseVodTask, vodOutputs, vodUsage } from "../adapters/tencent-vod.js";
import { VodRepository, type VodRecord, type VodTable } from "../repositories/vod-repository.js";
import type { DatabaseStore } from "../repositories/database-store.js";
import type { AuthService } from "./auth-service.js";
import type { BillingService } from "./billing-service.js";
import { tokenAllowsAssetLibrary } from "./asset-library-access.js";
import { id, nowIso } from "../lib/ids.js";
import { creditsToNanos, nanosToCredits } from "../lib/credits.js";

export interface VodActor { accountId: string; token: ApiToken | null; userId: string | null; sourceIp: string; acceptedWork?: { context: Library; tariffs: Record<string, { amount: number; snapshot: Json }> }; }
export interface VodPublicResource extends Json { id: string; status: string; h5_link?: string; }
type Library = { library: AssetLibrary; provider: Provider };
type ResourceKind = "group.create" | "group.rename" | "asset.create" | "asset.rename" | "asset.delete" | "liveness.verify";
const terminal = (s: string) => ["completed", "failed", "expired"].includes(s);
const errorCode = (e: unknown) => e instanceof VodRequestError ? e.code : e instanceof PublicApiError ? e.code : "vod_processing_deferred";

export class VodService {
  readonly repo: VodRepository;
  readonly client: TencentVodClient;
  private readonly owner = id("vod-worker");
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  constructor(readonly store: DatabaseStore, readonly auth: AuthService, readonly billing: BillingService, private readonly report: (error: unknown) => void = () => undefined, fetcher: typeof fetch = fetch) {
    this.repo = new VodRepository(store.connection()); this.client = new TencentVodClient(this.repo, fetcher);
  }
  async actor(request: FastifyRequest, scope: string = SCOPES.assetsAccess): Promise<VodActor> {
    const c = await this.auth.authenticate(request, scope); return { accountId: c.account.id, token: c.token, userId: null, sourceIp: c.sourceIp };
  }
  async active(actor: VodActor, checkDebt = true): Promise<void> {
    const account = await this.store.getAccount(actor.accountId);
    if (!account || account.status !== "active") return vodError("account_inactive", "Account is not active.", 403);
    const credit = await this.store.getCreditAccount(actor.accountId);
    if (checkDebt && account.billingMode === "prepaid" && credit && creditsToNanos(credit.balanceCredits) < 0n) return vodError("billing_arrears", "Resolve the account billing debt before submitting new operations.", 402);
  }
  async library(actor: VodActor, key: string, requireEnabled = true): Promise<Library> {
    if (actor.acceptedWork?.context.library.projectKey === key) return actor.acceptedWork.context;
    const library = await this.store.getAssetLibraryByProjectKey(key);
    const provider = library ? await this.store.getProvider(library.providerId) : null;
    if (!library || !provider || requireEnabled && (!library.enabled || provider.status === "disabled")) return vodError("asset_library_not_found", "The asset library is unavailable.", 404);
    if (actor.token && (!actor.token.scopes.includes(SCOPES.assetsAccess) || !tokenAllowsAssetLibrary(actor.token, key))) return vodError("asset_library_denied", "This token cannot access the asset library.", 403);
    const c = vodConfig(provider, requireEnabled);
    if (requireEnabled && !c.materialsVerified) return vodError("vod_materials_disabled", "The material contract has not been verified.", 503);
    return { library, provider };
  }
  async resource(actor: VodActor, kind: VodTable, resourceId: string): Promise<VodRecord> {
    const r = await this.repo.owned(kind, resourceId, actor.accountId);
    const library = r.libraryId ? await this.store.getAssetLibrary(r.libraryId) : null;
    if (!library) return vodError("asset_library_not_found", "The resource library was not found.", 404);
    await this.library(actor, library.projectKey, false); return r;
  }
  public(r: VodRecord): VodPublicResource {
    const d = r.data;
    return { id: r.id, object: r.kind, status: r.status, library_id: r.libraryId, group_id: d.groupId ?? null, name: d.name ?? null, asset_type: d.assetType ?? null, operation_id: d.operationId ?? null, upstream_asset_id: d.assetId ?? null, end_user_id: d.endUserId ?? null, verified_group_id: d.verifiedGroupId ?? null,
      ...(r.kind === "validation" && r.status === "awaiting_user" && typeof d.h5 === "string" ? { h5_link: this.store.unseal(d.h5), expires_at: d.expiresAt ?? null } : {}),
      billing: r.kind === "operation" ? { estimated_credits: d.estimatedCredits ?? 0, captured_credits: d.capturedCredits ?? 0, status: d.billingStatus ?? "none", breakdown: d.breakdown ?? null } : undefined,
      error: d.errorCode ? { code: d.errorCode, message: d.errorMessage ?? "The operation requires attention." } : null, created_at: r.createdAt, updated_at: r.updatedAt };
  }
  async list(actor: VodActor, kind: "groups" | "assets" | "sessions" | "operations", query: { library_key?: string; group_id?: string; limit: number; offset: number }): Promise<Json & { items: VodPublicResource[] }> {
    const lib = query.library_key ? (await this.library(actor, query.library_key, false)).library : null;
    // Filter ownership and token-library access before pagination, so no upstream
    // application-wide listing or counts can reveal another customer's materials.
    const allowed = new Set((await this.store.listAssetLibraries()).filter(l => !actor.token || tokenAllowsAssetLibrary(actor.token, l.projectKey)).map(l => l.id));
    const filters = { accountId: actor.accountId, libraryIds: [...allowed], ...(lib ? { libraryId: lib.id } : {}), groupId: query.group_id, excludeDeleted: true };
    const [rows, total] = await Promise.all([this.repo.list(kind, { ...filters, limit: query.limit, offset: query.offset }), this.repo.count(kind, filters)]);
    return { items: rows.map(r => this.public(r)), total, limit: query.limit, offset: query.offset };
  }
  private actorKey(a: VodActor) { return `${a.accountId}:${a.token ? `token:${a.token.id}` : `user:${a.userId}`}`; }
  private async tariff(scope: string, kind: ResourceKind) {
    const p = (await this.repo.list("prices", { scope, statuses: ["active"], limit: 1000 })).find(r => r.kind === kind);
    const amount = p ? nanosToCredits(creditsToNanos(String(p.data.credits ?? "0"))) : 0;
    if (amount < 0) return vodError("vod_pricing_invalid", "Operation prices must be non-negative.", 503);
    return { amount, snapshot: p ? { id: p.id, version: p.updatedAt, ...p.data } : { credits: "0", default: true } };
  }
  private async enqueue(actor: VodActor, context: Library, kind: ResourceKind, table: "groups" | "assets" | "sessions", params: Json, key?: string, resourceId?: string, sourceDedup?: string): Promise<VodPublicResource> {
    await this.active(actor);
    const scope = vodScope(context.provider); const resource = resourceId ?? id(table === "groups" ? "grp" : table === "assets" ? "mat" : "live");
    const operationId = id("aop"); const hash = fingerprint([kind, context.library.id, params, resourceId ?? null]);
    const requestKey = key ? `request:${fingerprint([this.actorKey(actor), kind, key])}` : id("request");
    const price = actor.acceptedWork?.tariffs[kind] ?? await this.tariff(scope, kind); const billing = await this.billing.accountBillingContext(actor.accountId);
    const amount = nanosToCredits((creditsToNanos(price.amount) * creditsToNanos(billing.billingMultiplier) + 999999999n) / 1000000000n);
    const result = await this.store.transaction(async tx => {
      const r = new VodRepository(tx.connection());
      const request = await r.insertOnce("events", { id: requestKey, dedupKey: requestKey, requestHash: hash, accountId: actor.accountId, libraryId: context.library.id, scope, kind: "request", status: "recorded", data: { operationId, resourceId: resource } });
      if (!request.created) return r.owned(table, String(request.record.data.resourceId), actor.accountId);
      const operation = await r.insertOnce("operations", { id: operationId, accountId: actor.accountId, libraryId: context.library.id, scope, kind: "operation", status: "reserving", dedupKey: sourceDedup ?? null,
        data: { action: kind, table, resourceId: resource, providerId: context.provider.id, providerConfig: context.provider.config, params: tx.seal(JSON.stringify(params)), apiTokenId: actor.token?.id ?? null, userId: actor.userId, estimatedCredits: amount, capturedCredits: 0, billingStatus: "none", priceSnapshot: price.snapshot, billingMultiplier: billing.billingMultiplier, phase: "create", procurement: { status: "pending_contract" } } });
      if (!operation.created) {
        await r.patch("events", requestKey, { data: { operationId: operation.record.id, resourceId: operation.record.data.resourceId } });
        return r.owned(table, String(operation.record.data.resourceId), actor.accountId);
      }
      if (kind === "asset.create") { const group = await r.get("groups", String(params.groupId), true); if (!group || !["active", "pending"].includes(group.status)) return vodError("asset_group_unavailable", "The group no longer accepts material imports.", 409); }
      const data = { name: params.name, assetType: params.assetType, groupId: params.groupId, endUserId: params.endUserId, isRealPerson: params.isRealPerson, operationId };
      if (resourceId) {
        const prior = await r.get(table, resourceId, true);
        if (!prior || prior.accountId !== actor.accountId || prior.status !== "active") return vodError("asset_not_ready", "This resource is being modified or is unavailable.", 409);
        if (prior.data.operationId) { const previous = await r.get("operations", String(prior.data.operationId)); if (previous && !terminal(previous.status)) return vodError("asset_operation_pending", "Wait for the previous operation to finish.", 409); }
        if (kind === "asset.delete" && await r.hasPendingReference(resourceId)) return vodError("asset_in_use", "A pending video depends on this material.", 409);
        await r.patch(table, resource, { ...(kind === "asset.delete" ? { status: "deleting" } : {}), data: { ...prior.data, operationId } });
      } else await r.put(table, { id: resource, accountId: actor.accountId, libraryId: context.library.id, scope, kind: table === "groups" ? "group" : table === "assets" ? "asset" : "validation", status: table === "sessions" ? "creating" : "pending", data });
      const timestamp = nowIso();
      await tx.upsertRequestLog({ id: `log:${operationId}`, requestId: operationId, clientRequestId: null, idempotencyKey: null, accountId: actor.accountId, apiTokenId: actor.token?.id ?? null, apiTokenNameSnapshot: actor.token?.name ?? "Customer session", assetOperationId: operationId, protocol: "asset", endpoint: `/v1/${table}`, method: "POST", model: null, provider: context.provider.slug, capability: null, assetLibraryId: context.library.id, assetLibraryKey: context.library.projectKey, assetAction: kind, status: "received", statusCode: 202, generationTaskId: null, estimatedCredits: amount, capturedCredits: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, usageSource: null, pricingRuleId: null, ...billing, requestBytes: 0, responseBytes: 0, durationMs: 0, sourceIp: actor.sourceIp, userAgent: null, errorCode: null, errorMessage: null, metadata: { userId: actor.userId, priceSnapshot: price.snapshot }, createdAt: timestamp, updatedAt: timestamp });
      return r.owned(table, resource, actor.accountId);
    });
    return this.public(result);
  }
  async createGroup(actor: VodActor, key: string, name: string, idempotency?: string): Promise<VodPublicResource> {
    return this.enqueue(actor, await this.library(actor, key), "group.create", "groups", { name, isRealPerson: false }, idempotency) as Promise<VodPublicResource>;
  }
  async createSession(actor: VodActor, key: string, endUserId: string, idempotency?: string): Promise<VodPublicResource> {
    const ctx = await this.library(actor, key); const c = vodConfig(ctx.provider);
    if (c.site !== "domestic" || !c.realPersonEnabled || !c.livenessVerified) return vodError("vod_liveness_disabled", "Domestic real-person verification is not enabled.", 503);
    return this.enqueue(actor, ctx, "liveness.verify", "sessions", { endUserId }, idempotency) as Promise<VodPublicResource>;
  }
  async createAsset(actor: VodActor, groupId: string, url: string, assetType: string, name: string, key?: string): Promise<VodPublicResource> {
    validateSourceUrl(url);
    const group = await this.resource(actor, "groups", groupId);
    if (!["pending", "active"].includes(group.status)) return vodError("asset_group_unavailable", "The group cannot accept new materials.", 409);
    if (!["Image", "Video", "Audio"].includes(assetType)) return vodError("asset_type_invalid", "Unsupported material type.");
    const library = (await this.store.getAssetLibrary(group.libraryId!))!; const ctx = await this.library(actor, library.projectKey);
    const dedup = fingerprint([actor.accountId, group.scope, groupId, assetType, url]);
    return this.enqueue(actor, ctx, "asset.create", "assets", { groupId, url, assetType, name, isRealPerson: group.data.isRealPerson === true }, key, undefined, `source:${dedup}`) as Promise<VodPublicResource>;
  }
  async change(actor: VodActor, table: "assets" | "groups", resourceId: string, name: string | null, key?: string): Promise<Json> {
    const resource = await this.resource(actor, table, resourceId);
    if (table === "groups" && name === null) return vodError("group_delete_unsupported", "Archive the group; upstream group deletion is not verified.");
    if (resource.status !== "active") return vodError("asset_not_ready", "The resource must be active before modification.", 409);
    if (table === "assets" && name === null) await this.assertNoPendingReference(resourceId);
    const library = (await this.store.getAssetLibrary(resource.libraryId!))!;
    return this.enqueue(actor, await this.library(actor, library.projectKey), table === "groups" ? "group.rename" : name === null ? "asset.delete" : "asset.rename", table, { name }, key, resourceId) as Promise<VodPublicResource>;
  }
  async archive(actor: VodActor, groupId: string): Promise<Json> {
    await this.active(actor); const g = await this.resource(actor, "groups", groupId);
    if (g.status !== "active" && g.status !== "archived") return vodError("asset_group_not_ready", "Only active groups can be archived.", 409);
    const row = (await this.repo.patch("groups", g.id, { status: "archived" }))!;
    await this.repo.audit(actor.accountId, actor.userId ?? actor.token!.id, "group.archive", { groupId }); return this.public(row);
  }
  private async assertNoPendingReference(assetId: string): Promise<void> {
    if (await this.repo.hasPendingReference(assetId)) return vodError("asset_in_use", "A pending generation depends on this material.", 409);
  }
  private async provider(id: string, config: Json, scope: string): Promise<Provider> {
    const live = await this.store.getProvider(id);
    if (!live || vodScope(live) !== scope) return vodError("vod_scope_changed", "The original upstream account/application is unavailable.", 503);
    // Use rotated credentials, but the accepted request's immutable contract.
    return { ...live, config };
  }
  private operationSubject(op: VodRecord) { return { id: op.id, accountId: op.accountId!, apiTokenId: typeof op.data.apiTokenId === "string" ? op.data.apiTokenId : null, estimatedCredits: Number(op.data.estimatedCredits ?? 0) }; }
  private async failOperationResource(op: VodRecord, code: string): Promise<void> {
    const table = op.data.table as VodTable;
    const resource = await this.repo.get(table, String(op.data.resourceId));
    if (!resource) return;
    const modification = ["asset.rename", "asset.delete", "group.rename"].includes(String(op.data.action));
    await this.repo.patch(table, resource.id, { status: modification ? "active" : "failed", data: { ...resource.data, errorCode: code, ...(table === "sessions" ? { token: null, h5: null } : {}) } });
  }
  private async finishOperation(op: VodRecord, success: boolean): Promise<void> {
    if (!success) await this.failOperationResource(op, String(op.data.errorCode ?? "operation_failed"));
    op = (await this.repo.patch("operations", op.id, { status: "settling", data: { ...op.data, success } }, this.owner))!;
    const settled = await this.billing.settleAssetOperation(this.operationSubject(op), success);
    await this.store.transaction(async tx => {
      const r = new VodRepository(tx.connection());
      await r.patch("operations", op.id, { status: success ? "completed" : "failed", dedupKey: null, data: { ...op.data, capturedCredits: settled.actual, billingStatus: settled.outcome === "capture" ? "captured" : "released", ledgerId: settled.ledgerId } }, this.owner);
      await tx.updateRequestLog(`log:${op.id}`, { status: success ? "completed" : "failed", statusCode: success ? 200 : 422, capturedCredits: settled.actual, usageSource: "provider", errorCode: success ? null : String(op.data.errorCode ?? "operation_failed") });
    });
  }
  async confirmSession(actor: VodActor, sessionId: string): Promise<Json> {
    const session = await this.resource(actor, "sessions", sessionId);
    if (session.data.operationId) await this.repo.patch("operations", String(session.data.operationId), { nextPollAt: nowIso() });
    return this.public(session);
  }
  private async workOperation(candidate: VodRecord): Promise<void> {
    let op = await this.repo.claim("operations", candidate.id, this.owner); if (!op || terminal(op.status) || op.status === "submission_unknown") return;
    const heartbeat = setInterval(() => { void this.repo.patch("operations", op!.id, { leaseUntil: new Date(Date.now() + 180000).toISOString() }, this.owner).catch(this.report); }, 30000); heartbeat.unref();
    try {
      const provider = await this.provider(String(op.data.providerId), obj(op.data.providerConfig), op.scope); const c = vodConfig(provider, false);
      const table = op.data.table as "groups" | "assets" | "sessions"; const resource = await this.repo.get(table, String(op.data.resourceId));
      if (!resource || resource.accountId !== op.accountId) throw new PublicApiError(404, "asset_not_found", "The operation resource was not found.");
      const params = obj(JSON.parse(this.store.unseal(String(op.data.params)))); const action = String(op.data.action);
      if (resource.data.appliedOperationId === op.id && op.status === "processing") { await this.finishOperation(op, true); return; }
      if (op.status === "settling") { await this.finishOperation(op, op.data.success === true); return; }
      if (op.status === "reserving") {
        const subject = this.operationSubject(op); const token = subject.apiTokenId ? await this.store.getApiToken(subject.apiTokenId) : null;
        await this.billing.reserveAssetOperation(subject, token);
        op = (await this.repo.patch("operations", op.id, { status: "queued", data: { ...op.data, billingStatus: "reserved" } }, this.owner))!;
      }
      if (op.status === "submitting") {
        if (resource.data.appliedOperationId === op.id) { await this.finishOperation(op, true); return; }
        if (action === "asset.create" && resource.data.taskId) op = (await this.repo.patch("operations", op.id, { status: "processing", data: { ...op.data, taskId: resource.data.taskId } }, this.owner))!;
        else if (action === "liveness.verify" && resource.data.token) op = (await this.repo.patch("operations", op.id, { status: "processing", data: { ...op.data, phase: "awaiting_user" } }, this.owner))!;
        else { await this.repo.patch("operations", op.id, { status: "submission_unknown", data: { ...op.data, errorCode: "submission_unknown" } }, this.owner); return; }
      }
      if (op.status === "queued") {
        let payload: Json = {}; let upstreamAction = "";
        if (action === "asset.create") {
          const g = await this.repo.owned("groups", String(params.groupId), op.accountId!);
          if (g.status === "pending") return;
          if (g.status !== "active" || g.scope !== op.scope) throw new PublicApiError(422, "asset_group_failed", "The material group is unavailable.");
          payload = { FileInfo: { Type: "Url", Url: params.url }, AssetType: params.assetType, GroupId: g.data.groupId, AssetName: params.name, IsRealPerson: g.data.isRealPerson === true ? "True" : "False", SessionId: op.id };
          upstreamAction = "CreateAigcMaterial";
        } else if (action === "group.create") { payload = { GroupName: params.name }; upstreamAction = "CreateAigcMaterialGroup"; }
        else if (action === "liveness.verify") upstreamAction = "CreateAigcLivenessValidate";
        else if (action === "group.rename") { upstreamAction = "ModifyAigcMaterialGroup"; payload = { GroupId: resource.data.groupId, GroupName: params.name }; }
        else { upstreamAction = action === "asset.delete" ? "DeleteAigcMaterial" : "ModifyAigcMaterial"; payload = { AssetId: resource.data.assetId, ...(action === "asset.rename" ? { AssetName: params.name } : {}) }; }
        op = (await this.repo.patch("operations", op.id, { status: "submitting" }, this.owner))!;
        const raw = await this.client.call(provider, upstreamAction, payload); const response = obj(raw.Response);
        if (action === "asset.create") {
          if (typeof response.TaskId !== "string" || !response.TaskId) throw new VodRequestError("task_id_missing", false);
          await this.repo.patch(table, resource.id, { status: "processing", data: { ...resource.data, taskId: response.TaskId } });
          op = (await this.repo.patch("operations", op.id, { status: "processing", data: { ...op.data, taskId: response.TaskId, requestId: response.RequestId ?? null } }, this.owner))!;
        } else if (action === "liveness.verify") {
          if (typeof response.LivenessToken !== "string" || typeof response.H5Link !== "string") throw new VodRequestError("liveness_response_missing", false);
          const url = new URL(response.H5Link); if (url.protocol !== "https:" || url.username || url.password) throw new VodRequestError("liveness_link_invalid", false);
          await this.repo.patch("sessions", resource.id, { status: "awaiting_user", data: { ...resource.data, token: this.store.seal(response.LivenessToken), h5: this.store.seal(response.H5Link), expiresAt: response.ExpireTime ?? null } });
          op = (await this.repo.patch("operations", op.id, { status: "processing", data: { ...op.data, phase: "awaiting_user" } }, this.owner))!;
        } else {
          if (action === "group.create" && (typeof response.GroupId !== "string" || !response.GroupId)) throw new VodRequestError("group_id_missing", false);
          await this.repo.patch(table, resource.id, { status: action === "asset.delete" ? "deleted" : "active", data: { ...resource.data, appliedOperationId: op.id, ...(action === "group.create" ? { groupId: response.GroupId } : {}), ...(params.name === undefined ? {} : { name: params.name }) } });
          await this.finishOperation(op, true); return;
        }
      }
      if (op.status === "processing" && action === "asset.create") {
        const raw = await this.client.call(provider, "DescribeTaskDetail", { TaskId: op.data.taskId }); const result = parseVodTask(raw, "material");
        if (terminal(result.status)) {
          if (result.status === "completed" && (typeof result.output.AssetId !== "string" || !result.output.AssetId)) throw new VodRequestError("asset_id_missing", false);
          await this.repo.patch("assets", resource.id, { status: result.status === "completed" ? "active" : "failed", data: { ...resource.data, taskId: op.data.taskId, assetId: result.output.AssetId ?? null, errorCode: result.errorCode, errorMessage: result.errorMessage } });
          await this.finishOperation(op, result.status === "completed");
        }
      } else if (op.status === "processing" && action === "liveness.verify") {
        const session = (await this.repo.get("sessions", resource.id))!;
        const raw = await this.client.call(provider, "DescribeAigcLivenessValidateResult", { LivenessToken: this.store.unseal(String(session.data.token)) }); const response = obj(raw.Response);
        if (response.Status === "DONE" && typeof response.GroupId === "string" && response.GroupId) {
          const groupId = `grp_${fingerprint([op.accountId, op.scope, response.GroupId]).slice(0, 32)}`;
          await this.repo.insertOnce("groups", { id: groupId, dedupKey: `real-group:${fingerprint([op.scope, response.GroupId])}`, requestHash: fingerprint([op.accountId, params.endUserId]), accountId: op.accountId, libraryId: op.libraryId, scope: op.scope, kind: "group", status: "active", data: { name: String(params.endUserId), groupId: response.GroupId, isRealPerson: true, sessionId: session.id, endUserId: params.endUserId } });
          await this.repo.patch("sessions", session.id, { status: "verified", data: { ...session.data, verifiedGroupId: groupId, appliedOperationId: op.id, token: null, h5: null } });
          await this.finishOperation(op, true);
        } else if (["FAIL", "FAILED", "EXPIRED"].includes(String(response.Status))) {
          await this.repo.patch("sessions", session.id, { status: response.Status === "EXPIRED" ? "expired" : "failed", data: { ...session.data, token: null, h5: null, errorCode: String(response.Status) } });
          await this.finishOperation(op, false);
        }
      }
      await this.repo.patch("operations", op.id, { nextPollAt: new Date(Date.now() + c.pollIntervalMs).toISOString() }, this.owner);
    } catch (error) {
      const current = (await this.repo.get("operations", op.id))!; const code = errorCode(error);
      const retry = code === "local_rate_limited" || code.startsWith("RequestLimitExceeded") || code.startsWith("LimitExceeded");
      if (current.status === "submitting") {
        if (retry) await this.repo.patch("operations", op.id, { status: "queued", nextPollAt: new Date(Date.now() + 5000).toISOString(), data: { ...current.data, errorCode: code } }, this.owner);
        else if (error instanceof VodRequestError && !error.definiteRejection) await this.repo.patch("operations", op.id, { status: "submission_unknown", data: { ...current.data, errorCode: code } }, this.owner);
        else { await this.finishOperation({ ...current, data: { ...current.data, errorCode: code } }, false); }
      } else if (current.status === "queued" && error instanceof PublicApiError && error.statusCode < 500) {
        await this.finishOperation({ ...current, data: { ...current.data, errorCode: code } }, false);
      } else if (current.status === "reserving" && error instanceof PublicApiError && error.statusCode === 402) {
        await this.repo.patch("operations", op.id, { status: "failed", dedupKey: null, data: { ...current.data, errorCode: code } }, this.owner);
        await this.failOperationResource(current, code);
        await this.store.updateRequestLog(`log:${op.id}`, { status: "rejected", statusCode: 402, errorCode: code });
      } else await this.repo.patch("operations", op.id, { nextPollAt: new Date(Date.now() + 10000).toISOString(), data: { ...current.data, errorCode: code } }, this.owner);
    } finally { clearInterval(heartbeat); await this.repo.patch("operations", op.id, { leaseOwner: null, leaseUntil: null }, this.owner); }
  }

  async availableCapabilities(actor: VodActor): Promise<Json[]> {
    const result: Json[] = [];
    for (const model of await this.store.listModels()) {
      if (!model.enabled || model.capability !== "video") continue;
      let routes: { adapter: ModelAdapter; provider: Provider }[];
      try {
        routes = actor.token ? (await this.auth.authorizeModel({ account: (await this.store.getAccount(actor.accountId))!, token: actor.token, sourceIp: actor.sourceIp }, model.modelKey, "video")).routes : (await Promise.all((await this.store.modelAdaptersForModel(model.id)).filter(a => a.enabled).map(async adapter => ({ adapter, provider: await this.store.getProvider(adapter.providerId) })))).filter((r): r is { adapter: ModelAdapter; provider: Provider } => !!r.provider && r.provider.status !== "disabled");
      } catch { continue; }
      for (const { adapter, provider } of routes) {
        if (!isVodAdapter(adapter)) continue;
        try {
          const config = vodConfig(provider); const version = adapter.requestMapping.modelVersion as VodVersion;
          if (!config.verifiedVersions.includes(version) || vodCapabilities(version).pro && !config.proEnabled) continue;
          const price = vodPriceSchema.parse((await this.billing.findActivePricingRule(model.modelKey, "video", adapter.adapterKey)).metadata.vod);
          const capability = vodCapabilities(version);
          result.push({ model: model.modelKey, ...capability, resolutions: capability.resolutions.filter(res => Object.keys(price.rates).some(tier => tier.startsWith(`${res}:`))), pricedTiers: Object.keys(price.rates), features: config.verifiedFeatures, modes: ["generate", ...(capability.draft && config.verifiedFeatures.includes("draft") ? ["draft", "finalize"] : []), ...config.verifiedFeatures.filter(f => f === "edit" || f === "extend")] });
          break;
        } catch { continue; }
      }
    }
    return result;
  }
  async estimateVideo(actor: VodActor, body: Json): Promise<Json> { return this.createVideo(actor, body, undefined, id("estimate"), true); }
  async createRequest(request: FastifyRequest, body: Json): Promise<Json> {
    return this.createVideo(await this.actor(request, SCOPES.videoGenerate), body, typeof request.headers["idempotency-key"] === "string" ? request.headers["idempotency-key"] : undefined, request.id);
  }
  async createVideo(actor: VodActor, body: Json, key?: string, requestId = id("http"), estimateOnly = false): Promise<Json> {
    const hash = fingerprint(body); const requestKey = key ? `video-request:${fingerprint([this.actorKey(actor), key])}` : id("video-request");
    const prior = await this.repo.get("events", requestKey);
    if (prior) { if (prior.requestHash !== hash) return vodError("idempotency_conflict", "The idempotency key has different content.", 409); return this.task(actor, String(prior.data.taskId)); }
    await this.active(actor);
    if (typeof body.model !== "string") return vodError("model_required", "A platform model ID is required.");
    const model = await this.store.getModel(body.model);
    if (!model?.enabled || model.capability !== "video") return vodError("model_not_found", "The requested video model is unavailable.", 404);
    const routes = actor.token ? (await this.auth.authorizeModel({ account: (await this.store.getAccount(actor.accountId))!, token: actor.token, sourceIp: actor.sourceIp }, body.model, "video")).routes : (await Promise.all((await this.store.modelAdaptersForModel(model.id)).filter(a => a.enabled).map(async adapter => ({ adapter, provider: await this.store.getProvider(adapter.providerId) })))).filter((r): r is { adapter: ModelAdapter; provider: Provider } => !!r.provider && r.provider.status !== "disabled");
    let chosen: { adapter: ModelAdapter; provider: Provider; input: VodVideoInput; library: AssetLibrary | null; draft: GenerationTask | null } | null = null;
    let lastError: unknown;
    for (const route of routes.sort((a, b) => (a.adapter.priority ?? 100) - (b.adapter.priority ?? 100))) {
      if (!isVodAdapter(route.adapter)) continue;
      try {
        let input = normalizeVodVideo(body, route.adapter, route.provider); let draft: GenerationTask | null = null;
        if (input.options.mode === "finalize") {
          const requested = String(input.options.draft_task_id);
          draft = await this.store.getTask(requested);
          if (!draft || draft.accountId !== actor.accountId || draft.status !== "completed" || !draft.routeSnapshot?.vod || obj(draft.routeSnapshot.vodState).mode !== "draft" || draft.routeSnapshot.scope !== vodScope(route.provider) || obj(draft.routeSnapshot.adapter).requestMapping && obj(obj(draft.routeSnapshot.adapter).requestMapping).modelVersion !== route.adapter.requestMapping.modelVersion) return vodError("vod_draft_denied", "The draft is not an owned completed task in this model scope.", 403);
          const original = platformInput(this.store, draft);
          input = { ...original, model: body.model, prompt: undefined, output: { ...original.output, resolution: input.output.resolution }, options: { ...input.options, draft_task_id: draft.id } };
        }
        const library = input.asset_library_key ? (await this.library(actor, input.asset_library_key)).library : route.adapter.assetLibraryId ? await this.store.getAssetLibrary(route.adapter.assetLibraryId) : null;
        if (input.references.length) {
          if (!library) return vodError("asset_library_required", "Reference inputs require a VOD asset library.");
          const ctx = await this.library(actor, library.projectKey);
          if (vodScope(ctx.provider) !== vodScope(route.provider)) return vodError("asset_route_incompatible", "The route cannot access this library scope.");
          for (const ref of input.references) {
            if (ref.source.type === "asset") await this.resolveAsset(actor, ref.source.id, library, route.provider, ref.kind, ref.group_id);
            else if (ref.group_id) { const group = await this.resource(actor, "groups", ref.group_id); if (group.libraryId !== library.id || group.scope !== vodScope(route.provider) || !["pending", "active"].includes(group.status)) return vodError("asset_group_mismatch", "The reference group does not match this route."); }
          }
        }
        chosen = { ...route, input, library, draft }; break;
      } catch (error) { lastError ??= error; }
    }
    if (!chosen) throw lastError ?? new PublicApiError(503, "vod_route_unavailable", "No compatible VOD route is available.");
    const { adapter, provider, input, library, draft } = chosen;
    const config = vodConfig(provider); const version = adapter.requestMapping.modelVersion as VodVersion; const cap = vodCapabilities(version);
    const rule = await this.billing.findActivePricingRule(body.model, "video", adapter.adapterKey);
    const price = vodPriceSchema.parse(rule.metadata.vod);
    const hasVideo = input.references.some(r => r.kind === "video"); const images = input.references.filter(r => r.kind === "image").length;
    if (price.mode === "tokens" && (!config.verifiedFeatures.includes("tokens") || !config.maxBillableTokens || !config.usagePaths.tokens)) return vodError("vod_token_contract_missing", "Token billing requires a verified usage contract and reservation bound.", 503);
    const billingContext = await this.billing.accountBillingContext(actor.accountId);
    const outputSeconds = input.output.duration === "auto" ? cap.maxDuration : input.output.duration;
    const estimateUsage: VodUsage = { inputImages: images, inputSeconds: hasVideo ? Math.max(config.maxBillableInputSeconds, cap.maxInputVideoSeconds, Math.ceil(outputSeconds * 2 / 3)) : 0, outputSeconds, completionTokens: config.maxBillableTokens ?? null, totalTokens: config.maxBillableTokens ?? null, inputSecondsBillable: true };
    const estimate = priceVod(price, input.output.resolution, hasVideo, estimateUsage, billingContext.billingMultiplier)!;
    const materialTariffs: Record<string, { amount: number; snapshot: Json }> = {};
    for (const action of ["group.create", "asset.create"] as const) materialTariffs[action] = await this.tariff(vodScope(provider), action);
    const urlReferences = input.options.mode === "finalize" ? [] : input.references.filter(ref => ref.source.type === "url");
    const uniqueImports = new Set(urlReferences.map(ref => fingerprint([ref.source, ref.kind, ref.group_id ?? null]))).size;
    const needsDefaultGroup = urlReferences.some(ref => !ref.group_id) && !await this.repo.get("events", `default-group:${fingerprint([actor.accountId, library?.id])}`);
    const materialNanos = creditsToNanos(materialTariffs["asset.create"]!.amount) * BigInt(uniqueImports) + (needsDefaultGroup ? creditsToNanos(materialTariffs["group.create"]!.amount) : 0n);
    const materialEstimate = nanosToCredits((materialNanos * creditsToNanos(billingContext.billingMultiplier) + 999999999n) / 1000000000n);
    const aggregateEstimate = nanosToCredits(creditsToNanos(estimate.credits) + creditsToNanos(materialEstimate));
    if (actor.token?.budget.perRequestCredits && aggregateEstimate > actor.token.budget.perRequestCredits) return vodError("per_request_budget_exceeded", "Video and dependent material operations exceed the request budget.", 402);
    if (estimateOnly) return { estimated_credits: aggregateEstimate, video_estimated_credits: estimate.credits, material_estimated_credits: materialEstimate, breakdown: estimate.breakdown, maximum_output_seconds: outputSeconds, includes_material_fees: true, material_fees: "Independent operations; this upper bound may include shared in-flight imports" };
    const declaredAssetIds: string[] = []; const declaredGroupIds: string[] = [];
    for (const ref of input.references) if (ref.source.type === "asset") { const material = await this.resolveAsset(actor, ref.source.id, library!, provider, ref.kind, ref.group_id); declaredAssetIds.push(material.id); declaredGroupIds.push(String(material.data.groupId)); }
    const cost = config.costProfileId ? await this.repo.get("costs", config.costProfileId) : null;
    if (cost && (cost.scope !== vodScope(provider) || cost.status !== "active")) return vodError("vod_cost_profile_invalid", "The procurement cost profile does not match this scope.", 503);
    const taskId = id("vod"); const logId = id("apireq"); const timestamp = nowIso();
    const task = await this.store.transaction(async tx => {
      const r = new VodRepository(tx.connection());
      const event = await r.insertOnce("events", { id: requestKey, dedupKey: requestKey, requestHash: hash, accountId: actor.accountId, libraryId: library?.id ?? null, scope: vodScope(provider), kind: "video_request", status: "recorded", data: { taskId, userId: actor.userId } });
      if (!event.created) return (await tx.getTask(String(event.record.data.taskId)))!;
      const groupIds = [...new Set([...declaredGroupIds, ...input.references.flatMap(ref => ref.group_id ? [ref.group_id] : [])])].sort();
      for (const groupId of groupIds) { const group = await r.get("groups", groupId, true); if (!group || !["active", "pending"].includes(group.status)) return vodError("asset_group_unavailable", "The reference group is unavailable.", 409); }
      // The same row lock is held by deletion acceptance. Persist dependencies in
      // this transaction so neither operation can pass the other's check.
      for (const assetId of [...new Set(declaredAssetIds)].sort()) {
        const material = await r.get("assets", assetId, true);
        if (material && !groupIds.includes(String(material.data.groupId))) return vodError("asset_group_mismatch", "The material group changed during acceptance.", 409);
        if (!material || ["failed", "deleted", "deleting"].includes(material.status)) return vodError("asset_not_ready", "A reference material is unavailable.", 409);
      }
      await tx.upsertRequestLog({ id: logId, requestId, clientRequestId: null, idempotencyKey: key ?? null, accountId: actor.accountId, apiTokenId: actor.token?.id ?? null, apiTokenNameSnapshot: actor.token?.name ?? "Customer session", protocol: "gateway", endpoint: "/v1/videos/generations", method: "POST", model: body.model as string, provider: provider.slug, capability: "video", assetLibraryId: library?.id ?? null, assetLibraryKey: library?.projectKey ?? null, assetAction: null, status: "received", statusCode: 202, generationTaskId: taskId, estimatedCredits: estimate.credits, capturedCredits: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, usageSource: null, pricingRuleId: rule.id, ...billingContext, requestBytes: 0, responseBytes: 0, durationMs: 0, sourceIp: actor.sourceIp, userAgent: null, errorCode: null, errorMessage: null, metadata: { userId: actor.userId, inputFormat: body.input_format ?? "platform" }, createdAt: timestamp, updatedAt: timestamp });
      const { secretRef: _secret, ...safeProvider } = provider;
      return tx.createTask({ id: taskId, accountId: actor.accountId, apiTokenId: actor.token?.id ?? null, apiRequestId: logId, requestId, taskType: "video", provider: provider.slug, model: body.model as string, modelAdapterKey: adapter.adapterKey,
        status: "queued", stage: "direct", providerTaskId: null, requestPayload: { vodInput: tx.seal(JSON.stringify(input)) }, responsePayload: null, outputs: [], errorCode: null, errorMessage: null,
        estimatedCredits: estimate.credits, capturedCredits: 0, billingStatus: "none", billingLedgerId: null, pricingRuleId: rule.id, pricingRuleSnapshot: rule, ...billingContext,
        pollCount: 0, nextPollAt: timestamp, startedAt: null, finishedAt: null,
        routeSnapshot: { vod: true, scope: vodScope(provider), adapter, provider: safeProvider, capability: cap, costSnapshot: cost ? { id: cost.id, ...cost.data } : null,
          vodState: { declaredAssetIds, materialTariffs, materialEstimate, aggregateEstimate, libraryId: library?.id ?? null, images, hasVideo, mode: input.options.mode, actorUserId: actor.userId, estimateBreakdown: estimate.breakdown, assetIds: draft ? obj(draft.routeSnapshot?.vodState).assetIds ?? [] : [], files: draft ? obj(draft.routeSnapshot?.vodState).files ?? [] : [], draftProviderTaskId: draft?.providerTaskId ?? null, reconciliation: "pending" } } });
    });
    return this.taskResponse(task);
  }
  private async resolveAsset(actor: VodActor, value: string, library: AssetLibrary, provider: Provider, kind: string, groupId?: string): Promise<VodRecord> {
    let asset: VodRecord | null;
    if (value.startsWith("asset://")) asset = await this.repo.findAssetByUpstream(actor.accountId, library.id, vodScope(provider), value.slice(8));
    else asset = await this.repo.get("assets", value);
    if (!asset || asset.accountId !== actor.accountId || asset.libraryId !== library.id || asset.scope !== vodScope(provider) || String(asset.data.assetType).toLowerCase() !== kind || groupId && asset.data.groupId !== groupId) return vodError("asset_denied", "The private asset is not accessible in this customer and route scope.", 403);
    const group = await this.resource(actor, "groups", String(asset.data.groupId));
    if (group.status !== "active") return vodError("asset_group_unavailable", "The asset group is not active.", 409);
    if (["failed", "deleted", "deleting"].includes(asset.status)) return vodError("asset_processing_failed", "The private asset is unavailable.", 422);
    return asset;
  }
  taskResponse(task: GenerationTask): Json {
    const state = obj(task.routeSnapshot?.vodState);
    return { id: task.id, object: "generation.task", modality: "video", model: task.model, status: task.status, stage: task.stage, query_url: `/v1/tasks/${task.id}`, outputs: task.outputs, asset_ids: state.assetIds ?? [],
      usage: state.usage ?? null, billing: { status: task.billingStatus, reconciliation: state.reconciliation, estimated_credits: task.estimatedCredits, material_estimated_credits: state.materialEstimate ?? 0, aggregate_estimated_credits: state.aggregateEstimate ?? task.estimatedCredits, captured_credits: task.capturedCredits, breakdown: state.breakdown ?? state.estimateBreakdown },
      error: task.errorCode ? { code: task.errorCode, message: task.errorMessage } : null, created_at: task.createdAt, finished_at: task.finishedAt };
  }
  async task(actor: VodActor, taskId: string): Promise<Json> {
    const task = await this.store.getTask(taskId);
    if (!task?.routeSnapshot?.vod || task.accountId !== actor.accountId || actor.token && task.apiTokenId !== actor.token.id) return vodError("task_not_found", "The generation task was not found.", 404);
    return this.taskResponse(task);
  }
  private async videoProvider(task: GenerationTask): Promise<Provider> { const p = obj(task.routeSnapshot?.provider); return this.provider(String(p.id), obj(p.config), String(task.routeSnapshot?.scope)); }
  async processVideo(task: GenerationTask): Promise<void> {
    let current: GenerationTask | null = await this.repo.claimVideo(task.id, this.owner); if (!current) return;
    const heartbeat = setInterval(() => { void this.repo.patchVideo(current!.id, this.owner, { workerLeaseUntil: new Date(Date.now() + 180000).toISOString() }).catch(this.report); }, 30000); heartbeat.unref();
    try {
      const provider = await this.videoProvider(current); const c = vodConfig(provider, false); const input = platformInput(this.store, current); let state = obj(current.routeSnapshot?.vodState);
      const save = async (patch: Partial<GenerationTask>) => { current = (await this.store.updateTask(current!.id, patch))!; state = obj(current.routeSnapshot?.vodState); };
      const saveState = async (patch: Json, extra: Partial<GenerationTask> = {}) => save({ ...extra, routeSnapshot: { ...current!.routeSnapshot, vodState: { ...state, ...patch } } });
      if (current.stage === "submission_unknown") return;
      if (current.stage === "submitting" && !current.providerTaskId) { await save({ stage: "submission_unknown", status: "processing", errorCode: "submission_unknown", errorMessage: "Submission was interrupted; reconcile before resubmitting." }); return; }
      if (current.billingStatus === "none") {
        const token = current.apiTokenId ? await this.store.getApiToken(current.apiTokenId) : null;
        if (token) await this.billing.reserveGeneration(token, current.estimatedCredits, current.apiRequestId!);
        else await this.billing.reserve(current.accountId, current.estimatedCredits, `reserve:${current.apiRequestId}`, { taskId: current.id, apiRequestId: current.apiRequestId });
        await save({ billingStatus: "reserved", stage: "asset_preparing" });
      }
      if (!current.providerTaskId && !terminal(current.status)) {
        const library = state.libraryId ? await this.store.getAssetLibrary(String(state.libraryId)) : null;
        const token = current.apiTokenId ? await this.store.getApiToken(current.apiTokenId) : null;
        const actor: VodActor = { accountId: current.accountId, token, userId: typeof state.actorUserId === "string" ? state.actorUserId : null, sourceIp: "worker", ...(library ? { acceptedWork: { context: { library, provider }, tariffs: state.materialTariffs as Record<string, { amount: number; snapshot: Json }> } } : {}) };
        let ids = Array.isArray(state.assetIds) ? state.assetIds as string[] : [];
        if (input.options.mode !== "finalize") {
          for (let index = ids.length; index < input.references.length; index++) {
            const ref = input.references[index]!;
            if (ref.source.type === "asset") ids.push((await this.resolveAsset(actor, ref.source.id, library!, provider, ref.kind, ref.group_id)).id);
            else {
              let groupId = ref.group_id;
              if (!groupId) {
                const defaultKey = `default-group:${fingerprint([actor.accountId, library!.id])}`;
                const defaultRequest = await this.repo.get("events", defaultKey);
                if (defaultRequest) groupId = String(defaultRequest.data.resourceId);
                else {
                  const created = await this.createGroup(actor, library!.projectKey, "Default non-person materials", `default:${library!.id}`);
                  groupId = String(created.id);
                  await this.repo.insertOnce("events", { id: defaultKey, accountId: actor.accountId, libraryId: library!.id, scope: vodScope(provider), kind: "default_group", status: "recorded", data: { resourceId: groupId } });
                }
              }
              const material = await this.createAsset(actor, groupId, ref.source.url, ref.kind === "image" ? "Image" : ref.kind === "video" ? "Video" : "Audio", `Reference ${index + 1}`, `video:${current.id}:${index}`);
              ids.push(String(material.id));
            }
            await saveState({ assetIds: [...ids] });
          }
          const assets = await Promise.all(ids.map(assetId => this.repo.owned("assets", assetId, current!.accountId)));
          if (assets.some(a => ["failed", "deleted"].includes(a.status))) throw new PublicApiError(422, "asset_processing_failed", "A reference material failed.");
          if (assets.some(a => a.status !== "active")) { await save({ nextPollAt: new Date(Date.now() + c.pollIntervalMs).toISOString() }); return; }
          const files = assets.map((a, i) => ({ Type: "Url", Url: `asset://${a.data.assetId}`, Category: a.data.assetType, Usage: { reference: "Reference", first_frame: "FirstFrame", last_frame: "LastFrame" }[input.references[i]!.role] }));
          await saveState({ files });
        }
        const sharedLimits = (await this.store.listProviders()).flatMap(p => { try { const config = vodConfig(p, false); return vodScope(p) === vodScope(provider) && config.quotaGroup === c.quotaGroup ? [config.generationConcurrency] : []; } catch { return []; } });
        if (!await this.repo.quota(vodScope(provider), c.quotaGroup, current.id, Math.min(c.generationConcurrency, ...sharedLimits))) { await save({ status: "queued", nextPollAt: new Date(Date.now() + c.pollIntervalMs).toISOString() }); return; }
        const adapter = obj(current.routeSnapshot?.adapter); const version = obj(adapter.requestMapping).modelVersion as VodVersion;
        const payload = vodCreatePayload(input, version, c.subAppId, state.files as Json[] ?? [], current.id, state.draftProviderTaskId ? String(state.draftProviderTaskId) : undefined);
        await save({ stage: "submitting", status: "processing", startedAt: current.startedAt ?? nowIso() });
        const raw = await this.client.call(provider, "CreateAigcVideoTask", payload); const response = obj(raw.Response);
        if (typeof response.TaskId !== "string" || !response.TaskId) throw new VodRequestError("task_id_missing", false);
        await saveState({ providerRequestId: response.RequestId ?? null }, { stage: "provider_processing", providerTaskId: response.TaskId, nextPollAt: new Date(Date.now() + c.pollIntervalMs).toISOString() }); return;
      }
      if (current.providerTaskId && !terminal(current.status)) {
        const raw = await this.client.call(provider, "DescribeTaskDetail", { TaskId: current.providerTaskId, ...(c.verifiedFeatures.includes("tokens") ? { ReturnVegaUsage: true } : {}) }); const parsed = parseVodTask(raw, "video");
        if (terminal(parsed.status)) {
          const outputs = parsed.status === "completed" ? vodOutputs(parsed.output, input.output.storage_mode!) : [];
          if (parsed.status === "completed" && !outputs.some(o => o.type === "video")) throw new VodRequestError("video_output_missing", false);
          const usage = vodUsage(raw, provider, Number(state.images));
          await saveState({ usage, rawUsage: this.store.seal(JSON.stringify(raw)), reconciliation: parsed.status === "completed" ? "pending_usage" : "pending_release" }, { status: parsed.status, stage: parsed.status === "completed" ? "completed" : parsed.status === "expired" ? "expired" : "failed", outputs, responsePayload: { providerRequestId: parsed.requestId }, errorCode: parsed.errorCode, errorMessage: parsed.errorMessage, finishedAt: nowIso() });
          await this.repo.releaseQuota(vodScope(provider), c.quotaGroup, current.id);
        } else { await save({ pollCount: current.pollCount + 1, nextPollAt: new Date(Date.now() + c.pollIntervalMs).toISOString() }); return; }
      }
      if (task.status === "completed" && current.status === "completed" && current.billingStatus === "reserved" && state.reconciliation === "pending_usage" && state.usageSource !== "audited_reconciliation" && current.providerTaskId) {
        const raw = await this.client.call(provider, "DescribeTaskDetail", { TaskId: current.providerTaskId, ...(c.verifiedFeatures.includes("tokens") ? { ReturnVegaUsage: true } : {}) });
        const parsed = parseVodTask(raw, "video");
        if (parsed.status === "completed") await saveState({ usage: vodUsage(raw, provider, Number(state.images)), rawUsage: this.store.seal(JSON.stringify(raw)) });
      }
      if (terminal(current.status)) await this.settleVideo(current, provider);
    } catch (error) {
      const fresh = (await this.store.getTask(current.id))!; const code = errorCode(error); const p = await this.videoProvider(fresh).catch(() => null);
      const retry = code === "local_rate_limited" || code.startsWith("RequestLimitExceeded") || code.startsWith("LimitExceeded");
      if (fresh.stage === "submitting") {
        if (retry) { await this.store.updateTask(fresh.id, { stage: "asset_preparing", status: "queued", nextPollAt: new Date(Date.now() + 5000).toISOString() }); if (p) await this.repo.releaseQuota(vodScope(p), vodConfig(p, false).quotaGroup, fresh.id); }
        else if (error instanceof VodRequestError && !error.definiteRejection) await this.store.updateTask(fresh.id, { stage: "submission_unknown", status: "processing", errorCode: code, errorMessage: "The provider may have accepted this submission; reconciliation is required." });
        else { await this.store.updateTask(fresh.id, { status: "failed", stage: "failed", errorCode: code, errorMessage: "The provider rejected this generation.", finishedAt: nowIso() }); if (p) { await this.repo.releaseQuota(vodScope(p), vodConfig(p, false).quotaGroup, fresh.id); await this.settleVideo((await this.store.getTask(fresh.id))!, p); } }
      } else if (!fresh.providerTaskId && error instanceof PublicApiError && error.statusCode < 500) {
        await this.store.updateTask(fresh.id, { status: "failed", stage: "failed", errorCode: code, errorMessage: "Request preparation or budget validation failed.", finishedAt: nowIso(), ...(fresh.billingStatus === "none" ? { routeSnapshot: { ...fresh.routeSnapshot, vodState: { ...obj(fresh.routeSnapshot?.vodState), reconciliation: "not_billed" } } } : {}) });
        if (fresh.billingStatus === "reserved" && p) await this.settleVideo((await this.store.getTask(fresh.id))!, p);
        else if (fresh.apiRequestId) await this.store.updateRequestLog(fresh.apiRequestId, { status: "rejected", statusCode: error.statusCode, errorCode: code });
      } else await this.store.updateTask(fresh.id, { nextPollAt: new Date(Date.now() + 10000).toISOString(), errorCode: code, errorMessage: "Processing is deferred; the task will be reconciled." });
    } finally { clearInterval(heartbeat); await this.repo.patchVideo(current.id, this.owner, { workerLeaseOwner: null, workerLeaseUntil: null }); await this.store.refreshTaskCache(current.id); }
  }
  private async settleVideo(task: GenerationTask, provider: Provider): Promise<void> {
    const state = obj(task.routeSnapshot?.vodState); const c = vodConfig(provider, false);
    await this.repo.releaseQuota(vodScope(provider), c.quotaGroup, task.id);
    if (task.billingStatus !== "reserved" && task.billingStatus !== "captured" && task.billingStatus !== "released") return;
    let actual = 0; let breakdown: Json | null = null; let cost: Json = { status: "pending_contract" };
    if (task.status === "completed") {
      const price = vodPriceSchema.parse(task.pricingRuleSnapshot!.metadata.vod); const input = platformInput(this.store, task);
      const result = state.usage ? priceVod(price, input.output.resolution, state.hasVideo === true, state.usage as unknown as VodUsage, task.billingMultiplier) : null;
      if (!result) { await this.store.updateTask(task.id, { nextPollAt: new Date(Date.now() + 60000).toISOString(), routeSnapshot: { ...task.routeSnapshot, vodState: { ...state, reconciliation: "pending_usage" } } }); return; }
      actual = result.credits; breakdown = result.breakdown;
      const procurement = obj(task.routeSnapshot?.costSnapshot);
      if (procurement.pricing) { const p = vodPriceSchema.parse(procurement.pricing); const total = priceVod(p, input.output.resolution, state.hasVideo === true, state.usage as unknown as VodUsage); cost = total ? { status: "calculated", currency: procurement.currency, amount: total.credits, breakdown: total.breakdown, profileId: procurement.id } : { status: "pending_usage" }; }
      await this.billing.capture(task, actual);
    } else await this.billing.release(task);
    const settled = (await this.store.getTask(task.id))!;
    if (settled.apiTokenId) { await this.billing.settleTokenBudgetReservation(settled.apiTokenId, settled.apiRequestId ?? settled.id, settled.billingStatus === "captured" ? settled.capturedCredits : 0); await this.billing.recordTaskUsage(settled, settled.billingStatus === "captured" ? settled.capturedCredits : 0); }
    await this.store.updateTask(task.id, { routeSnapshot: { ...settled.routeSnapshot, vodState: { ...state, breakdown, procurement: cost, reconciliation: "settled" } }, errorCode: task.status === "completed" ? null : task.errorCode, errorMessage: task.status === "completed" ? null : task.errorMessage });
    if (task.apiRequestId) await this.store.updateRequestLog(task.apiRequestId, { status: task.status === "completed" ? "completed" : "failed", capturedCredits: settled.capturedCredits, statusCode: task.status === "completed" ? 200 : 422, usageSource: "provider", metadata: { billingSubject: "video", breakdown, procurement: cost, userId: state.actorUserId } });
  }
  async receiveEvent(providerId: string, token: string, payload: Json): Promise<Json> {
    const p = await this.store.getProvider(providerId); const c = p ? vodConfig(p, false) : null;
    if (!p || !c?.callbackToken || fingerprint(token) !== fingerprint(c.callbackToken.startsWith("enc:v1:") ? this.store.unseal(c.callbackToken) : c.callbackToken)) return vodError("callback_not_found", "The callback endpoint was not found.", 404);
    const dedup = `event:${fingerprint([vodScope(p), payload])}`;
    await this.repo.insertOnce("events", { id: dedup, dedupKey: dedup, scope: vodScope(p), kind: "provider_event", status: "pending", data: { providerId, payload: this.store.seal(JSON.stringify(payload)) } });
    return { received: true };
  }
  async resolveVideo(task: GenerationTask, upstreamTaskId: string | null, note: string, actorId: string | null): Promise<Json> {
    const provider = await this.videoProvider(task); const c = vodConfig(provider, false);
    const pending = await this.store.listPendingLedger(1000, task.accountId);
    if (pending.some(e => e.taskId === task.id || e.apiRequestId === task.apiRequestId)) return vodError("billing_adjustment_pending", "Reconcile the pending ledger before resolving submission.", 409);
    if (upstreamTaskId) {
      const response = await this.client.call(provider, "DescribeTaskDetail", { TaskId: upstreamTaskId }); parseVodTask(response, "video");
      await this.store.updateTask(task.id, { providerTaskId: upstreamTaskId, stage: "provider_processing", status: "processing", nextPollAt: nowIso(), errorCode: null, errorMessage: null });
    } else {
      await this.store.updateTask(task.id, { status: "failed", stage: "failed", errorCode: "submission_closed", errorMessage: "Submission was closed after upstream verification.", finishedAt: nowIso() });
      await this.repo.releaseQuota(vodScope(provider), c.quotaGroup, task.id); await this.settleVideo((await this.store.getTask(task.id))!, provider);
    }
    await this.repo.audit(task.accountId, actorId ?? "system", "video.resolve", { taskId: task.id, upstreamTaskId, note });
    return this.taskResponse((await this.store.getTask(task.id))!);
  }
  async resolveOperation(operationId: string, upstreamTaskId: string | null, note: string, actorId: string): Promise<Json> {
    const op = await this.repo.get("operations", operationId);
    if (!op || op.status !== "submission_unknown") return vodError("operation_not_ambiguous", "Only unknown submissions can be resolved.", 409);
    const pending = await this.store.listPendingLedger(1000, op.accountId!);
    if (pending.some(e => e.assetOperationId === op.id || e.metadata.assetOperationId === op.id)) return vodError("billing_adjustment_pending", "Reconcile the pending ledger first.", 409);
    if (upstreamTaskId) {
      if (op.data.action !== "asset.create") return vodError("vod_resolution_unsupported", "Only material creation tasks can be linked to a TaskId.");
      const p = await this.provider(String(op.data.providerId), obj(op.data.providerConfig), op.scope);
      parseVodTask(await this.client.call(p, "DescribeTaskDetail", { TaskId: upstreamTaskId }), "material");
      await this.repo.patch("operations", op.id, { status: "processing", nextPollAt: nowIso(), data: { ...op.data, taskId: upstreamTaskId, errorCode: null } });
    } else await this.repo.patch("operations", op.id, { status: "settling", nextPollAt: nowIso(), data: { ...op.data, success: false, errorCode: "submission_closed" } });
    await this.repo.audit(op.accountId, actorId, "operation.resolve", { operationId, upstreamTaskId, note });
    return this.public((await this.repo.get("operations", op.id))!);
  }
  async correctUsage(taskId: string, usage: VodUsage, note: string, actorId: string): Promise<Json> {
    const task = await this.store.getTask(taskId);
    if (!task?.routeSnapshot?.vod || task.status !== "completed" || task.billingStatus !== "reserved") return vodError("vod_usage_not_pending", "Usage can only be supplied for a completed task pending settlement.", 409);
    await this.store.updateTask(task.id, { nextPollAt: nowIso(), routeSnapshot: { ...task.routeSnapshot, vodState: { ...obj(task.routeSnapshot.vodState), usage, usageSource: "audited_reconciliation" } } });
    await this.repo.audit(task.accountId, actorId, "video.usage", { taskId, note, usage }); return this.taskResponse((await this.store.getTask(task.id))!);
  }
  start(): void { if (this.timer) return; this.stopped = false; this.timer = setInterval(() => { void this.tick().catch(this.report); }, 1000); this.timer.unref(); }
  async stop(): Promise<void> { this.stopped = true; if (this.timer) clearInterval(this.timer); this.timer = null; if (this.running) await this.running; }
  async tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.run().finally(() => { this.running = null; }); return this.running;
  }
  private async run(): Promise<void> {
    for (const op of await this.repo.pending("operations")) { if (this.stopped) return; await this.workOperation(op).catch(this.report); }
    for (const event of await this.repo.pending("events")) {
      if (this.stopped) return; const claimed = await this.repo.claim("events", event.id, this.owner); if (!claimed) continue;
      try {
        // An untrusted event is only a wakeup. Authoritative provider queries in
        // processVideo determine completion and money, independent of its body.
        const tasks = await this.repo.videoTasks(true);
        for (const t of tasks.filter(t => t.routeSnapshot?.scope === event.scope && t.providerTaskId)) await this.store.updateTask(t.id, { nextPollAt: nowIso() });
        await this.repo.patch("events", event.id, { status: "completed" }, this.owner);
      } finally { await this.repo.patch("events", event.id, { leaseOwner: null, leaseUntil: null }, this.owner); }
    }
    for (const task of await this.repo.videoTasks()) { if (this.stopped) return; await this.processVideo(task).catch(this.report); }
  }
}

function platformInput(store: DatabaseStore, task: GenerationTask): VodVideoInput { return JSON.parse(store.unseal(String(task.requestPayload.vodInput))) as VodVideoInput; }
