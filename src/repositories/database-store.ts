import { channelPriceMetadata, migrateChannelPrices } from "../lib/channel-pricing.js";
import { obj, vodScope } from "../domain/vod.js";
import { and, asc, desc, eq, ilike, inArray, isNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { AppDatabase } from "../db/client.js";
import {
  accounts,
  portraitObjects,
  apiTokens,
  assetConversions,
  assetLibraries,
  billingMonthlySummaries,
  configChangeOutbox,
  creditAccounts,
  creditLedger,
  customerGroups,
  gatewayModels,
  generationTasks,
  modelAdapters,
  mediaArtifacts,
  pricingRules,
  providers,
  requestLogs,
  sessions,
  usageBuckets,
  users
} from "../db/schema.js";
import type {
  Account,
  ApiRequestLog,
  ApiToken,
  ApiTokenWithSecret,
  AssetConversion,
  AssetConversionStatus,
  AssetConversionType,
  AssetLibrary,
  BillingLedgerPage,
  BillingConsumptionSummary,
  Capability,
  BillingMonthlySummary,
  BillingReconciliationEntry,
  CreditAccount,
  CreditLedgerEntry,
  CustomerGroup,
  GatewayModel,
  GenerationTask,
  ModelAdapter,
  MediaArtifact,
  NewCreditLedgerEntry,
  LedgerEntryType,
  LedgerStatus,
  PlatformUser,
  PricingRule,
  Provider,
  PortraitObject,
  UsageBucket,
  UserSession
} from "../domain/types.js";
import { PublicApiError } from "../domain/errors.js";
import { createRawToken, hashToken, tokenPrefix } from "../lib/crypto.js";
import { id, nowIso } from "../lib/ids.js";
import { hashPassword } from "../lib/password.js";
import { decryptProviderSecretRef, encryptProviderSecretRef } from "../lib/provider-secret.js";
import { normalizeCredits } from "../lib/credits.js";
import type { RedisService } from "../redis/redis-service.js";
import { ConfigCache } from "../redis/config-cache.js";
import { failureRecord, redactFailureValue } from "../lib/failure-record.js";
import type { FailureRecord } from "../domain/types.js";

const TASK_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
const ASSET_CONVERSION_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
const ASSET_CONVERSION_CACHE_JITTER_SECONDS = 60 * 60;

export interface DatabaseImportSnapshot {
  customerGroups: CustomerGroup[];
  accounts: Account[];
  creditAccounts: CreditAccount[];
  users: PlatformUser[];
  sessions: UserSession[];
  providers: Provider[];
  assetLibraries: AssetLibrary[];
  models: GatewayModel[];
  modelAdapters: ModelAdapter[];
  pricingRules: PricingRule[];
  apiTokens: ApiToken[];
  requestLogs: ApiRequestLog[];
  generationTasks: GenerationTask[];
  creditLedger: Array<Omit<CreditLedgerEntry, "sequence">>;
  billingMonthlySummaries: BillingMonthlySummary[];
  usageBuckets: UsageBucket[];
  portraitObjects?: PortraitObject[];
}

export type ConfigChangeEntity = "customer-group" | "provider" | "model" | "model-adapter" | "pricing-rule";
export type ConfigChangeOperation = "create" | "update" | "delete";
export interface ConfigChangeEvent {
  id: string;
  sequence: number;
  entityType: ConfigChangeEntity;
  entityId: string;
  operation: ConfigChangeOperation;
  oldKeys: string[];
  newKeys: string[];
  attemptCount: number;
}

type TaskPollPatch = Partial<
  Pick<GenerationTask, "status" | "stage" | "responsePayload" | "outputs" | "errorCode" | "errorMessage" | "failureRecords">
>;

type FailurePatch = {
  status?: string; errorCode?: string | null; errorMessage?: string | null;
  responsePayload?: Record<string, unknown> | null; failureRecords?: FailureRecord[];
};

function failureRecordsFor(patch: FailurePatch, stage: string): FailureRecord[] {
  const records = patch.failureRecords?.length ? patch.failureRecords :
    patch.errorCode || patch.errorMessage || patch.status === "failed" || patch.status === "expired"
      ? [failureRecord({ stage, code: patch.errorCode, message: patch.errorMessage, payload: patch.responsePayload,
          source: patch.responsePayload ? "upstream" : "platform" })] : [];
  return redactFailureValue(records) as FailureRecord[];
}

function appendFailures(column: AnyPgColumn, patch: FailurePatch, stage: string) {
  const records = failureRecordsFor(patch, stage);
  return records.length ? { failureRecords: sql`${column} || ${JSON.stringify(records)}::jsonb` } : {};
}

export class DatabaseStore {
  private readonly configCache: ConfigCache;
  constructor(
    private readonly db: AppDatabase,
    private readonly tokenPepper: string,
    private readonly redis: RedisService | null = null,
    private readonly cacheEnabled = true,
    private readonly pendingCacheKeys?: Set<string>
  ) {
    this.configCache = new ConfigCache(redis, cacheEnabled);
  }

  seal(value: string): string { return encryptProviderSecretRef(value, this.tokenPepper); }
  connection(): AppDatabase { return this.db; }
  private sealVodConfig(config: Record<string, unknown>): Record<string, unknown> {
    const vod = obj(config.vod);
    if (typeof vod.callbackToken !== "string" || vod.callbackToken.startsWith("enc:v1:")) return config;
    return { ...config, vod: { ...vod, callbackToken: this.seal(vod.callbackToken) } };
  }
  unseal(value: string): string { const plain = decryptProviderSecretRef(value, this.tokenPepper); return plain.startsWith("plain:") ? plain.slice(6) : plain; }

  async reserveTokenBudget(token: ApiToken, reservationId: string, amount: number): Promise<void> {
    await this.transaction(async (tx) => {
      await tx.db.select({ id: apiTokens.id }).from(apiTokens).where(eq(apiTokens.id, token.id)).for("update");
      const accountId = token.accountId;
      const objectId = `budget:${reservationId}`;
      const previous = await tx.getPortrait(objectId, accountId);
      const day = String(previous?.data.day ?? new Date().toISOString().slice(0, 10));
      const month = day.slice(0, 7);
      const allRecords = (await tx.listPortraits(accountId, "budget_reservation")).filter((row) => row.data.tokenId === token.id);
      const records = allRecords.filter((row) => row.id !== objectId);
      const baseline = async (period: string, type: "day" | "month") => {
        const baselineId = `budget-baseline:${token.id}:${type}:${period}`;
        const saved = await tx.getPortrait(baselineId, accountId);
        if (saved) return Number(saved.data.amount ?? 0);
        const usage = await tx.getUsageBucket(token.id, type, period);
        const tracked = allRecords.filter((r) => r.data.settled && String(r.data.settledDay ?? r.data.day).slice(0, type === "day" ? 10 : 7) === period).reduce((n, r) => n + Number(r.data.amount ?? 0), 0);
        const amount = Math.max(0, Number(usage?.capturedCredits ?? 0) - tracked);
        await tx.putPortrait(baselineId, accountId, "budget_baseline", { amount });
        return amount;
      };
      const dayTotal = await baseline(day, "day") + records.filter((row) => row.data.day === day).reduce((sum, row) => sum + Number(row.data.amount ?? 0), 0);
      const monthTotal = await baseline(month, "month") + records.filter((row) => row.data.month === month).reduce((sum, row) => sum + Number(row.data.amount ?? 0), 0);
      if (token.budget.dailyCredits && dayTotal + amount > token.budget.dailyCredits) throw new PublicApiError(402, "daily_budget_exceeded", "Estimated credits exceed token daily budget.");
      if (token.budget.monthlyCredits && monthTotal + amount > token.budget.monthlyCredits) throw new PublicApiError(402, "monthly_budget_exceeded", "Estimated credits exceed token monthly budget.");
      await tx.putPortrait(objectId, accountId, "budget_reservation", { tokenId: token.id, amount, day, month });
    });
  }

  async finishTokenBudget(tokenId: string, reservationId: string, actual: number): Promise<void> {
    const token = await this.getApiToken(tokenId);
    if (!token) return;
    await this.transaction(async (tx) => {
      await tx.db.select({ id: apiTokens.id }).from(apiTokens).where(eq(apiTokens.id, tokenId)).for("update");
      const record = await tx.getPortrait(`budget:${reservationId}`, token.accountId);
      if (!record) return;
      await tx.putPortrait(record.id, record.accountId, record.kind, { ...record.data, amount: actual, settled: true, settledDay: new Date().toISOString().slice(0, 10) });
    });
  }

  async claimUsageEvent(eventId: string, accountId: string): Promise<boolean> {
    const rows = await this.db.insert(portraitObjects).values({ id: eventId, accountId, kind: "billing_event", data: {} }).onConflictDoNothing().returning({ id: portraitObjects.id });
    return rows.length > 0;
  }

  async createPortraitIfAbsent(objectId: string, accountId: string, kind: string, data: Record<string, unknown>) {
    await this.db.insert(portraitObjects).values({ id: objectId, accountId, kind, data }).onConflictDoNothing();
    const row = await this.getPortrait(objectId, accountId);
    if (!row || row.kind !== kind) throw new PublicApiError(409, "asset_id_conflict", "The object identifier is already in use.");
    return row;
  }

  async putPortrait(objectId: string, accountId: string, kind: string, data: Record<string, unknown>) {
    const rows = await this.db.insert(portraitObjects).values({ id: objectId, accountId, kind, data }).onConflictDoUpdate({
      target: portraitObjects.id, set: { data, updatedAt: nowIso() }, where: and(eq(portraitObjects.accountId, accountId), eq(portraitObjects.kind, kind))
    }).returning();
    const row = rows[0] ?? await this.getPortrait(objectId, accountId);
    if (!row) throw new PublicApiError(409, "asset_id_conflict", "The object identifier is already owned by another account or object type.");
    return row;
  }
  async getPortrait(objectId: string, accountId?: string, lock = false) {
    const q = this.db.select().from(portraitObjects).where(and(eq(portraitObjects.id, objectId), accountId ? eq(portraitObjects.accountId, accountId) : undefined)).limit(1);
    const rows = await (lock ? q.for("update") : q);
    return rows[0] ?? null;
  }
  async listPortraits(accountId: string, kind: string) {
    return this.db.select().from(portraitObjects).where(and(eq(portraitObjects.accountId, accountId), eq(portraitObjects.kind, kind))).orderBy(desc(portraitObjects.createdAt));
  }
  async reorderModelRoutes(modelId: string, adapterKeys: string[]) {
    await this.transaction(async (tx) => {
      await tx.lockRouteModels([modelId]);
      const routes = await tx.modelAdaptersForModel(modelId);
      if (new Set(adapterKeys).size !== routes.length || adapterKeys.length !== routes.length || routes.some((r) => !adapterKeys.includes(r.adapterKey)))
        throw new PublicApiError(400, "invalid_route_order", "Supply every route exactly once.");
      for (const [index, key] of adapterKeys.entries()) {
        const route = routes.find((item) => item.adapterKey === key)!;
        const [updated] = await tx.db.update(modelAdapters).set({ priority: (index + 1) * 10, updatedAt: nowIso() }).where(eq(modelAdapters.adapterKey, key)).returning();
        if (updated) await tx.enqueueConfigChange("model-adapter", route.id, "update", [tx.cacheKey("model-adapter", "key", key), tx.cacheKey("model-adapter", "model", modelId), tx.cacheKey("catalog", "model-adapters")], [tx.cacheKey("model-adapter", "key", key), tx.cacheKey("model-adapter", "model", modelId), tx.cacheKey("catalog", "model-adapters")]);
      }
    });
  }
  async unsettledMediaTasks(limit = 50) {
    return this.db.select().from(generationTasks).where(and(inArray(generationTasks.taskType, ["image", "video"]), eq(generationTasks.billingStatus, "reserved"), sql`${generationTasks.routeSnapshot} IS NOT NULL`, sql`${generationTasks.providerTaskId} IS NOT NULL`)).orderBy(asc(generationTasks.updatedAt)).limit(limit);
  }

  async transaction<T>(callback: (store: DatabaseStore) => Promise<T>): Promise<T> {
    const keys = this.pendingCacheKeys ?? new Set<string>();
    const result = await this.db.transaction(async (tx) => callback(new DatabaseStore(tx as AppDatabase, this.tokenPepper, this.redis, false, keys)));
    if (!this.pendingCacheKeys && this.redis && keys.size) {
      // The outbox remains the durable cross-instance repair; invalidate locally only after commit.
      await this.redis.delete(...keys).catch(() => undefined);
    }
    return result;
  }

  async enqueueConfigChange(
    entityType: ConfigChangeEntity,
    entityId: string,
    operation: ConfigChangeOperation,
    oldKeys: string[] = [],
    newKeys: string[] = []
  ): Promise<void> {
    for (const key of [...oldKeys, ...newKeys]) this.pendingCacheKeys?.add(key);
    await this.db.insert(configChangeOutbox).values({
      id: id("cfgchg"),
      entityType,
      entityId,
      operation,
      oldKeys,
      newKeys
    });
  }

  async claimConfigChanges(owner: string, limit = 100, leaseMs = 10_000): Promise<ConfigChangeEvent[]> {
    const rows = await this.db.execute(sql`
      WITH candidates AS (
        SELECT id
        FROM config_change_outbox
        WHERE processed_at IS NULL
          AND next_attempt_at <= now()
          AND (lease_until IS NULL OR lease_until < now())
        ORDER BY sequence
        FOR UPDATE SKIP LOCKED
        LIMIT ${Math.min(Math.max(limit, 1), 1000)}
      )
      UPDATE config_change_outbox AS event
      SET lease_owner = ${owner},
          lease_until = now() + (${leaseMs} || ' milliseconds')::interval,
          updated_at = now()
      FROM candidates
      WHERE event.id = candidates.id
      RETURNING event.id, event.sequence, event.entity_type, event.entity_id, event.operation,
        event.old_keys, event.new_keys, event.attempt_count
    `);
    const records = Array.isArray(rows) ? rows : (rows as unknown as { rows: Array<Record<string, unknown>> }).rows;
    return (records as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      sequence: Number(row.sequence),
      entityType: String(row.entity_type) as ConfigChangeEntity,
      entityId: String(row.entity_id),
      operation: String(row.operation) as ConfigChangeOperation,
      oldKeys: Array.isArray(row.old_keys) ? row.old_keys.map(String) : [],
      newKeys: Array.isArray(row.new_keys) ? row.new_keys.map(String) : [],
      attemptCount: Number(row.attempt_count)
    }));
  }

  async completeConfigChange(eventId: string, owner: string): Promise<void> {
    await this.db
      .update(configChangeOutbox)
      .set({ processedAt: nowIso(), leaseOwner: null, leaseUntil: null, updatedAt: nowIso() })
      .where(and(eq(configChangeOutbox.id, eventId), eq(configChangeOutbox.leaseOwner, owner)));
  }

  async failConfigChange(eventId: string, owner: string, error: unknown): Promise<void> {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
    await this.db
      .update(configChangeOutbox)
      .set({
        attemptCount: sql`${configChangeOutbox.attemptCount} + 1`,
        lastError: message,
        nextAttemptAt: sql`now() + (least(300, power(2, ${configChangeOutbox.attemptCount} + 1)) || ' seconds')::interval`,
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: nowIso()
      })
      .where(and(eq(configChangeOutbox.id, eventId), eq(configChangeOutbox.leaseOwner, owner)));
  }

  async configChangeOutboxStats(): Promise<{ pendingCount: number; oldestPendingMs: number }> {
    const [result] = await this.db
      .select({
        pendingCount: sql<number>`count(*)::integer`,
        oldestPendingMs: sql<number>`coalesce(extract(epoch from (now() - min(${configChangeOutbox.createdAt}))) * 1000, 0)::bigint`
      })
      .from(configChangeOutbox)
      .where(isNull(configChangeOutbox.processedAt));
    return { pendingCount: Number(result?.pendingCount ?? 0), oldestPendingMs: Number(result?.oldestPendingMs ?? 0) };
  }

  configCacheStats() {
    return this.configCache.stats();
  }

  async refreshConfigCacheEvent(event: ConfigChangeEvent): Promise<void> {
    await this.cacheDelete(...new Set([...event.oldKeys, ...event.newKeys]));
    if (event.operation === "delete") return;
    switch (event.entityType) {
      case "customer-group": {
        const row = first(await this.db.select().from(customerGroups).where(eq(customerGroups.id, event.entityId)).limit(1));
        if (row) await this.cacheWrite(this.cacheKey("customer-group", row.id), row);
        break;
      }
      case "provider": {
        const row = first(await this.db.select().from(providers).where(eq(providers.id, event.entityId)).limit(1));
        if (row) await this.cacheWrite(this.cacheKey("provider", row.id), row);
        break;
      }
      case "model": {
        const row = first(await this.db.select().from(gatewayModels).where(eq(gatewayModels.id, event.entityId)).limit(1));
        if (row) await this.cacheModel(row);
        break;
      }
      case "model-adapter": {
        const row = first(await this.db.select().from(modelAdapters).where(eq(modelAdapters.id, event.entityId)).limit(1));
        if (row) await this.cacheAdapter(row);
        break;
      }
      case "pricing-rule": {
        const row = first(await this.db.select().from(pricingRules).where(eq(pricingRules.id, event.entityId)).limit(1));
        if (row) await this.cachePricingRule(row);
        break;
      }
    }
  }

  async ping(): Promise<void> {
    await this.db.execute(sql`select 1`);
  }

  async bootstrapSystem(input: { adminEmail: string; adminPassword: string }): Promise<{ admin: PlatformUser; created: boolean }> {
    const [existingAdmin] = await this.db.select().from(users).where(eq(users.role, "super_admin")).limit(1);
    if (existingAdmin) return { admin: existingAdmin, created: false };
    try {
      const admin = await this.createUser({
        email: input.adminEmail,
        name: "Platform Admin",
        password: input.adminPassword,
        role: "super_admin",
        accountId: null
      });
      return { admin, created: true };
    } catch (error) {
      if (knownDatabaseError(error) === "user_email_exists") {
        const existing = await this.findUserByEmail(input.adminEmail);
        if (existing) return { admin: existing, created: false };
      }
      throw error;
    }
  }

  async isEmpty(): Promise<boolean> {
    const checks = await Promise.all([
      this.db.select({ id: customerGroups.id }).from(customerGroups).limit(1),
      this.db.select({ id: accounts.id }).from(accounts).limit(1),
      this.db.select({ id: users.id }).from(users).limit(1),
      this.db.select({ id: providers.id }).from(providers).limit(1),
      this.db.select({ id: assetLibraries.id }).from(assetLibraries).limit(1),
      this.db.select({ id: gatewayModels.id }).from(gatewayModels).limit(1),
      this.db.select({ id: apiTokens.id }).from(apiTokens).limit(1),
      this.db.select({ id: requestLogs.id }).from(requestLogs).limit(1),
      this.db.select({ id: generationTasks.id }).from(generationTasks).limit(1),
      this.db.select({ id: creditLedger.id }).from(creditLedger).limit(1)
    ]);
    return checks.every((rows) => rows.length === 0);
  }

  async importSnapshot(snapshot: DatabaseImportSnapshot): Promise<void> {
    await this.transaction(async (tx) => {
      if (snapshot.customerGroups.length) await tx.db.insert(customerGroups).values(snapshot.customerGroups);
      if (snapshot.accounts.length) await tx.db.insert(accounts).values(snapshot.accounts);
      if (snapshot.creditAccounts.length) await tx.db.insert(creditAccounts).values(snapshot.creditAccounts);
      if (snapshot.users.length) await tx.db.insert(users).values(snapshot.users);
      if (snapshot.sessions.length) await tx.db.insert(sessions).values(snapshot.sessions);
      if (snapshot.providers.length) {
        await tx.db.insert(providers).values(
          snapshot.providers.map((provider) => ({
            ...provider,
            secretRef: encryptProviderSecretRef(provider.secretRef, tx.tokenPepper)
          }))
        );
      }
      if (snapshot.assetLibraries.length) await tx.db.insert(assetLibraries).values(snapshot.assetLibraries);
      if (snapshot.models.length) await tx.db.insert(gatewayModels).values(snapshot.models);
      if (snapshot.modelAdapters.length) await tx.db.insert(modelAdapters).values(snapshot.modelAdapters);
      if (snapshot.pricingRules.length) await tx.db.insert(pricingRules).values(migrateChannelPrices(snapshot.pricingRules, snapshot.modelAdapters, snapshot.models));
      if (snapshot.apiTokens.length) await tx.db.insert(apiTokens).values(snapshot.apiTokens);
      if (snapshot.requestLogs.length) await tx.db.insert(requestLogs).values(snapshot.requestLogs);
      if (snapshot.generationTasks.length) await tx.db.insert(generationTasks).values(snapshot.generationTasks);
      if (snapshot.creditLedger.length) await tx.db.insert(creditLedger).values(snapshot.creditLedger);
      if (snapshot.billingMonthlySummaries.length) {
        await tx.db.insert(billingMonthlySummaries).values(snapshot.billingMonthlySummaries);
      }
      if (snapshot.usageBuckets.length) await tx.db.insert(usageBuckets).values(snapshot.usageBuckets);
      if (snapshot.portraitObjects?.length) await tx.db.insert(portraitObjects).values(snapshot.portraitObjects);
    });
  }

  async listUsers(): Promise<PlatformUser[]> {
    return this.db.select().from(users).orderBy(desc(users.createdAt));
  }

  async getUser(userId: string): Promise<PlatformUser | null> {
    return first(await this.db.select().from(users).where(eq(users.id, userId)).limit(1));
  }

  async createUser(input: {
    email: string;
    name: string;
    password: string;
    role: PlatformUser["role"];
    accountId: string | null;
    status?: PlatformUser["status"];
    id?: string;
    createdAt?: string;
    updatedAt?: string;
    lastLoginAt?: string | null;
  }): Promise<PlatformUser> {
    const timestamp = nowIso();
    try {
      const [user] = await this.db
        .insert(users)
        .values({
          id: input.id ?? id("usr"),
          email: input.email.trim().toLowerCase(),
          name: input.name,
          passwordHash: hashPassword(input.password),
          role: input.role,
          accountId: input.accountId,
          status: input.status ?? "active",
          lastLoginAt: input.lastLoginAt ?? null,
          createdAt: input.createdAt ?? timestamp,
          updatedAt: input.updatedAt ?? timestamp
        })
        .returning();
      return user;
    } catch (error) {
      throwKnownDatabaseError(error);
    }
  }

  async importUser(user: PlatformUser): Promise<PlatformUser> {
    try {
      const [created] = await this.db.insert(users).values(user).returning();
      return created;
    } catch (error) {
      throwKnownDatabaseError(error);
    }
  }

  async updateUser(userId: string, patch: Partial<Omit<PlatformUser, "id" | "passwordHash">> & { password?: string }): Promise<PlatformUser | null> {
    const current = await this.getUser(userId);
    if (!current) return null;
    const next = {
      email: patch.email ? patch.email.trim().toLowerCase() : current.email,
      name: patch.name ?? current.name,
      passwordHash: patch.password ? hashPassword(patch.password) : current.passwordHash,
      role: patch.role ?? current.role,
      accountId: patch.accountId !== undefined ? patch.accountId : current.accountId,
      status: patch.status ?? current.status,
      lastLoginAt: patch.lastLoginAt !== undefined ? patch.lastLoginAt : current.lastLoginAt,
      updatedAt: nowIso()
    };
    try {
      const [updated] = await this.db.update(users).set(next).where(eq(users.id, userId)).returning();
      return updated ?? null;
    } catch (error) {
      throwKnownDatabaseError(error);
    }
  }

  async findUserByEmail(email: string): Promise<PlatformUser | null> {
    return first(await this.db.select().from(users).where(eq(users.email, email.trim().toLowerCase())).limit(1));
  }

  async listSessions(): Promise<UserSession[]> {
    return this.db.select().from(sessions).orderBy(desc(sessions.createdAt));
  }

  async createSession(input: Omit<UserSession, "id" | "createdAt" | "lastSeenAt">): Promise<UserSession> {
    const timestamp = nowIso();
    const [session] = await this.db
      .insert(sessions)
      .values({ id: id("sess"), ...input, createdAt: timestamp, lastSeenAt: timestamp })
      .returning();
    return session;
  }

  async findSessionByHash(tokenHash: string): Promise<UserSession | null> {
    return first(await this.db.select().from(sessions).where(eq(sessions.tokenHash, tokenHash)).limit(1));
  }

  async touchSession(sessionId: string): Promise<void> {
    await this.db.update(sessions).set({ lastSeenAt: nowIso() }).where(eq(sessions.id, sessionId));
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.id, sessionId));
  }

  async deleteSessionsForUser(userId: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.userId, userId));
  }

  async deleteExpiredSessions(): Promise<void> {
    await this.db.delete(sessions).where(lte(sessions.expiresAt, nowIso()));
  }

  async listAccounts(): Promise<Account[]> {
    return this.db.select().from(accounts).orderBy(desc(accounts.createdAt));
  }

  async getAccount(accountId: string): Promise<Account | null> {
    const key = this.cacheKey("account", accountId);
    const cached = await this.cacheRead<Account>(key);
    if (cached) return cached;
    const account = first(await this.db.select().from(accounts).where(eq(accounts.id, accountId)).limit(1));
    if (account) await this.cacheWrite(key, account);
    return account;
  }

  async createAccount(input: Partial<Account> & { name: string; initialCredits?: number }): Promise<Account> {
    return this.transaction(async (tx) => {
      const timestamp = nowIso();
      const account: Account = {
        id: input.id ?? id("acct"),
        name: input.name,
        type: input.type ?? "customer",
        status: input.status ?? "active",
        billingMode: input.billingMode ?? "prepaid",
        billingGroupId: input.billingGroupId ?? null,
        metadata: input.metadata ?? {},
        createdAt: input.createdAt ?? timestamp,
        updatedAt: input.updatedAt ?? timestamp
      };
      await tx.db.insert(accounts).values(account);
      await tx.db.insert(creditAccounts).values({
        id: id("credit"),
        accountId: account.id,
        balanceCredits: 0,
        reservedCredits: 0,
        billingVersion: 0,
        billingSyncedAt: timestamp,
        updatedAt: timestamp
      });
      const openingCredits = normalizeCredits(input.initialCredits ?? 0);
      if (openingCredits !== 0) {
        await tx.insertLedgerIfAbsent({
          id: id("ledger"),
          transactionId: `account-opening:${account.id}`,
          accountId: account.id,
          taskId: null,
          apiTokenId: null,
          apiRequestId: null,
          entryType: "adjustment",
          amountCredits: openingCredits,
          balanceDeltaCredits: openingCredits,
          reservedDeltaCredits: 0,
          balanceAfterCredits: openingCredits,
          reservedAfterCredits: 0,
          accountVersion: 1,
          status: "applied",
          idempotencyKey: `account-opening:${account.id}`,
          reason: "账户期初余额",
          metadata: { source: "account_create" },
          appliedAt: timestamp,
          attemptCount: 1,
          lastError: null,
          createdAt: timestamp,
          updatedAt: timestamp
        });
        await tx.updateCreditAccount(account.id, {
          balanceCredits: openingCredits,
          billingVersion: 1,
          billingSyncedAt: timestamp
        });
        await tx.incrementBillingMonthlySummary(account.id, timestamp.slice(0, 7), "adjustment", openingCredits);
      }
      return account;
    });
  }

  async importAccount(account: Account, credit: CreditAccount): Promise<void> {
    await this.transaction(async (tx) => {
      await tx.db.insert(accounts).values(account);
      await tx.db.insert(creditAccounts).values(credit);
    });
  }

  async updateAccount(accountId: string, patch: Partial<Account>): Promise<Account | null> {
    const { id: _id, createdAt: _createdAt, ...allowed } = patch;
    const [updated] = await this.db.update(accounts).set({ ...allowed, updatedAt: nowIso() }).where(eq(accounts.id, accountId)).returning();
    if (updated) await this.cacheWrite(this.cacheKey("account", accountId), updated);
    return updated ?? null;
  }

  async listCreditAccounts(): Promise<CreditAccount[]> {
    return this.db.select().from(creditAccounts);
  }

  async getCreditAccount(accountId: string): Promise<CreditAccount | null> {
    return first(await this.db.select().from(creditAccounts).where(eq(creditAccounts.accountId, accountId)).limit(1));
  }

  async lockCreditAccount(accountId: string): Promise<CreditAccount | null> {
    return first(await this.db.select().from(creditAccounts).where(eq(creditAccounts.accountId, accountId)).limit(1).for("update"));
  }

  async updateCreditAccount(
    accountId: string,
    patch: Partial<Pick<CreditAccount, "balanceCredits" | "reservedCredits" | "billingVersion" | "billingSyncedAt">>
  ): Promise<CreditAccount | null> {
    const [updated] = await this.db
      .update(creditAccounts)
      .set({
        ...(patch.balanceCredits === undefined ? {} : { balanceCredits: normalizeCredits(patch.balanceCredits) }),
        ...(patch.reservedCredits === undefined ? {} : { reservedCredits: normalizeCredits(patch.reservedCredits) }),
        ...(patch.billingVersion === undefined ? {} : { billingVersion: patch.billingVersion }),
        ...(patch.billingSyncedAt === undefined ? {} : { billingSyncedAt: patch.billingSyncedAt }),
        updatedAt: nowIso()
      })
      .where(eq(creditAccounts.accountId, accountId))
      .returning();
    return updated ?? null;
  }

  async adjustCredits(accountId: string, amountCredits: number, reason = "admin adjustment", metadata: Record<string, unknown> = {}): Promise<CreditAccount | null> {
    return this.transaction(async (tx) => {
      const credit = await tx.lockCreditAccount(accountId);
      if (!credit) return null;
      const normalizedAmount = normalizeCredits(amountCredits);
      const timestamp = nowIso();
      const balanceAfter = normalizeCredits(credit.balanceCredits + normalizedAmount);
      const accountVersion = credit.billingVersion + 1;
      const ledger = await tx.insertLedgerIfAbsent({
        id: id("ledger"),
        transactionId: String(metadata.transactionId ?? `adjustment:${accountId}:${metadata.idempotencyKey ?? id("adj")}`),
        accountId,
        taskId: null,
        apiTokenId: null,
        apiRequestId: null,
        entryType: "adjustment",
        amountCredits: normalizedAmount,
        balanceDeltaCredits: normalizedAmount,
        reservedDeltaCredits: 0,
        balanceAfterCredits: balanceAfter,
        reservedAfterCredits: credit.reservedCredits,
        accountVersion,
        status: "applied",
        idempotencyKey: String(metadata.idempotencyKey ?? `adjust:${id("adj")}`),
        reason,
        metadata,
        appliedAt: timestamp,
        attemptCount: 1,
        lastError: null,
        createdAt: timestamp,
        updatedAt: timestamp
      });
      if (!ledger.inserted) return credit;
      await tx.incrementBillingMonthlySummary(accountId, timestamp.slice(0, 7), "adjustment", normalizedAmount);
      return tx.updateCreditAccount(accountId, {
        balanceCredits: balanceAfter,
        billingVersion: accountVersion,
        billingSyncedAt: timestamp
      });
    });
  }

  async listCustomerGroups(): Promise<CustomerGroup[]> {
    return this.db.select().from(customerGroups).orderBy(customerGroups.name);
  }

  async getCustomerGroup(groupId: string): Promise<CustomerGroup | null> {
    const key = this.cacheKey("customer-group", groupId);
    const group = await this.configCacheLoad(key, () => this.db.select().from(customerGroups).where(eq(customerGroups.id, groupId)).limit(1).then((rows) => first(rows)));
    return group;
  }

  async createCustomerGroup(input: Omit<CustomerGroup, "id" | "createdAt" | "updatedAt"> & { id?: string; createdAt?: string; updatedAt?: string }): Promise<CustomerGroup> {
    const timestamp = nowIso();
    try {
      return await this.transaction(async (tx) => {
        const [group] = await tx.db.insert(customerGroups).values({
          id: input.id ?? id("group"), name: input.name.trim(), billingMultiplier: normalizeCredits(input.billingMultiplier), status: input.status,
          description: input.description.trim(), createdAt: input.createdAt ?? timestamp, updatedAt: input.updatedAt ?? timestamp
        }).returning();
        await tx.enqueueConfigChange("customer-group", group.id, "create", [], [this.cacheKey("customer-group", group.id)]);
        return group;
      });
    } catch (error) {
      throwKnownDatabaseError(error);
    }
  }

  async updateCustomerGroup(groupId: string, patch: Partial<Omit<CustomerGroup, "id" | "createdAt" | "updatedAt">>): Promise<CustomerGroup | null> {
    try {
      return await this.transaction(async (tx) => {
        const [updated] = await tx.db.update(customerGroups)
        .set({
          ...patch,
          ...(patch.name === undefined ? {} : { name: patch.name.trim() }),
          ...(patch.description === undefined ? {} : { description: patch.description.trim() }),
          ...(patch.billingMultiplier === undefined ? {} : { billingMultiplier: normalizeCredits(patch.billingMultiplier) }),
          updatedAt: nowIso()
        })
        .where(eq(customerGroups.id, groupId))
        .returning();
        if (updated) await tx.enqueueConfigChange("customer-group", groupId, "update", [this.cacheKey("customer-group", groupId)], [this.cacheKey("customer-group", groupId)]);
        return updated ?? null;
      });
    } catch (error) {
      throwKnownDatabaseError(error);
    }
  }

  async deleteCustomerGroup(groupId: string): Promise<CustomerGroup | null> {
    const inUse = first(await this.db.select({ id: accounts.id }).from(accounts).where(eq(accounts.billingGroupId, groupId)).limit(1));
    if (inUse) throw new Error("customer_group_in_use");
    return this.transaction(async (tx) => {
      const [deleted] = await tx.db.delete(customerGroups).where(eq(customerGroups.id, groupId)).returning();
      if (deleted) await tx.enqueueConfigChange("customer-group", groupId, "delete", [this.cacheKey("customer-group", groupId)], []);
      return deleted ?? null;
    });
  }

  async listApiTokens(accountId?: string): Promise<ApiToken[]> {
    return this.db
      .select()
      .from(apiTokens)
      .where(accountId ? eq(apiTokens.accountId, accountId) : undefined)
      .orderBy(desc(apiTokens.createdAt));
  }

  async getApiToken(tokenId: string): Promise<ApiToken | null> {
    const key = this.cacheKey("api-token", "id", tokenId);
    const cached = await this.cacheRead<ApiToken>(key);
    if (cached) return cached;
    const token = first(await this.db.select().from(apiTokens).where(eq(apiTokens.id, tokenId)).limit(1));
    if (token) await this.cacheToken(token);
    return token;
  }

  async createApiToken(
    accountId: string,
    input: {
      name: string;
      scopes: string[];
      modelAccessMode?: ApiToken["modelAccessMode"];
      allowedAdapterKeys: string[];
      allowedCapabilities: Capability[];
      assetLibraryAccessMode?: ApiToken["assetLibraryAccessMode"];
      allowedAssetLibraryKeys?: string[];
      rateLimit?: ApiToken["rateLimit"];
      budget?: ApiToken["budget"];
      ipAllowlist?: string[];
      expiresAt?: string | null;
      createdByAdminId?: string | null;
    }
  ): Promise<ApiTokenWithSecret> {
    const rawToken = createRawToken();
    const timestamp = nowIso();
    const token: ApiToken = {
      id: id("tok"),
      accountId,
      createdByAdminId: input.createdByAdminId ?? null,
      name: input.name,
      tokenPrefix: tokenPrefix(rawToken),
      tokenHash: hashToken(rawToken, this.tokenPepper),
      createdBySnapshot: { source: "admin-api" },
      scopes: input.scopes,
      modelAccessMode: input.modelAccessMode ?? "selected",
      allowedAdapterKeys: input.allowedAdapterKeys,
      allowedCapabilities: input.allowedCapabilities,
      assetLibraryAccessMode: input.assetLibraryAccessMode ?? "all",
      allowedAssetLibraryKeys: input.allowedAssetLibraryKeys ?? [],
      rateLimit: input.rateLimit ?? { rpm: 60, concurrency: 4 },
      budget: input.budget ?? { perRequestCredits: 10, dailyCredits: 100, monthlyCredits: 1000 },
      ipAllowlist: input.ipAllowlist ?? [],
      status: "active",
      expiresAt: input.expiresAt ?? null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    const [created] = await this.db.insert(apiTokens).values(token).returning();
    await this.cacheToken(created);
    return { ...created, token: rawToken };
  }

  async importApiToken(token: ApiToken): Promise<ApiToken> {
    const [created] = await this.db.insert(apiTokens).values(token).returning();
    return created;
  }

  async updateApiToken(
    tokenId: string,
    patch: Partial<
      Pick<
        ApiToken,
        | "name"
        | "scopes"
        | "modelAccessMode"
        | "allowedAdapterKeys"
        | "allowedCapabilities"
        | "assetLibraryAccessMode"
        | "allowedAssetLibraryKeys"
        | "rateLimit"
        | "budget"
        | "ipAllowlist"
        | "expiresAt"
      >
    >
  ): Promise<ApiToken | null> {
    const current = await this.getApiToken(tokenId);
    const [updated] = await this.db.update(apiTokens).set({ ...patch, updatedAt: nowIso() }).where(eq(apiTokens.id, tokenId)).returning();
    if (current) await this.cacheDelete(this.cacheKey("api-token", "hash", current.tokenHash));
    if (updated) await this.cacheToken(updated);
    return updated ?? null;
  }

  async rotateApiToken(tokenId: string): Promise<ApiTokenWithSecret | null> {
    const current = await this.getApiToken(tokenId);
    const rawToken = createRawToken();
    const [updated] = await this.db
      .update(apiTokens)
      .set({ tokenPrefix: tokenPrefix(rawToken), tokenHash: hashToken(rawToken, this.tokenPepper), status: "active", revokedAt: null, updatedAt: nowIso() })
      .where(eq(apiTokens.id, tokenId))
      .returning();
    if (current) await this.cacheDelete(this.cacheKey("api-token", "hash", current.tokenHash));
    if (updated) await this.cacheToken(updated);
    return updated ? { ...updated, token: rawToken } : null;
  }

  async revokeApiToken(tokenId: string): Promise<ApiToken | null> {
    const current = await this.getApiToken(tokenId);
    const timestamp = nowIso();
    const [updated] = await this.db.update(apiTokens).set({ status: "revoked", revokedAt: timestamp, updatedAt: timestamp }).where(eq(apiTokens.id, tokenId)).returning();
    if (current) await this.cacheDelete(this.cacheKey("api-token", "hash", current.tokenHash));
    if (updated) await this.cacheToken(updated);
    return updated ?? null;
  }

  async findTokenByHash(tokenHashValue: string): Promise<ApiToken | null> {
    const key = this.cacheKey("api-token", "hash", tokenHashValue);
    const cached = await this.cacheRead<ApiToken>(key);
    if (cached) return cached;
    const token = first(await this.db.select().from(apiTokens).where(eq(apiTokens.tokenHash, tokenHashValue)).limit(1));
    if (token) await this.cacheToken(token);
    return token;
  }

  async touchToken(tokenId: string): Promise<void> {
    const timestamp = nowIso();
    const [updated] = await this.db.update(apiTokens).set({ lastUsedAt: timestamp, updatedAt: timestamp }).where(eq(apiTokens.id, tokenId)).returning();
    if (updated) await this.cacheToken(updated);
  }

  async listProviders(): Promise<Provider[]> {
    const key = this.cacheKey("catalog", "providers");
    const rows = await this.configCacheLoad(key, () => this.db.select().from(providers).orderBy(providers.name));
    return rows.map((provider) => this.providerFromRow(provider));
  }

  async listProvidersFresh(): Promise<Provider[]> {
    const rows = await this.db.select().from(providers).orderBy(providers.name);
    return rows.map((provider) => this.providerFromRow(provider));
  }

  async getProvider(providerId: string): Promise<Provider | null> {
    const key = this.cacheKey("provider", providerId);
    const row = await this.configCacheLoad(key, async () => first(await this.db.select().from(providers).where(eq(providers.id, providerId)).limit(1)));
    return row ? this.providerFromRow(row) : null;
  }

  async getProviderFresh(providerId: string): Promise<Provider | null> {
    const row = first(await this.db.select().from(providers).where(eq(providers.id, providerId)).limit(1));
    return row ? this.providerFromRow(row) : null;
  }

  async createProvider(
    input: Omit<Provider, "id" | "createdAt" | "updatedAt" | "config"> &
      Partial<Pick<Provider, "config">> & { id?: string; createdAt?: string; updatedAt?: string }
  ): Promise<Provider> {
    const timestamp = nowIso();
    const provider: Provider = {
      id: input.id ?? id("prov"),
      name: input.name,
      slug: input.slug.trim(),
      baseUrl: input.baseUrl,
      authMode: input.authMode,
      secretRef: input.secretRef,
      commonHeaders: input.commonHeaders,
      commonQuery: input.commonQuery,
      config: this.sealVodConfig(input.config ?? {}),
      status: input.status,
      createdAt: input.createdAt ?? timestamp,
      updatedAt: input.updatedAt ?? timestamp
    };
    try {
      return await this.transaction(async (tx) => {
        await tx.db.insert(providers).values({ ...provider, secretRef: encryptProviderSecretRef(provider.secretRef, this.tokenPepper) });
        await tx.enqueueConfigChange("provider", provider.id, "create", [], [this.cacheKey("provider", provider.id), this.cacheKey("catalog", "providers")]);
        return provider;
      });
    } catch (error) {
      throwKnownDatabaseError(error);
    }
  }

  async updateProvider(providerId: string, patch: Partial<Provider>): Promise<Provider | null> {
    const existing = await this.getProvider(providerId);
    if (existing && ((patch.config && (patch.config.upstreamAccountKey !== existing.config.upstreamAccountKey || patch.config.projectName !== existing.config.projectName)) || (patch.baseUrl && patch.baseUrl !== existing.baseUrl) || (patch.authMode && patch.authMode !== existing.authMode))) {
      const active = await this.db.select({ id: generationTasks.id }).from(generationTasks).where(and(eq(generationTasks.provider, existing.slug), or(inArray(generationTasks.status, ["queued", "processing"]), eq(generationTasks.billingStatus, "reserved")))).limit(1);
      if (active.length) throw new PublicApiError(409, "provider_in_use", "Cannot change the upstream account/project while tasks are active.");
    }

    const current = await this.getProvider(providerId);
    if (!current) return null;
    if (current.authMode === "tencent_tc3" && current.config.vod && (patch.authMode && patch.authMode !== "tencent_tc3" || patch.config && vodScope(current) !== vodScope({ ...current, config: patch.config }))) throw new PublicApiError(409, "vod_scope_immutable", "VOD account, site and application scope is immutable.");
    const next: Provider = {
      ...current,
      ...patch,
      config: this.sealVodConfig(patch.config ? { ...patch.config, ...(patch.config.vod ? { vod: { ...obj(patch.config.vod), callbackToken: obj(patch.config.vod).callbackToken ?? obj(current.config.vod).callbackToken } } : {}) } : current.config),
      id: current.id,
      slug: patch.slug?.trim() ?? current.slug,
      updatedAt: nowIso()
    };
    try {
      return await this.transaction(async (tx) => {
        const [updated] = await tx.db.update(providers)
        .set({ ...next, secretRef: encryptProviderSecretRef(next.secretRef, this.tokenPepper) })
        .where(eq(providers.id, providerId))
        .returning();
        await tx.enqueueConfigChange("provider", providerId, "update", [this.cacheKey("provider", providerId), this.cacheKey("catalog", "providers")], [this.cacheKey("provider", providerId), this.cacheKey("catalog", "providers")]);
        return updated ? this.providerFromRow(updated) : null;
      });
    } catch (error) {
      throwKnownDatabaseError(error);
    }
  }

  async listAssetLibraries(): Promise<AssetLibrary[]> {
    const key = this.cacheKey("catalog", "asset-libraries");
    const cached = await this.cacheRead<AssetLibrary[]>(key);
    if (cached) return cached;
    const libraries = await this.db.select().from(assetLibraries).orderBy(assetLibraries.name);
    await this.cacheWrite(key, libraries);
    return libraries;
  }

  async getAssetLibrary(assetLibraryId: string): Promise<AssetLibrary | null> {
    const key = this.cacheKey("asset-library", "id", assetLibraryId);
    const cached = await this.cacheRead<AssetLibrary>(key);
    if (cached) return cached;
    const library = first(await this.db.select().from(assetLibraries).where(eq(assetLibraries.id, assetLibraryId)).limit(1));
    if (library) await this.cacheAssetLibrary(library);
    return library;
  }

  async getAssetLibraryByProjectKey(projectKey: string): Promise<AssetLibrary | null> {
    const key = this.cacheKey("asset-library", "key", projectKey);
    const cached = await this.cacheRead<AssetLibrary>(key);
    if (cached) return cached;
    const library = first(await this.db.select().from(assetLibraries).where(eq(assetLibraries.projectKey, projectKey)).limit(1));
    if (library) await this.cacheAssetLibrary(library);
    return library;
  }

  async createAssetLibrary(
    input: Omit<AssetLibrary, "id" | "createdAt" | "updatedAt"> & { id?: string; createdAt?: string; updatedAt?: string }
  ): Promise<AssetLibrary> {
    const timestamp = nowIso();
    const provider = await this.getProvider(input.providerId);
    if (!provider) throw new PublicApiError(400, "provider_not_found", "The material provider was not found.");
    const isVod = provider.authMode === "tencent_tc3";
    if (!isVod && !input.upstreamProjectName?.trim()) throw new PublicApiError(400, "upstream_project_required", "A non-VOD material library requires its upstream project.");
    try {
      const [library] = await this.db
        .insert(assetLibraries)
        .values({
          id: input.id ?? id("assetlib"),
          name: input.name.trim(),
          projectKey: input.projectKey.trim(),
          providerId: input.providerId,
          upstreamProjectName: isVod ? null : input.upstreamProjectName!.trim(),
          providerType: isVod ? "tencent_vod" : "legacy",
          providerScope: isVod ? vodScope(provider) : null,
          config: input.config ?? {},
          enabled: input.enabled,
          description: input.description.trim(),
          upstreamGroupId: input.upstreamGroupId ?? null,
          readiness: input.readiness ?? (input.enabled ? "pending" : "disabled"),
          readinessError: input.readinessError ?? null,
          lastCheckedAt: input.lastCheckedAt ?? null,
          createdAt: input.createdAt ?? timestamp,
          updatedAt: input.updatedAt ?? timestamp
        })
        .returning();
      await this.invalidateAssetLibraryCache(library);
      await this.cacheAssetLibrary(library);
      return library;
    } catch (error) {
      throwKnownDatabaseError(error);
    }
  }

  async updateAssetLibrary(
    assetLibraryId: string,
    patch: Partial<Omit<AssetLibrary, "id" | "projectKey" | "createdAt" | "updatedAt">>
  ): Promise<AssetLibrary | null> {
    const current = await this.getAssetLibrary(assetLibraryId);
    if (!current) return null;
    if (current.providerType === "tencent_vod" && (patch.providerId && patch.providerId !== current.providerId || patch.upstreamProjectName)) throw new PublicApiError(409, "vod_scope_immutable", "Create a new library to change its VOD scope.");
    const providerChanged = patch.providerId !== undefined && patch.providerId !== current.providerId;
    const projectChanged = patch.upstreamProjectName !== undefined && patch.upstreamProjectName !== current.upstreamProjectName;
    const enabled = patch.enabled ?? current.enabled;
    const identityChanged = providerChanged || projectChanged;
    const enabledChanged = patch.enabled !== undefined && patch.enabled !== current.enabled;
    try {
      const updated = await this.db.transaction(async (tx) => {
        const [next] = await tx
          .update(assetLibraries)
          .set({
            ...patch,
            ...(identityChanged
              ? {
                  upstreamGroupId: null,
                  readiness: enabled ? "pending" : "disabled",
                  readinessError: null,
                  lastCheckedAt: null
                }
              : enabledChanged
                ? {
                    readiness: enabled ? (current.upstreamGroupId ? "ready" : "pending") : "disabled",
                    readinessError: enabled ? current.readinessError : null
                  }
                : {}),
            ...(patch.name === undefined ? {} : { name: patch.name.trim() }),
            ...(patch.upstreamProjectName === undefined ? {} : { upstreamProjectName: patch.upstreamProjectName?.trim() ?? null }),
            ...(patch.description === undefined ? {} : { description: patch.description.trim() }),
            updatedAt: nowIso()
          })
          .where(eq(assetLibraries.id, assetLibraryId))
          .returning();
        if (identityChanged) await tx.delete(assetConversions).where(eq(assetConversions.assetLibraryId, assetLibraryId));
        return next ?? null;
      });
      if (updated) {
        await this.invalidateAssetLibraryCache(current);
        await this.invalidateAssetLibraryCache(updated);
        await this.cacheAssetLibrary(updated);
      }
      return updated;
    } catch (error) {
      throwKnownDatabaseError(error);
    }
  }

  async getOrCreateAssetConversion(input: {
    assetLibraryId: string;
    assetType: AssetConversionType;
    sourceUrl: string;
    sourceFingerprint: string;
  }): Promise<AssetConversion> {
    const cacheKey = this.assetConversionCacheKey(input.assetLibraryId, input.assetType, input.sourceFingerprint);
    const cached = await this.readActiveAssetConversionCache(cacheKey);
    if (cached) return cached;

    const timestamp = nowIso();
    // The partial unique index deduplicates pending/processing/active conversions
    // across workers while allowing a new attempt after a terminal failure.
    const [created] = await this.db
      .insert(assetConversions)
      .values({
        id: id("assetconv"),
        assetLibraryId: input.assetLibraryId,
        assetType: input.assetType,
        sourceUrl: input.sourceUrl,
        sourceFingerprint: input.sourceFingerprint,
        upstreamAssetId: null,
        status: "pending",
        errorCode: null,
        errorMessage: null,
        attemptCount: 0,
        leaseOwner: null,
        leaseUntil: null,
        lastCheckedAt: null,
        createdAt: timestamp,
        updatedAt: timestamp
      })
      .onConflictDoNothing({
        target: [assetConversions.assetLibraryId, assetConversions.assetType, assetConversions.sourceFingerprint],
        where: sql`${assetConversions.status} <> 'failed'`
      })
      .returning();
    const result = created ?? first(
      await this.db
        .select()
        .from(assetConversions)
        .where(and(
          eq(assetConversions.assetLibraryId, input.assetLibraryId),
          eq(assetConversions.assetType, input.assetType),
          eq(assetConversions.sourceFingerprint, input.sourceFingerprint),
          ne(assetConversions.status, "failed")
        ))
        .limit(1)
    );
    if (!result) throw new Error("asset_conversion_create_failed");
    await this.cacheAssetConversion(result);
    return result;
  }

  async getAssetConversion(conversionId: string): Promise<AssetConversion | null> {
    const cacheKey = this.cacheKey("asset-conversion", "id", conversionId);
    const cached = await this.readActiveAssetConversionCache(cacheKey);
    if (cached) return cached;
    const conversion = first(await this.db.select().from(assetConversions).where(eq(assetConversions.id, conversionId)).limit(1));
    if (conversion) await this.cacheAssetConversion(conversion);
    return conversion;
  }

  async claimAssetConversion(conversionId: string, owner: string, leaseMs = 30_000): Promise<AssetConversion | null> {
    const timestamp = nowIso();
    const leaseUntil = new Date(Date.now() + Math.max(1_000, leaseMs)).toISOString();
    const [claimed] = await this.db
      .update(assetConversions)
      .set({
        status: "processing",
        leaseOwner: owner,
        leaseUntil,
        updatedAt: timestamp
      })
      .where(
        and(
          eq(assetConversions.id, conversionId),
          inArray(assetConversions.status, ["pending", "processing"]),
          sql`(${assetConversions.leaseUntil} is null or ${assetConversions.leaseUntil} <= ${timestamp}::timestamptz)`
        )
      )
      .returning();
    return claimed ?? null;
  }

  async updateAssetConversion(conversionId: string, patch: Partial<AssetConversion>): Promise<AssetConversion | null> {
    const { id: _id, createdAt: _createdAt, failureRecords: _failureRecords, ...allowed } = patch;
    const [updated] = await this.db
      .update(assetConversions)
      .set({ ...allowed, ...appendFailures(assetConversions.failureRecords, patch, "asset_conversion"), updatedAt: nowIso() })
      .where(eq(assetConversions.id, conversionId))
      .returning();
    if (updated) await this.cacheAssetConversion(updated);
    return updated ?? null;
  }

  async listReferencePreparationTasks(limit = 100): Promise<GenerationTask[]> {
    return this.db
      .select()
      .from(generationTasks)
      .where(
        and(
          eq(generationTasks.taskType, "video"),
          eq(generationTasks.status, "processing"),
          inArray(generationTasks.stage, ["asset_preparing", "submitting"]),
          sql`${generationTasks.assetPreparation} IS NOT NULL`,
          sql`(${generationTasks.nextPollAt} is null or ${generationTasks.nextPollAt} <= now())`,
          sql`(${generationTasks.workerLeaseUntil} is null or ${generationTasks.workerLeaseUntil} <= now())`
        )
      )
      .orderBy(asc(generationTasks.createdAt), asc(generationTasks.id))
      .limit(Math.min(Math.max(limit, 1), 1000));
  }

  async claimReferencePreparationTask(taskId: string, owner: string, leaseMs = 30_000): Promise<GenerationTask | null> {
    const timestamp = nowIso();
    const leaseUntil = new Date(Date.now() + Math.max(1_000, leaseMs)).toISOString();
    const [claimed] = await this.db
      .update(generationTasks)
      .set({ workerLeaseOwner: owner, workerLeaseUntil: leaseUntil, updatedAt: timestamp })
      .where(
        and(
          eq(generationTasks.id, taskId),
          eq(generationTasks.taskType, "video"),
          eq(generationTasks.status, "processing"),
          inArray(generationTasks.stage, ["asset_preparing", "submitting"]),
          sql`${generationTasks.assetPreparation} IS NOT NULL`,
          sql`(${generationTasks.workerLeaseUntil} is null or ${generationTasks.workerLeaseUntil} <= ${timestamp}::timestamptz or ${generationTasks.workerLeaseOwner} = ${owner})`
        )
      )
      .returning();
    if (claimed) await this.cacheTask(claimed);
    return claimed ?? null;
  }

  async deleteAssetLibrary(assetLibraryId: string): Promise<AssetLibrary | null> {
    const current = await this.getAssetLibrary(assetLibraryId);
    if (!current) return null;
    if (current.enabled) throw new Error("asset_library_enabled");
    const request = first(await this.db.select({ id: requestLogs.id }).from(requestLogs).where(eq(requestLogs.assetLibraryId, assetLibraryId)).limit(1));
    if (request) throw new Error("asset_library_in_use");
    try {
      const [deleted] = await this.db.delete(assetLibraries).where(eq(assetLibraries.id, assetLibraryId)).returning();
      if (deleted) {
        const updatedTokens = await this.db
          .update(apiTokens)
          .set({
            allowedAssetLibraryKeys: sql`array_remove(${apiTokens.allowedAssetLibraryKeys}, ${deleted.projectKey})`,
            updatedAt: nowIso()
          })
          .where(sql`${deleted.projectKey} = any(${apiTokens.allowedAssetLibraryKeys})`)
          .returning();
        await Promise.all(updatedTokens.map((token) => this.cacheToken(token)));
        await this.invalidateAssetLibraryCache(deleted);
      }
      return deleted ?? null;
    } catch (error) {
      throwKnownDatabaseError(error);
    }
  }

  async listAssetLibraryRequestStats(): Promise<
    Array<{
      assetLibraryId: string;
      requestCount: number;
      recentRequestCount: number;
      recentFailureCount: number;
      lastUsedAt: string | null;
    }>
  > {
    const rows = await this.db
      .select({
        assetLibraryId: requestLogs.assetLibraryId,
        requestCount: sql<number>`count(*)::int`,
        recentRequestCount: sql<number>`count(*) filter (where ${requestLogs.createdAt} >= now() - interval '24 hours')::int`,
        recentFailureCount: sql<number>`count(*) filter (where ${requestLogs.createdAt} >= now() - interval '24 hours' and ${requestLogs.status} = 'failed')::int`,
        lastUsedAt: sql<string | null>`max(${requestLogs.createdAt})`
      })
      .from(requestLogs)
      .where(sql`${requestLogs.assetLibraryId} is not null`)
      .groupBy(requestLogs.assetLibraryId);
    return rows
      .filter((row): row is typeof row & { assetLibraryId: string } => Boolean(row.assetLibraryId))
      .map((row) => ({
        assetLibraryId: row.assetLibraryId,
        requestCount: Number(row.requestCount),
        recentRequestCount: Number(row.recentRequestCount),
        recentFailureCount: Number(row.recentFailureCount),
        lastUsedAt: row.lastUsedAt
      }));
  }

  async listModels(): Promise<GatewayModel[]> {
    const key = this.cacheKey("catalog", "models");
    const models = await this.configCacheLoad(key, () => this.db.select().from(gatewayModels).orderBy(gatewayModels.modelKey));
    return models;
  }

  async getModel(modelKey: string): Promise<GatewayModel | null> {
    const key = this.cacheKey("model", "key", modelKey);
    const model = await this.configCacheLoad(key, async () => {
      const row = first(await this.db.select().from(gatewayModels).where(eq(gatewayModels.modelKey, modelKey)).limit(1));
      if (row) await this.cacheModel(row);
      return row;
    });
    return model;
  }

  async modelById(modelId: string): Promise<GatewayModel | null> {
    const key = this.cacheKey("model", "id", modelId);
    const model = await this.configCacheLoad(key, async () => {
      const row = first(await this.db.select().from(gatewayModels).where(eq(gatewayModels.id, modelId)).limit(1));
      if (row) await this.cacheModel(row);
      return row;
    });
    return model;
  }

  async createModel(input: Omit<GatewayModel, "id" | "createdAt" | "updatedAt"> & { id?: string; createdAt?: string; updatedAt?: string }): Promise<GatewayModel> {
    const timestamp = nowIso();
    try {
      return await this.transaction(async (tx) => {
        const [model] = await tx.db.insert(gatewayModels).values({
          id: input.id ?? id("model"), modelKey: input.modelKey.trim(), displayName: input.displayName,
          capability: input.capability, enabled: input.enabled, createdAt: input.createdAt ?? timestamp, updatedAt: input.updatedAt ?? timestamp
        }).returning();
        await tx.enqueueConfigChange("model", model.id, "create", [], [this.cacheKey("model", "id", model.id), this.cacheKey("model", "key", model.modelKey), this.cacheKey("catalog", "models")]);
        return model;
      });
    } catch (error) {
      throwKnownDatabaseError(error);
    }
  }

  async updateModel(modelKey: string, patch: Partial<Omit<GatewayModel, "id" | "modelKey">>): Promise<GatewayModel | null> {
    const updated = await this.transaction(async (tx) => {
      const timestamp = nowIso();
      const [next] = await tx.db.update(gatewayModels).set({ ...patch, updatedAt: timestamp }).where(eq(gatewayModels.modelKey, modelKey)).returning();
      if (!next) return null;
      await tx.db
        .update(modelAdapters)
        .set({ displayName: next.displayName, capability: next.capability,  updatedAt: timestamp })
        .where(eq(modelAdapters.gatewayModelId, next.id));
      await tx.enqueueConfigChange("model", next.id, "update", [this.cacheKey("model", "id", next.id), this.cacheKey("model", "key", next.modelKey), this.cacheKey("catalog", "models")], [this.cacheKey("model", "id", next.id), this.cacheKey("model", "key", next.modelKey), this.cacheKey("catalog", "models")]);
      const adapters = await tx.db.select().from(modelAdapters).where(eq(modelAdapters.gatewayModelId, next.id));
      for (const adapter of adapters) await tx.enqueueConfigChange("model-adapter", adapter.id, "update", [this.cacheKey("model-adapter", "key", adapter.adapterKey), this.cacheKey("model-adapter", "model", adapter.gatewayModelId), this.cacheKey("catalog", "model-adapters")], [this.cacheKey("model-adapter", "key", adapter.adapterKey), this.cacheKey("model-adapter", "model", adapter.gatewayModelId), this.cacheKey("catalog", "model-adapters")]);
      return next;
    });
    return updated;
  }

  async listModelAdaptersFresh(): Promise<ModelAdapter[]> {
    return this.db.select().from(modelAdapters).orderBy(modelAdapters.adapterKey);
  }

  async listModelAdapters(): Promise<ModelAdapter[]> {
    const key = this.cacheKey("catalog", "model-adapters");
    const adapters = await this.configCacheLoad(key, () => this.db.select().from(modelAdapters).orderBy(modelAdapters.adapterKey));
    return adapters;
  }

  async getModelAdapter(adapterKey: string): Promise<ModelAdapter | null> {
    const key = this.cacheKey("model-adapter", "key", adapterKey);
    const adapter = await this.configCacheLoad(key, async () => {
      const row = first(await this.db.select().from(modelAdapters).where(eq(modelAdapters.adapterKey, adapterKey)).limit(1));
      if (row) await this.cacheAdapter(row);
      return row;
    });
    return adapter;
  }

  async modelAdaptersForModel(modelId: string): Promise<ModelAdapter[]> {
    return (await this.listModelAdapters()).filter((adapter) => adapter.gatewayModelId === modelId)
      .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  async modelAdapterForModel(modelId: string): Promise<ModelAdapter | null> {
    return (await this.modelAdaptersForModel(modelId))[0] ?? null;
  }

  // Serialize route mutations on their parent rows, including the empty-model check.
  private async lockRouteModels(modelIds: string[]): Promise<void> {
    await this.db.select({ id: gatewayModels.id }).from(gatewayModels)
      .where(inArray(gatewayModels.id, [...new Set(modelIds)].sort())).orderBy(asc(gatewayModels.id)).for("update");
  }

  private async deleteEmptyModel(modelId: string): Promise<void> {
    const remaining = first(await this.db.select({ id: modelAdapters.id }).from(modelAdapters).where(eq(modelAdapters.gatewayModelId, modelId)).limit(1));
    if (remaining) return;
    const model = await this.modelById(modelId);
    if (model) await this.deleteModel(model.modelKey);
  }

  async deleteModel(modelKey: string): Promise<GatewayModel | null> {
    return this.transaction(async (tx) => {
      const model = first(await tx.db.select().from(gatewayModels).where(eq(gatewayModels.modelKey, modelKey)).for("update"));
      if (!model) return null;
      const pending = first(await tx.db.select({ id: generationTasks.id }).from(generationTasks).where(and(
        eq(generationTasks.model, modelKey),
        or(inArray(generationTasks.status, ["queued", "processing"]), eq(generationTasks.billingStatus, "reserved"))
      )).limit(1));
      if (pending) throw new PublicApiError(409, "model_in_use", "Wait for active tasks and billing settlement before deleting this model.");
      const channels = await tx.modelAdaptersForModel(model.id);
      const rules = (await tx.listPricingRules()).filter((rule) => rule.model === modelKey);
      await tx.db.delete(gatewayModels).where(eq(gatewayModels.id, model.id));
      const tokens = await tx.db.update(apiTokens).set({
        allowedAdapterKeys: sql`array_remove(${apiTokens.allowedAdapterKeys}, ${modelKey})`, updatedAt: nowIso()
      }).where(sql`${modelKey} = any(${apiTokens.allowedAdapterKeys})`).returning();
      await tx.enqueueConfigChange("model", model.id, "delete", [tx.cacheKey("model", "id", model.id), tx.cacheKey("model", "key", modelKey), tx.cacheKey("catalog", "models"),
        ...tokens.flatMap((token) => [tx.cacheKey("api-token", "id", token.id), tx.cacheKey("api-token", "hash", token.tokenHash)])]);
      for (const channel of channels) await tx.enqueueConfigChange("model-adapter", channel.id, "delete", [tx.cacheKey("model-adapter", "key", channel.adapterKey), tx.cacheKey("model-adapter", "model", model.id), tx.cacheKey("catalog", "model-adapters")]);
      for (const rule of rules) await tx.enqueueConfigChange("pricing-rule", rule.id, "delete", [tx.cacheKey("pricing-rule", "id-v2", rule.id), tx.cacheKey("pricing-rule", "platform-active-v2", modelKey, rule.capability), tx.cacheKey("catalog", "channel-pricing-rules-v2")]);
      return model;
    });
  }

  async deleteModelAdapter(adapterKey: string, expectedGatewayModelId?: string): Promise<ModelAdapter | null> {
    return this.transaction(async (tx) => {
      const existing = await tx.getModelAdapter(adapterKey);
      if (!existing) return null;
      await tx.lockRouteModels([existing.gatewayModelId]);
      const current = first(await tx.db.select().from(modelAdapters).where(eq(modelAdapters.adapterKey, adapterKey)).for("update"));
      if (!current) return null;
      if (current.gatewayModelId !== existing.gatewayModelId || (expectedGatewayModelId && current.gatewayModelId !== expectedGatewayModelId)) throw new PublicApiError(409, "model_channel_changed", "Channel ownership changed; refresh and try again.");
      await tx.assertChannelIdle(adapterKey);
      const [deleted] = await tx.db.delete(modelAdapters).where(eq(modelAdapters.adapterKey, adapterKey)).returning();
      const linkedRules = await tx.db.delete(pricingRules).where(eq(pricingRules.modelAdapterKey, adapterKey)).returning();
      for (const rule of linkedRules) await tx.enqueueConfigChange("pricing-rule", rule.id, "delete", [tx.cacheKey("pricing-rule", "id-v2", rule.id), tx.cacheKey("pricing-rule", "platform-active-v2", rule.model, rule.capability), tx.cacheKey("catalog", "channel-pricing-rules-v2")]);
      await tx.enqueueConfigChange("model-adapter", deleted.id, "delete", [tx.cacheKey("model-adapter", "key", deleted.adapterKey), tx.cacheKey("model-adapter", "model", deleted.gatewayModelId), tx.cacheKey("catalog", "model-adapters")]);
      await tx.deleteEmptyModel(deleted.gatewayModelId);
      return deleted;
    });
  }

  private async assertChannelIdle(adapterKey: string): Promise<void> {
    const pending = first(await this.db.select({ id: generationTasks.id }).from(generationTasks).where(and(
      eq(generationTasks.modelAdapterKey, adapterKey),
      or(inArray(generationTasks.status, ["queued", "processing"]), eq(generationTasks.billingStatus, "reserved"))
    )).limit(1));
    if (pending) throw new PublicApiError(409, "model_channel_in_use", "Wait for active tasks and billing settlement before moving or deleting this channel.");
  }

  async createModelAdapter(
    input: Omit<ModelAdapter, "id" | "createdAt" | "updatedAt" | "gatewayModelId"> & Partial<Pick<ModelAdapter, "gatewayModelId">> & { id?: string; createdAt?: string; updatedAt?: string }
  ): Promise<ModelAdapter> {
    const result = await this.transaction(async (tx) => {
      const provider = await tx.getProvider(input.providerId);
      if (!provider) throw new Error("provider_not_found");
      let gatewayModelId = input.gatewayModelId;
      if (!gatewayModelId) {
        const existingModel = await tx.getModel(input.adapterKey);
        const model =
          existingModel ??
          (await tx.createModel({ modelKey: input.adapterKey, displayName: input.displayName, capability: input.capability, enabled: input.enabled }));
        gatewayModelId = model.id;
      }
      await tx.lockRouteModels([gatewayModelId]);
      const gatewayModel = await tx.modelById(gatewayModelId);
      if (!gatewayModel) throw new Error("gateway_model_not_found");

      if (gatewayModel.capability !== input.capability) throw new Error("model_capability_mismatch");
      const routes = await tx.modelAdaptersForModel(gatewayModelId);
      const priority = input.priority ?? Math.max(0, ...routes.map((route) => route.priority ?? 100)) + 10;
      const timestamp = nowIso();
      try {
        const [adapter] = await tx.db
          .insert(modelAdapters)
          .values({
            id: input.id ?? id("adp"),
            gatewayModelId,
            providerId: input.providerId,
            adapterKey: input.adapterKey,
            priority,
            modelKey: input.modelKey,
            displayName: gatewayModel.displayName,
            capability: gatewayModel.capability,
            enabled: input.enabled,
            endpoint: input.endpoint,
            method: input.method,
            parameterSchema: input.parameterSchema,
            requestMapping: input.requestMapping,
            responseMapping: input.responseMapping,
            poll: input.poll,
            streaming: input.streaming,
            rateLimit: input.rateLimit,
            fallback: input.fallback,
            assetLibraryId: input.assetLibraryId ?? null,
            createdAt: input.createdAt ?? timestamp,
            updatedAt: input.updatedAt ?? timestamp
          })
          .returning();
        await tx.enqueueConfigChange("model-adapter", adapter.id, "create", [], [this.cacheKey("model-adapter", "key", adapter.adapterKey), this.cacheKey("model-adapter", "model", adapter.gatewayModelId), this.cacheKey("catalog", "model-adapters")]);
        return { adapter, gatewayModel };
      } catch (error) {
        throwKnownDatabaseError(error);
      }
    });
    return result.adapter;
  }

  async updateModelAdapter(adapterKey: string, patch: Partial<ModelAdapter>, expectedGatewayModelId?: string): Promise<ModelAdapter | null> {
    return this.transaction(async (tx) => {
      const existing = await tx.getModelAdapter(adapterKey);
      if (!existing) return null;
      const targetId = patch.gatewayModelId ?? existing.gatewayModelId;
      await tx.lockRouteModels([existing.gatewayModelId, targetId]);
      const current = first(await tx.db.select().from(modelAdapters).where(eq(modelAdapters.adapterKey, adapterKey)).for("update"));
      if (!current) return null;
      if (current.gatewayModelId !== existing.gatewayModelId || (expectedGatewayModelId && current.gatewayModelId !== expectedGatewayModelId)) throw new PublicApiError(409, "model_channel_changed", "Channel ownership changed; refresh and try again.");
      const moving = targetId !== current.gatewayModelId;
      const gatewayModel = await tx.modelById(targetId);
      if (!gatewayModel) throw new PublicApiError(404, "model_not_found", "Target platform model was not found.");
      if (gatewayModel.capability !== current.capability) throw new PublicApiError(400, "model_capability_mismatch", "Target platform model must have the same capability.");
      if (moving) await tx.assertChannelIdle(adapterKey);
      const providerId = patch.providerId ?? current.providerId;
      const provider = await tx.getProvider(providerId);
      if (!provider) throw new Error("provider_not_found");
      if (providerId !== current.providerId) {
        const before = await tx.getProvider(current.providerId);
        if (!before?.config.upstreamAccountKey || before.config.upstreamAccountKey !== provider.config.upstreamAccountKey || before.config.projectName !== provider.config.projectName) await tx.assertChannelIdle(adapterKey);
      }
      const routes = moving ? await tx.modelAdaptersForModel(targetId) : [];
      const priority = patch.priority ?? (moving ? Math.max(0, ...routes.map((route) => route.priority ?? 100)) + 10 : current.priority);
      const [updated] = await tx.db.update(modelAdapters).set({
        ...patch, id: current.id, createdAt: current.createdAt, gatewayModelId: targetId, adapterKey: current.adapterKey,
        providerId, priority, displayName: gatewayModel.displayName, capability: gatewayModel.capability,
        enabled: patch.enabled ?? current.enabled, updatedAt: nowIso()
      }).where(eq(modelAdapters.adapterKey, adapterKey)).returning();
      await tx.enqueueConfigChange("model-adapter", updated.id, "update", [tx.cacheKey("model-adapter", "key", adapterKey), tx.cacheKey("model-adapter", "model", current.gatewayModelId), tx.cacheKey("catalog", "model-adapters")], [tx.cacheKey("model-adapter", "key", adapterKey), tx.cacheKey("model-adapter", "model", targetId), tx.cacheKey("catalog", "model-adapters")]);
      if (moving) {
        const rules = await tx.db.update(pricingRules).set({ model: gatewayModel.modelKey, updatedAt: nowIso() }).where(eq(pricingRules.modelAdapterKey, adapterKey)).returning();
        const source = await tx.modelById(current.gatewayModelId);
        for (const rule of rules) await tx.enqueueConfigChange("pricing-rule", rule.id, "update", [tx.cacheKey("pricing-rule", "id-v2", rule.id), tx.cacheKey("pricing-rule", "platform-active-v2", source!.modelKey, rule.capability), tx.cacheKey("catalog", "channel-pricing-rules-v2")], [tx.cacheKey("pricing-rule", "id-v2", rule.id), tx.cacheKey("pricing-rule", "platform-active-v2", rule.model, rule.capability), tx.cacheKey("catalog", "channel-pricing-rules-v2")]);
        await tx.deleteEmptyModel(current.gatewayModelId);
      }
      return updated;
    });
  }

  async listPricingRules(): Promise<PricingRule[]> {
    const key = this.cacheKey("catalog", "channel-pricing-rules-v2");
    const rules = await this.configCacheLoad(key, () => this.db.select().from(pricingRules).orderBy(desc(pricingRules.createdAt)));
    return rules;
  }

  async getPricingRule(ruleId: string): Promise<PricingRule | null> {
    const key = this.cacheKey("pricing-rule", "id-v2", ruleId);
    const rule = await this.configCacheLoad(key, async () => {
      const row = first(await this.db.select().from(pricingRules).where(eq(pricingRules.id, ruleId)).limit(1));
      if (row) await this.cachePricingRule(row);
      return row;
    });
    return rule;
  }

  async findActivePricing(model: string, capability: Capability, modelAdapterKey?: string): Promise<PricingRule | null> {
    const modelRow = await this.getModel(model);
    const routes = modelRow ? await this.modelAdaptersForModel(modelRow.id) : [];
    const rules = await this.listPricingRules();
    const eligible = routes.filter((route) => route.capability === capability && (modelAdapterKey ? route.adapterKey === modelAdapterKey : route.enabled));
    for (const route of eligible) {
      const price = rules.find((r) => r.model === model && r.capability === capability && r.modelAdapterKey === route.adapterKey && r.status === "active");
      if (price) return price;
    }
    return null;
  }

  async createPricingRule(
    input: Partial<Omit<PricingRule, "id" | "createdAt" | "updatedAt">> & Pick<PricingRule, "model" | "capability"> & { id?: string; createdAt?: string; updatedAt?: string }
  ): Promise<PricingRule> {
    // Compatibility for internal callers/importers using the former platform-price API.
    // Expand immediately; request execution only reads channel-owned prices.
    if (!input.modelAdapterKey) {
      const model = await this.getModel(input.model);
      const routes = model ? await this.modelAdaptersForModel(model.id) : [];
      if (routes.length) return this.transaction(async (tx) => {
        const created: PricingRule[] = [];
        for (const [index, route] of routes.entries()) created.push(await tx.createPricingRule({ ...input, id: index === 0 ? input.id : undefined,
          modelAdapterKey: route.adapterKey, metadata: channelPriceMetadata({ capability: input.capability, metadata: input.metadata ?? {} }, route) }));
        return created[0]!;
      });
      throw new PublicApiError(400, "pricing_channel_required", "A channel model is required for pricing.");
    }
    if (input.modelAdapterKey) {
      const adapter = await this.getModelAdapter(input.modelAdapterKey);
      if (adapter) input = { ...input, metadata: channelPriceMetadata({ capability: input.capability, metadata: input.metadata ?? {} }, adapter) };
    }
    const rule = await this.transaction(async (tx) => {
      const timestamp = nowIso();
      const status = input.status ?? "active";
      const previousActive = status === "active" ? first(await tx.db.select().from(pricingRules).where(and(eq(pricingRules.model, input.model), eq(pricingRules.capability, input.capability), eq(pricingRules.status, "active"), input.modelAdapterKey ? eq(pricingRules.modelAdapterKey, input.modelAdapterKey) : isNull(pricingRules.modelAdapterKey))).limit(1)) : null;
      if (status === "active") {
        await tx.db
          .update(pricingRules)
          .set({ status: "disabled", updatedAt: timestamp })
          .where(and(eq(pricingRules.model, input.model), eq(pricingRules.capability, input.capability), eq(pricingRules.status, "active"), input.modelAdapterKey ? eq(pricingRules.modelAdapterKey, input.modelAdapterKey) : isNull(pricingRules.modelAdapterKey)));
      }
      const [rule] = await tx.db
        .insert(pricingRules)
        .values({
          id: input.id ?? id("price"),
          model: input.model,
          modelAdapterKey: input.modelAdapterKey ?? null,
          capability: input.capability,
          pricingMode: input.pricingMode ?? (input.capability === "text" ? "token" : "unit"),
          inputCreditsPerMillionTokens: input.inputCreditsPerMillionTokens ?? 0,
          outputCreditsPerMillionTokens: input.outputCreditsPerMillionTokens ?? 0,
          cachedInputCreditsPerMillionTokens: input.cachedInputCreditsPerMillionTokens ?? 0,
          minimumCredits: input.minimumCredits ?? 0,
          billingUnit: input.billingUnit ?? (input.capability === "image" ? "image" : input.capability === "video" ? "second" : "text_1k"),
          baseCredits: input.baseCredits ?? 0,
          unitCredits: input.unitCredits ?? 0,
          settingMultipliers: input.settingMultipliers ?? {},
          currencyCost: input.currencyCost ?? 0,
          marginPercent: input.marginPercent ?? 0,
          status,
          metadata: input.metadata ?? {},
          createdAt: input.createdAt ?? timestamp,
          updatedAt: input.updatedAt ?? timestamp
        })
        .returning();
      if (previousActive) await tx.enqueueConfigChange("pricing-rule", previousActive.id, "update", [this.cacheKey("pricing-rule", "id-v2", previousActive.id), this.cacheKey("pricing-rule", "platform-active-v2", previousActive.model, previousActive.capability), this.cacheKey("catalog", "channel-pricing-rules-v2")], []);
      await tx.enqueueConfigChange("pricing-rule", rule.id, "create", [], [this.cacheKey("pricing-rule", "id-v2", rule.id), this.cacheKey("pricing-rule", "platform-active-v2", rule.model, rule.capability), this.cacheKey("catalog", "channel-pricing-rules-v2")]);
      return rule;
    });
    return rule;
  }

  async updatePricingRule(ruleId: string, patch: Partial<PricingRule>): Promise<PricingRule | null> {
    const current = await this.getPricingRule(ruleId);
    if (!current) return null;
    const targetModel = patch.model ?? current.model;
    const targetCapability = patch.capability ?? current.capability;
    const updated = await this.transaction(async (tx) => {
      const current = await tx.getPricingRule(ruleId);
      if (!current) return null;
      const timestamp = nowIso();
      const previousActive = (patch.status ?? current.status) === "active"
        ? first(await tx.db.select().from(pricingRules).where(and(eq(pricingRules.model, targetModel), eq(pricingRules.capability, targetCapability), eq(pricingRules.status, "active"), current.modelAdapterKey ? eq(pricingRules.modelAdapterKey, current.modelAdapterKey) : isNull(pricingRules.modelAdapterKey), ne(pricingRules.id, ruleId))).limit(1))
        : null;
      if ((patch.status ?? current.status) === "active") {
        await tx.db
          .update(pricingRules)
          .set({ status: "disabled", updatedAt: timestamp })
          .where(and(eq(pricingRules.model, current.model), eq(pricingRules.capability, current.capability), ne(pricingRules.id, ruleId), eq(pricingRules.status, "active"), current.modelAdapterKey ? eq(pricingRules.modelAdapterKey, current.modelAdapterKey) : isNull(pricingRules.modelAdapterKey)));
      }
      const { id: _id, createdAt: _createdAt, ...allowed } = patch;
      const [updated] = await tx.db.update(pricingRules).set({ ...allowed, updatedAt: timestamp }).where(eq(pricingRules.id, ruleId)).returning();
      await tx.enqueueConfigChange("pricing-rule", current.id, "update", [this.cacheKey("pricing-rule", "id-v2", current.id), this.cacheKey("pricing-rule", "platform-active-v2", current.model, current.capability), this.cacheKey("catalog", "channel-pricing-rules-v2")], []);
      if (previousActive) await tx.enqueueConfigChange("pricing-rule", previousActive.id, "update", [this.cacheKey("pricing-rule", "id-v2", previousActive.id), this.cacheKey("pricing-rule", "platform-active-v2", previousActive.model, previousActive.capability), this.cacheKey("catalog", "channel-pricing-rules-v2")], []);
      if (updated) await tx.enqueueConfigChange("pricing-rule", updated.id, "update", [], [this.cacheKey("pricing-rule", "id-v2", updated.id), this.cacheKey("pricing-rule", "platform-active-v2", updated.model, updated.capability), this.cacheKey("catalog", "channel-pricing-rules-v2")]);
      return updated ?? null;
    });
    return updated;
  }

  async deletePricingRule(ruleId: string): Promise<PricingRule | null> {
    return this.transaction(async (tx) => {
      const [deleted] = await tx.db.delete(pricingRules).where(eq(pricingRules.id, ruleId)).returning();
      if (deleted) await tx.enqueueConfigChange("pricing-rule", ruleId, "delete", [this.cacheKey("pricing-rule", "id-v2", ruleId), this.cacheKey("pricing-rule", "platform-active-v2", deleted.model, deleted.capability), this.cacheKey("catalog", "channel-pricing-rules-v2")], []);
      return deleted ?? null;
    });
  }

  async listRequestLogs(accountId?: string, limit?: number): Promise<ApiRequestLog[]> {
    let query = this.db.select().from(requestLogs).where(accountId ? eq(requestLogs.accountId, accountId) : undefined).orderBy(desc(requestLogs.createdAt)).$dynamic();
    if (limit) query = query.limit(limit);
    return query;
  }

  async listRequestLogPage(input: {
    accountId?: string;
    type?: "model" | "asset";
    status?: ApiRequestLog["status"] | "error";
    model?: string;
    search?: string;
    cursor?: string;
    limit: number;
  }) {
    const limit = Math.min(Math.max(Math.trunc(input.limit), 1), 100);
    const conditions = requestLogPageConditions(input);
    if (input.cursor) {
      const cursor = decodeTimeCursor(input.cursor, "Request cursor is invalid.");
      conditions.push(or(lt(requestLogs.createdAt, cursor.at), and(eq(requestLogs.createdAt, cursor.at), lt(requestLogs.id, cursor.id)))!);
    }
    const rows = await this.db
      .select()
      .from(requestLogs)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(requestLogs.createdAt), desc(requestLogs.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    const summaryConditions = requestLogPageConditions(input);
    const [summary] = await this.db
      .select({
        totalCount: sql<number>`count(*)::integer`,
        completedCount: sql<number>`count(*) filter (where ${requestLogs.status} = 'completed')::integer`,
        failedCount: sql<number>`count(*) filter (where ${requestLogs.status} in ('failed', 'rejected'))::integer`,
        p95LatencyMs: sql<number>`coalesce(percentile_cont(0.95) within group (order by ${requestLogs.durationMs}) filter (where ${requestLogs.durationMs} > 0), 0)::double precision`,
        tokenCount: sql<number>`coalesce(sum(${requestLogs.inputTokens} + ${requestLogs.outputTokens} + ${requestLogs.cachedInputTokens}), 0)::double precision`,
        capturedCredits: sql<number>`coalesce(sum(${requestLogs.capturedCredits}), 0)::double precision`
      })
      .from(requestLogs)
      .where(summaryConditions.length ? and(...summaryConditions) : undefined);
    const totalCount = Number(summary?.totalCount ?? 0);
    const completedCount = Number(summary?.completedCount ?? 0);
    return {
      items,
      pageInfo: {
        nextCursor: hasMore && last ? encodeTimeCursor(last.createdAt, last.id) : null,
        hasMore,
        limit
      },
      summary: {
        totalCount,
        completedCount,
        failedCount: Number(summary?.failedCount ?? 0),
        successRate: totalCount ? (completedCount / totalCount) * 100 : 0,
        p95LatencyMs: Number(summary?.p95LatencyMs ?? 0),
        tokenCount: Number(summary?.tokenCount ?? 0),
        capturedCredits: Number(summary?.capturedCredits ?? 0)
      }
    };
  }

  async getRequestLog(requestLogId: string): Promise<ApiRequestLog | null> {
    return first(await this.db.select().from(requestLogs).where(eq(requestLogs.id, requestLogId)).limit(1));
  }

  async upsertRequestLog(log: ApiRequestLog): Promise<ApiRequestLog> {
    const [saved] = await this.db
      .insert(requestLogs)
      .values({ ...log, failureRecords: failureRecordsFor(log, "request") })
      .onConflictDoUpdate({ target: requestLogs.id, set: { ...log, failureRecords: undefined,
        ...appendFailures(requestLogs.failureRecords, log, "request"), updatedAt: nowIso() } })
      .returning();
    return saved;
  }

  async updateRequestLog(requestLogId: string, patch: Partial<ApiRequestLog>): Promise<ApiRequestLog | null> {
    const { id: _id, createdAt: _createdAt, failureRecords: _failureRecords, ...allowed } = patch;
    const [updated] = await this.db.update(requestLogs).set({ ...allowed,
      ...appendFailures(requestLogs.failureRecords, patch, "request"), updatedAt: nowIso()
    }).where(eq(requestLogs.id, requestLogId)).returning();
    return updated ?? null;
  }

  async listTasks(accountId?: string, limit?: number): Promise<GenerationTask[]> {
    let query = this.db.select().from(generationTasks).where(accountId ? eq(generationTasks.accountId, accountId) : undefined).orderBy(desc(generationTasks.createdAt)).$dynamic();
    if (limit) query = query.limit(limit);
    return query;
  }

  async listProcessingMediaTasks(): Promise<GenerationTask[]> {
    return this.db
      .select()
      .from(generationTasks)
      .where(and(eq(generationTasks.status, "processing"), inArray(generationTasks.taskType, ["image", "video"])))
      .orderBy(asc(generationTasks.createdAt), asc(generationTasks.id));
  }

  async listTaskPage(input: {
    accountId?: string;
    status?: GenerationTask["status"];
    model?: string;
    search?: string;
    cursor?: string;
    limit: number;
  }) {
    const limit = Math.min(Math.max(Math.trunc(input.limit), 1), 100);
    const conditions = taskPageConditions(input);
    if (input.cursor) {
      const cursor = decodeTimeCursor(input.cursor, "Task cursor is invalid.");
      conditions.push(or(lt(generationTasks.createdAt, cursor.at), and(eq(generationTasks.createdAt, cursor.at), lt(generationTasks.id, cursor.id)))!);
    }
    const rows = await this.db
      .select()
      .from(generationTasks)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(generationTasks.createdAt), desc(generationTasks.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    const summaryConditions = taskPageConditions(input);
    const statusConditions = taskPageConditions({ ...input, status: undefined });
    const [summaryRows, statusRows] = await Promise.all([
      this.db
        .select({
          totalCount: sql<number>`count(*)::integer`,
          averageDurationMs: sql<number>`coalesce(avg(extract(epoch from (${generationTasks.finishedAt} - coalesce(${generationTasks.startedAt}, ${generationTasks.createdAt}))) * 1000) filter (where ${generationTasks.finishedAt} is not null), 0)::double precision`,
          capturedCredits: sql<number>`coalesce(sum(${generationTasks.capturedCredits}), 0)::double precision`
        })
        .from(generationTasks)
        .where(summaryConditions.length ? and(...summaryConditions) : undefined),
      this.db
        .select({
          totalCount: sql<number>`count(*)::integer`,
          processingCount: sql<number>`count(*) filter (where ${generationTasks.status} = 'processing')::integer`,
          completedCount: sql<number>`count(*) filter (where ${generationTasks.status} = 'completed')::integer`,
          failedCount: sql<number>`count(*) filter (where ${generationTasks.status} in ('failed', 'expired'))::integer`
        })
        .from(generationTasks)
        .where(statusConditions.length ? and(...statusConditions) : undefined)
    ]);
    const summary = summaryRows[0];
    const statusSummary = statusRows[0];
    return {
      items,
      pageInfo: {
        nextCursor: hasMore && last ? encodeTimeCursor(last.createdAt, last.id) : null,
        hasMore,
        limit
      },
      summary: {
        totalCount: Number(summary?.totalCount ?? 0),
        processingCount: Number(statusSummary?.processingCount ?? 0),
        completedCount: Number(statusSummary?.completedCount ?? 0),
        failedCount: Number(statusSummary?.failedCount ?? 0),
        allStatusCount: Number(statusSummary?.totalCount ?? 0),
        averageDurationMs: Number(summary?.averageDurationMs ?? 0),
        capturedCredits: Number(summary?.capturedCredits ?? 0)
      }
    };
  }

  async adminOverview() {
    const now = new Date();
    const since24Hours = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const startOfToday = new Date(now);
    startOfToday.setUTCHours(0, 0, 0, 0);
    const sinceSevenDays = new Date(startOfToday);
    sinceSevenDays.setUTCDate(sinceSevenDays.getUTCDate() - 6);
    const [activityRows, processingRows, recentRequests, dailyRows] = await Promise.all([
      this.db
        .select({
          totalCount: sql<number>`count(*)::integer`,
          completedCount: sql<number>`count(*) filter (where ${requestLogs.status} = 'completed')::integer`,
          failedCount: sql<number>`count(*) filter (where ${requestLogs.status} in ('failed', 'rejected'))::integer`,
          tokenCount: sql<number>`coalesce(sum(${requestLogs.inputTokens} + ${requestLogs.outputTokens} + ${requestLogs.cachedInputTokens}), 0)::double precision`,
          capturedCredits: sql<number>`coalesce(sum(${requestLogs.capturedCredits}), 0)::double precision`,
          p95LatencyMs: sql<number>`coalesce(percentile_cont(0.95) within group (order by ${requestLogs.durationMs}) filter (where ${requestLogs.durationMs} > 0), 0)::double precision`
        })
        .from(requestLogs)
        .where(sql`${requestLogs.createdAt} >= ${since24Hours}`),
      this.db
        .select({ count: sql<number>`count(*)::integer` })
        .from(generationTasks)
        .where(eq(generationTasks.status, "processing")),
      this.db.select().from(requestLogs).orderBy(desc(requestLogs.createdAt), desc(requestLogs.id)).limit(6),
      this.db
        .select({
          date: sql<string>`to_char(${requestLogs.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`,
          requests: sql<number>`count(*)::integer`,
          tokens: sql<number>`coalesce(sum(${requestLogs.inputTokens} + ${requestLogs.outputTokens} + ${requestLogs.cachedInputTokens}), 0)::double precision`,
          credits: sql<number>`coalesce(sum(${requestLogs.capturedCredits}), 0)::double precision`
        })
        .from(requestLogs)
        .where(sql`${requestLogs.createdAt} >= ${sinceSevenDays.toISOString()}`)
        .groupBy(sql`to_char(${requestLogs.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`)
        .orderBy(sql`to_char(${requestLogs.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`)
    ]);
    const activity = activityRows[0];
    const dailyByDate = new Map(dailyRows.map((row) => [row.date, row]));
    const daily = Array.from({ length: 7 }, (_, index) => {
      const date = new Date(sinceSevenDays);
      date.setUTCDate(date.getUTCDate() + index);
      const key = date.toISOString().slice(0, 10);
      const row = dailyByDate.get(key);
      return {
        date: key,
        requests: Number(row?.requests ?? 0),
        tokens: Number(row?.tokens ?? 0),
        credits: Number(row?.credits ?? 0)
      };
    });
    const totalCount = Number(activity?.totalCount ?? 0);
    const completedCount = Number(activity?.completedCount ?? 0);
    return {
      last24Hours: {
        totalCount,
        completedCount,
        failedCount: Number(activity?.failedCount ?? 0),
        successRate: totalCount ? (completedCount / totalCount) * 100 : 0,
        tokenCount: Number(activity?.tokenCount ?? 0),
        capturedCredits: Number(activity?.capturedCredits ?? 0),
        p95LatencyMs: Number(activity?.p95LatencyMs ?? 0)
      },
      processingTaskCount: Number(processingRows[0]?.count ?? 0),
      daily,
      recentRequests
    };
  }

  async requestUsageAnalytics(input: { accountId?: string; rangeDays?: number }) {
    const conditions: SQL[] = [];
    if (input.accountId) conditions.push(eq(requestLogs.accountId, input.accountId));
    let startDate: Date | null = null;
    if (input.rangeDays) {
      startDate = new Date();
      startDate.setUTCHours(0, 0, 0, 0);
      startDate.setUTCDate(startDate.getUTCDate() - (input.rangeDays - 1));
      conditions.push(sql`${requestLogs.createdAt} >= ${startDate.toISOString()}`);
    }
    const where = conditions.length ? and(...conditions) : undefined;
    const [summaryRows, dailyRows, modelRows] = await Promise.all([
      this.db
        .select({
          requestCount: sql<number>`count(*)::integer`,
          successCount: sql<number>`count(*) filter (where ${requestLogs.status} = 'completed')::integer`,
          inputTokens: sql<number>`coalesce(sum(${requestLogs.inputTokens}), 0)::double precision`,
          outputTokens: sql<number>`coalesce(sum(${requestLogs.outputTokens}), 0)::double precision`,
          cachedInputTokens: sql<number>`coalesce(sum(${requestLogs.cachedInputTokens}), 0)::double precision`,
          capturedCredits: sql<number>`coalesce(sum(${requestLogs.capturedCredits}), 0)::double precision`
        })
        .from(requestLogs)
        .where(where),
      this.db
        .select({
          date: sql<string>`to_char(${requestLogs.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`,
          requests: sql<number>`count(*)::integer`,
          tokens: sql<number>`coalesce(sum(${requestLogs.inputTokens} + ${requestLogs.outputTokens} + ${requestLogs.cachedInputTokens}), 0)::double precision`,
          credits: sql<number>`coalesce(sum(${requestLogs.capturedCredits}), 0)::double precision`
        })
        .from(requestLogs)
        .where(where)
        .groupBy(sql`to_char(${requestLogs.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`)
        .orderBy(sql`to_char(${requestLogs.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`),
      this.db
        .select({
          model: requestLogs.model,
          requestCount: sql<number>`count(*)::integer`,
          successCount: sql<number>`count(*) filter (where ${requestLogs.status} = 'completed')::integer`,
          inputTokens: sql<number>`coalesce(sum(${requestLogs.inputTokens}), 0)::double precision`,
          outputTokens: sql<number>`coalesce(sum(${requestLogs.outputTokens}), 0)::double precision`,
          cachedInputTokens: sql<number>`coalesce(sum(${requestLogs.cachedInputTokens}), 0)::double precision`,
          capturedCredits: sql<number>`coalesce(sum(${requestLogs.capturedCredits}), 0)::double precision`
        })
        .from(requestLogs)
        .where(and(where, ne(requestLogs.protocol, "asset"), sql`${requestLogs.model} is not null`))
        .groupBy(requestLogs.model)
        .orderBy(desc(sql`sum(${requestLogs.capturedCredits})`), desc(sql`count(*)`))
    ]);
    const rawDaily = dailyRows.map((row) => ({
      date: row.date,
      requests: Number(row.requests),
      tokens: Number(row.tokens),
      credits: Number(row.credits)
    }));
    const daily = input.rangeDays && startDate
      ? Array.from({ length: input.rangeDays }, (_, index) => {
          const date = new Date(startDate!);
          date.setUTCDate(date.getUTCDate() + index);
          const key = date.toISOString().slice(0, 10);
          return rawDaily.find((row) => row.date === key) ?? { date: key, requests: 0, tokens: 0, credits: 0 };
        })
      : rawDaily;
    const summary = summaryRows[0];
    const requestCount = Number(summary?.requestCount ?? 0);
    const successCount = Number(summary?.successCount ?? 0);
    return {
      summary: {
        requestCount,
        successCount,
        successRate: requestCount ? (successCount / requestCount) * 100 : 0,
        inputTokens: Number(summary?.inputTokens ?? 0),
        outputTokens: Number(summary?.outputTokens ?? 0),
        cachedInputTokens: Number(summary?.cachedInputTokens ?? 0),
        capturedCredits: Number(summary?.capturedCredits ?? 0)
      },
      daily,
      breakdown: modelRows.map((row) => {
        const modelRequestCount = Number(row.requestCount);
        const modelSuccessCount = Number(row.successCount);
        return {
          model: row.model,
          requestCount: modelRequestCount,
          successCount: modelSuccessCount,
          successRate: modelRequestCount ? (modelSuccessCount / modelRequestCount) * 100 : 0,
          inputTokens: Number(row.inputTokens),
          outputTokens: Number(row.outputTokens),
          cachedInputTokens: Number(row.cachedInputTokens),
          capturedCredits: Number(row.capturedCredits)
        };
      })
    };
  }

  async listTasksForToken(apiTokenId: string, limit = 500): Promise<GenerationTask[]> {
    return this.db
      .select()
      .from(generationTasks)
      .where(eq(generationTasks.apiTokenId, apiTokenId))
      .orderBy(desc(generationTasks.createdAt))
      .limit(limit);
  }

  async getTask(taskId: string): Promise<GenerationTask | null> {
    const key = this.cacheKey("task", "id", taskId);
    const cached = await this.cacheRead<GenerationTask>(key);
    if (cached && cached.taskType !== "text") return cached;
    if (cached) await this.cacheTask(cached);
    const task = first(await this.db.select().from(generationTasks).where(eq(generationTasks.id, taskId)).limit(1));
    if (task) await this.cacheTask(task);
    return task;
  }

  async taskForBudgetReservation(tokenId: string, reservationId: string): Promise<GenerationTask | null> {
    return first(await this.db.select().from(generationTasks).where(and(eq(generationTasks.apiTokenId, tokenId),
      or(eq(generationTasks.id, reservationId), eq(generationTasks.apiRequestId, reservationId)))).limit(1));
  }

  async findTaskForToken(taskId: string, apiTokenId: string): Promise<GenerationTask | null> {
    const key = this.cacheKey("task", "token", apiTokenId, taskId);
    const cached = await this.cacheRead<GenerationTask>(key);
    if (cached && cached.apiTokenId === apiTokenId && cached.taskType !== "text") return cached;
    if (cached?.taskType === "text") await this.cacheTask(cached);
    const task =
      first(
        await this.db
          .select()
          .from(generationTasks)
          .where(and(eq(generationTasks.apiTokenId, apiTokenId), eq(generationTasks.id, taskId)))
          .limit(1)
      ) ??
      first(
        await this.db
          .select()
          .from(generationTasks)
          .where(and(eq(generationTasks.apiTokenId, apiTokenId), eq(generationTasks.providerTaskId, taskId)))
          .limit(1)
      );
    if (task) await this.cacheTask(task);
    return task;
  }

  async createTask(
    input: Omit<
      GenerationTask,
      "id" | "createdAt" | "updatedAt" | "inputTokens" | "outputTokens" | "cachedInputTokens" | "usageSource" | "pricingRuleId" | "pricingRuleSnapshot" | "modelAdapterKey" | "billingGroupId" | "billingMultiplier"
    > &
      Partial<Pick<GenerationTask, "inputTokens" | "outputTokens" | "cachedInputTokens" | "usageSource" | "pricingRuleId" | "pricingRuleSnapshot" | "modelAdapterKey" | "billingGroupId" | "billingMultiplier">> & {
        id?: string;
        createdAt?: string;
        updatedAt?: string;
      }
  ): Promise<GenerationTask> {
    const timestamp = nowIso();
    const [task] = await this.db
      .insert(generationTasks)
      .values({
        ...input,
        id: input.id ?? id("task"),
        inputTokens: input.inputTokens ?? 0,
        outputTokens: input.outputTokens ?? 0,
        cachedInputTokens: input.cachedInputTokens ?? 0,
        usageSource: input.usageSource ?? null,
        pricingRuleId: input.pricingRuleId ?? null,
        pricingRuleSnapshot: input.pricingRuleSnapshot ?? null,
        modelAdapterKey: input.modelAdapterKey ?? null,
        billingGroupId: input.billingGroupId ?? null,
        billingMultiplier: input.billingMultiplier ?? 1,
        stage: input.stage ?? "direct",
        assetPreparation: input.assetPreparation ?? null,
        failureRecords: failureRecordsFor(input, input.stage ?? "generation"),
        workerLeaseOwner: input.workerLeaseOwner ?? null,
        workerLeaseUntil: input.workerLeaseUntil ?? null,
        createdAt: input.createdAt ?? timestamp,
        updatedAt: input.updatedAt ?? timestamp
      })
      .returning();
    await this.cacheTask(task);
    return task;
  }

  async createTaskForRequest(input: Parameters<DatabaseStore["createTask"]>[0]): Promise<GenerationTask> {
    // A worker must never see a task whose request initialization rolled back.
    return this.transaction(async (tx) => {
      const task = await tx.createTask(input);
      if (task.apiRequestId) await tx.updateRequestLog(task.apiRequestId, { generationTaskId: task.id, status: "processing" });
      return task;
    });
  }

  async lockTask(taskId: string): Promise<GenerationTask | null> {
    return first(await this.db.select().from(generationTasks).where(eq(generationTasks.id, taskId)).for("update"));
  }

  async claimPersonVideoTask(taskId: string, owner: string, leaseMs = 5 * 60_000): Promise<GenerationTask | null> {
    const timestamp = nowIso();
    const [claimed] = await this.db.update(generationTasks).set({ stage: "submitting", workerLeaseOwner: owner,
      workerLeaseUntil: new Date(Date.now() + leaseMs).toISOString(), updatedAt: timestamp })
      .where(and(eq(generationTasks.id, taskId), eq(generationTasks.taskType, "video"), eq(generationTasks.status, "processing"),
        sql`${generationTasks.assetPreparation} IS NULL`, inArray(generationTasks.stage, ["person_preparing", "submitting"]),
        sql`(${generationTasks.workerLeaseUntil} IS NULL OR ${generationTasks.workerLeaseUntil} <= ${timestamp}::timestamptz)`)).returning();
    if (claimed) await this.cacheTask(claimed);
    return claimed ?? null;
  }

  async releasePersonVideoTask(taskId: string, owner: string, retryPreparation = false): Promise<void> {
    const [released] = await this.db.update(generationTasks).set({ workerLeaseOwner: null, workerLeaseUntil: null,
      ...(retryPreparation ? { stage: "person_preparing" as const } : {}), updatedAt: nowIso() })
      .where(and(eq(generationTasks.id, taskId), eq(generationTasks.workerLeaseOwner, owner),
        retryPreparation ? and(eq(generationTasks.stage, "submitting"), eq(generationTasks.status, "processing")) : undefined)).returning();
    if (released) await this.cacheTask(released);
  }

  async beginTaskSubmission(taskId: string, preparationOwner?: string): Promise<boolean> {
    const timestamp = nowIso();
    const [row] = await this.db.update(generationTasks).set({ stage: "submission_unknown", updatedAt: nowIso() })
      .where(and(eq(generationTasks.id, taskId), eq(generationTasks.status, "processing"), inArray(generationTasks.stage, ["direct", "submitting", "person_preparing"]),
        preparationOwner ? eq(generationTasks.workerLeaseOwner, preparationOwner) : undefined,
        preparationOwner ? sql`${generationTasks.workerLeaseUntil} > ${timestamp}::timestamptz` : undefined)).returning();
    if (row) await this.cacheTask(row);
    return Boolean(row);
  }

  async updateTask(taskId: string, patch: Partial<GenerationTask>): Promise<GenerationTask | null> {
    const current = await this.getTask(taskId);
    const { id: _id, createdAt: _createdAt, failureRecords: _failureRecords, ...allowed } = patch;
    const [updated] = await this.db.update(generationTasks).set({ ...allowed,
      ...appendFailures(generationTasks.failureRecords, patch, current?.stage ?? "generation"), updatedAt: nowIso()
    }).where(eq(generationTasks.id, taskId)).returning();
    if (updated) await this.cacheTask(updated, current);
    return updated ?? null;
  }

  async createMediaArtifact(input: Omit<MediaArtifact, "id" | "createdAt" | "updatedAt"> & { id?: string; createdAt?: string; updatedAt?: string }): Promise<MediaArtifact> {
    const timestamp = nowIso();
    const artifact: MediaArtifact = {
      ...input,
      id: input.id ?? id("media"),
      createdAt: input.createdAt ?? timestamp,
      updatedAt: input.updatedAt ?? timestamp
    };
    const [created] = await this.db.insert(mediaArtifacts).values(artifact).returning();
    return created;
  }

  async getMediaArtifact(artifactId: string): Promise<MediaArtifact | null> {
    const [artifact] = await this.db.select().from(mediaArtifacts).where(eq(mediaArtifacts.id, artifactId)).limit(1);
    return artifact ?? null;
  }

  async touchTask(taskId: string): Promise<void> {
    await this.db
      .update(generationTasks)
      .set({ updatedAt: nowIso() })
      .where(and(eq(generationTasks.id, taskId), eq(generationTasks.status, "processing")));
  }

  async claimStaleTextTasks(olderThan: string, limit = 100): Promise<GenerationTask[]> {
    const candidates = await this.db
      .select()
      .from(generationTasks)
      .where(
        and(
          eq(generationTasks.taskType, "text"),
          eq(generationTasks.billingStatus, "reserved"),
          or(
            and(eq(generationTasks.status, "processing"), lte(generationTasks.updatedAt, olderThan)),
            eq(generationTasks.status, "expired")
          )
        )
      )
      .orderBy(asc(generationTasks.updatedAt), asc(generationTasks.id))
      .limit(Math.min(Math.max(limit, 1), 1000));

    const claimed: GenerationTask[] = [];
    for (const candidate of candidates) {
      if (candidate.status === "expired") {
        claimed.push(candidate);
        continue;
      }
      const timestamp = nowIso();
      const [updated] = await this.db
        .update(generationTasks)
        .set({
          status: "expired",
          ...appendFailures(generationTasks.failureRecords, { errorCode: "text_request_abandoned", errorMessage: "Text stream ended without a terminal response." }, "text_generation"),
          errorCode: "text_request_abandoned",
          errorMessage: "Text stream ended without a terminal response.",
          finishedAt: sql`coalesce(${generationTasks.finishedAt}, ${timestamp})`,
          updatedAt: timestamp
        })
        .where(
          and(
            eq(generationTasks.id, candidate.id),
            eq(generationTasks.taskType, "text"),
            eq(generationTasks.status, "processing"),
            eq(generationTasks.billingStatus, "reserved"),
            lte(generationTasks.updatedAt, olderThan)
          )
        )
        .returning();
      if (updated) {
        await this.cacheTask(updated, candidate);
        claimed.push(updated);
      }
    }
    return claimed;
  }

  async listStaleTextTasks(olderThan: string, limit = 100): Promise<GenerationTask[]> {
    return this.db
      .select()
      .from(generationTasks)
      .where(
        and(
          eq(generationTasks.taskType, "text"),
          eq(generationTasks.billingStatus, "reserved"),
          or(
            and(eq(generationTasks.status, "processing"), lte(generationTasks.updatedAt, olderThan)),
            eq(generationTasks.status, "expired")
          )
        )
      )
      .orderBy(asc(generationTasks.updatedAt), asc(generationTasks.id))
      .limit(Math.min(Math.max(limit, 1), 1000));
  }

  async applyTaskPollResult(taskId: string, patch: TaskPollPatch): Promise<{ task: GenerationTask | null; applied: boolean }> {
    const timestamp = nowIso();
    const terminalResult = patch.status ? isTerminalTaskStatus(patch.status) : false;
    const { failureRecords: _failureRecords, ...allowed } = patch;
    const [updated] = await this.db
      .update(generationTasks)
      .set({
        ...allowed,
        ...appendFailures(generationTasks.failureRecords, patch, "generation_query"),
        pollCount: sql`${generationTasks.pollCount} + 1`,
        ...(terminalResult ? { finishedAt: sql`coalesce(${generationTasks.finishedAt}, ${timestamp})` } : {}),
        updatedAt: timestamp
      })
      .where(
        and(
          eq(generationTasks.id, taskId),
          sql`${generationTasks.status} not in ('completed', 'failed', 'expired')`
        )
      )
      .returning();

    if (updated) {
      await this.cacheTask(updated);
      return { task: updated, applied: true };
    }

    const [terminalTask] = await this.db
      .update(generationTasks)
      .set({
        ...appendFailures(generationTasks.failureRecords, patch, "generation_query"),
        pollCount: sql`${generationTasks.pollCount} + 1`,
        finishedAt: sql`coalesce(${generationTasks.finishedAt}, ${generationTasks.updatedAt})`,
        updatedAt: timestamp
      })
      .where(
        and(
          eq(generationTasks.id, taskId),
          sql`${generationTasks.status} in ('completed', 'failed', 'expired')`
        )
      )
      .returning();
    if (terminalTask) await this.cacheTask(terminalTask);
    return { task: terminalTask ?? null, applied: false };
  }

  async refreshTaskCache(taskId: string): Promise<GenerationTask | null> {
    const task = first(await this.db.select().from(generationTasks).where(eq(generationTasks.id, taskId)).limit(1));
    if (task) await this.cacheTask(task);
    else await this.cacheDelete(this.cacheKey("task", "id", taskId));
    return task;
  }

  async listLedger(accountId?: string, limit?: number): Promise<CreditLedgerEntry[]> {
    let query = this.db.select().from(creditLedger).where(accountId ? eq(creditLedger.accountId, accountId) : undefined).orderBy(desc(creditLedger.createdAt)).$dynamic();
    if (limit) query = query.limit(limit);
    return query;
  }

  async countLedger(): Promise<number> {
    const [result] = await this.db.select({ count: sql<number>`count(*)::integer` }).from(creditLedger);
    return Number(result?.count ?? 0);
  }

  async listLedgerPage(input: {
    accountId?: string;
    entryType?: LedgerEntryType;
    status?: LedgerStatus;
    search?: string;
    cursor?: string;
    limit: number;
  }): Promise<BillingLedgerPage> {
    const limit = Math.min(Math.max(Math.trunc(input.limit), 1), 100);
    const sortAt = sql<string>`coalesce(${creditLedger.appliedAt}, ${creditLedger.createdAt})`;
    const conditions: SQL[] = [];
    if (input.accountId) conditions.push(eq(creditLedger.accountId, input.accountId));
    if (input.entryType) conditions.push(eq(creditLedger.entryType, input.entryType));
    if (input.status) conditions.push(eq(creditLedger.status, input.status));
    if (input.search) {
      const search = input.search.trim();
      if (search) {
        conditions.push(
          or(
            eq(creditLedger.id, search),
            eq(creditLedger.transactionId, search),
            eq(creditLedger.idempotencyKey, search),
            eq(creditLedger.taskId, search),
            eq(creditLedger.apiRequestId, search)
          )!
        );
      }
    }
    if (input.cursor) {
      const cursor = decodeLedgerCursor(input.cursor);
      conditions.push(or(lt(sortAt, cursor.at), and(eq(sortAt, cursor.at), lt(creditLedger.id, cursor.id)))!);
    }
    const rows = await this.db
      .select()
      .from(creditLedger)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(sortAt), desc(creditLedger.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    const period = new Date().toISOString().slice(0, 7);
    const [creditSummary, monthlySummary, consumption] = await Promise.all([
      this.billingCreditSummary(input.accountId),
      this.billingMonthlyAggregate(period, input.accountId),
      this.ledgerConsumptionSummary(input.accountId)
    ]);
    return {
      items,
      pageInfo: {
        nextCursor: hasMore && last ? encodeLedgerCursor(last.appliedAt ?? last.createdAt, last.id) : null,
        hasMore,
        limit
      },
      summary: {
        consumption,
        period,
        balanceCredits: creditSummary.balanceCredits,
        reservedCredits: creditSummary.reservedCredits,
        entryCount: monthlySummary.entryCount,
        capturedCredits: monthlySummary.capturedCredits,
        billingSyncedAt: creditSummary.billingSyncedAt
      }
    };
  }

  async getLedgerByIdempotencyKey(idempotencyKey: string): Promise<CreditLedgerEntry | null> {
    return first(await this.db.select().from(creditLedger).where(eq(creditLedger.idempotencyKey, idempotencyKey)).limit(1));
  }

  /** Consumption uses the settlement date, across all pages and ledger row filters. */
  async ledgerConsumptionSummary(accountId?: string, at = new Date()): Promise<BillingConsumptionSummary> {
    const localDate = new Date(at.getTime() + 8 * 60 * 60 * 1000).toISOString();
    const day = localDate.slice(0, 10);
    const month = localDate.slice(0, 7);
    const dayStart = new Date(`${day}T00:00:00+08:00`);
    const nextDay = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
    const monthStart = new Date(`${month}-01T00:00:00+08:00`);
    const nextMonth = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1) - 8 * 60 * 60 * 1000);
    const settledAt = sql`coalesce(${creditLedger.appliedAt}, ${creditLedger.createdAt})`;
    const [result] = await this.db.select({
      dailyCredits: sql<number>`coalesce(sum(${creditLedger.amountCredits}) filter (where ${settledAt} >= ${dayStart.toISOString()}::timestamptz and ${settledAt} < ${nextDay.toISOString()}::timestamptz), 0)`,
      monthlyCredits: sql<number>`coalesce(sum(${creditLedger.amountCredits}) filter (where ${settledAt} >= ${monthStart.toISOString()}::timestamptz and ${settledAt} < ${nextMonth.toISOString()}::timestamptz), 0)`,
      lifetimeCredits: sql<number>`coalesce(sum(${creditLedger.amountCredits}), 0)`
    }).from(creditLedger).where(and(
      eq(creditLedger.entryType, "capture"), eq(creditLedger.status, "applied"),
      accountId ? eq(creditLedger.accountId, accountId) : undefined
    ));
    return { timezone: "Asia/Shanghai", day, month, dailyCredits: Number(result?.dailyCredits ?? 0),
      monthlyCredits: Number(result?.monthlyCredits ?? 0), lifetimeCredits: Number(result?.lifetimeCredits ?? 0) };
  }

  async getLedger(ledgerId: string): Promise<CreditLedgerEntry | null> {
    return first(await this.db.select().from(creditLedger).where(eq(creditLedger.id, ledgerId)).limit(1));
  }

  async listPendingLedger(limit = 1000, accountId?: string): Promise<CreditLedgerEntry[]> {
    return this.db
      .select()
      .from(creditLedger)
      .where(and(eq(creditLedger.status, "pending"), accountId ? eq(creditLedger.accountId, accountId) : undefined))
      .orderBy(asc(creditLedger.sequence))
      .limit(Math.min(Math.max(limit, 1), 10_000));
  }

  async billingPendingStats(): Promise<{ pendingCount: number; oldestPendingMs: number }> {
    const [result] = await this.db
      .select({
        pendingCount: sql<number>`count(*)::integer`,
        oldestPendingMs: sql<number>`coalesce(extract(epoch from (now() - min(${creditLedger.createdAt}))) * 1000, 0)::bigint`
      })
      .from(creditLedger)
      .where(eq(creditLedger.status, "pending"));
    return {
      pendingCount: Number(result?.pendingCount ?? 0),
      oldestPendingMs: Number(result?.oldestPendingMs ?? 0)
    };
  }

  async markLedgerFailed(ledgerId: string, lastError: string, status: "failed" | "ignored" = "failed"): Promise<void> {
    await this.db
      .update(creditLedger)
      .set({ status, lastError: lastError.slice(0, 1000), attemptCount: sql`${creditLedger.attemptCount} + 1`, updatedAt: nowIso() })
      .where(and(eq(creditLedger.id, ledgerId), eq(creditLedger.status, "pending")));
  }

  async markLedgerAttempt(ledgerId: string, lastError: string): Promise<void> {
    await this.db
      .update(creditLedger)
      .set({ lastError: lastError.slice(0, 1000), attemptCount: sql`${creditLedger.attemptCount} + 1`, updatedAt: nowIso() })
      .where(and(eq(creditLedger.id, ledgerId), eq(creditLedger.status, "pending")));
  }

  async reconcileBillingEntries(entries: BillingReconciliationEntry[]): Promise<void> {
    if (!entries.length) return;
    const values = sql.join(
      entries.map(
        (entry) => sql`(
          ${entry.ledgerId}::text,
          ${entry.accountId}::text,
          ${entry.balanceDeltaCredits}::numeric,
          ${entry.reservedDeltaCredits}::numeric,
          ${entry.balanceAfterCredits}::numeric,
          ${entry.reservedAfterCredits}::numeric,
          ${entry.accountVersion}::bigint,
          ${entry.appliedAt}::timestamptz
        )`
      ),
      sql`, `
    );
    await this.db.execute(sql`
      WITH incoming(
        ledger_id, account_id, balance_delta, reserved_delta, balance_after, reserved_after, account_version, applied_at
      ) AS (VALUES ${values}),
      applied AS (
        UPDATE credit_ledger AS ledger
        SET
          status = 'applied',
          balance_delta_credits = incoming.balance_delta,
          reserved_delta_credits = incoming.reserved_delta,
          balance_after_credits = incoming.balance_after,
          reserved_after_credits = incoming.reserved_after,
          account_version = incoming.account_version,
          applied_at = incoming.applied_at,
          attempt_count = ledger.attempt_count + 1,
          last_error = NULL,
          updated_at = now()
        FROM incoming
        WHERE ledger.id = incoming.ledger_id
          AND ledger.account_id = incoming.account_id
          AND ledger.status = 'pending'
        RETURNING ledger.id, ledger.account_id, ledger.entry_type, ledger.amount_credits,
          ledger.balance_after_credits, ledger.reserved_after_credits, ledger.account_version, ledger.applied_at, ledger.task_id, ledger.metadata
      ),
      task_reservation_updates AS (
        UPDATE generation_tasks AS task SET estimated_credits = greatest(task.estimated_credits, (applied.metadata->>'targetEstimate')::numeric), updated_at = now()
        FROM applied WHERE applied.task_id = task.id AND applied.entry_type = 'reserve' AND applied.metadata ? 'targetEstimate' AND task.billing_status = 'reserved'
        RETURNING task.id
      ),
      latest_accounts AS (
        SELECT DISTINCT ON (account_id)
          account_id, balance_after_credits, reserved_after_credits, account_version, applied_at
        FROM applied
        ORDER BY account_id, account_version DESC
      ),
      account_updates AS (
        UPDATE credit_accounts AS credit
        SET
          balance_credits = latest.balance_after_credits,
          reserved_credits = latest.reserved_after_credits,
          billing_version = latest.account_version,
          billing_synced_at = latest.applied_at,
          updated_at = now()
        FROM latest_accounts AS latest
        WHERE credit.account_id = latest.account_id
          AND credit.billing_version < latest.account_version
        RETURNING credit.account_id
      ),
      monthly_updates AS (
        INSERT INTO billing_monthly_summaries(account_id, period, entry_count, captured_credits, created_at, updated_at)
        SELECT
          account_id,
          to_char(applied_at AT TIME ZONE 'UTC', 'YYYY-MM'),
          count(*),
          coalesce(sum(amount_credits) FILTER (WHERE entry_type = 'capture'), 0),
          now(),
          now()
        FROM applied
        GROUP BY account_id, to_char(applied_at AT TIME ZONE 'UTC', 'YYYY-MM')
        ON CONFLICT (account_id, period) DO UPDATE SET
          entry_count = billing_monthly_summaries.entry_count + EXCLUDED.entry_count,
          captured_credits = billing_monthly_summaries.captured_credits + EXCLUDED.captured_credits,
          updated_at = now()
        RETURNING account_id
      )
      SELECT count(*) FROM applied
    `);
  }

  async findOrphanReserveLedger(olderThan: string, limit = 100): Promise<CreditLedgerEntry[]> {
    const settled = this.db
      .select({ transactionId: creditLedger.transactionId })
      .from(creditLedger)
      .where(
        and(
          eq(creditLedger.status, "applied"),
          inArray(creditLedger.entryType, ["capture", "release"])
        )
      );
    return this.db
      .select()
      .from(creditLedger)
      .where(
        and(
          eq(creditLedger.status, "applied"),
          eq(creditLedger.entryType, "reserve"),
          sql`${creditLedger.taskId} IS NULL`,
          sql`${creditLedger.metadata}->>'assetOperationId' IS NULL`,
          sql`NOT EXISTS (
            SELECT 1
            FROM ${generationTasks} AS linked_task
            WHERE linked_task.api_request_id = ${creditLedger.apiRequestId}
          )`,
          lt(creditLedger.appliedAt, olderThan),
          sql`${creditLedger.transactionId} NOT IN (${settled})`
        )
      )
      .orderBy(asc(creditLedger.appliedAt))
      .limit(limit);
  }

  async listAppliedTaskBillingMismatches(limit = 250): Promise<Array<{ task: GenerationTask; ledger: CreditLedgerEntry }>> {
    const rows = await this.db
      .select({ task: generationTasks, ledger: creditLedger })
      .from(generationTasks)
      .innerJoin(creditLedger, and(eq(creditLedger.taskId, generationTasks.id), eq(creditLedger.status, "applied"), inArray(creditLedger.entryType, ["capture", "release"])))
      .where(or(eq(generationTasks.billingStatus, "reserved"), eq(generationTasks.billingStatus, "none")))
      .orderBy(asc(creditLedger.sequence))
      .limit(Math.min(Math.max(limit, 1), 1000));
    return rows as Array<{ task: GenerationTask; ledger: CreditLedgerEntry }>;
  }

  async listLegacyTerminalBudgetTasks(limit = 250): Promise<GenerationTask[]> {
    const rows = await this.db.select({ task: generationTasks }).from(generationTasks)
      .innerJoin(creditLedger, and(eq(creditLedger.id, generationTasks.billingLedgerId), eq(creditLedger.status, "applied"), inArray(creditLedger.entryType, ["capture", "release"])))
      .where(and(inArray(generationTasks.billingStatus, ["captured", "released"]), sql`${generationTasks.apiTokenId} IS NOT NULL`,
        sql`(${creditLedger.metadata}->>'atomicSettlement') IS DISTINCT FROM 'true'`,
        sql`NOT EXISTS (SELECT 1 FROM ${portraitObjects} WHERE ${portraitObjects.id} = 'budget-repaired:' || ${generationTasks.id})`))
      .orderBy(asc(creditLedger.sequence)).limit(Math.min(Math.max(limit, 1), 1000));
    return rows.map((row) => row.task) as GenerationTask[];
  }

  async insertLedgerIfAbsent(entry: NewCreditLedgerEntry): Promise<{ entry: CreditLedgerEntry; inserted: boolean }> {
    const values: typeof creditLedger.$inferInsert = {
      ...entry,
      transactionId: entry.transactionId ?? entry.taskId ?? entry.apiRequestId ?? entry.id,
      balanceDeltaCredits: entry.balanceDeltaCredits ?? 0,
      reservedDeltaCredits: entry.reservedDeltaCredits ?? 0,
      balanceAfterCredits: entry.balanceAfterCredits ?? null,
      reservedAfterCredits: entry.reservedAfterCredits ?? null,
      accountVersion: entry.accountVersion ?? null,
      appliedAt: entry.appliedAt ?? (entry.status === "applied" ? entry.createdAt : null),
      attemptCount: entry.attemptCount ?? (entry.status === "applied" ? 1 : 0),
      lastError: entry.lastError ?? null
    };
    const [inserted] = await this.db.insert(creditLedger).values(values).onConflictDoNothing({ target: creditLedger.idempotencyKey }).returning();
    if (inserted) return { entry: inserted, inserted: true };
    const existing = await this.getLedgerByIdempotencyKey(entry.idempotencyKey);
    if (!existing) throw new Error("ledger_idempotency_conflict");
    return { entry: existing, inserted: false };
  }

  async addLedger(entry: NewCreditLedgerEntry): Promise<CreditLedgerEntry> {
    return (await this.insertLedgerIfAbsent(entry)).entry;
  }

  async incrementBillingMonthlySummary(
    accountId: string,
    period: string,
    entryType: CreditLedgerEntry["entryType"],
    amountCredits: number
  ): Promise<void> {
    const capturedCredits = entryType === "capture" ? normalizeCredits(amountCredits) : 0;
    const timestamp = nowIso();
    await this.db
      .insert(billingMonthlySummaries)
      .values({ accountId, period, entryCount: 1, capturedCredits, createdAt: timestamp, updatedAt: timestamp })
      .onConflictDoUpdate({
        target: [billingMonthlySummaries.accountId, billingMonthlySummaries.period],
        set: {
          entryCount: sql`${billingMonthlySummaries.entryCount} + 1`,
          capturedCredits: sql`${billingMonthlySummaries.capturedCredits} + ${capturedCredits}`,
          updatedAt: timestamp
        }
      });
  }

  async getBillingMonthlySummary(accountId: string, period: string): Promise<BillingMonthlySummary | null> {
    return first(
      await this.db
        .select()
        .from(billingMonthlySummaries)
        .where(and(eq(billingMonthlySummaries.accountId, accountId), eq(billingMonthlySummaries.period, period)))
        .limit(1)
    );
  }

  private async billingCreditSummary(accountId?: string): Promise<{ balanceCredits: number; reservedCredits: number; billingSyncedAt: string | null }> {
    const [result] = await this.db
      .select({
        balanceCredits: sql<number>`coalesce(sum(${creditAccounts.balanceCredits}), 0)`,
        reservedCredits: sql<number>`coalesce(sum(${creditAccounts.reservedCredits}), 0)`,
        billingSyncedAt: sql<string | null>`max(${creditAccounts.billingSyncedAt})`
      })
      .from(creditAccounts)
      .where(accountId ? eq(creditAccounts.accountId, accountId) : undefined);
    return {
      balanceCredits: Number(result?.balanceCredits ?? 0),
      reservedCredits: Number(result?.reservedCredits ?? 0),
      billingSyncedAt: result?.billingSyncedAt ?? null
    };
  }

  private async billingMonthlyAggregate(period: string, accountId?: string): Promise<{ entryCount: number; capturedCredits: number }> {
    const [result] = await this.db
      .select({
        entryCount: sql<number>`coalesce(sum(${billingMonthlySummaries.entryCount}), 0)`,
        capturedCredits: sql<number>`coalesce(sum(${billingMonthlySummaries.capturedCredits}), 0)`
      })
      .from(billingMonthlySummaries)
      .where(
        and(
          eq(billingMonthlySummaries.period, period),
          accountId ? eq(billingMonthlySummaries.accountId, accountId) : undefined
        )
      );
    return { entryCount: Number(result?.entryCount ?? 0), capturedCredits: Number(result?.capturedCredits ?? 0) };
  }

  async listUsageBuckets(accountId?: string): Promise<UsageBucket[]> {
    return this.db
      .select()
      .from(usageBuckets)
      .where(accountId ? eq(usageBuckets.accountId, accountId) : undefined)
      .orderBy(desc(usageBuckets.updatedAt));
  }

  async getUsageBucket(apiTokenId: string, bucketType: UsageBucket["bucketType"], bucketKey: string): Promise<UsageBucket | null> {
    return first(
      await this.db
        .select()
        .from(usageBuckets)
        .where(and(eq(usageBuckets.apiTokenId, apiTokenId), eq(usageBuckets.bucketType, bucketType), eq(usageBuckets.bucketKey, bucketKey)))
        .limit(1)
    );
  }

  async upsertUsageBucket(input: Omit<UsageBucket, "id" | "createdAt" | "updatedAt">): Promise<UsageBucket> {
    const timestamp = nowIso();
    const [bucket] = await this.db
      .insert(usageBuckets)
      .values({ id: id("usage"), ...input, createdAt: timestamp, updatedAt: timestamp })
      .onConflictDoUpdate({
        target: [usageBuckets.apiTokenId, usageBuckets.bucketType, usageBuckets.bucketKey],
        set: {
          requestCount: sql`${usageBuckets.requestCount} + ${input.requestCount}`,
          reservedCredits: sql`${usageBuckets.reservedCredits} + ${input.reservedCredits}`,
          capturedCredits: sql`${usageBuckets.capturedCredits} + ${input.capturedCredits}`,
          updatedAt: timestamp
        }
      })
      .returning();
    return bucket;
  }

  async clearAllData(): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.delete(usageBuckets);
      await tx.delete(configChangeOutbox);
      await tx.delete(portraitObjects);
      await tx.delete(billingMonthlySummaries);
      await tx.delete(creditLedger);
      await tx.delete(assetConversions);
      await tx.delete(generationTasks);
      await tx.delete(requestLogs);
      await tx.delete(apiTokens);
      await tx.delete(sessions);
      await tx.delete(modelAdapters);
      await tx.delete(pricingRules);
      await tx.delete(gatewayModels);
      await tx.delete(assetLibraries);
      await tx.delete(providers);
      await tx.delete(users);
      await tx.delete(creditAccounts);
      await tx.delete(accounts);
      await tx.delete(customerGroups);
    });
  }

  private providerFromRow(provider: typeof providers.$inferSelect): Provider {
    return { ...provider, secretRef: decryptProviderSecretRef(provider.secretRef, this.tokenPepper) };
  }

  private cacheKey(...segments: Array<string | number>): string {
    return this.redis?.key("cache", ...segments) ?? "";
  }

  private assetConversionCacheKey(assetLibraryId: string, assetType: AssetConversionType, sourceFingerprint: string): string {
    return this.cacheKey("asset-conversion", "source", assetLibraryId, assetType, sourceFingerprint);
  }

  private async readActiveAssetConversionCache(key: string): Promise<AssetConversion | null> {
    const cached = await this.cacheRead<AssetConversion>(key);
    if (cached?.status === "active") return cached;
    // Ignore and evict entries written by earlier versions as well.
    if (cached) await this.cacheDelete(key);
    return null;
  }

  private async cacheAssetConversion(conversion: AssetConversion): Promise<void> {
    if (conversion.status !== "active") {
      await this.cacheDelete(
        this.cacheKey("asset-conversion", "id", conversion.id),
        this.assetConversionCacheKey(conversion.assetLibraryId, conversion.assetType, conversion.sourceFingerprint)
      );
      return;
    }
    const ttlSeconds = this.redis
      ? ASSET_CONVERSION_CACHE_TTL_SECONDS + Math.floor(Math.random() * (ASSET_CONVERSION_CACHE_JITTER_SECONDS + 1))
      : undefined;
    await Promise.all([
      this.cacheWrite(this.cacheKey("asset-conversion", "id", conversion.id), conversion, ttlSeconds),
      this.cacheWrite(this.assetConversionCacheKey(conversion.assetLibraryId, conversion.assetType, conversion.sourceFingerprint), conversion, ttlSeconds)
    ]);
  }

  private async cacheRead<T>(key: string): Promise<T | null> {
    if (!this.redis || !this.cacheEnabled || !key) return null;
    try {
      return await this.redis.getJson<T>(key);
    } catch {
      return null;
    }
  }

  private async configCacheLoad<T>(key: string, loader: () => Promise<T>, ttlSeconds?: number): Promise<T> {
    return this.configCache.load(key, loader, ttlSeconds);
  }

  private async cacheWrite(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    if (!this.redis || !this.cacheEnabled || !key) return;
    try {
      await this.redis.setJson(key, value, ttlSeconds);
    } catch {
      // PostgreSQL remains authoritative when Redis is unavailable.
    }
  }

  private async cacheDelete(...keys: string[]): Promise<void> {
    if (!this.redis || !this.cacheEnabled) return;
    const validKeys = keys.filter(Boolean);
    if (!validKeys.length) return;
    try {
      await this.redis.delete(...validKeys);
    } catch {
      // Expiration will eventually remove stale cache entries.
    }
  }

  private async cacheToken(token: ApiToken): Promise<void> {
    await Promise.all([
      this.cacheWrite(this.cacheKey("api-token", "id", token.id), token),
      this.cacheWrite(this.cacheKey("api-token", "hash", token.tokenHash), token)
    ]);
  }

  private async invalidateProviderCache(providerId: string): Promise<void> {
    await this.cacheDelete(this.cacheKey("provider", providerId), this.cacheKey("catalog", "providers"));
  }

  private async cacheAssetLibrary(library: AssetLibrary): Promise<void> {
    await Promise.all([
      this.cacheWrite(this.cacheKey("asset-library", "id", library.id), library),
      this.cacheWrite(this.cacheKey("asset-library", "key", library.projectKey), library)
    ]);
  }

  private async invalidateAssetLibraryCache(library: AssetLibrary): Promise<void> {
    await this.cacheDelete(
      this.cacheKey("asset-library", "id", library.id),
      this.cacheKey("asset-library", "key", library.projectKey),
      this.cacheKey("catalog", "asset-libraries")
    );
  }

  private async cacheModel(model: GatewayModel): Promise<void> {
    await Promise.all([
      this.cacheWrite(this.cacheKey("model", "id", model.id), model),
      this.cacheWrite(this.cacheKey("model", "key", model.modelKey), model)
    ]);
  }

  private async invalidateModelCache(model: GatewayModel): Promise<void> {
    await this.cacheDelete(
      this.cacheKey("model", "id", model.id),
      this.cacheKey("model", "key", model.modelKey),
      this.cacheKey("catalog", "models")
    );
  }

  private async cacheAdapter(adapter: ModelAdapter): Promise<void> {
    await Promise.all([
      this.cacheWrite(this.cacheKey("model-adapter", "key", adapter.adapterKey), adapter)
    ]);
  }

  private async invalidateAdapterCache(adapter: ModelAdapter): Promise<void> {
    await this.cacheDelete(
      this.cacheKey("model-adapter", "key", adapter.adapterKey),
      this.cacheKey("model-adapter", "model", adapter.gatewayModelId),
      this.cacheKey("catalog", "model-adapters")
    );
  }

  private async invalidateAdapterCacheByModel(modelId: string): Promise<void> {
    const adapter = first(await this.db.select().from(modelAdapters).where(eq(modelAdapters.gatewayModelId, modelId)).limit(1));
    if (adapter) await this.invalidateAdapterCache(adapter);
    else await this.cacheDelete(this.cacheKey("model-adapter", "model", modelId), this.cacheKey("catalog", "model-adapters"));
  }

  private async cachePricingRule(rule: PricingRule): Promise<void> {
    const writes = [this.cacheWrite(this.cacheKey("pricing-rule", "id-v2", rule.id), rule)];
    await Promise.all(writes);
  }

  private async invalidatePricingCache(rule: PricingRule): Promise<void> {
    await this.cacheDelete(
      this.cacheKey("pricing-rule", "id-v2", rule.id),
      this.cacheKey("pricing-rule", "platform-active-v2", rule.model, rule.capability),
      this.cacheKey("catalog", "channel-pricing-rules-v2")
    );
  }

  private async cacheTask(task: GenerationTask, previous?: GenerationTask | null): Promise<void> {
    const currentKeys = this.taskCacheKeys(task);
    const previousKeys = previous ? this.taskCacheKeys(previous) : [];
    if (task.taskType === "text") {
      await this.cacheDelete(...new Set([...currentKeys, ...previousKeys]));
      return;
    }

    const currentKeySet = new Set(currentKeys);
    const staleKeys = previousKeys.filter((key) => !currentKeySet.has(key));
    if (staleKeys.length) await this.cacheDelete(...staleKeys);
    await Promise.all(currentKeys.map((key) => this.cacheWrite(key, task, TASK_CACHE_TTL_SECONDS)));
  }

  private taskCacheKeys(task: GenerationTask): string[] {
    const keys = [this.cacheKey("task", "id", task.id)];
    if (task.apiTokenId) {
      keys.push(this.cacheKey("task", "token", task.apiTokenId, task.id));
      if (task.providerTaskId) keys.push(this.cacheKey("task", "token", task.apiTokenId, task.providerTaskId));
    }
    return keys;
  }
}

function first<T>(rows: T[]): T | null {
  return rows[0] ?? null;
}

function encodeLedgerCursor(at: string, id: string): string {
  return encodeTimeCursor(at, id);
}

function decodeLedgerCursor(cursor: string): { at: string; id: string } {
  return decodeTimeCursor(cursor, "Ledger cursor is invalid.");
}

function encodeTimeCursor(at: string, id: string): string {
  return Buffer.from(JSON.stringify({ at, id }), "utf8").toString("base64url");
}

function decodeTimeCursor(cursor: string, message: string): { at: string; id: string } {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { at?: unknown; id?: unknown };
    if (typeof value.at !== "string" || !Number.isFinite(Date.parse(value.at)) || typeof value.id !== "string" || !value.id) {
      throw new Error("invalid cursor");
    }
    return { at: value.at, id: value.id };
  } catch {
    throw new PublicApiError(400, "invalid_cursor", message);
  }
}

function requestLogPageConditions(input: {
  accountId?: string;
  type?: "model" | "asset";
  status?: ApiRequestLog["status"] | "error";
  model?: string;
  search?: string;
}): SQL[] {
  const conditions: SQL[] = [];
  if (input.accountId) conditions.push(eq(requestLogs.accountId, input.accountId));
  if (input.type === "asset") conditions.push(eq(requestLogs.protocol, "asset"));
  if (input.type === "model") conditions.push(ne(requestLogs.protocol, "asset"));
  if (input.status === "error") conditions.push(inArray(requestLogs.status, ["failed", "rejected"]));
  else if (input.status) conditions.push(eq(requestLogs.status, input.status));
  if (input.model) conditions.push(eq(requestLogs.model, input.model));
  const search = input.search?.trim();
  if (search) {
    const pattern = `%${search}%`;
    conditions.push(
      or(
        eq(requestLogs.id, search),
        eq(requestLogs.requestId, search),
        eq(requestLogs.clientRequestId, search),
        eq(requestLogs.generationTaskId, search),
        ilike(requestLogs.endpoint, pattern),
        ilike(requestLogs.model, pattern),
        ilike(requestLogs.assetLibraryKey, pattern),
        ilike(requestLogs.assetAction, pattern),
        ilike(requestLogs.provider, pattern),
        ilike(requestLogs.errorCode, pattern),
        ilike(requestLogs.errorMessage, pattern),
        ilike(requestLogs.apiTokenNameSnapshot, pattern)
      )!
    );
  }
  return conditions;
}

function taskPageConditions(input: {
  accountId?: string;
  status?: GenerationTask["status"];
  model?: string;
  search?: string;
}): SQL[] {
  const conditions: SQL[] = [];
  if (input.accountId) conditions.push(eq(generationTasks.accountId, input.accountId));
  if (input.status) conditions.push(eq(generationTasks.status, input.status));
  if (input.model) conditions.push(eq(generationTasks.model, input.model));
  const search = input.search?.trim();
  if (search) {
    const pattern = `%${search}%`;
    conditions.push(
      or(
        eq(generationTasks.id, search),
        eq(generationTasks.requestId, search),
        eq(generationTasks.providerTaskId, search),
        eq(generationTasks.apiRequestId, search),
        ilike(generationTasks.model, pattern),
        ilike(generationTasks.provider, pattern),
        ilike(generationTasks.errorCode, pattern),
        ilike(generationTasks.errorMessage, pattern)
      )!
    );
  }
  return conditions;
}

function isTerminalTaskStatus(status: GenerationTask["status"]): boolean {
  return status === "completed" || status === "failed" || status === "expired";
}

function throwKnownDatabaseError(error: unknown): never {
  const known = knownDatabaseError(error);
  if (known) throw new Error(known);
  throw error;
}

function knownDatabaseError(error: unknown, seen = new Set<object>()): string | null {
  const record = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  if (error && typeof error === "object") {
    if (seen.has(error)) return null;
    seen.add(error);
  }
  const constraint = String(record.constraint_name ?? record.constraint ?? "");
  const message = String(record.message ?? "");
  const source = `${constraint} ${message}`;
  if (source.includes("users_email_unique")) return "user_email_exists";
  if (source.includes("users_one_customer_login_unique")) return "customer_login_exists";
  if (source.includes("customer_groups_name_unique")) return "customer_group_name_exists";
  if (source.includes("providers_slug_unique")) return "provider_slug_exists";
  if (source.includes("asset_libraries_project_key_unique")) return "asset_library_project_key_exists";
  if (source.includes("request_logs_asset_library_id_asset_libraries_id_fk")) return "asset_library_in_use";
  if (source.includes("gateway_models_key_unique")) return "model_key_exists";
  if (source.includes("model_adapters_gateway_model_unique") || source.includes("model_adapters_single_media_model_unique")) return "model_channel_mapping_exists";
  if (source.includes("model_adapters_key_unique")) return "adapter_key_exists";
  return record.cause ? knownDatabaseError(record.cause, seen) : null;
}
