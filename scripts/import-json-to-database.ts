import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/config/env.js";
import { openDatabase } from "../src/db/client.js";
import type {
  Account,
  ApiRequestLog,
  ApiToken,
  BillingMonthlySummary,
  CreditAccount,
  CreditLedgerEntry,
  CustomerGroup,
  GatewayModel,
  GenerationTask,
  ModelAdapter,
  PlatformUser,
  PricingRule,
  Provider,
  UsageBucket,
  UserSession
} from "../src/domain/types.js";
import { id, nowIso } from "../src/lib/ids.js";
import { creditsToNanos, nanosToCredits, normalizeCredits } from "../src/lib/credits.js";
import { DatabaseStore, type DatabaseImportSnapshot } from "../src/repositories/database-store.js";
import { MemoryStore } from "../src/repositories/memory-store.js";
import { isSupportedModelAdapter } from "../src/services/token-model-access.js";

interface ImportOptions {
  file: string;
  force: boolean;
  dryRun: boolean;
}

interface NormalizedImport {
  snapshot: DatabaseImportSnapshot;
  warnings: string[];
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (!existsSync(options.file)) throw new Error(`JSON data file was not found: ${options.file}`);

  const config = loadConfig();
  const normalized = loadAndNormalize(options.file, config.tokenPepper);
  printSummary("准备导入", normalized.snapshot, normalized.warnings);
  if (options.dryRun) {
    console.log("Dry run completed. The database was not changed.");
    return;
  }

  const connection = await openDatabase({ ...config, autoMigrate: true });
  try {
    const store = new DatabaseStore(connection.db, config.tokenPepper);
    const empty = await store.isEmpty();
    if (!empty && !options.force) {
      throw new Error("Target database is not empty. Re-run with --force only after taking a database backup.");
    }

    if (empty) {
      await store.importSnapshot(normalized.snapshot);
    } else {
      await store.transaction(async (tx) => {
        await tx.clearAllData();
        await tx.importSnapshot(normalized.snapshot);
      });
    }
    console.log(`Import completed: ${redactDatabaseUrl(config.databaseUrl)}`);
  } finally {
    await connection.close();
  }
}

export function loadAndNormalize(sourceFile: string, tokenPepper: string): NormalizedImport {
  const directory = mkdtempSync(join(tmpdir(), "gateway-json-import-"));
  const temporaryFile = join(directory, "gateway-store.json");
  try {
    copyFileSync(sourceFile, temporaryFile);
    const legacy = new MemoryStore(tokenPepper, temporaryFile);
    return normalizeSnapshot({
      customerGroups: [...legacy.customerGroups.values()],
      accounts: [...legacy.accounts.values()],
      creditAccounts: [...legacy.creditAccounts.values()],
      users: [...legacy.users.values()],
      sessions: [...legacy.sessions.values()],
      providers: [...legacy.providers.values()],
      assetLibraries: [...legacy.assetLibraries.values()],
      models: [...legacy.models.values()],
      modelAdapters: [...legacy.modelAdapters.values()],
      pricingRules: [...legacy.pricingRules.values()],
      apiTokens: [...legacy.apiTokens.values()],
      requestLogs: [...legacy.requestLogs.values()],
      generationTasks: [...legacy.generationTasks.values()],
      creditLedger: [...legacy.creditLedger.values()],
      billingMonthlySummaries: [],
      usageBuckets: [...legacy.usageBuckets.values()],
      portraitObjects: [...legacy.portraitObjects.values()]
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function normalizeSnapshot(input: DatabaseImportSnapshot): NormalizedImport {
  const warnings: string[] = [];
  const timestamp = nowIso();

  const customerGroups = normalizeCustomerGroups(input.customerGroups, timestamp, warnings);
  const groupIds = new Set(customerGroups.map((group) => group.id));

  const accounts = uniqueBy(input.accounts, (account) => account.id, "account", warnings).map<Account>((account) => ({
    ...account,
    type: account.type || "customer",
    billingGroupId: account.billingGroupId && groupIds.has(account.billingGroupId) ? account.billingGroupId : null,
    metadata: account.metadata ?? {},
    createdAt: validTimestamp(account.createdAt, timestamp),
    updatedAt: validTimestamp(account.updatedAt, timestamp)
  }));
  const accountIds = new Set(accounts.map((account) => account.id));

  const creditAccounts = normalizeCreditAccounts(input.creditAccounts, accounts, timestamp, warnings);
  const users = normalizeUsers(input.users, accountIds, timestamp, warnings);
  const userIds = new Set(users.map((user) => user.id));

  const providers = normalizeProviders(input.providers, timestamp, warnings);
  const providerIds = new Set(providers.map((provider) => provider.id));
  const models = normalizeModels(input.models, timestamp, warnings);
  const modelsByKey = new Map(models.map((model) => [model.modelKey, model]));
  const modelIds = new Set(models.map((model) => model.id));
  const modelAdapters = normalizeAdapters(input.modelAdapters, modelsByKey, providerIds, timestamp, warnings);
  for (const model of models) {
    if (model.capability !== "image") continue;
    const adapter = modelAdapters.find((item) => item.gatewayModelId === model.id);
    if (modelAdapters.some((item) => item.gatewayModelId === model.id && isSupportedModelAdapter(item))) continue;
    model.enabled = false;
    if (adapter) adapter.enabled = false;
    warnings.push(`Disabled legacy image model ${model.modelKey} because it does not use a supported image strategy.`);
  }
  const adapterKeys = new Set(modelAdapters.map((adapter) => adapter.adapterKey));
  const pricingRules = normalizePricingRules(input.pricingRules, modelsByKey, timestamp, warnings);
  const pricingRuleIds = new Set(pricingRules.map((rule) => rule.id));

  const apiTokens = normalizeApiTokens(input.apiTokens, accountIds, userIds, new Set(models.map((model) => model.modelKey)), timestamp, warnings);
  const tokensById = new Map(apiTokens.map((token) => [token.id, token]));
  const sessions = normalizeSessions(input.sessions, userIds, timestamp, warnings);
  const requestLogs = normalizeRequestLogs(input.requestLogs, accountIds, tokensById, pricingRuleIds, groupIds, timestamp, warnings);
  const requestIds = new Set(requestLogs.map((request) => request.id));
  const generationTasks = normalizeTasks(
    input.generationTasks,
    accountIds,
    tokensById,
    requestIds,
    pricingRuleIds,
    groupIds,
    adapterKeys,
    timestamp,
    warnings
  );
  const taskIds = new Set(generationTasks.map((task) => task.id));
  const normalizedBilling = normalizeLedger(
    input.creditLedger,
    creditAccounts,
    accountIds,
    tokensById,
    requestIds,
    new Map(generationTasks.map((task) => [task.id, task])),
    timestamp,
    warnings
  );
  const creditLedger = normalizedBilling.entries;
  const ledgerIds = new Set(creditLedger.map((entry) => entry.id));
  const usageBuckets = normalizeUsage(input.usageBuckets, accountIds, tokensById, timestamp, warnings);

  for (const request of requestLogs) {
    if (request.generationTaskId && !taskIds.has(request.generationTaskId)) request.generationTaskId = null;
  }
  for (const task of generationTasks) {
    if (task.billingLedgerId && !ledgerIds.has(task.billingLedgerId)) task.billingLedgerId = null;
    if (!modelIds.has(modelsByKey.get(task.model)?.id ?? "") && !adapterKeys.has(task.model)) {
      warnings.push(`Task ${task.id} references an unknown model ${task.model}; the historical task was retained.`);
    }
  }

  return {
    snapshot: {
      customerGroups,
      accounts,
      creditAccounts,
      users,
      sessions,
      providers,
      assetLibraries: input.assetLibraries ?? [],
      models,
      modelAdapters,
      pricingRules,
      apiTokens,
      requestLogs,
      generationTasks,
      creditLedger,
      billingMonthlySummaries: normalizedBilling.monthlySummaries,
      usageBuckets,
      portraitObjects: input.portraitObjects ?? []
    },
    warnings
  };
}

function normalizeCustomerGroups(rows: CustomerGroup[], timestamp: string, warnings: string[]): CustomerGroup[] {
  const usedNames = new Set<string>();
  return uniqueBy(rows, (group) => group.id, "customer group", warnings).map((group) => {
    const baseName = group.name.trim() || `Legacy group ${group.id}`;
    let name = baseName;
    let suffix = 2;
    while (usedNames.has(name.toLowerCase())) name = `${baseName} (${suffix++})`;
    if (name !== baseName) warnings.push(`Customer group ${group.id} was renamed to keep names unique: ${name}`);
    usedNames.add(name.toLowerCase());
    return {
      ...group,
      name,
      billingMultiplier: positiveNumber(group.billingMultiplier, 1),
      description: group.description ?? "",
      createdAt: validTimestamp(group.createdAt, timestamp),
      updatedAt: validTimestamp(group.updatedAt, timestamp)
    };
  });
}

function normalizeCreditAccounts(rows: CreditAccount[], accounts: Account[], timestamp: string, warnings: string[]): CreditAccount[] {
  const byAccount = new Map<string, CreditAccount>();
  const usedIds = new Set<string>();
  for (const credit of rows) {
    if (!accounts.some((account) => account.id === credit.accountId)) {
      warnings.push(`Skipped orphan credit account ${credit.id}.`);
      continue;
    }
    if (byAccount.has(credit.accountId)) {
      warnings.push(`Skipped duplicate credit account ${credit.id} for account ${credit.accountId}.`);
      continue;
    }
    const creditId = usedIds.has(credit.id) ? id("credit") : credit.id;
    usedIds.add(creditId);
    byAccount.set(credit.accountId, {
      ...credit,
      id: creditId,
      balanceCredits: normalizeCredits(finiteNumber(credit.balanceCredits, 0)),
      reservedCredits: normalizeCredits(Math.max(finiteNumber(credit.reservedCredits, 0), 0)),
      billingVersion: Math.max(Math.trunc(finiteNumber(credit.billingVersion, 0)), 0),
      billingSyncedAt: credit.billingSyncedAt ? validTimestamp(credit.billingSyncedAt, timestamp) : null,
      updatedAt: validTimestamp(credit.updatedAt, timestamp)
    });
  }
  for (const account of accounts) {
    if (!byAccount.has(account.id)) {
      warnings.push(`Created a zero-balance credit account for ${account.id}.`);
      byAccount.set(account.id, {
        id: id("credit"),
        accountId: account.id,
        balanceCredits: 0,
        reservedCredits: 0,
        billingVersion: 0,
        billingSyncedAt: null,
        updatedAt: timestamp
      });
    }
  }
  return [...byAccount.values()];
}

function normalizeUsers(rows: PlatformUser[], accountIds: Set<string>, timestamp: string, warnings: string[]): PlatformUser[] {
  const emails = new Set<string>();
  const customerAccounts = new Set<string>();
  const output: PlatformUser[] = [];
  for (const user of uniqueBy(rows, (item) => item.id, "user", warnings)) {
    const email = user.email.trim().toLowerCase();
    if (!email || emails.has(email)) {
      warnings.push(`Skipped user ${user.id} because its email is empty or duplicated.`);
      continue;
    }
    let accountId = user.accountId;
    if (user.role === "account_admin") {
      if (!accountId || !accountIds.has(accountId)) {
        warnings.push(`Skipped customer login ${user.id} because its account no longer exists.`);
        continue;
      }
      if (customerAccounts.has(accountId)) {
        warnings.push(`Skipped duplicate customer login ${user.id} for account ${accountId}.`);
        continue;
      }
      customerAccounts.add(accountId);
    } else {
      accountId = null;
    }
    emails.add(email);
    output.push({
      ...user,
      email,
      accountId,
      lastLoginAt: user.lastLoginAt ? validTimestamp(user.lastLoginAt, timestamp) : null,
      createdAt: validTimestamp(user.createdAt, timestamp),
      updatedAt: validTimestamp(user.updatedAt, timestamp)
    });
  }
  return output;
}

function normalizeSessions(rows: UserSession[], userIds: Set<string>, timestamp: string, warnings: string[]): UserSession[] {
  const hashes = new Set<string>();
  return uniqueBy(rows, (session) => session.id, "session", warnings).filter((session) => {
    if (!userIds.has(session.userId) || Date.parse(session.expiresAt) <= Date.now() || hashes.has(session.tokenHash)) {
      warnings.push(`Skipped invalid or expired session ${session.id}.`);
      return false;
    }
    hashes.add(session.tokenHash);
    session.createdAt = validTimestamp(session.createdAt, timestamp);
    session.lastSeenAt = validTimestamp(session.lastSeenAt, timestamp);
    return true;
  });
}

function normalizeProviders(rows: Provider[], timestamp: string, warnings: string[]): Provider[] {
  const slugs = new Set<string>();
  return uniqueBy(rows, (provider) => provider.id, "provider", warnings).map((provider) => {
    const baseSlug = provider.slug.trim() || `legacy-${provider.id}`;
    let slug = baseSlug;
    let suffix = 2;
    while (slugs.has(slug)) slug = `${baseSlug}-${suffix++}`;
    if (slug !== baseSlug) warnings.push(`Provider ${provider.id} was renamed to keep channel identifiers unique: ${slug}`);
    slugs.add(slug);
    return {
      ...provider,
      slug,
      commonHeaders: provider.commonHeaders ?? {},
      commonQuery: provider.commonQuery ?? {},
      config: provider.config ?? {},
      createdAt: validTimestamp(provider.createdAt, timestamp),
      updatedAt: validTimestamp(provider.updatedAt, timestamp)
    };
  });
}

function normalizeModels(rows: GatewayModel[], timestamp: string, warnings: string[]): GatewayModel[] {
  const usedIds = new Set<string>();
  return uniqueBy(rows, (model) => model.modelKey, "platform model", warnings).map((model) => {
    const modelId = usedIds.has(model.id) ? id("model") : model.id;
    if (modelId !== model.id) warnings.push(`Platform model ${model.modelKey} received a new internal ID because its legacy ID was duplicated.`);
    usedIds.add(modelId);
    return {
      ...model,
      id: modelId,
      modelKey: model.modelKey.trim(),
      createdAt: validTimestamp(model.createdAt, timestamp),
      updatedAt: validTimestamp(model.updatedAt, timestamp)
    };
  });
}

function normalizeAdapters(
  rows: ModelAdapter[],
  modelsByKey: Map<string, GatewayModel>,
  providerIds: Set<string>,
  timestamp: string,
  warnings: string[]
): ModelAdapter[] {
  const modelChannels = new Set<string>();
  const usedIds = new Set<string>();
  const output: ModelAdapter[] = [];
  for (const adapter of uniqueBy(rows, (item) => item.adapterKey, "model channel", warnings)) {
    const model = [...modelsByKey.values()].find((item) => item.id === adapter.gatewayModelId) ?? modelsByKey.get(adapter.adapterKey);
    if (!model || !providerIds.has(adapter.providerId)) {
      warnings.push(`Skipped model channel ${adapter.adapterKey} because its model/provider is missing or already bound.`);
      continue;
    }
    modelChannels.add(model.id);
    const adapterId = usedIds.has(adapter.id) ? id("adp") : adapter.id;
    usedIds.add(adapterId);
    output.push({
      ...adapter,
      id: adapterId,
      gatewayModelId: model.id,
      adapterKey: adapter.adapterKey,
      priority: adapter.priority ?? 100,
      displayName: model.displayName,
      capability: model.capability,
      enabled: adapter.enabled,
      parameterSchema: adapter.parameterSchema ?? {},
      requestMapping: adapter.requestMapping ?? {},
      responseMapping: adapter.responseMapping ?? {},
      poll: adapter.poll ?? {},
      streaming: adapter.streaming ?? {},
      rateLimit: adapter.rateLimit ?? {},
      fallback: adapter.fallback ?? {},
      createdAt: validTimestamp(adapter.createdAt, timestamp),
      updatedAt: validTimestamp(adapter.updatedAt, timestamp)
    });
  }
  return output;
}

function normalizePricingRules(
  rows: PricingRule[],
  modelsByKey: Map<string, GatewayModel>,
  timestamp: string,
  warnings: string[]
): PricingRule[] {
  const activeKeys = new Set<string>();
  const sorted = uniqueBy(rows, (rule) => rule.id, "pricing rule", warnings).sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  return sorted.flatMap((rule) => {
    const model = modelsByKey.get(rule.model);
    if (!model) {
      warnings.push(`Skipped pricing rule ${rule.id} because model ${rule.model} no longer exists.`);
      return [];
    }
    const activeKey = `${model.modelKey}:${model.capability}:${rule.modelAdapterKey ?? ""}`;
    let status = rule.status;
    if (status === "active" && activeKeys.has(activeKey)) {
      status = "disabled";
      warnings.push(`Disabled older duplicate active pricing rule ${rule.id}.`);
    }
    if (status === "active") activeKeys.add(activeKey);
    return [{
      ...rule,
      model: model.modelKey,
      capability: model.capability,
      status,
      pricingMode: rule.pricingMode ?? (model.capability === "text" ? "token" : "unit"),
      inputCreditsPerMillionTokens: finiteNumber(rule.inputCreditsPerMillionTokens, 0),
      outputCreditsPerMillionTokens: finiteNumber(rule.outputCreditsPerMillionTokens, 0),
      cachedInputCreditsPerMillionTokens: finiteNumber(rule.cachedInputCreditsPerMillionTokens, 0),
      minimumCredits: finiteNumber(rule.minimumCredits, 0),
      baseCredits: finiteNumber(rule.baseCredits, 0),
      unitCredits: finiteNumber(rule.unitCredits, 0),
      settingMultipliers: rule.settingMultipliers ?? {},
      currencyCost: finiteNumber(rule.currencyCost, 0),
      marginPercent: finiteNumber(rule.marginPercent, 0),
      metadata: rule.metadata ?? {},
      createdAt: validTimestamp(rule.createdAt, timestamp),
      updatedAt: validTimestamp(rule.updatedAt, timestamp)
    }];
  });
}

function normalizeApiTokens(
  rows: ApiToken[],
  accountIds: Set<string>,
  userIds: Set<string>,
  adapterKeys: Set<string>,
  timestamp: string,
  warnings: string[]
): ApiToken[] {
  const hashes = new Set<string>();
  const output: ApiToken[] = [];
  for (const token of uniqueBy(rows, (item) => item.id, "API token", warnings)) {
    if (!token.accountId || !accountIds.has(token.accountId) || !token.tokenHash || hashes.has(token.tokenHash)) {
      warnings.push(`Skipped orphan or duplicate API token ${token.id}.`);
      continue;
    }
    hashes.add(token.tokenHash);
    const modelAccessMode = token.modelAccessMode ?? "selected";
    const scopes = new Set([...(token.scopes ?? []), "assets:access"]);
    const allowedCapabilities = new Set(token.allowedCapabilities ?? []);
    if (modelAccessMode === "all") {
      scopes.add("image:generate");
      allowedCapabilities.add("image");
    }
    output.push({
      ...token,
      createdByAdminId: token.createdByAdminId && userIds.has(token.createdByAdminId) ? token.createdByAdminId : null,
      createdBySnapshot: token.createdBySnapshot ?? {},
      scopes: [...scopes],
      modelAccessMode,
      allowedAdapterKeys: (token.allowedAdapterKeys ?? []).filter((key) => adapterKeys.has(key)),
      allowedCapabilities: [...allowedCapabilities],
      assetLibraryAccessMode: token.assetLibraryAccessMode ?? "all",
      allowedAssetLibraryKeys: token.allowedAssetLibraryKeys ?? [],
      rateLimit: token.rateLimit ?? {},
      budget: token.budget ?? {},
      ipAllowlist: token.ipAllowlist ?? [],
      expiresAt: token.expiresAt ? validTimestamp(token.expiresAt, timestamp) : null,
      lastUsedAt: token.lastUsedAt ? validTimestamp(token.lastUsedAt, timestamp) : null,
      revokedAt: token.revokedAt ? validTimestamp(token.revokedAt, timestamp) : null,
      createdAt: validTimestamp(token.createdAt, timestamp),
      updatedAt: validTimestamp(token.updatedAt, timestamp)
    });
  }
  return output;
}

function normalizeRequestLogs(
  rows: ApiRequestLog[],
  accountIds: Set<string>,
  tokensById: Map<string, ApiToken>,
  pricingRuleIds: Set<string>,
  groupIds: Set<string>,
  timestamp: string,
  warnings: string[]
): ApiRequestLog[] {
  const publicRequestIds = new Set<string>();
  const idempotencyKeys = new Set<string>();
  const output: ApiRequestLog[] = [];
  for (const request of uniqueBy(rows, (item) => item.id, "request log", warnings)) {
    const token = request.apiTokenId ? tokensById.get(request.apiTokenId) : undefined;
    if (!accountIds.has(request.accountId) || request.apiTokenId !== null && (!token || token.accountId !== request.accountId)) {
      warnings.push(`Skipped orphan request log ${request.id}.`);
      continue;
    }
    let requestId = request.requestId || request.id;
    if (publicRequestIds.has(requestId)) requestId = `${requestId}:legacy:${request.id}`;
    publicRequestIds.add(requestId);
    let idempotencyKey = request.idempotencyKey ?? null;
    const scopedIdempotencyKey = idempotencyKey ? `${request.apiTokenId}:${idempotencyKey}` : null;
    if (scopedIdempotencyKey && idempotencyKeys.has(scopedIdempotencyKey)) idempotencyKey = null;
    if (scopedIdempotencyKey && idempotencyKey) idempotencyKeys.add(scopedIdempotencyKey);
    output.push({
      ...request,
      requestId,
      clientRequestId: request.clientRequestId ?? null,
      idempotencyKey,
      generationTaskId: request.generationTaskId ?? null,
      assetLibraryId: request.assetLibraryId ?? null,
      assetLibraryKey: request.assetLibraryKey ?? null,
      assetAction: request.assetAction ?? null,
      estimatedCredits: finiteNumber(request.estimatedCredits, 0),
      capturedCredits: finiteNumber(request.capturedCredits, 0),
      inputTokens: finiteNumber(request.inputTokens, 0),
      outputTokens: finiteNumber(request.outputTokens, 0),
      cachedInputTokens: finiteNumber(request.cachedInputTokens, 0),
      usageSource: request.usageSource ?? null,
      pricingRuleId: request.pricingRuleId && pricingRuleIds.has(request.pricingRuleId) ? request.pricingRuleId : null,
      billingGroupId: request.billingGroupId && groupIds.has(request.billingGroupId) ? request.billingGroupId : null,
      billingMultiplier: positiveNumber(request.billingMultiplier, 1),
      requestBytes: finiteNumber(request.requestBytes, 0),
      responseBytes: finiteNumber(request.responseBytes, 0),
      durationMs: finiteNumber(request.durationMs, 0),
      userAgent: request.userAgent ?? null,
      errorCode: request.errorCode ?? null,
      errorMessage: request.errorMessage ?? null,
      metadata: request.metadata ?? {},
      createdAt: validTimestamp(request.createdAt, timestamp),
      updatedAt: validTimestamp(request.updatedAt, timestamp)
    });
  }
  return output;
}

function normalizeTasks(
  rows: GenerationTask[],
  accountIds: Set<string>,
  tokensById: Map<string, ApiToken>,
  requestIds: Set<string>,
  pricingRuleIds: Set<string>,
  groupIds: Set<string>,
  adapterKeys: Set<string>,
  timestamp: string,
  warnings: string[]
): GenerationTask[] {
  return uniqueBy(rows, (task) => task.id, "generation task", warnings).flatMap((task) => {
    if (!accountIds.has(task.accountId)) {
      warnings.push(`Skipped orphan generation task ${task.id}.`);
      return [];
    }
    const token = task.apiTokenId ? tokensById.get(task.apiTokenId) : null;
    return [{
      ...task,
      apiTokenId: token?.accountId === task.accountId ? token.id : null,
      apiRequestId: task.apiRequestId && requestIds.has(task.apiRequestId) ? task.apiRequestId : null,
      modelAdapterKey: task.modelAdapterKey && adapterKeys.has(task.modelAdapterKey) ? task.modelAdapterKey : null,
      providerTaskId: task.providerTaskId ?? null,
      requestPayload: task.requestPayload ?? {},
      responsePayload: task.responsePayload ?? null,
      outputs: task.outputs ?? [],
      errorCode: task.errorCode ?? null,
      errorMessage: task.errorMessage ?? null,
      estimatedCredits: finiteNumber(task.estimatedCredits, 0),
      capturedCredits: finiteNumber(task.capturedCredits, 0),
      inputTokens: finiteNumber(task.inputTokens, 0),
      outputTokens: finiteNumber(task.outputTokens, 0),
      cachedInputTokens: finiteNumber(task.cachedInputTokens, 0),
      usageSource: task.usageSource ?? null,
      pricingRuleId: task.pricingRuleId && pricingRuleIds.has(task.pricingRuleId) ? task.pricingRuleId : null,
      billingGroupId: task.billingGroupId && groupIds.has(task.billingGroupId) ? task.billingGroupId : null,
      billingMultiplier: positiveNumber(task.billingMultiplier, 1),
      billingLedgerId: task.billingLedgerId ?? null,
      pollCount: finiteNumber(task.pollCount, 0),
      nextPollAt: task.nextPollAt ? validTimestamp(task.nextPollAt, timestamp) : null,
      startedAt: task.startedAt ? validTimestamp(task.startedAt, timestamp) : null,
      finishedAt: task.finishedAt ? validTimestamp(task.finishedAt, timestamp) : null,
      createdAt: validTimestamp(task.createdAt, timestamp),
      updatedAt: validTimestamp(task.updatedAt, timestamp)
    }];
  });
}

function normalizeLedger(
  rows: DatabaseImportSnapshot["creditLedger"],
  creditAccounts: CreditAccount[],
  accountIds: Set<string>,
  tokensById: Map<string, ApiToken>,
  requestIds: Set<string>,
  tasksById: Map<string, GenerationTask>,
  timestamp: string,
  warnings: string[]
): {
  entries: Array<Omit<CreditLedgerEntry, "sequence">>;
  monthlySummaries: BillingMonthlySummary[];
} {
  type LedgerRow = Omit<CreditLedgerEntry, "sequence">;
  type LedgerDraft = {
    row: LedgerRow;
    sourceOrder: number;
    hasReservedDelta: boolean;
  };

  const keys = new Set<string>();
  const ledgerIds = new Set<string>();
  const taskIds = new Set(tasksById.keys());
  const drafts = uniqueBy(rows, (entry) => entry.id, "credit ledger entry", warnings).flatMap<LedgerDraft>((entry, sourceOrder) => {
    if (!accountIds.has(entry.accountId)) {
      warnings.push(`Skipped orphan credit ledger entry ${entry.id}.`);
      return [];
    }
    if (!isLedgerEntryType(entry.entryType)) {
      warnings.push(`Skipped credit ledger entry ${entry.id} because its type is invalid.`);
      return [];
    }
    let idempotencyKey = entry.idempotencyKey || `legacy:${entry.id}`;
    if (keys.has(idempotencyKey)) idempotencyKey = `${idempotencyKey}:legacy:${entry.id}`;
    keys.add(idempotencyKey);
    ledgerIds.add(entry.id);
    const token = entry.apiTokenId ? tokensById.get(entry.apiTokenId) : null;
    const sourceTaskId = nonEmptyString(entry.taskId);
    const sourceApiRequestId = nonEmptyString(entry.apiRequestId);
    const taskId = entry.taskId && taskIds.has(entry.taskId) ? entry.taskId : null;
    const apiRequestId = entry.apiRequestId && requestIds.has(entry.apiRequestId) ? entry.apiRequestId : null;
    const status = isLedgerStatus(entry.status) ? entry.status : "applied";
    const createdAt = validTimestamp(entry.createdAt, timestamp);
    let amountCredits = normalizeCredits(finiteNumber(entry.amountCredits, 0));
    if (entry.entryType !== "adjustment" && amountCredits < 0) {
      warnings.push(`Credit ledger entry ${entry.id} had a negative amount and was normalized to zero.`);
      amountCredits = 0;
    }
    const suppliedBalanceDelta = finiteOptionalNumber(entry.balanceDeltaCredits);
    const suppliedReservedDelta = finiteOptionalNumber(entry.reservedDeltaCredits);
    const transactionId = nonEmptyString(entry.transactionId) ?? sourceApiRequestId ?? sourceTaskId ?? entry.id;
    const balanceDeltaCredits = normalizeCredits(
      suppliedBalanceDelta ?? (entry.entryType === "adjustment" ? amountCredits : entry.entryType === "capture" ? -amountCredits : 0)
    );
    return [{
      row: {
        id: entry.id,
        transactionId,
        accountId: entry.accountId,
        taskId,
        apiTokenId: token?.accountId === entry.accountId ? token.id : null,
        apiRequestId,
        entryType: entry.entryType,
        amountCredits,
        balanceDeltaCredits,
        reservedDeltaCredits: normalizeCredits(suppliedReservedDelta ?? 0),
        balanceAfterCredits: null,
        reservedAfterCredits: null,
        accountVersion: null,
        status,
        idempotencyKey,
        reason: entry.reason || "legacy import",
        metadata: entry.metadata ?? {},
        appliedAt: status === "applied" ? validTimestamp(entry.appliedAt, createdAt) : null,
        attemptCount: Math.max(Math.trunc(finiteNumber(entry.attemptCount, status === "applied" ? 1 : 0)), 0),
        lastError: nonEmptyString(entry.lastError),
        createdAt,
        updatedAt: validTimestamp(entry.updatedAt, timestamp)
      },
      sourceOrder,
      hasReservedDelta: suppliedReservedDelta != null
    }];
  });

  const transactionReserved = new Map<string, bigint>();
  for (const draft of [...drafts].sort(compareLedgerDrafts)) {
    const { row } = draft;
    const amount = creditsToNanos(row.amountCredits);
    const transactionKey = `${row.accountId}:${row.transactionId}`;
    const currentReserved = transactionReserved.get(transactionKey) ?? 0n;
    if (!draft.hasReservedDelta) {
      let delta = 0n;
      if (row.entryType === "reserve") delta = amount;
      if (row.entryType === "release") delta = -amount;
      if (row.entryType === "capture") {
        if (currentReserved > 0n) {
          delta = -currentReserved;
        } else {
          const estimated = row.taskId ? creditsToNanos(tasksById.get(row.taskId)?.estimatedCredits ?? row.amountCredits) : amount;
          delta = -minBigInt(amount, estimated < 0n ? 0n : estimated);
        }
      }
      row.reservedDeltaCredits = nanosToCredits(delta);
    }
    if (row.status === "applied" || row.status === "pending") {
      const nextReserved = currentReserved + creditsToNanos(row.reservedDeltaCredits);
      transactionReserved.set(transactionKey, nextReserved > 0n ? nextReserved : 0n);
    }
  }

  let syntheticOrder = -10_000;
  for (const credit of creditAccounts) {
    const accountDrafts = drafts.filter((draft) => draft.row.accountId === credit.accountId && draft.row.status === "applied");
    const ordered = [...accountDrafts].sort(compareLedgerDrafts);
    const targetBalance = creditsToNanos(credit.balanceCredits);
    const targetReserved = creditsToNanos(credit.reservedCredits);
    const balanceTotal = ordered.reduce((total, draft) => total + creditsToNanos(draft.row.balanceDeltaCredits), 0n);
    let reservedTotal = 0n;
    let minimumReserved = 0n;
    for (const draft of ordered) {
      reservedTotal += creditsToNanos(draft.row.reservedDeltaCredits);
      if (reservedTotal < minimumReserved) minimumReserved = reservedTotal;
    }

    const earliest = ordered[0]?.row.createdAt ?? credit.updatedAt;
    const latest = ordered.at(-1)?.row.createdAt ?? credit.updatedAt;
    const openingBalance = targetBalance - balanceTotal;
    const openingReserved = maxBigInt(0n, targetReserved - reservedTotal, -minimumReserved);
    const closingRelease = openingReserved + reservedTotal - targetReserved;

    if (openingReserved > 0n) {
      drafts.push(makeSyntheticLedgerDraft({
        accountId: credit.accountId,
        entryType: "reserve",
        amountNanos: openingReserved,
        balanceDeltaNanos: 0n,
        reservedDeltaNanos: openingReserved,
        keyStem: "opening-reserve",
        reason: "JSON 导入期初冻结",
        createdAt: shiftTimestamp(earliest, -2),
        sourceOrder: syntheticOrder++,
        ledgerIds,
        idempotencyKeys: keys
      }));
      warnings.push(`Created an opening reserved balance for ${credit.accountId} to preserve ledger history.`);
    }
    if (openingBalance !== 0n) {
      drafts.push(makeSyntheticLedgerDraft({
        accountId: credit.accountId,
        entryType: "adjustment",
        amountNanos: openingBalance,
        balanceDeltaNanos: openingBalance,
        reservedDeltaNanos: 0n,
        keyStem: "opening-balance",
        reason: "JSON 导入期初余额",
        createdAt: shiftTimestamp(earliest, -1),
        sourceOrder: syntheticOrder++,
        ledgerIds,
        idempotencyKeys: keys
      }));
      warnings.push(`Created an opening balance adjustment for ${credit.accountId} to preserve its current balance.`);
    }
    if (closingRelease > 0n) {
      drafts.push(makeSyntheticLedgerDraft({
        accountId: credit.accountId,
        entryType: "release",
        amountNanos: closingRelease,
        balanceDeltaNanos: 0n,
        reservedDeltaNanos: -closingRelease,
        keyStem: "reserved-reconciliation",
        reason: "JSON 导入冻结差额校准",
        createdAt: shiftTimestamp(latest, 1),
        sourceOrder: 10_000 + syntheticOrder++,
        ledgerIds,
        idempotencyKeys: keys
      }));
      warnings.push(`Created a reserved balance reconciliation entry for ${credit.accountId}.`);
    }
  }

  const states = new Map<string, { balance: bigint; reserved: bigint; version: number }>();
  const orderedDrafts = [...drafts].sort(compareLedgerDrafts);
  for (const draft of orderedDrafts) {
    if (draft.row.status !== "applied") continue;
    const state = states.get(draft.row.accountId) ?? { balance: 0n, reserved: 0n, version: 0 };
    state.balance += creditsToNanos(draft.row.balanceDeltaCredits);
    state.reserved += creditsToNanos(draft.row.reservedDeltaCredits);
    state.version += 1;
    if (state.reserved < 0n) throw new Error(`Imported ledger produced a negative reserved balance for ${draft.row.accountId}.`);
    draft.row.balanceAfterCredits = nanosToCredits(state.balance);
    draft.row.reservedAfterCredits = nanosToCredits(state.reserved);
    draft.row.accountVersion = state.version;
    states.set(draft.row.accountId, state);
  }

  for (const credit of creditAccounts) {
    const state = states.get(credit.accountId) ?? { balance: 0n, reserved: 0n, version: 0 };
    if (state.balance !== creditsToNanos(credit.balanceCredits) || state.reserved !== creditsToNanos(credit.reservedCredits)) {
      throw new Error(`Imported ledger does not match the credit account snapshot for ${credit.accountId}.`);
    }
    credit.billingVersion = state.version;
    credit.billingSyncedAt = timestamp;
  }

  const summaryMap = new Map<string, { accountId: string; period: string; entryCount: number; capturedNanos: bigint }>();
  for (const draft of orderedDrafts) {
    const { row } = draft;
    if (row.status !== "applied" || !row.appliedAt) continue;
    const period = new Date(row.appliedAt).toISOString().slice(0, 7);
    const key = `${row.accountId}:${period}`;
    const summary = summaryMap.get(key) ?? { accountId: row.accountId, period, entryCount: 0, capturedNanos: 0n };
    summary.entryCount += 1;
    if (row.entryType === "capture") summary.capturedNanos += creditsToNanos(row.amountCredits);
    summaryMap.set(key, summary);
  }

  return {
    entries: orderedDrafts.map(({ row }) => row),
    monthlySummaries: [...summaryMap.values()].map((summary) => ({
      accountId: summary.accountId,
      period: summary.period,
      entryCount: summary.entryCount,
      capturedCredits: nanosToCredits(summary.capturedNanos),
      createdAt: timestamp,
      updatedAt: timestamp
    }))
  };
}

function makeSyntheticLedgerDraft(input: {
  accountId: string;
  entryType: CreditLedgerEntry["entryType"];
  amountNanos: bigint;
  balanceDeltaNanos: bigint;
  reservedDeltaNanos: bigint;
  keyStem: string;
  reason: string;
  createdAt: string;
  sourceOrder: number;
  ledgerIds: Set<string>;
  idempotencyKeys: Set<string>;
}): {
  row: Omit<CreditLedgerEntry, "sequence">;
  sourceOrder: number;
  hasReservedDelta: boolean;
} {
  const idStem = `ledger_json_import_${input.keyStem}_${input.accountId}`;
  const keyStem = `json-import:${input.keyStem}:${input.accountId}`;
  const ledgerId = uniqueValue(idStem, input.ledgerIds);
  const idempotencyKey = uniqueValue(keyStem, input.idempotencyKeys);
  return {
    row: {
      id: ledgerId,
      transactionId: `json-import:${input.accountId}`,
      accountId: input.accountId,
      taskId: null,
      apiTokenId: null,
      apiRequestId: null,
      entryType: input.entryType,
      amountCredits: nanosToCredits(input.amountNanos),
      balanceDeltaCredits: nanosToCredits(input.balanceDeltaNanos),
      reservedDeltaCredits: nanosToCredits(input.reservedDeltaNanos),
      balanceAfterCredits: null,
      reservedAfterCredits: null,
      accountVersion: null,
      status: "applied",
      idempotencyKey,
      reason: input.reason,
      metadata: { source: "json_import" },
      appliedAt: input.createdAt,
      attemptCount: 1,
      lastError: null,
      createdAt: input.createdAt,
      updatedAt: input.createdAt
    },
    sourceOrder: input.sourceOrder,
    hasReservedDelta: true
  };
}

function compareLedgerDrafts(
  left: { row: Pick<CreditLedgerEntry, "createdAt" | "id">; sourceOrder: number },
  right: { row: Pick<CreditLedgerEntry, "createdAt" | "id">; sourceOrder: number }
): number {
  return Date.parse(left.row.createdAt) - Date.parse(right.row.createdAt) || left.sourceOrder - right.sourceOrder || left.row.id.localeCompare(right.row.id);
}

function uniqueValue(stem: string, used: Set<string>): string {
  let value = stem;
  let suffix = 2;
  while (used.has(value)) value = `${stem}:${suffix++}`;
  used.add(value);
  return value;
}

function shiftTimestamp(value: string, milliseconds: number): string {
  return new Date(Date.parse(value) + milliseconds).toISOString();
}

function minBigInt(left: bigint, right: bigint): bigint {
  return left < right ? left : right;
}

function maxBigInt(...values: bigint[]): bigint {
  return values.reduce((maximum, value) => (value > maximum ? value : maximum));
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function finiteOptionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isLedgerEntryType(value: unknown): value is CreditLedgerEntry["entryType"] {
  return value === "reserve" || value === "capture" || value === "release" || value === "adjustment";
}

function isLedgerStatus(value: unknown): value is CreditLedgerEntry["status"] {
  return value === "pending" || value === "applied" || value === "ignored" || value === "failed";
}

function normalizeUsage(
  rows: UsageBucket[],
  accountIds: Set<string>,
  tokensById: Map<string, ApiToken>,
  timestamp: string,
  warnings: string[]
): UsageBucket[] {
  const buckets = new Map<string, UsageBucket>();
  const usedIds = new Set<string>();
  for (const bucket of rows) {
    const token = tokensById.get(bucket.apiTokenId);
    if (!accountIds.has(bucket.accountId) || token?.accountId !== bucket.accountId) {
      warnings.push(`Skipped orphan usage bucket ${bucket.id}.`);
      continue;
    }
    const key = `${bucket.apiTokenId}:${bucket.bucketType}:${bucket.bucketKey}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.requestCount += finiteNumber(bucket.requestCount, 0);
      existing.reservedCredits += finiteNumber(bucket.reservedCredits, 0);
      existing.capturedCredits += finiteNumber(bucket.capturedCredits, 0);
      existing.updatedAt = laterTimestamp(existing.updatedAt, bucket.updatedAt, timestamp);
      warnings.push(`Merged duplicate usage bucket ${bucket.id}.`);
      continue;
    }
    const bucketId = usedIds.has(bucket.id) ? id("usage") : bucket.id;
    usedIds.add(bucketId);
    buckets.set(key, {
      ...bucket,
      id: bucketId,
      requestCount: finiteNumber(bucket.requestCount, 0),
      reservedCredits: finiteNumber(bucket.reservedCredits, 0),
      capturedCredits: finiteNumber(bucket.capturedCredits, 0),
      createdAt: validTimestamp(bucket.createdAt, timestamp),
      updatedAt: validTimestamp(bucket.updatedAt, timestamp)
    });
  }
  return [...buckets.values()];
}

function uniqueBy<T>(rows: T[], key: (row: T) => string, label: string, warnings: string[]): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const value = key(row);
    if (!value || seen.has(value)) {
      warnings.push(`Skipped duplicate or empty ${label} key: ${value || "<empty>"}.`);
      return false;
    }
    seen.add(value);
    return true;
  });
}

function validTimestamp(value: string | null | undefined, fallback: string): string {
  return value && Number.isFinite(Date.parse(value)) ? value : fallback;
}

function laterTimestamp(left: string, right: string, fallback: string): string {
  const leftValue = Date.parse(validTimestamp(left, fallback));
  const rightValue = Date.parse(validTimestamp(right, fallback));
  return leftValue >= rightValue ? validTimestamp(left, fallback) : validTimestamp(right, fallback);
}

function finiteNumber(value: number | null | undefined, fallback: number): number {
  return Number.isFinite(value) ? Number(value) : fallback;
}

function positiveNumber(value: number | null | undefined, fallback: number): number {
  const normalized = finiteNumber(value, fallback);
  return normalized > 0 ? normalized : fallback;
}

function parseOptions(args: string[]): ImportOptions {
  let file = resolve("data/gateway-store.json");
  let force = false;
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--file") {
      const value = args[index + 1];
      if (!value) throw new Error("--file requires a path.");
      file = resolve(value);
      index += 1;
    } else if (argument === "--force") {
      force = true;
    } else if (argument === "--dry-run") {
      dryRun = true;
    } else if (argument === "--help" || argument === "-h") {
      console.log("Usage: npm run db:import-json -- [--file data/gateway-store.json] [--dry-run] [--force]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return { file, force, dryRun };
}

function printSummary(label: string, snapshot: DatabaseImportSnapshot, warnings: string[]) {
  console.log(`${label}:`);
  for (const [name, rows] of Object.entries(snapshot)) console.log(`  ${name}: ${rows.length}`);
  if (warnings.length) {
    console.warn(`Warnings (${warnings.length}):`);
    for (const warning of warnings) console.warn(`  - ${warning}`);
  }
}

function redactDatabaseUrl(databaseUrl: string): string {
  if (databaseUrl.startsWith("pglite://")) return databaseUrl;
  try {
    const url = new URL(databaseUrl);
    if (url.password) url.password = "***";
    return url.toString();
  } catch {
    return "configured database";
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
