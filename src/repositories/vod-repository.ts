import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { AppDatabase } from "../db/client.js";
import { assetOperations, materialAssets, materialGroups, validationSessions, providerEventInbox, providerCostProfiles, assetOperationPrices, generationTasks } from "../db/schema.js";
import { fingerprint, vodError, type Json } from "../domain/vod.js";
import { nowIso } from "../lib/ids.js";

const tables = { groups: materialGroups, assets: materialAssets, sessions: validationSessions, operations: assetOperations, events: providerEventInbox, costs: providerCostProfiles, prices: assetOperationPrices };
export type VodTable = keyof typeof tables;
export type VodRecord = typeof materialGroups.$inferSelect;
export type NewVodRecord = typeof materialGroups.$inferInsert;

type ListFilters = { accountId?: string; libraryId?: string; libraryIds?: string[]; groupId?: string; excludeDeleted?: boolean; scope?: string; statuses?: string[]; limit?: number; offset?: number };
export class VodRepository {
  constructor(readonly db: AppDatabase) {}
  async get(kind: VodTable, id: string, lock = false): Promise<VodRecord | null> {
    const t = tables[kind]; const q = this.db.select().from(t).where(eq(t.id, id)).limit(1);
    return (await (lock ? q.for("update") : q))[0] ?? null;
  }
  async owned(kind: VodTable, id: string, accountId: string): Promise<VodRecord> {
    const r = await this.get(kind, id);
    if (!r || r.accountId !== accountId || r.status === "deleted") return vodError("asset_not_found", "The requested resource was not found.", 404);
    return r;
  }
  async put(kind: VodTable, value: NewVodRecord): Promise<VodRecord> {
    return (await this.db.insert(tables[kind]).values(value).returning())[0]!;
  }
  async insertOnce(kind: VodTable, value: NewVodRecord): Promise<{ record: VodRecord; created: boolean }> {
    const t = tables[kind];
    const r = (await this.db.insert(t).values(value).onConflictDoNothing().returning())[0];
    const existing = r ?? (value.dedupKey ? (await this.db.select().from(t).where(eq(t.dedupKey, value.dedupKey)).limit(1))[0] : await this.get(kind, value.id));
    if (!existing) return vodError("operation_conflict", "Resource is being initialized; retry the same request.", 409);
    if (value.requestHash && existing.requestHash !== value.requestHash) return vodError("idempotency_conflict", "The idempotency key was already used with different content.", 409);
    return { record: existing, created: !!r };
  }
  async patch(kind: VodTable, id: string, patch: Partial<NewVodRecord>, owner?: string): Promise<VodRecord | null> {
    const t = tables[kind]; return (await this.db.update(t).set({ ...patch, updatedAt: nowIso() }).where(and(eq(t.id, id), owner ? eq(t.leaseOwner, owner) : undefined)).returning())[0] ?? null;
  }
  private filters(kind: VodTable, f: ListFilters) {
    const t = tables[kind];
    return and(f.accountId ? eq(t.accountId, f.accountId) : undefined, f.libraryId ? eq(t.libraryId, f.libraryId) : undefined, f.libraryIds ? inArray(t.libraryId, f.libraryIds) : undefined, f.scope ? eq(t.scope, f.scope) : undefined, f.statuses ? inArray(t.status, f.statuses) : undefined, f.groupId ? sql`${t.data}->>'groupId' = ${f.groupId}` : undefined, f.excludeDeleted ? sql`${t.status} <> 'deleted'` : undefined);
  }
  async list(kind: VodTable, filters: ListFilters = {}): Promise<VodRecord[]> {
    const t = tables[kind]; return this.db.select().from(t).where(this.filters(kind, filters)).orderBy(asc(t.createdAt), asc(t.id)).limit(filters.limit ?? 100).offset(filters.offset ?? 0);
  }
  async count(kind: VodTable, filters: ListFilters): Promise<number> {
    const rows = await this.db.select({ count: sql<number>`count(*)::int` }).from(tables[kind]).where(this.filters(kind, filters)); return Number(rows[0]?.count ?? 0);
  }
  async pending(kind: "operations" | "events", limit = 50): Promise<VodRecord[]> {
    const t = tables[kind]; return this.db.select().from(t).where(and(inArray(t.status, kind === "events" ? ["pending"] : ["reserving", "queued", "submitting", "processing", "settling"]), or(isNull(t.nextPollAt), lte(t.nextPollAt, nowIso())), or(isNull(t.leaseUntil), lte(t.leaseUntil, nowIso())))).orderBy(asc(t.createdAt)).limit(limit);
  }
  async claim(kind: VodTable, id: string, owner: string): Promise<VodRecord | null> {
    const t = tables[kind]; return (await this.db.update(t).set({ leaseOwner: owner, leaseUntil: new Date(Date.now() + 180000).toISOString() }).where(and(eq(t.id, id), or(isNull(t.leaseUntil), lte(t.leaseUntil, nowIso())))).returning())[0] ?? null;
  }
  async quota(scope: string, group: string, taskId: string, limit: number): Promise<boolean> {
    // A durable row lock serializes admissions across gateway instances. Slots are
    // task IDs, not expiring worker leases: a crash cannot free a remote task.
    const key = `quota:${fingerprint([scope, group])}`;
    await this.insertOnce("events", { id: key, scope, kind: "quota", status: "held", data: { tasks: [] } });
    return this.db.transaction(async tx => {
      const r = new VodRepository(tx); const row = (await r.get("events", key, true))!;
      const ids = row.data.tasks as string[];
      if (ids.includes(taskId)) return true;
      if (ids.length >= limit) return false;
      await r.patch("events", key, { data: { tasks: [...ids, taskId] } }); return true;
    });
  }
  async releaseQuota(scope: string, group: string, taskId: string): Promise<void> {
    const key = `quota:${fingerprint([scope, group])}`;
    await this.db.transaction(async tx => { const r = new VodRepository(tx); const row = await r.get("events", key, true); if (row) await r.patch("events", key, { data: { tasks: (row.data.tasks as string[]).filter(id => id !== taskId) } }); });
  }
  async checkAction(scope: string, action: string, qps: number): Promise<boolean> {
    const key = `rate:${fingerprint([scope, action])}`;
    await this.insertOnce("events", { id: key, scope, kind: "rate", status: "held", data: {} });
    return this.db.transaction(async tx => { const r = new VodRepository(tx); const row = (await r.get("events", key, true))!;
      if (Number(row.data.next ?? 0) > Date.now()) return false;
      await r.patch("events", key, { data: { next: Date.now() + Math.ceil(1000 / qps) } }); return true; });
  }
  async videoTasks(ignoreSchedule = false) {
    return this.db.select().from(generationTasks).where(and(sql`${generationTasks.routeSnapshot}->>'vod' = 'true'`, sql`${generationTasks.stage} <> 'submission_unknown'`, or(inArray(generationTasks.status, ["queued", "processing"]), eq(generationTasks.billingStatus, "reserved"), sql`${generationTasks.routeSnapshot}->'vodState'->>'reconciliation' NOT IN ('settled', 'not_billed')`), ignoreSchedule ? undefined : or(isNull(generationTasks.nextPollAt), lte(generationTasks.nextPollAt, nowIso())))).orderBy(asc(generationTasks.createdAt)).limit(50);
  }
  async findAssetByUpstream(accountId: string, libraryId: string, scope: string, assetId: string): Promise<VodRecord | null> {
    return (await this.db.select().from(materialAssets).where(and(eq(materialAssets.accountId, accountId), eq(materialAssets.libraryId, libraryId), eq(materialAssets.scope, scope), sql`${materialAssets.data}->>'assetId' = ${assetId}`, sql`${materialAssets.status} <> 'deleted'`)).limit(1))[0] ?? null;
  }
  async hasPendingReference(assetId: string): Promise<boolean> {
    const value = JSON.stringify([assetId]);
    const rows = await this.db.select({ id: generationTasks.id }).from(generationTasks).where(and(sql`${generationTasks.routeSnapshot}->>'vod' = 'true'`, inArray(generationTasks.status, ["queued", "processing"]), isNull(generationTasks.providerTaskId), or(sql`${generationTasks.routeSnapshot}->'vodState'->'assetIds' @> ${value}::jsonb`, sql`${generationTasks.routeSnapshot}->'vodState'->'declaredAssetIds' @> ${value}::jsonb`))).limit(1);
    return rows.length > 0;
  }
  async claimVideo(id: string, owner: string) {
    return (await this.db.update(generationTasks).set({ workerLeaseOwner: owner, workerLeaseUntil: new Date(Date.now() + 180000).toISOString() }).where(and(eq(generationTasks.id, id), or(isNull(generationTasks.workerLeaseUntil), lte(generationTasks.workerLeaseUntil, nowIso())))).returning())[0] ?? null;
  }
  async patchVideo(id: string, owner: string, patch: Partial<typeof generationTasks.$inferInsert>) {
    return (await this.db.update(generationTasks).set({ ...patch, updatedAt: nowIso() }).where(and(eq(generationTasks.id, id), eq(generationTasks.workerLeaseOwner, owner))).returning())[0] ?? null;
  }
  async metrics() {
    const videos = await this.db.select({ status: generationTasks.status, stage: generationTasks.stage, billingStatus: generationTasks.billingStatus, reconciliation: sql<string>`${generationTasks.routeSnapshot}->'vodState'->>'reconciliation'`, count: sql<number>`count(*)::int`, oldest: sql<string>`min(${generationTasks.createdAt})`, estimatedCredits: sql<string>`sum(${generationTasks.estimatedCredits})`, capturedCredits: sql<string>`sum(${generationTasks.capturedCredits})` }).from(generationTasks).where(sql`${generationTasks.routeSnapshot}->>'vod' = 'true'`).groupBy(generationTasks.status, generationTasks.stage, generationTasks.billingStatus, sql`${generationTasks.routeSnapshot}->'vodState'->>'reconciliation'`);
    const operations = await this.db.select({ status: assetOperations.status, action: sql<string>`${assetOperations.data}->>'action'`, count: sql<number>`count(*)::int`, oldest: sql<string>`min(${assetOperations.createdAt})` }).from(assetOperations).groupBy(assetOperations.status, sql`${assetOperations.data}->>'action'`);
    const events = await this.db.select({ status: providerEventInbox.status, count: sql<number>`count(*)::int`, oldest: sql<string>`min(${providerEventInbox.createdAt})` }).from(providerEventInbox).where(eq(providerEventInbox.kind, "provider_event")).groupBy(providerEventInbox.status);
    return { videos, operations, events, sampledAt: nowIso() };
  }
  async audit(accountId: string | null, actorId: string, action: string, data: Json) { return this.put("events", { id: `audit:${fingerprint([actorId, action, Date.now(), data])}`, accountId, scope: "audit", kind: action, status: "recorded", data: { actorId, ...data } }); }
}
