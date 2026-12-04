import { channelPriceMetadata, migrateChannelPrices } from "../lib/channel-pricing.js";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRawToken, hashToken, tokenPrefix } from "../lib/crypto.js";
import { id, nowIso } from "../lib/ids.js";
import { PublicApiError } from "../domain/errors.js";
import { normalizeCredits } from "../lib/credits.js";
import { hashPassword } from "../lib/password.js";
import { decryptProviderSecretRef, encryptProviderSecretRef, providerSecretNeedsMigration } from "../lib/provider-secret.js";
import type {
  Account,
  ApiRequestLog,
  ApiToken,
  ApiTokenWithSecret,
  Capability,
  CreditAccount,
  CreditLedgerEntry,
  CustomerGroup,
  GatewayModel,
  GenerationTask,
  ModelAdapter,
  NewCreditLedgerEntry,
  PlatformUser,
  PricingRule,
  Provider,
  UserSession,
  TaskStatus,
  UsageBucket,
  PortraitObject,
  AssetLibrary
} from "../domain/types.js";

interface StoreSnapshot {
  customerGroups: CustomerGroup[];
  accounts: Account[];
  creditAccounts: CreditAccount[];
  apiTokens: ApiToken[];
  providers: Provider[];
  assetLibraries: AssetLibrary[];
  models: GatewayModel[];
  modelAdapters: ModelAdapter[];
  requestLogs: ApiRequestLog[];
  generationTasks: GenerationTask[];
  creditLedger: CreditLedgerEntry[];
  usageBuckets: UsageBucket[];
  users: PlatformUser[];
  sessions: UserSession[];
  pricingRules: PricingRule[];
  portraitObjects: PortraitObject[];
}

export class MemoryStore {
  readonly customerGroups = new Map<string, CustomerGroup>();
  readonly accounts = new Map<string, Account>();
  readonly creditAccounts = new Map<string, CreditAccount>();
  readonly apiTokens = new Map<string, ApiToken>();
  readonly providers = new Map<string, Provider>();
  readonly assetLibraries = new Map<string, AssetLibrary>();
  readonly models = new Map<string, GatewayModel>();
  readonly modelAdapters = new Map<string, ModelAdapter>();
  readonly requestLogs = new Map<string, ApiRequestLog>();
  readonly generationTasks = new Map<string, GenerationTask>();
  readonly creditLedger = new Map<string, CreditLedgerEntry>();
  readonly usageBuckets = new Map<string, UsageBucket>();
  readonly users = new Map<string, PlatformUser>();
  readonly sessions = new Map<string, UserSession>();
  readonly pricingRules = new Map<string, PricingRule>();
  readonly portraitObjects = new Map<string, PortraitObject>();
  readonly oneTimeSecrets = new Map<string, string>();
  private readonly resolvedDataFile: string | null;

  constructor(
    private readonly tokenPepper: string,
    dataFile?: string | null
  ) {
    this.resolvedDataFile = dataFile ? resolve(dataFile) : null;
    this.load();
  }

  getPortrait(objectId: string, accountId?: string): PortraitObject | null {
    const row = this.portraitObjects.get(objectId);
    return row && (!accountId || row.accountId === accountId) ? row : null;
  }
  seal(value: string): string { return encryptProviderSecretRef(value, this.tokenPepper); }
  unseal(value: string): string { const plain = decryptProviderSecretRef(value, this.tokenPepper); return plain.startsWith("plain:") ? plain.slice(6) : plain; }
  createPortraitIfAbsent(objectId: string, accountId: string, kind: string, data: Record<string, unknown>): PortraitObject {
    const current = this.getPortrait(objectId);
    if (current) {
      if (current.accountId !== accountId || current.kind !== kind) throw new Error("asset_id_conflict");
      return current;
    }
    return this.putPortrait(objectId, accountId, kind, data);
  }
  putPortrait(objectId: string, accountId: string, kind: string, data: Record<string, unknown>): PortraitObject {
    const current = this.portraitObjects.get(objectId);
    if (current && (current.accountId !== accountId || current.kind !== kind)) throw new Error("asset_id_conflict");
    const row = { id: objectId, accountId, kind, data, createdAt: current?.createdAt ?? nowIso(), updatedAt: nowIso() };
    this.portraitObjects.set(objectId, row); this.persist(); return row;
  }
  listPortraits(accountId: string, kind: string): PortraitObject[] { return [...this.portraitObjects.values()].filter((r) => r.accountId === accountId && r.kind === kind); }
  reorderModelRoutes(modelId: string, keys: string[]): void {
    const rows = [...this.modelAdapters.values()].filter((r) => r.gatewayModelId === modelId);
    if (keys.length !== rows.length || new Set(keys).size !== rows.length || keys.some((k) => !rows.some((r) => r.adapterKey === k))) throw new Error("route_order_invalid");
    for (const [i, key] of keys.entries()) { const r = this.modelAdapters.get(key)!; this.modelAdapters.set(key, { ...r, priority: (i + 1) * 10, updatedAt: nowIso() }); }
    this.persist();
  }

  bootstrapSystem(input: { adminEmail: string; adminPassword: string }): { admin: PlatformUser; created: boolean } {
    const existingAdmin = [...this.users.values()].find((user) => user.role === "super_admin");
    if (existingAdmin) return { admin: existingAdmin, created: false };
    const admin = this.createUser({
      email: input.adminEmail,
      name: "Platform Admin",
      password: input.adminPassword,
      role: "super_admin",
      accountId: null
    });
    return { admin, created: true };
  }

  createUser(input: {
    email: string;
    name: string;
    password: string;
    role: PlatformUser["role"];
    accountId: string | null;
    status?: PlatformUser["status"];
  }): PlatformUser {
    const timestamp = nowIso();
    const normalizedEmail = input.email.trim().toLowerCase();
    const existing = [...this.users.values()].find((user) => user.email === normalizedEmail);
    if (existing) throw new Error("user_email_exists");
    if (
      input.role === "account_admin" &&
      input.accountId &&
      [...this.users.values()].some((user) => user.role === "account_admin" && user.accountId === input.accountId)
    ) {
      throw new Error("customer_login_exists");
    }
    const user: PlatformUser = {
      id: id("usr"),
      email: normalizedEmail,
      name: input.name,
      passwordHash: hashPassword(input.password),
      role: input.role,
      accountId: input.accountId,
      status: input.status ?? "active",
      lastLoginAt: null,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    this.users.set(user.id, user);
    this.persist();
    return user;
  }

  updateUser(userId: string, patch: Partial<Omit<PlatformUser, "id" | "passwordHash">> & { password?: string }): PlatformUser | null {
    const current = this.users.get(userId);
    if (!current) return null;
    const nextRole = patch.role ?? current.role;
    const nextAccountId = patch.accountId !== undefined ? patch.accountId : current.accountId;
    if (
      nextRole === "account_admin" &&
      nextAccountId &&
      [...this.users.values()].some((user) => user.id !== userId && user.role === "account_admin" && user.accountId === nextAccountId)
    ) {
      throw new Error("customer_login_exists");
    }
    const next: PlatformUser = {
      ...current,
      ...patch,
      id: current.id,
      email: patch.email ? patch.email.trim().toLowerCase() : current.email,
      passwordHash: patch.password ? hashPassword(patch.password) : current.passwordHash,
      updatedAt: nowIso()
    };
    this.users.set(userId, next);
    this.persist();
    return next;
  }

  findUserByEmail(email: string): PlatformUser | null {
    const normalizedEmail = email.trim().toLowerCase();
    return [...this.users.values()].find((user) => user.email === normalizedEmail) ?? null;
  }

  createSession(input: Omit<UserSession, "id" | "createdAt" | "lastSeenAt">): UserSession {
    const timestamp = nowIso();
    const session: UserSession = {
      id: id("sess"),
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      createdAt: timestamp,
      lastSeenAt: timestamp
    };
    this.sessions.set(session.id, session);
    this.persist();
    return session;
  }

  findSessionByHash(tokenHash: string): UserSession | null {
    return [...this.sessions.values()].find((session) => session.tokenHash === tokenHash) ?? null;
  }

  touchSession(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.set(sessionId, { ...session, lastSeenAt: nowIso() });
    this.persist();
  }

  deleteSession(sessionId: string) {
    this.sessions.delete(sessionId);
    this.persist();
  }

  deleteSessionsForUser(userId: string) {
    let changed = false;
    for (const [sessionId, session] of this.sessions) {
      if (session.userId !== userId) continue;
      this.sessions.delete(sessionId);
      changed = true;
    }
    if (changed) this.persist();
  }

  createAccount(input: Partial<Account> & { name: string; initialCredits?: number }): Account {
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
      updatedAt: timestamp
    };
    this.accounts.set(account.id, account);
    this.creditAccounts.set(account.id, {
      id: id("credit"),
      accountId: account.id,
      balanceCredits: input.initialCredits ?? 0,
      reservedCredits: 0,
      billingVersion: 0,
      billingSyncedAt: timestamp,
      updatedAt: timestamp
    });
    this.persist();
    return account;
  }

  adjustCredits(accountId: string, amountCredits: number, reason = "admin adjustment", metadata: Record<string, unknown> = {}): CreditAccount | null {
    const credit = this.creditAccounts.get(accountId);
    if (!credit) return null;
    const timestamp = nowIso();
    const normalizedAmount = normalizeCredits(amountCredits);
    credit.balanceCredits = normalizeCredits(credit.balanceCredits + normalizedAmount);
    credit.billingVersion += 1;
    credit.billingSyncedAt = timestamp;
    credit.updatedAt = timestamp;
    this.creditAccounts.set(accountId, credit);
    this.addLedger({
      id: id("ledger"),
      transactionId: String(metadata.transactionId ?? `adjustment:${accountId}`),
      accountId,
      taskId: null,
      apiTokenId: null,
      apiRequestId: null,
      entryType: "adjustment",
      amountCredits: normalizedAmount,
      balanceDeltaCredits: normalizedAmount,
      reservedDeltaCredits: 0,
      balanceAfterCredits: credit.balanceCredits,
      reservedAfterCredits: credit.reservedCredits,
      accountVersion: credit.billingVersion,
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
    this.persist();
    return credit;
  }

  createCustomerGroup(input: Omit<CustomerGroup, "id" | "createdAt" | "updatedAt"> & { id?: string }): CustomerGroup {
    const name = input.name.trim();
    if ([...this.customerGroups.values()].some((group) => group.name.toLowerCase() === name.toLowerCase())) {
      throw new Error("customer_group_name_exists");
    }
    const timestamp = nowIso();
    const group: CustomerGroup = {
      id: input.id ?? id("group"),
      name,
      billingMultiplier: normalizeCredits(input.billingMultiplier),
      status: input.status,
      description: input.description.trim(),
      createdAt: timestamp,
      updatedAt: timestamp
    };
    this.customerGroups.set(group.id, group);
    this.persist();
    return group;
  }

  updateCustomerGroup(groupId: string, patch: Partial<Omit<CustomerGroup, "id" | "createdAt" | "updatedAt">>): CustomerGroup | null {
    const current = this.customerGroups.get(groupId);
    if (!current) return null;
    const name = patch.name?.trim() ?? current.name;
    if ([...this.customerGroups.values()].some((group) => group.id !== groupId && group.name.toLowerCase() === name.toLowerCase())) {
      throw new Error("customer_group_name_exists");
    }
    const next: CustomerGroup = {
      ...current,
      ...patch,
      id: current.id,
      name,
      billingMultiplier: patch.billingMultiplier === undefined ? current.billingMultiplier : normalizeCredits(patch.billingMultiplier),
      description: patch.description === undefined ? current.description : patch.description.trim(),
      updatedAt: nowIso()
    };
    this.customerGroups.set(groupId, next);
    this.persist();
    return next;
  }

  deleteCustomerGroup(groupId: string): CustomerGroup | null {
    const current = this.customerGroups.get(groupId);
    if (!current) return null;
    if ([...this.accounts.values()].some((account) => account.billingGroupId === groupId)) {
      throw new Error("customer_group_in_use");
    }
    this.customerGroups.delete(groupId);
    this.persist();
    return current;
  }

  updateAccount(accountId: string, patch: Partial<Account>): Account | null {
    const current = this.accounts.get(accountId);
    if (!current) return null;
    const next = { ...current, ...patch, id: current.id, updatedAt: nowIso() };
    this.accounts.set(accountId, next);
    this.persist();
    return next;
  }

  createApiToken(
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
  ): ApiTokenWithSecret {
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
    this.apiTokens.set(token.id, token);
    this.oneTimeSecrets.set(token.id, rawToken);
    this.persist();
    return { ...token, token: rawToken };
  }

  updateApiToken(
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
  ): ApiToken | null {
    const current = this.apiTokens.get(tokenId);
    if (!current) return null;
    const next: ApiToken = { ...current, ...patch, id: current.id, tokenHash: current.tokenHash, updatedAt: nowIso() };
    this.apiTokens.set(tokenId, next);
    this.persist();
    return next;
  }

  rotateApiToken(tokenId: string): ApiTokenWithSecret | null {
    const current = this.apiTokens.get(tokenId);
    if (!current) return null;
    const rawToken = createRawToken();
    const next: ApiToken = {
      ...current,
      tokenPrefix: tokenPrefix(rawToken),
      tokenHash: hashToken(rawToken, this.tokenPepper),
      status: "active",
      revokedAt: null,
      updatedAt: nowIso()
    };
    this.apiTokens.set(tokenId, next);
    this.oneTimeSecrets.set(tokenId, rawToken);
    this.persist();
    return { ...next, token: rawToken };
  }

  revokeApiToken(tokenId: string): ApiToken | null {
    const current = this.apiTokens.get(tokenId);
    if (!current) return null;
    const next: ApiToken = { ...current, status: "revoked", revokedAt: nowIso(), updatedAt: nowIso() };
    this.apiTokens.set(tokenId, next);
    this.persist();
    return next;
  }

  findTokenByHash(tokenHash: string): ApiToken | null {
    return [...this.apiTokens.values()].find((token) => token.tokenHash === tokenHash) ?? null;
  }

  touchToken(tokenId: string) {
    const token = this.apiTokens.get(tokenId);
    if (!token) return;
    this.apiTokens.set(tokenId, { ...token, lastUsedAt: nowIso(), updatedAt: nowIso() });
    this.persist();
  }

  createProvider(
    input: Omit<Provider, "id" | "createdAt" | "updatedAt" | "config"> & Partial<Pick<Provider, "config">> & { id?: string }
  ): Provider {
    const slug = input.slug.trim();
    if ([...this.providers.values()].some((provider) => provider.slug === slug)) throw new Error("provider_slug_exists");
    const timestamp = nowIso();
    const provider: Provider = {
      id: input.id ?? id("prov"),
      name: input.name,
      slug,
      baseUrl: input.baseUrl,
      authMode: input.authMode,
      secretRef: input.secretRef,
      commonHeaders: input.commonHeaders,
      commonQuery: input.commonQuery,
      config: input.config ?? {},
      status: input.status,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    this.providers.set(provider.id, provider);
    this.persist();
    return provider;
  }

  updateProvider(providerId: string, patch: Partial<Provider>): Provider | null {
    const current = this.providers.get(providerId);
    if (!current) return null;
    const slug = patch.slug?.trim() ?? current.slug;
    if ([...this.providers.values()].some((provider) => provider.id !== providerId && provider.slug === slug)) {
      throw new Error("provider_slug_exists");
    }
    const next = { ...current, ...patch, id: current.id, slug, updatedAt: nowIso() };
    this.providers.set(providerId, next);
    this.persist();
    return next;
  }

  createModel(input: Omit<GatewayModel, "id" | "createdAt" | "updatedAt"> & { id?: string }): GatewayModel {
    const modelKey = input.modelKey.trim();
    if (this.models.has(modelKey)) throw new Error("model_key_exists");
    const timestamp = nowIso();
    const model: GatewayModel = {
      id: input.id ?? id("model"),
      modelKey,
      displayName: input.displayName,
      capability: input.capability,
      enabled: input.enabled,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    this.models.set(model.modelKey, model);
    this.persist();
    return model;
  }

  updateModel(modelKey: string, patch: Partial<Omit<GatewayModel, "id" | "modelKey">>): GatewayModel | null {
    const current = this.models.get(modelKey);
    if (!current) return null;
    const timestamp = nowIso();
    const next = { ...current, ...patch, id: current.id, modelKey: current.modelKey, updatedAt: timestamp };
    this.models.set(modelKey, next);
    for (const channel of this.modelAdaptersForModel(current.id)) {
      this.modelAdapters.set(channel.adapterKey, {
        ...channel,
        displayName: next.displayName,
        capability: next.capability,
        enabled: channel.enabled,
        updatedAt: timestamp
      });
    }
    this.persist();
    return next;
  }

  modelById(modelId: string): GatewayModel | null {
    return [...this.models.values()].find((model) => model.id === modelId) ?? null;
  }

  modelAdaptersForModel(modelId: string): ModelAdapter[] {
    return [...this.modelAdapters.values()]
      .filter((adapter) => adapter.gatewayModelId === modelId)
      .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  deleteModel(modelKey: string): GatewayModel | null {
    const model = this.models.get(modelKey);
    if (!model) return null;
    if ([...this.generationTasks.values()].some((task) => task.model === modelKey && (["queued", "processing"].includes(task.status) || task.billingStatus === "reserved"))) throw new Error("model_in_use");
    this.models.delete(modelKey);
    for (const channel of this.modelAdaptersForModel(model.id)) this.modelAdapters.delete(channel.adapterKey);
    for (const rule of this.pricingRules.values()) if (rule.model === modelKey) this.pricingRules.delete(rule.id);
    for (const token of this.apiTokens.values()) token.allowedAdapterKeys = token.allowedAdapterKeys.filter((key) => key !== modelKey);
    this.persist();
    return model;
  }

  modelAdapterForModel(modelId: string): ModelAdapter | null {
    return this.modelAdaptersForModel(modelId)[0] ?? null;
  }

  createModelAdapter(
    input: Omit<ModelAdapter, "id" | "createdAt" | "updatedAt" | "gatewayModelId"> &
      Partial<Pick<ModelAdapter, "gatewayModelId">> & { id?: string }
  ): ModelAdapter {
    if (!this.providers.has(input.providerId)) throw new Error("provider_not_found");
    let gatewayModelId = input.gatewayModelId;
    if (!gatewayModelId) {
      const existingModel = this.models.get(input.adapterKey);
      const model =
        existingModel ??
        this.createModel({
          modelKey: input.adapterKey,
          displayName: input.displayName,
          capability: input.capability,
          enabled: input.enabled
        });
      gatewayModelId = model.id;
    }
    const gatewayModel = this.modelById(gatewayModelId);
    if (!gatewayModel) throw new Error("gateway_model_not_found");

    if (gatewayModel.capability !== input.capability) throw new Error("model_capability_mismatch");

    if (this.modelAdapters.has(input.adapterKey)) throw new Error("adapter_key_exists");
    const timestamp = nowIso();
    const adapter: ModelAdapter = {
      id: input.id ?? id("adp"),
      gatewayModelId,
      providerId: input.providerId,
      assetLibraryId: input.assetLibraryId ?? null,
      priority: input.priority ?? Math.max(0, ...this.modelAdaptersForModel(gatewayModelId).map((route) => route.priority ?? 100)) + 10,
      adapterKey: input.adapterKey,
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
      createdAt: timestamp,
      updatedAt: timestamp
    };
    this.modelAdapters.set(adapter.adapterKey, adapter);
    this.persist();
    return adapter;
  }

  private assertChannelIdle(adapterKey: string): void {
    if ([...this.generationTasks.values()].some((task) => task.modelAdapterKey === adapterKey && (["queued", "processing"].includes(task.status) || task.billingStatus === "reserved")))
      throw new PublicApiError(409, "model_channel_in_use", "Wait for active tasks and billing settlement before moving or deleting this channel.");
  }

  private deleteEmptyModel(modelId: string): void {
    if (this.modelAdaptersForModel(modelId).length) return;
    const model = this.modelById(modelId);
    if (model) this.deleteModel(model.modelKey);
  }

  deleteModelAdapter(adapterKey: string, expectedGatewayModelId?: string): ModelAdapter | null {
    const current = this.modelAdapters.get(adapterKey);
    if (!current) return null;
    if (expectedGatewayModelId && current.gatewayModelId !== expectedGatewayModelId) throw new PublicApiError(409, "model_channel_changed", "Channel ownership changed; refresh and try again.");
    this.assertChannelIdle(adapterKey);
    this.assertEmptyModelCanBeDeleted(current.gatewayModelId, adapterKey);
    this.modelAdapters.delete(adapterKey);
    for (const rule of this.pricingRules.values()) if (rule.modelAdapterKey === adapterKey) this.pricingRules.delete(rule.id);
    this.deleteEmptyModel(current.gatewayModelId);
    this.persist();
    return current;
  }

  private assertEmptyModelCanBeDeleted(modelId: string, leavingKey: string): void {
    const model = this.modelById(modelId);
    if (model && this.modelAdaptersForModel(modelId).every((route) => route.adapterKey === leavingKey) && [...this.generationTasks.values()].some((task) => task.model === model.modelKey && (["queued", "processing"].includes(task.status) || task.billingStatus === "reserved")))
      throw new PublicApiError(409, "model_in_use", "Wait for active tasks and billing settlement before deleting this model.");
  }

  updateModelAdapter(adapterKey: string, patch: Partial<ModelAdapter>, expectedGatewayModelId?: string): ModelAdapter | null {
    const current = this.modelAdapters.get(adapterKey);
    if (!current) return null;
    if (expectedGatewayModelId && current.gatewayModelId !== expectedGatewayModelId) throw new PublicApiError(409, "model_channel_changed", "Channel ownership changed; refresh and try again.");
    const gatewayModel = this.modelById(patch.gatewayModelId ?? current.gatewayModelId);
    if (!gatewayModel) throw new PublicApiError(404, "model_not_found", "Target platform model was not found.");
    if (gatewayModel.capability !== current.capability) throw new PublicApiError(400, "model_capability_mismatch", "Target platform model must have the same capability.");
    const providerId = patch.providerId ?? current.providerId;
    const provider = this.providers.get(providerId);
    if (!provider) throw new Error("provider_not_found");
    const moving = gatewayModel.id !== current.gatewayModelId;
    if (moving) {
      this.assertChannelIdle(adapterKey);
      this.assertEmptyModelCanBeDeleted(current.gatewayModelId, adapterKey);
    }
    if (providerId !== current.providerId) {
      const before = this.providers.get(current.providerId);
      if (!before?.config.upstreamAccountKey || before.config.upstreamAccountKey !== provider.config.upstreamAccountKey || before.config.projectName !== provider.config.projectName) this.assertChannelIdle(adapterKey);
    }
    const priority = patch.priority ?? (moving ? Math.max(0, ...this.modelAdaptersForModel(gatewayModel.id).map((route) => route.priority ?? 100)) + 10 : current.priority);
    const next = { ...current, ...patch, id: current.id, createdAt: current.createdAt,
      gatewayModelId: gatewayModel.id, adapterKey: current.adapterKey, providerId, priority,
      displayName: gatewayModel.displayName, capability: gatewayModel.capability,
      enabled: patch.enabled ?? current.enabled, updatedAt: nowIso()
    };
    this.modelAdapters.set(adapterKey, next);
    if (moving) {
      for (const rule of this.pricingRules.values()) if (rule.modelAdapterKey === adapterKey) this.pricingRules.set(rule.id, { ...rule, model: gatewayModel.modelKey, updatedAt: nowIso() });
      this.deleteEmptyModel(current.gatewayModelId);
    }
    this.persist();
    return next;
  }

  createPricingRule(
    input: Partial<Omit<PricingRule, "id" | "createdAt" | "updatedAt">> &
      Pick<PricingRule, "model" | "capability"> & { id?: string }
  ): PricingRule {
    if (!input.modelAdapterKey) {
      const model = this.models.get(input.model);
      const routes = [...this.modelAdapters.values()].filter((a) => a.gatewayModelId === model?.id);
      if (routes.length) return routes.map((route, index) => this.createPricingRule({ ...input, id: index === 0 ? input.id : undefined, modelAdapterKey: route.adapterKey,
        metadata: channelPriceMetadata({ capability: input.capability, metadata: input.metadata ?? {} }, route) }))[0]!;
    }
    if (input.modelAdapterKey) {
      const adapter = this.modelAdapters.get(input.modelAdapterKey);
      if (adapter) input = { ...input, metadata: channelPriceMetadata({ capability: input.capability, metadata: input.metadata ?? {} }, adapter) };
    }
    const timestamp = nowIso();
    if ((input.status ?? "active") === "active") {
      for (const [ruleId, current] of this.pricingRules) {
        if (current.status !== "active" || current.model !== input.model || current.capability !== input.capability || (current.modelAdapterKey ?? null) !== (input.modelAdapterKey ?? null)) continue;
        this.pricingRules.set(ruleId, { ...current, status: "disabled", updatedAt: timestamp });
      }
    }
    const rule: PricingRule = {
      id: input.id ?? id("price"),
      modelAdapterKey: input.modelAdapterKey ?? null,
      model: input.model,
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
      status: input.status ?? "active",
      metadata: input.metadata ?? {},
      createdAt: timestamp,
      updatedAt: timestamp
    };
    this.pricingRules.set(rule.id, rule);
    this.persist();
    return rule;
  }

  findActivePricing(model: string, capability: Capability, adapterKey?: string): PricingRule | null {
    const modelRow = this.models.get(model);
    const routes = [...this.modelAdapters.values()].filter((a) => a.gatewayModelId === modelRow?.id && a.capability === capability && (adapterKey ? a.adapterKey === adapterKey : a.enabled))
      .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    for (const route of routes) {
      const price = [...this.pricingRules.values()].find((r) => r.model === model && r.capability === capability && r.status === "active" && r.modelAdapterKey === route.adapterKey);
      if (price) return price;
    }
    return null;
  }

  updatePricingRule(ruleId: string, patch: Partial<PricingRule>): PricingRule | null {
    const current = this.pricingRules.get(ruleId);
    if (!current) return null;
    if ((patch.status ?? current.status) === "active") {
      for (const [otherRuleId, otherRule] of this.pricingRules) {
        if (otherRuleId === ruleId || otherRule.status !== "active") continue;
        if (otherRule.model !== (patch.model ?? current.model) || otherRule.capability !== (patch.capability ?? current.capability) || (otherRule.modelAdapterKey ?? null) !== (patch.modelAdapterKey ?? current.modelAdapterKey ?? null)) continue;
        this.pricingRules.set(otherRuleId, { ...otherRule, status: "disabled", updatedAt: nowIso() });
      }
    }
    const next = { ...current, ...patch, id: current.id, updatedAt: nowIso() };
    this.pricingRules.set(ruleId, next);
    this.persist();
    return next;
  }

  deletePricingRule(ruleId: string): PricingRule | null {
    const current = this.pricingRules.get(ruleId);
    if (!current) return null;
    this.pricingRules.delete(ruleId);
    this.persist();
    return current;
  }

  upsertRequestLog(log: ApiRequestLog): ApiRequestLog {
    this.requestLogs.set(log.id, log);
    this.persist();
    return log;
  }

  updateRequestLog(requestLogId: string, patch: Partial<ApiRequestLog>): ApiRequestLog | null {
    const current = this.requestLogs.get(requestLogId);
    if (!current) return null;
    const next = { ...current, ...patch, id: current.id, updatedAt: nowIso() };
    this.requestLogs.set(requestLogId, next);
    this.persist();
    return next;
  }

  createTask(
    input: Omit<
      GenerationTask,
      | "id"
      | "createdAt"
      | "updatedAt"
      | "inputTokens"
      | "outputTokens"
      | "cachedInputTokens"
      | "usageSource"
      | "pricingRuleId"
      | "pricingRuleSnapshot"
      | "modelAdapterKey"
      | "billingGroupId"
      | "billingMultiplier"
    > &
      Partial<
        Pick<
          GenerationTask,
          | "inputTokens"
          | "outputTokens"
          | "cachedInputTokens"
          | "usageSource"
          | "pricingRuleId"
          | "pricingRuleSnapshot"
          | "modelAdapterKey"
          | "billingGroupId"
          | "billingMultiplier"
        >
      > & {
        id?: string;
      }
  ): GenerationTask {
    const timestamp = nowIso();
    const task: GenerationTask = {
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
      createdAt: timestamp,
      updatedAt: timestamp
    };
    this.generationTasks.set(task.id, task);
    this.persist();
    return task;
  }

  updateTask(taskId: string, patch: Partial<GenerationTask>): GenerationTask | null {
    const current = this.generationTasks.get(taskId);
    if (!current) return null;
    const next = { ...current, ...patch, id: current.id, updatedAt: nowIso() };
    this.generationTasks.set(taskId, next);
    this.persist();
    return next;
  }

  dueTasks(statuses: TaskStatus[]): GenerationTask[] {
    const now = Date.now();
    return [...this.generationTasks.values()].filter((task) => {
      if (!statuses.includes(task.status)) return false;
      if (!task.nextPollAt) return false;
      return Date.parse(task.nextPollAt) <= now;
    });
  }

  addLedger(entry: NewCreditLedgerEntry): CreditLedgerEntry {
    const existing = [...this.creditLedger.values()].find((item) => item.idempotencyKey === entry.idempotencyKey);
    if (existing) return { ...existing, status: "ignored" };
    const normalized: CreditLedgerEntry = {
      ...entry,
      sequence: entry.sequence ?? this.creditLedger.size + 1,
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
    this.creditLedger.set(normalized.id, normalized);
    this.persist();
    return normalized;
  }

  usageKey(apiTokenId: string, bucketType: UsageBucket["bucketType"], bucketKey: string): string {
    return `${apiTokenId}:${bucketType}:${bucketKey}`;
  }

  persist() {
    if (!this.resolvedDataFile) return;
    const snapshot: StoreSnapshot = {
      customerGroups: [...this.customerGroups.values()],
      accounts: [...this.accounts.values()],
      creditAccounts: [...this.creditAccounts.values()],
      apiTokens: [...this.apiTokens.values()],
      providers: [...this.providers.values()].map((provider) => ({
        ...provider,
        secretRef: encryptProviderSecretRef(provider.secretRef, this.tokenPepper)
      })),
      models: [...this.models.values()],
      assetLibraries: [...this.assetLibraries.values()],
      modelAdapters: [...this.modelAdapters.values()],
      requestLogs: [...this.requestLogs.values()].slice(-5000),
      generationTasks: [...this.generationTasks.values()].slice(-5000),
      creditLedger: [...this.creditLedger.values()].slice(-10000),
      usageBuckets: [...this.usageBuckets.values()],
      users: [...this.users.values()],
      sessions: [...this.sessions.values()].filter((session) => Date.parse(session.expiresAt) > Date.now()),
      pricingRules: [...this.pricingRules.values()],
      portraitObjects: [...this.portraitObjects.values()]
    };
    mkdirSync(dirname(this.resolvedDataFile), { recursive: true });
    const tmpFile = `${this.resolvedDataFile}.tmp`;
    writeFileSync(tmpFile, JSON.stringify(snapshot, null, 2));
    renameSync(tmpFile, this.resolvedDataFile);
  }

  private load() {
    if (!this.resolvedDataFile) return;
    try {
      const snapshot = JSON.parse(readFileSync(this.resolvedDataFile, "utf8")) as Partial<StoreSnapshot>;
      let migrated = false;
      hydrateMap(this.customerGroups, snapshot.customerGroups ?? [], "id");
      hydrateMap(
        this.accounts,
        (snapshot.accounts ?? []).map((account) => {
          if (account.billingGroupId === undefined) migrated = true;
          return { ...account, billingGroupId: account.billingGroupId ?? null };
        }),
        "id"
      );
      hydrateMap(this.creditAccounts, snapshot.creditAccounts ?? [], "accountId");
      hydrateMap(
        this.apiTokens,
        (snapshot.apiTokens ?? []).map((token) => {
          const scopes = [...token.scopes];
          if (!scopes.includes("assets:access")) scopes.push("assets:access");
          const allowedCapabilities = [...token.allowedCapabilities];
          const modelAccessMode = token.modelAccessMode ?? "selected";
          if (modelAccessMode === "all" && !scopes.includes("image:generate")) scopes.push("image:generate");
          if (modelAccessMode === "all" && !allowedCapabilities.includes("image")) allowedCapabilities.push("image");
          const assetLibraryAccessMode = token.assetLibraryAccessMode ?? "all";
          const allowedAssetLibraryKeys = token.allowedAssetLibraryKeys ?? [];
          if (
            scopes.length !== token.scopes.length ||
            allowedCapabilities.length !== token.allowedCapabilities.length ||
            !token.modelAccessMode ||
            !token.assetLibraryAccessMode ||
            !token.allowedAssetLibraryKeys
          ) {
            migrated = true;
          }
          return { ...token, scopes, allowedCapabilities, modelAccessMode, assetLibraryAccessMode, allowedAssetLibraryKeys };
        }),
        "id"
      );
      hydrateMap(
        this.providers,
        (snapshot.providers ?? []).map((provider) => {
          if (providerSecretNeedsMigration(provider.secretRef) || provider.config === undefined) migrated = true;
          return { ...provider, config: provider.config ?? {}, secretRef: decryptProviderSecretRef(provider.secretRef, this.tokenPepper) };
        }),
        "id"
      );
      hydrateMap(this.portraitObjects, snapshot.portraitObjects ?? [], "id");
      hydrateMap(this.assetLibraries, snapshot.assetLibraries ?? [], "id");
      hydrateMap(this.models, snapshot.models ?? [], "modelKey");
      for (const storedAdapter of snapshot.modelAdapters ?? []) {
        let gatewayModel = storedAdapter.gatewayModelId ? this.modelById(storedAdapter.gatewayModelId) : null;
        if (!gatewayModel) gatewayModel = this.models.get(storedAdapter.adapterKey) ?? null;
        if (!gatewayModel) {
          gatewayModel = {
            id: id("model"),
            modelKey: storedAdapter.adapterKey,
            displayName: storedAdapter.displayName,
            capability: storedAdapter.capability,
            enabled: storedAdapter.enabled,
            createdAt: storedAdapter.createdAt ?? nowIso(),
            updatedAt: storedAdapter.updatedAt ?? nowIso()
          };
          this.models.set(gatewayModel.modelKey, gatewayModel);
          migrated = true;
        }
        const adapter = {
          ...storedAdapter,
          priority: storedAdapter.priority ?? 100,
          gatewayModelId: gatewayModel.id,
          adapterKey: storedAdapter.adapterKey,
          displayName: gatewayModel.displayName,
          capability: gatewayModel.capability,
          enabled: storedAdapter.enabled
        };
        if (
          storedAdapter.gatewayModelId !== gatewayModel.id ||
          storedAdapter.adapterKey !== adapter.adapterKey ||
          storedAdapter.displayName !== adapter.displayName ||
          storedAdapter.capability !== adapter.capability ||
          storedAdapter.enabled !== adapter.enabled
        ) {
          migrated = true;
        }
        this.modelAdapters.set(adapter.adapterKey, adapter);
      }
      hydrateMap(
        this.requestLogs,
        (snapshot.requestLogs ?? []).map((requestLog) => {
          if (requestLog.billingGroupId === undefined || requestLog.billingMultiplier === undefined) migrated = true;
          return {
            ...requestLog,
            billingGroupId: requestLog.billingGroupId ?? null,
            billingMultiplier: requestLog.billingMultiplier ?? 1,
            assetLibraryId: requestLog.assetLibraryId ?? null,
            assetLibraryKey: requestLog.assetLibraryKey ?? null,
            assetAction: requestLog.assetAction ?? null
          };
        }),
        "id"
      );
      for (const storedTask of snapshot.generationTasks ?? []) {
        const model = this.models.get(storedTask.model);
        const adapter =
          (storedTask.modelAdapterKey ? this.modelAdapters.get(storedTask.modelAdapterKey) : null) ??
          (model ? this.modelAdapterForModel(model.id) : null) ??
          this.modelAdapters.get(storedTask.model);
        const task = {
          ...storedTask,
          modelAdapterKey: storedTask.modelAdapterKey !== undefined ? storedTask.modelAdapterKey : adapter?.adapterKey ?? null,
          pricingRuleSnapshot: storedTask.pricingRuleSnapshot ?? null,
          billingGroupId: storedTask.billingGroupId ?? null,
          billingMultiplier: storedTask.billingMultiplier ?? 1
        };
        if (
          storedTask.modelAdapterKey !== task.modelAdapterKey ||
          storedTask.billingGroupId === undefined ||
          storedTask.billingMultiplier === undefined
        ) {
          migrated = true;
        }
        this.generationTasks.set(task.id, task);
      }
      hydrateMap(this.creditLedger, snapshot.creditLedger ?? [], "id");
      hydrateMap(this.usageBuckets, snapshot.usageBuckets ?? [], (bucket) => this.usageKey(bucket.apiTokenId, bucket.bucketType, bucket.bucketKey));
      hydrateMap(this.users, snapshot.users ?? [], "id");
      hydrateMap(this.pricingRules, migrateChannelPrices((snapshot.pricingRules ?? []).map(normalizePricingRule), [...this.modelAdapters.values()], [...this.models.values()]), "id");
      hydrateMap(
        this.sessions,
        (snapshot.sessions ?? []).filter((session) => Date.parse(session.expiresAt) > Date.now()),
        "id"
      );
      if (migrated) this.persist();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function normalizePricingRule(rule: PricingRule): PricingRule {
  return {
    ...rule,
    pricingMode: rule.pricingMode ?? (rule.capability === "text" ? "token" : "unit"),
    inputCreditsPerMillionTokens: rule.inputCreditsPerMillionTokens ?? 0,
    outputCreditsPerMillionTokens: rule.outputCreditsPerMillionTokens ?? 0,
    cachedInputCreditsPerMillionTokens: rule.cachedInputCreditsPerMillionTokens ?? 0,
    minimumCredits: rule.minimumCredits ?? 0,
    billingUnit: rule.billingUnit ?? (rule.capability === "image" ? "image" : rule.capability === "video" ? "second" : "text_1k"),
    baseCredits: rule.baseCredits ?? 0,
    unitCredits: rule.unitCredits ?? 0,
    settingMultipliers: rule.settingMultipliers ?? {}
  };
}

function hydrateMap<T>(
  map: Map<string, T>,
  rows: T[],
  key: keyof T | ((row: T) => string)
) {
  for (const row of rows) {
    const value = typeof key === "function" ? key(row) : String(row[key]);
    map.set(value, row);
  }
}
