import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex
} from "drizzle-orm/pg-core";
import type {
  AccountStatus,
  AdminRole,
  AssetConversionStatus,
  AssetConversionType,
  AssetLibraryReadiness,
  AssetPreparationState,
  BillingMode,
  BillingStatus,
  Capability,
  CustomerGroupStatus,
  FailureRecord,
  ModelAccessMode,
  ProviderStatus,
  PricingRule,
  TaskStatus,
  TaskStage,
  TokenStatus,
  UserStatus
} from "../domain/types.js";

const createdAt = () => timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow();
const credits = (name: string) => numeric(name, { precision: 24, scale: 9, mode: "number" }).notNull().default(0);
const jsonObject = <T extends Record<string, unknown>>(name: string) => jsonb(name).$type<T>().notNull().default(sql`'{}'::jsonb`);

export const accountStatusEnum = pgEnum("account_status", ["active", "suspended", "deleted"] as const satisfies readonly AccountStatus[]);
export const billingModeEnum = pgEnum("billing_mode", ["prepaid", "postpaid"] as const satisfies readonly BillingMode[]);
export const capabilityEnum = pgEnum("capability", ["text", "image", "video"] as const satisfies readonly Capability[]);
export const providerStatusEnum = pgEnum("provider_status", ["available", "degraded", "disabled"] as const satisfies readonly ProviderStatus[]);
export const tokenStatusEnum = pgEnum("token_status", ["active", "revoked", "expired"] as const satisfies readonly TokenStatus[]);
export const modelAccessModeEnum = pgEnum("model_access_mode", ["all", "selected"] as const satisfies readonly ModelAccessMode[]);
export const adminRoleEnum = pgEnum("admin_role", ["super_admin", "ops_admin", "account_admin"] as const satisfies readonly AdminRole[]);
export const userStatusEnum = pgEnum("user_status", ["active", "disabled"] as const satisfies readonly UserStatus[]);
export const customerGroupStatusEnum = pgEnum("customer_group_status", ["active", "disabled"] as const satisfies readonly CustomerGroupStatus[]);
export const taskStatusEnum = pgEnum("task_status", ["queued", "processing", "completed", "failed", "expired"] as const satisfies readonly TaskStatus[]);
export const billingStatusEnum = pgEnum("billing_status", ["none", "reserved", "captured", "released"] as const satisfies readonly BillingStatus[]);
export const pricingModeEnum = pgEnum("pricing_mode", ["token", "unit"]);
export const pricingStatusEnum = pgEnum("pricing_status", ["active", "disabled"]);
export const billingUnitEnum = pgEnum("billing_unit", ["request", "image", "second", "minute", "text_1k"]);
export const requestProtocolEnum = pgEnum("request_protocol", ["openai", "anthropic", "gateway", "asset"]);
export const requestStatusEnum = pgEnum("request_status", ["received", "processing", "completed", "failed", "rejected"]);
export const usageSourceEnum = pgEnum("usage_source", ["provider", "estimated"]);
export const ledgerEntryTypeEnum = pgEnum("ledger_entry_type", ["reserve", "capture", "release", "adjustment"]);
export const ledgerStatusEnum = pgEnum("ledger_status", ["pending", "applied", "ignored", "failed"]);
export const usageBucketTypeEnum = pgEnum("usage_bucket_type", ["minute", "day", "month"]);
export const providerAuthModeEnum = pgEnum("provider_auth_mode", [
  "bearer",
  "api_key_header",
  "api_key_query",
  "basic",
  "custom_headers",
  "tencent_tc3",
  "aliyun_ak",
  "volcengine_ak",
  "none"
]);
export const httpMethodEnum = pgEnum("http_method", ["GET", "POST"]);

export const customerGroups = pgTable(
  "customer_groups",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    billingMultiplier: numeric("billing_multiplier", { precision: 12, scale: 6, mode: "number" }).notNull().default(1),
    status: customerGroupStatusEnum("status").notNull().default("active"),
    description: text("description").notNull().default(""),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [
    uniqueIndex("customer_groups_name_unique").on(sql`lower(${table.name})`),
    check("customer_groups_multiplier_positive", sql`${table.billingMultiplier} > 0`)
  ]
);

export const accounts = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    type: text("type").notNull().default("customer"),
    status: accountStatusEnum("status").notNull().default("active"),
    billingMode: billingModeEnum("billing_mode").notNull().default("prepaid"),
    billingGroupId: text("billing_group_id").references(() => customerGroups.id, { onDelete: "set null" }),
    metadata: jsonObject<Record<string, unknown>>("metadata"),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [index("accounts_status_idx").on(table.status), index("accounts_billing_group_idx").on(table.billingGroupId)]
);

export const creditAccounts = pgTable(
  "credit_accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
    balanceCredits: credits("balance_credits"),
    reservedCredits: credits("reserved_credits"),
    billingVersion: bigint("billing_version", { mode: "number" }).notNull().default(0),
    billingSyncedAt: timestamp("billing_synced_at", { withTimezone: true, mode: "string" }),
    updatedAt: updatedAt()
  },
  (table) => [
    uniqueIndex("credit_accounts_account_unique").on(table.accountId),
    check("credit_accounts_reserved_nonnegative", sql`${table.reservedCredits} >= 0`)
  ]
);

export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    passwordHash: text("password_hash").notNull(),
    role: adminRoleEnum("role").notNull(),
    accountId: text("account_id").references(() => accounts.id, { onDelete: "restrict" }),
    status: userStatusEnum("status").notNull().default("active"),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true, mode: "string" }),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [
    uniqueIndex("users_email_unique").on(table.email),
    uniqueIndex("users_one_customer_login_unique").on(table.accountId).where(sql`${table.role} = 'account_admin'`),
    index("users_account_idx").on(table.accountId),
    check("users_customer_account_required", sql`${table.role} <> 'account_admin' OR ${table.accountId} IS NOT NULL`)
  ]
);

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
    createdAt: createdAt(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: "string" }).notNull().defaultNow()
  },
  (table) => [uniqueIndex("sessions_token_hash_unique").on(table.tokenHash), index("sessions_user_idx").on(table.userId), index("sessions_expiry_idx").on(table.expiresAt)]
);

export const providers = pgTable(
  "providers",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    baseUrl: text("base_url").notNull(),
    authMode: providerAuthModeEnum("auth_mode").notNull(),
    secretRef: text("secret_ref").notNull().default(""),
    commonHeaders: jsonObject<Record<string, string>>("common_headers"),
    commonQuery: jsonObject<Record<string, string>>("common_query"),
    config: jsonObject<Record<string, unknown>>("config"),
    status: providerStatusEnum("status").notNull().default("available"),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [uniqueIndex("providers_slug_unique").on(table.slug), index("providers_status_idx").on(table.status)]
);

export const assetLibraries = pgTable(
  "asset_libraries",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    projectKey: text("project_key").notNull(),
    providerId: text("provider_id").notNull().references(() => providers.id, { onDelete: "restrict" }),
    upstreamProjectName: text("upstream_project_name"),
    providerType: text("provider_type").notNull().default("legacy"),
    providerScope: text("provider_scope"),
    config: jsonObject<Record<string, unknown>>("config"),
    enabled: boolean("enabled").notNull().default(true),
    description: text("description").notNull().default(""),
    upstreamGroupId: text("upstream_group_id"),
    readiness: text("readiness").$type<AssetLibraryReadiness>().notNull().default("pending"),
    readinessError: text("readiness_error"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true, mode: "string" }),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [
    uniqueIndex("asset_libraries_project_key_unique").on(table.projectKey),
    index("asset_libraries_provider_idx").on(table.providerId),
    index("asset_libraries_enabled_idx").on(table.enabled),
    index("asset_libraries_readiness_idx").on(table.readiness),
    check("asset_libraries_readiness_valid", sql`${table.readiness} in ('pending', 'ready', 'error', 'disabled')`)
  ]
);

export const assetConversions = pgTable(
  "asset_conversions",
  {
    id: text("id").primaryKey(),
    assetLibraryId: text("asset_library_id").notNull().references(() => assetLibraries.id, { onDelete: "cascade" }),
    assetType: text("asset_type").$type<AssetConversionType>().notNull(),
    sourceUrl: text("source_url").notNull(),
    sourceFingerprint: text("source_fingerprint").notNull(),
    upstreamAssetId: text("upstream_asset_id"),
    status: text("status").$type<AssetConversionStatus>().notNull().default("pending"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    failureRecords: jsonb("failure_records").$type<FailureRecord[]>().notNull().default(sql`'[]'::jsonb`),
    attemptCount: integer("attempt_count").notNull().default(0),
    leaseOwner: text("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true, mode: "string" }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true, mode: "string" }),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [
    uniqueIndex("asset_conversions_source_unique")
      .on(table.assetLibraryId, table.assetType, table.sourceFingerprint)
      .where(sql`${table.status} <> 'failed'`),
    index("asset_conversions_status_lease_idx").on(table.status, table.leaseUntil),
    index("asset_conversions_upstream_asset_idx").on(table.upstreamAssetId),
    check("asset_conversions_type_valid", sql`${table.assetType} in ('Image', 'Video', 'Audio')`),
    check("asset_conversions_status_valid", sql`${table.status} in ('pending', 'processing', 'active', 'failed')`)
  ]
);

export const gatewayModels = pgTable(
  "gateway_models",
  {
    id: text("id").primaryKey(),
    modelKey: text("model_key").notNull().unique("gateway_models_key_unique"),
    displayName: text("display_name").notNull(),
    capability: capabilityEnum("capability").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [index("gateway_models_catalog_idx").on(table.capability, table.enabled)]
);

export const modelAdapters = pgTable(
  "model_adapters",
  {
    id: text("id").primaryKey(),
    gatewayModelId: text("gateway_model_id").notNull().references(() => gatewayModels.id, { onDelete: "cascade" }),
    providerId: text("provider_id").notNull().references(() => providers.id, { onDelete: "restrict" }),
    assetLibraryId: text("asset_library_id").references(() => assetLibraries.id, { onDelete: "restrict" }),
    adapterKey: text("adapter_key").notNull(),
    priority: integer("priority").notNull().default(100),
    modelKey: text("model_key").notNull(),
    displayName: text("display_name").notNull(),
    capability: capabilityEnum("capability").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    endpoint: text("endpoint").notNull(),
    method: httpMethodEnum("method").notNull().default("POST"),
    parameterSchema: jsonObject<Record<string, unknown>>("parameter_schema"),
    requestMapping: jsonObject<Record<string, unknown>>("request_mapping"),
    responseMapping: jsonObject<Record<string, unknown>>("response_mapping"),
    poll: jsonObject<Record<string, unknown>>("poll"),
    streaming: jsonObject<{ mode?: "real" | "pseudo" }>("streaming"),
    rateLimit: jsonObject<Record<string, unknown>>("rate_limit"),
    fallback: jsonObject<Record<string, unknown>>("fallback"),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [
    index("model_adapters_gateway_model_idx").on(table.gatewayModelId),
    uniqueIndex("model_adapters_key_unique").on(table.adapterKey),
    index("model_adapters_provider_idx").on(table.providerId),
    index("model_adapters_asset_library_idx").on(table.assetLibraryId)
  ]
);

export const pricingRules = pgTable(
  "pricing_rules",
  {
    modelAdapterKey: text("model_adapter_key"),
    id: text("id").primaryKey(),
    model: text("model").notNull().references(() => gatewayModels.modelKey, { onDelete: "cascade", onUpdate: "cascade" }),
    capability: capabilityEnum("capability").notNull(),
    pricingMode: pricingModeEnum("pricing_mode").notNull(),
    inputCreditsPerMillionTokens: credits("input_credits_per_million_tokens"),
    outputCreditsPerMillionTokens: credits("output_credits_per_million_tokens"),
    cachedInputCreditsPerMillionTokens: credits("cached_input_credits_per_million_tokens"),
    minimumCredits: credits("minimum_credits"),
    billingUnit: billingUnitEnum("billing_unit").notNull(),
    baseCredits: credits("base_credits"),
    unitCredits: credits("unit_credits"),
    settingMultipliers: jsonObject<Record<string, unknown>>("setting_multipliers"),
    currencyCost: credits("currency_cost"),
    marginPercent: numeric("margin_percent", { precision: 12, scale: 6, mode: "number" }).notNull().default(0),
    status: pricingStatusEnum("status").notNull().default("active"),
    metadata: jsonObject<Record<string, unknown>>("metadata"),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [
    uniqueIndex("pricing_rules_one_active_unique").on(table.model, table.capability).where(sql`${table.status} = 'active' AND ${table.modelAdapterKey} IS NULL`),
    uniqueIndex("pricing_rules_route_active_unique").on(table.modelAdapterKey).where(sql`${table.status} = 'active' AND ${table.modelAdapterKey} IS NOT NULL`),
    index("pricing_rules_model_idx").on(table.model, table.capability, table.status)
  ]
);

export const apiTokens = pgTable(
  "api_tokens",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
    createdByAdminId: text("created_by_admin_id").references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    tokenHash: text("token_hash").notNull(),
    createdBySnapshot: jsonObject<Record<string, unknown>>("created_by_snapshot"),
    scopes: text("scopes").array().notNull().default(sql`ARRAY[]::text[]`),
    modelAccessMode: modelAccessModeEnum("model_access_mode").notNull().default("selected"),
    allowedAdapterKeys: text("allowed_adapter_keys").array().notNull().default(sql`ARRAY[]::text[]`),
    allowedCapabilities: text("allowed_capabilities").array().$type<Capability[]>().notNull().default(sql`ARRAY[]::text[]`),
    assetLibraryAccessMode: modelAccessModeEnum("asset_library_access_mode").notNull().default("all"),
    allowedAssetLibraryKeys: text("allowed_asset_library_keys").array().notNull().default(sql`ARRAY[]::text[]`),
    rateLimit: jsonObject<{ rpm?: number; concurrency?: number }>("rate_limit"),
    budget: jsonObject<{ perRequestCredits?: number; dailyCredits?: number; monthlyCredits?: number }>("budget"),
    ipAllowlist: text("ip_allowlist").array().notNull().default(sql`ARRAY[]::text[]`),
    status: tokenStatusEnum("status").notNull().default("active"),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "string" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "string" }),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [
    uniqueIndex("api_tokens_hash_unique").on(table.tokenHash),
    index("api_tokens_account_idx").on(table.accountId, table.status),
    index("api_tokens_prefix_idx").on(table.tokenPrefix)
  ]
);

export const requestLogs = pgTable(
  "request_logs",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id").notNull(),
    clientRequestId: text("client_request_id"),
    idempotencyKey: text("idempotency_key"),
    accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "restrict" }),
    apiTokenId: text("api_token_id").references(() => apiTokens.id, { onDelete: "restrict" }),
    apiTokenNameSnapshot: text("api_token_name_snapshot").notNull(),
    protocol: requestProtocolEnum("protocol").notNull(),
    endpoint: text("endpoint").notNull(),
    method: text("method").notNull(),
    model: text("model"),
    provider: text("provider"),
    capability: capabilityEnum("capability"),
    assetLibraryId: text("asset_library_id").references(() => assetLibraries.id, { onDelete: "restrict" }),
    assetLibraryKey: text("asset_library_key"),
    assetAction: text("asset_action"),
    assetOperationId: text("asset_operation_id").references((): AnyPgColumn => assetOperations.id, { onDelete: "restrict" }),
    status: requestStatusEnum("status").notNull(),
    statusCode: integer("status_code").notNull(),
    generationTaskId: text("generation_task_id"),
    estimatedCredits: credits("estimated_credits"),
    capturedCredits: credits("captured_credits"),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    cachedInputTokens: bigint("cached_input_tokens", { mode: "number" }).notNull().default(0),
    usageSource: usageSourceEnum("usage_source"),
    pricingRuleId: text("pricing_rule_id").references(() => pricingRules.id, { onDelete: "set null" }),
    billingGroupId: text("billing_group_id").references(() => customerGroups.id, { onDelete: "set null" }),
    billingMultiplier: numeric("billing_multiplier", { precision: 12, scale: 6, mode: "number" }).notNull().default(1),
    requestBytes: bigint("request_bytes", { mode: "number" }).notNull().default(0),
    responseBytes: bigint("response_bytes", { mode: "number" }).notNull().default(0),
    durationMs: bigint("duration_ms", { mode: "number" }).notNull().default(0),
    sourceIp: text("source_ip").notNull(),
    userAgent: text("user_agent"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    failureRecords: jsonb("failure_records").$type<FailureRecord[]>().notNull().default(sql`'[]'::jsonb`),
    metadata: jsonObject<Record<string, unknown>>("metadata"),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [
    uniqueIndex("request_logs_request_id_unique").on(table.requestId),
    uniqueIndex("request_logs_idempotency_unique").on(table.apiTokenId, table.idempotencyKey).where(sql`${table.idempotencyKey} IS NOT NULL`),
    index("request_logs_created_cursor_idx").on(table.createdAt.desc(), table.id.desc()),
    index("request_logs_account_created_idx").on(table.accountId, table.createdAt),
    index("request_logs_account_created_cursor_idx").on(table.accountId, table.createdAt.desc(), table.id.desc()),
    index("request_logs_token_created_idx").on(table.apiTokenId, table.createdAt),
    index("request_logs_status_created_idx").on(table.status, table.createdAt),
    index("request_logs_asset_library_created_idx").on(table.assetLibraryId, table.createdAt),
    index("request_logs_asset_operation_idx").on(table.assetOperationId),
    uniqueIndex("request_logs_session_idempotency_unique").on(table.accountId, sql`(${table.metadata}->>'userId')`, table.idempotencyKey).where(sql`${table.apiTokenId} IS NULL AND ${table.idempotencyKey} IS NOT NULL`)
  ]
);

export const generationTasks = pgTable(
  "generation_tasks",
  {
    routeSnapshot: jsonb("route_snapshot").$type<Record<string, unknown> | null>(),
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "restrict" }),
    apiTokenId: text("api_token_id").references(() => apiTokens.id, { onDelete: "set null" }),
    apiRequestId: text("api_request_id").references(() => requestLogs.id, { onDelete: "set null" }),
    requestId: text("request_id").notNull(),
    taskType: capabilityEnum("task_type").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    modelAdapterKey: text("model_adapter_key"),
    status: taskStatusEnum("status").notNull(),
    stage: text("stage").$type<TaskStage>().notNull().default("direct"),
    providerTaskId: text("provider_task_id"),
    requestPayload: jsonObject<Record<string, unknown>>("request_payload"),
    responsePayload: jsonb("response_payload").$type<Record<string, unknown> | null>(),
    assetPreparation: jsonb("asset_preparation").$type<AssetPreparationState | null>(),
    workerLeaseOwner: text("worker_lease_owner"),
    workerLeaseUntil: timestamp("worker_lease_until", { withTimezone: true, mode: "string" }),
    outputs: jsonb("outputs").$type<Array<Record<string, unknown>>>().notNull().default(sql`'[]'::jsonb`),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    failureRecords: jsonb("failure_records").$type<FailureRecord[]>().notNull().default(sql`'[]'::jsonb`),
    estimatedCredits: credits("estimated_credits"),
    capturedCredits: credits("captured_credits"),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    cachedInputTokens: bigint("cached_input_tokens", { mode: "number" }).notNull().default(0),
    usageSource: usageSourceEnum("usage_source"),
    pricingRuleId: text("pricing_rule_id").references(() => pricingRules.id, { onDelete: "set null" }),
    pricingRuleSnapshot: jsonb("pricing_rule_snapshot").$type<PricingRule | null>(),
    billingGroupId: text("billing_group_id").references(() => customerGroups.id, { onDelete: "set null" }),
    billingMultiplier: numeric("billing_multiplier", { precision: 12, scale: 6, mode: "number" }).notNull().default(1),
    billingStatus: billingStatusEnum("billing_status").notNull().default("none"),
    billingLedgerId: text("billing_ledger_id"),
    pollCount: integer("poll_count").notNull().default(0),
    nextPollAt: timestamp("next_poll_at", { withTimezone: true, mode: "string" }),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "string" }),
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "string" }),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [
    index("generation_tasks_created_cursor_idx").on(table.createdAt.desc(), table.id.desc()),
    index("generation_tasks_account_created_idx").on(table.accountId, table.createdAt),
    index("generation_tasks_account_created_cursor_idx").on(table.accountId, table.createdAt.desc(), table.id.desc()),
    index("generation_tasks_status_created_cursor_idx").on(table.status, table.createdAt.desc(), table.id.desc()),
    index("generation_tasks_asset_worker_idx")
      .on(table.stage, table.nextPollAt, table.workerLeaseUntil)
      .where(sql`${table.taskType} = 'video' AND ${table.status} = 'processing' AND ${table.stage} in ('asset_preparing', 'submitting')`),
    index("generation_tasks_stale_text_idx")
      .on(table.updatedAt)
      .where(sql`${table.taskType} = 'text' AND ${table.status} = 'processing' AND ${table.billingStatus} = 'reserved'`),
    index("generation_tasks_token_created_idx").on(table.apiTokenId, table.createdAt),
    index("generation_tasks_token_provider_task_idx")
      .on(table.apiTokenId, table.providerTaskId)
      .where(sql`${table.providerTaskId} IS NOT NULL`),
    index("generation_tasks_provider_task_idx").on(table.providerTaskId),
    check("generation_tasks_stage_valid", sql`${table.stage} in ('direct', 'person_preparing', 'asset_preparing', 'submitting', 'provider_processing', 'materializing', 'submission_unknown', 'completed', 'failed', 'expired')`)
  ]
);

export const mediaArtifacts = pgTable(
  "media_artifacts",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull().references(() => generationTasks.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
    storageKey: text("storage_key").notNull().unique("media_artifacts_storage_key_unique"),
    mimeType: text("mime_type").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [index("media_artifacts_task_idx").on(table.taskId), index("media_artifacts_account_idx").on(table.accountId)]
);

export const creditLedger = pgTable(
  "credit_ledger",
  {
    id: text("id").primaryKey(),
    sequence: bigserial("sequence", { mode: "number" }).notNull(),
    transactionId: text("transaction_id").notNull(),
    accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "restrict" }),
    taskId: text("task_id").references(() => generationTasks.id, { onDelete: "set null" }),
    assetOperationId: text("asset_operation_id").references((): AnyPgColumn => assetOperations.id, { onDelete: "restrict" }),
    apiTokenId: text("api_token_id").references(() => apiTokens.id, { onDelete: "set null" }),
    apiRequestId: text("api_request_id").references(() => requestLogs.id, { onDelete: "set null" }),
    entryType: ledgerEntryTypeEnum("entry_type").notNull(),
    amountCredits: credits("amount_credits"),
    balanceDeltaCredits: credits("balance_delta_credits"),
    reservedDeltaCredits: credits("reserved_delta_credits"),
    balanceAfterCredits: numeric("balance_after_credits", { precision: 24, scale: 9, mode: "number" }),
    reservedAfterCredits: numeric("reserved_after_credits", { precision: 24, scale: 9, mode: "number" }),
    accountVersion: bigint("account_version", { mode: "number" }),
    status: ledgerStatusEnum("status").notNull().default("applied"),
    idempotencyKey: text("idempotency_key").notNull(),
    reason: text("reason").notNull(),
    metadata: jsonObject<Record<string, unknown>>("metadata"),
    appliedAt: timestamp("applied_at", { withTimezone: true, mode: "string" }),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastError: text("last_error"),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [
    uniqueIndex("credit_ledger_idempotency_unique").on(table.idempotencyKey),
    uniqueIndex("credit_ledger_sequence_unique").on(table.sequence),
    index("credit_ledger_account_created_idx").on(table.accountId, table.createdAt),
    index("credit_ledger_task_idx").on(table.taskId),
    index("credit_ledger_asset_operation_idx").on(table.assetOperationId),
    check("credit_ledger_one_subject", sql`${table.taskId} IS NULL OR ${table.assetOperationId} IS NULL`),
    index("credit_ledger_api_request_idx").on(table.apiRequestId),
    index("credit_ledger_applied_cursor_idx")
      .on(table.appliedAt.desc(), table.id.desc())
      .where(sql`${table.status} = 'applied'`),
    index("credit_ledger_account_applied_cursor_idx")
      .on(table.accountId, table.appliedAt.desc(), table.id.desc())
      .where(sql`${table.status} = 'applied'`),
    index("credit_ledger_type_applied_cursor_idx")
      .on(table.entryType, table.appliedAt.desc(), table.id.desc())
      .where(sql`${table.status} = 'applied'`),
    index("credit_ledger_pending_sequence_idx")
      .on(table.sequence)
      .where(sql`${table.status} = 'pending'`)
  ]
);

export const billingMonthlySummaries = pgTable(
  "billing_monthly_summaries",
  {
    accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
    period: text("period").notNull(),
    entryCount: bigint("entry_count", { mode: "number" }).notNull().default(0),
    capturedCredits: credits("captured_credits"),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.period], name: "billing_monthly_summaries_pk" }),
    index("billing_monthly_summaries_period_idx").on(table.period)
  ]
);

export const usageBuckets = pgTable(
  "usage_buckets",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
    apiTokenId: text("api_token_id").notNull().references(() => apiTokens.id, { onDelete: "cascade" }),
    bucketType: usageBucketTypeEnum("bucket_type").notNull(),
    bucketKey: text("bucket_key").notNull(),
    requestCount: bigint("request_count", { mode: "number" }).notNull().default(0),
    reservedCredits: credits("reserved_credits"),
    capturedCredits: credits("captured_credits"),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [
    uniqueIndex("usage_buckets_token_type_key_unique").on(table.apiTokenId, table.bucketType, table.bucketKey),
    index("usage_buckets_account_type_key_idx").on(table.accountId, table.bucketType, table.bucketKey)
  ]
);

export const configChangeOutbox = pgTable(
  "config_change_outbox",
  {
    id: text("id").primaryKey(),
    sequence: bigserial("sequence", { mode: "number" }).notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    operation: text("operation").notNull(),
    oldKeys: jsonb("old_keys").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    newKeys: jsonb("new_keys").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastError: text("last_error"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    leaseOwner: text("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true, mode: "string" }),
    processedAt: timestamp("processed_at", { withTimezone: true, mode: "string" }),
    createdAt: createdAt(),
    updatedAt: updatedAt()
  },
  (table) => [
    uniqueIndex("config_change_outbox_sequence_unique").on(table.sequence),
    index("config_change_outbox_pending_idx").on(table.processedAt, table.nextAttemptAt, table.sequence),
    check("config_change_outbox_operation_valid", sql`${table.operation} in ('create', 'update', 'delete')`)
  ]
);

export const portraitObjects = pgTable("portrait_objects", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  data: jsonObject<Record<string, unknown>>("data"),
  createdAt: createdAt(), updatedAt: updatedAt()
}, (t) => [index("portrait_objects_account_kind_idx").on(t.accountId, t.kind)]);

// VOD resources keep indexed ownership/scope and a versioned, typed service payload.
// Equal column shapes allow the durable repository to apply the same lease protocol.
function vodResourceTable(name: string, tariff = false) {
  return pgTable(name, {
    id: text("id").primaryKey(),
    accountId: text("account_id").references(() => accounts.id, { onDelete: "restrict" }),
    libraryId: text("library_id").references(() => assetLibraries.id, { onDelete: "restrict" }),
    scope: text("scope").notNull(),
    kind: text("kind").notNull(),
    status: text("status").notNull(),
    dedupKey: text("dedup_key"),
    requestHash: text("request_hash"),
    data: jsonObject<Record<string, unknown>>("data"),
    leaseOwner: text("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true, mode: "string" }),
    nextPollAt: timestamp("next_poll_at", { withTimezone: true, mode: "string" }),
    createdAt: createdAt(), updatedAt: updatedAt()
  }, t => [uniqueIndex(`${name}_dedup_idx`).on(t.dedupKey), index(`${name}_owner_idx`).on(t.accountId, t.libraryId, t.scope), index(`${name}_work_idx`).on(t.status, t.nextPollAt, t.leaseUntil), ...(tariff ? [uniqueIndex(`${name}_active_idx`).on(t.scope, t.kind).where(sql`${t.status} = 'active'`)] : [])]);
}
export const materialGroups = vodResourceTable("material_groups");
export const materialAssets = vodResourceTable("material_assets");
export const validationSessions = vodResourceTable("validation_sessions");
export const assetOperations = vodResourceTable("asset_operations");
export const providerEventInbox = vodResourceTable("provider_event_inbox");
export const providerCostProfiles = vodResourceTable("provider_cost_profiles", true);
export const assetOperationPrices = vodResourceTable("asset_operation_prices", true);

export const schema = {
  materialGroups, materialAssets, validationSessions, assetOperations, providerEventInbox, providerCostProfiles, assetOperationPrices,
  portraitObjects,
  customerGroups,
  accounts,
  creditAccounts,
  users,
  sessions,
  providers,
  assetLibraries,
  assetConversions,
  gatewayModels,
  modelAdapters,
  pricingRules,
  apiTokens,
  requestLogs,
  generationTasks,
  mediaArtifacts,
  creditLedger,
  billingMonthlySummaries,
  usageBuckets,
  configChangeOutbox
};

export type DatabaseSchema = typeof schema;
