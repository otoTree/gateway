export type AccountStatus = "active" | "suspended" | "deleted";
export type BillingMode = "prepaid" | "postpaid";
export type Capability = "text" | "image" | "video";
export type TaskStatus = "queued" | "processing" | "completed" | "failed" | "expired";
export type BillingStatus = "none" | "reserved" | "captured" | "released";
export type ProviderStatus = "available" | "degraded" | "disabled";
export type TokenStatus = "active" | "revoked" | "expired";
export type ModelAccessMode = "all" | "selected";
export type AdminRole = "super_admin" | "ops_admin" | "account_admin";
export type UserStatus = "active" | "disabled";
export type CustomerGroupStatus = "active" | "disabled";
export type LedgerEntryType = "reserve" | "capture" | "release" | "adjustment";
export type LedgerStatus = "pending" | "applied" | "ignored" | "failed";
export type AssetLibraryReadiness = "pending" | "ready" | "error" | "disabled";
export type AssetConversionType = "Image" | "Video" | "Audio";
export type AssetConversionStatus = "pending" | "processing" | "active" | "failed";
export type TaskStage = "direct" | "person_preparing" | "asset_preparing" | "submitting" | "provider_processing" | "materializing" | "submission_unknown" | "completed" | "failed" | "expired";

export interface FailureRecord {
  occurredAt: string;
  stage: string;
  source: "upstream" | "transport" | "platform";
  code: string;
  message: string;
  httpStatus: number | null;
  upstreamRequestId: string | null;
  action: string | null;
  assetId: string | null;
  response: Record<string, unknown> | null;
  responseUnavailable: boolean;
}

export interface ReferenceAssetRule {
  path: string;
  assetType: AssetConversionType;
  urlPath?: string;
}

export interface AssetPreparationReference {
  path: string;
  assetType: AssetConversionType;
  sourceUrl: string;
  normalizedUrl: string;
  conversionId: string;
  status: AssetConversionStatus;
  assetId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  failureRecords?: FailureRecord[];
}

export interface AssetPreparationState {
  libraryId: string;
  references: AssetPreparationReference[];
  endpoint?: string;
  method?: string;
  submissionAttempts?: number;
  lastError?: string | null;
  updatedAt?: string;
}

export interface CustomerGroup {
  id: string;
  name: string;
  billingMultiplier: number;
  status: CustomerGroupStatus;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface Account {
  id: string;
  name: string;
  type: string;
  status: AccountStatus;
  billingMode: BillingMode;
  billingGroupId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CreditAccount {
  id: string;
  accountId: string;
  balanceCredits: number;
  reservedCredits: number;
  billingVersion: number;
  billingSyncedAt: string | null;
  updatedAt: string;
}

export interface PlatformUser {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  role: AdminRole;
  accountId: string | null;
  status: UserStatus;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UserSession {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: string;
  createdAt: string;
  lastSeenAt: string;
}

export interface SessionContext {
  user: PlatformUser;
  session: UserSession;
}

export interface ApiToken {
  id: string;
  accountId: string;
  createdByAdminId: string | null;
  name: string;
  tokenPrefix: string;
  tokenHash: string;
  createdBySnapshot: Record<string, unknown>;
  scopes: string[];
  modelAccessMode: ModelAccessMode;
  allowedAdapterKeys: string[];
  allowedCapabilities: Capability[];
  assetLibraryAccessMode: ModelAccessMode;
  allowedAssetLibraryKeys: string[];
  rateLimit: {
    rpm?: number;
    concurrency?: number;
  };
  budget: {
    perRequestCredits?: number;
    dailyCredits?: number;
    monthlyCredits?: number;
  };
  ipAllowlist: string[];
  status: TokenStatus;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApiTokenWithSecret extends ApiToken {
  token: string;
}

export interface Provider {
  id: string;
  name: string;
  slug: string;
  baseUrl: string;
  authMode:
    | "bearer"
    | "api_key_header"
    | "api_key_query"
    | "basic"
    | "custom_headers"
    | "tencent_tc3"
    | "aliyun_ak"
    | "volcengine_ak"
    | "none";
  secretRef: string;
  commonHeaders: Record<string, string>;
  commonQuery: Record<string, string>;
  config: Record<string, unknown>;
  status: ProviderStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AssetLibrary {
  id: string;
  name: string;
  projectKey: string;
  providerId: string;
  upstreamProjectName: string | null;
  providerType?: string;
  providerScope?: string | null;
  config?: Record<string, unknown>;
  enabled: boolean;
  description: string;
  upstreamGroupId?: string | null;
  readiness?: AssetLibraryReadiness;
  readinessError?: string | null;
  lastCheckedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AssetConversion {
  id: string;
  assetLibraryId: string;
  assetType: AssetConversionType;
  sourceUrl: string;
  sourceFingerprint: string;
  upstreamAssetId: string | null;
  status: AssetConversionStatus;
  errorCode: string | null;
  errorMessage: string | null;
  failureRecords?: FailureRecord[];
  attemptCount: number;
  leaseOwner: string | null;
  leaseUntil: string | null;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GatewayModel {
  id: string;
  modelKey: string;
  displayName: string;
  capability: Capability;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ModelAdapter {
  priority?: number;
  id: string;
  gatewayModelId: string;
  providerId: string;
  assetLibraryId?: string | null;
  adapterKey: string;
  modelKey: string;
  displayName: string;
  capability: Capability;
  enabled: boolean;
  endpoint: string;
  method: "GET" | "POST";
  parameterSchema: Record<string, unknown>;
  requestMapping: Record<string, unknown>;
  responseMapping: Record<string, unknown>;
  poll: Record<string, unknown>;
  streaming: {
    mode?: "real" | "pseudo";
  };
  rateLimit: Record<string, unknown>;
  fallback: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface PortraitObject {
  id: string;
  accountId: string;
  kind: string;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface ApiRequestLog {
  id: string;
  requestId: string;
  clientRequestId: string | null;
  idempotencyKey: string | null;
  accountId: string;
  apiTokenId: string | null;
  assetOperationId?: string | null;
  apiTokenNameSnapshot: string;
  protocol: "openai" | "anthropic" | "gateway" | "asset";
  endpoint: string;
  method: string;
  model: string | null;
  provider: string | null;
  capability: Capability | null;
  assetLibraryId: string | null;
  assetLibraryKey: string | null;
  assetAction: string | null;
  status: "received" | "processing" | "completed" | "failed" | "rejected";
  statusCode: number;
  generationTaskId: string | null;
  estimatedCredits: number;
  capturedCredits: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  usageSource: "provider" | "estimated" | null;
  pricingRuleId: string | null;
  billingGroupId: string | null;
  billingMultiplier: number;
  requestBytes: number;
  responseBytes: number;
  durationMs: number;
  sourceIp: string;
  userAgent: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  failureRecords?: FailureRecord[];
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface GenerationTask {
  routeSnapshot?: Record<string, unknown> | null;
  id: string;
  accountId: string;
  apiTokenId: string | null;
  apiRequestId: string | null;
  requestId: string;
  taskType: Capability;
  provider: string;
  model: string;
  modelAdapterKey: string | null;
  status: TaskStatus;
  stage?: TaskStage;
  providerTaskId: string | null;
  requestPayload: Record<string, unknown>;
  responsePayload: Record<string, unknown> | null;
  assetPreparation?: AssetPreparationState | null;
  workerLeaseOwner?: string | null;
  workerLeaseUntil?: string | null;
  outputs: Array<Record<string, unknown>>;
  errorCode: string | null;
  errorMessage: string | null;
  failureRecords?: FailureRecord[];
  estimatedCredits: number;
  capturedCredits: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  usageSource: "provider" | "estimated" | null;
  pricingRuleId: string | null;
  pricingRuleSnapshot: PricingRule | null;
  billingGroupId: string | null;
  billingMultiplier: number;
  billingStatus: BillingStatus;
  billingLedgerId: string | null;
  pollCount: number;
  nextPollAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MediaArtifact {
  id: string;
  taskId: string;
  accountId: string;
  storageKey: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreditLedgerEntry {
  id: string;
  sequence: number;
  transactionId: string;
  accountId: string;
  taskId: string | null;
  assetOperationId?: string | null;
  apiTokenId: string | null;
  apiRequestId: string | null;
  entryType: LedgerEntryType;
  amountCredits: number;
  balanceDeltaCredits: number;
  reservedDeltaCredits: number;
  balanceAfterCredits: number | null;
  reservedAfterCredits: number | null;
  accountVersion: number | null;
  status: LedgerStatus;
  idempotencyKey: string;
  reason: string;
  metadata: Record<string, unknown>;
  appliedAt: string | null;
  attemptCount: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

type GeneratedLedgerFields =
  | "sequence"
  | "transactionId"
  | "balanceDeltaCredits"
  | "reservedDeltaCredits"
  | "balanceAfterCredits"
  | "reservedAfterCredits"
  | "accountVersion"
  | "appliedAt"
  | "attemptCount"
  | "lastError";

export type NewCreditLedgerEntry = Omit<CreditLedgerEntry, GeneratedLedgerFields> &
  Partial<Pick<CreditLedgerEntry, GeneratedLedgerFields>>;

export interface BillingMonthlySummary {
  accountId: string;
  period: string;
  entryCount: number;
  capturedCredits: number;
  createdAt: string;
  updatedAt: string;
}

export interface BillingConsumptionSummary {
  timezone: "Asia/Shanghai";
  day: string;
  month: string;
  dailyCredits: number;
  monthlyCredits: number;
  lifetimeCredits: number;
}

export interface BillingLedgerPage {
  items: CreditLedgerEntry[];
  pageInfo: {
    nextCursor: string | null;
    hasMore: boolean;
    limit: number;
  };
  summary: {
    consumption: BillingConsumptionSummary;
    period: string;
    balanceCredits: number;
    reservedCredits: number;
    entryCount: number;
    capturedCredits: number;
    billingSyncedAt: string | null;
  };
}

export interface BillingReconciliationEntry {
  ledgerId: string;
  accountId: string;
  balanceDeltaCredits: string;
  reservedDeltaCredits: string;
  balanceAfterCredits: string;
  reservedAfterCredits: string;
  accountVersion: number;
  appliedAt: string;
}

export interface UsageBucket {
  id: string;
  accountId: string;
  apiTokenId: string;
  bucketType: "minute" | "day" | "month";
  bucketKey: string;
  requestCount: number;
  reservedCredits: number;
  capturedCredits: number;
  createdAt: string;
  updatedAt: string;
}

export interface PricingRule {
  modelAdapterKey?: string | null;
  id: string;
  model: string;
  capability: Capability;
  pricingMode: "token" | "unit";
  inputCreditsPerMillionTokens: number;
  outputCreditsPerMillionTokens: number;
  cachedInputCreditsPerMillionTokens: number;
  minimumCredits: number;
  billingUnit: "request" | "image" | "second" | "minute" | "text_1k";
  baseCredits: number;
  unitCredits: number;
  settingMultipliers: Record<string, unknown>;
  currencyCost: number;
  marginPercent: number;
  status: "active" | "disabled";
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AuthContext {
  account: Account;
  token: ApiToken;
  sourceIp: string;
}
