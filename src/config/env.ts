export interface AppConfig {
  port: number;
  host: string;
  publicBaseUrl: string;
  tokenPepper: string;
  adminDevMode: boolean;
  adminKey: string;
  databaseUrl: string;
  databaseMaxConnections: number;
  autoMigrate: boolean;
  redisUrl: string;
  redisKeyPrefix: string;
  redisCacheTtlSeconds: number;
  configCacheRefreshIntervalMs: number;
  usageFlushIntervalMs: number;
  billingEngine: "postgres" | "redis";
  billingReconciliationIntervalMs: number;
  billingPendingLimit: number;
  billingOldestPendingLimitMs: number;
  sessionPepper: string;
  bootstrapAdminEmail: string;
  bootstrapAdminPassword: string;
  mediaStorageEndpoint: string;
  mediaStorageRegion: string;
  mediaStorageBucket: string;
  mediaStorageAccessKey: string;
  mediaStorageSecretKey: string;
  mediaStorageAutoCreateBucket: boolean;
  mediaPublicBaseUrl: string;
  mediaSigningSecret: string;
  mediaUrlTtlSeconds: number;
  nodeEnv: string;
}

export function loadConfig(): AppConfig {
  const nodeEnv = process.env.NODE_ENV ?? "development";
  const rawBillingEngine = process.env.BILLING_ENGINE ?? "postgres";
  if (rawBillingEngine !== "postgres" && rawBillingEngine !== "redis") {
    throw new Error("BILLING_ENGINE must be either postgres or redis.");
  }
  const billingEngine: AppConfig["billingEngine"] = rawBillingEngine;
  const config = {
    port: Number(process.env.PORT ?? 4300),
    host: process.env.HOST ?? "0.0.0.0",
    publicBaseUrl: process.env.PUBLIC_BASE_URL ?? "http://localhost:4300",
    tokenPepper: process.env.TOKEN_PEPPER ?? "dev-change-me",
    adminDevMode: process.env.ADMIN_DEV_MODE === "true",
    adminKey: process.env.ADMIN_KEY ?? "dev-admin-key",
    databaseUrl: process.env.DATABASE_URL ?? (nodeEnv === "production" ? "" : "pglite://data/gateway-db"),
    databaseMaxConnections: Number(process.env.DATABASE_MAX_CONNECTIONS ?? 10),
    autoMigrate: process.env.AUTO_MIGRATE !== "false",
    redisUrl: process.env.REDIS_URL ?? (nodeEnv === "test" ? "memory://" : "redis://127.0.0.1:6379"),
    redisKeyPrefix: process.env.REDIS_KEY_PREFIX ?? "gateway",
    redisCacheTtlSeconds: Number(process.env.REDIS_CACHE_TTL_SECONDS ?? 60),
    configCacheRefreshIntervalMs: Number(process.env.CONFIG_CACHE_REFRESH_INTERVAL_MS ?? 250),
    usageFlushIntervalMs: Number(process.env.USAGE_FLUSH_INTERVAL_MS ?? 1000),
    billingEngine,
    billingReconciliationIntervalMs: Number(process.env.BILLING_RECONCILIATION_INTERVAL_MS ?? 250),
    billingPendingLimit: Number(process.env.BILLING_PENDING_LIMIT ?? 10_000),
    billingOldestPendingLimitMs: Number(process.env.BILLING_OLDEST_PENDING_LIMIT_MS ?? 10_000),
    sessionPepper: process.env.SESSION_PEPPER ?? process.env.TOKEN_PEPPER ?? "dev-session-change-me",
    bootstrapAdminEmail: process.env.BOOTSTRAP_ADMIN_EMAIL ?? "admin@example.com",
    bootstrapAdminPassword: process.env.BOOTSTRAP_ADMIN_PASSWORD ?? "ChangeMe123!",
    mediaStorageEndpoint: process.env.MEDIA_STORAGE_ENDPOINT ?? "http://127.0.0.1:9000",
    mediaStorageRegion: process.env.MEDIA_STORAGE_REGION ?? "us-east-1",
    mediaStorageBucket: process.env.MEDIA_STORAGE_BUCKET ?? "gateway-media",
    mediaStorageAccessKey: process.env.MEDIA_STORAGE_ACCESS_KEY ?? "minioadmin",
    mediaStorageSecretKey: process.env.MEDIA_STORAGE_SECRET_KEY ?? "minioadmin",
    mediaStorageAutoCreateBucket: process.env.MEDIA_STORAGE_AUTO_CREATE_BUCKET !== "false",
    mediaPublicBaseUrl: process.env.MEDIA_PUBLIC_BASE_URL ?? (process.env.PUBLIC_BASE_URL ?? "http://localhost:4300"),
    mediaSigningSecret: process.env.MEDIA_SIGNING_SECRET ?? "dev-media-signing-secret",
    mediaUrlTtlSeconds: Number(process.env.MEDIA_URL_TTL_SECONDS ?? 3600),
    nodeEnv
  };
  if (config.nodeEnv === "production") {
    const weakValues = new Set(["dev-change-me", "dev-session-change-me", "ChangeMe123!"]);
    if (weakValues.has(config.tokenPepper) || weakValues.has(config.sessionPepper) || weakValues.has(config.bootstrapAdminPassword)) {
      throw new Error("Production requires TOKEN_PEPPER, SESSION_PEPPER and BOOTSTRAP_ADMIN_PASSWORD to be changed.");
    }
    if (!config.databaseUrl.startsWith("postgres://") && !config.databaseUrl.startsWith("postgresql://")) {
      throw new Error("Production requires DATABASE_URL to use PostgreSQL.");
    }
    if (!config.redisUrl.startsWith("redis://") && !config.redisUrl.startsWith("rediss://")) {
      throw new Error("Production requires REDIS_URL to use Redis.");
    }
  }
  if (!Number.isInteger(config.databaseMaxConnections) || config.databaseMaxConnections <= 0) {
    throw new Error("DATABASE_MAX_CONNECTIONS must be a positive integer.");
  }
  if (!Number.isInteger(config.redisCacheTtlSeconds) || config.redisCacheTtlSeconds <= 0) {
    throw new Error("REDIS_CACHE_TTL_SECONDS must be a positive integer.");
  }
  if (!Number.isInteger(config.usageFlushIntervalMs) || config.usageFlushIntervalMs < 100) {
    throw new Error("USAGE_FLUSH_INTERVAL_MS must be an integer of at least 100 milliseconds.");
  }
  if (!Number.isInteger(config.configCacheRefreshIntervalMs) || config.configCacheRefreshIntervalMs < 100) {
    throw new Error("CONFIG_CACHE_REFRESH_INTERVAL_MS must be an integer of at least 100 milliseconds.");
  }
  if (!Number.isInteger(config.billingReconciliationIntervalMs) || config.billingReconciliationIntervalMs < 100) {
    throw new Error("BILLING_RECONCILIATION_INTERVAL_MS must be an integer of at least 100 milliseconds.");
  }
  if (!Number.isInteger(config.billingPendingLimit) || config.billingPendingLimit <= 0) {
    throw new Error("BILLING_PENDING_LIMIT must be a positive integer.");
  }
  if (!Number.isInteger(config.billingOldestPendingLimitMs) || config.billingOldestPendingLimitMs <= 0) {
    throw new Error("BILLING_OLDEST_PENDING_LIMIT_MS must be a positive integer.");
  }
  if (!Number.isInteger(config.mediaUrlTtlSeconds) || config.mediaUrlTtlSeconds <= 0) {
    throw new Error("MEDIA_URL_TTL_SECONDS must be a positive integer.");
  }
  if (config.nodeEnv === "production" && config.mediaSigningSecret === "dev-media-signing-secret") {
    throw new Error("Production requires MEDIA_SIGNING_SECRET to be changed.");
  }
  if (config.billingEngine === "redis" && config.redisUrl === "memory://") {
    throw new Error("BILLING_ENGINE=redis requires a real Redis connection.");
  }
  return config;
}
