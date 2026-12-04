import { VodService } from "./services/vod-service.js";
import { registerVodRoutes } from "./routes/vod.js";
import { VolcengineAssetProvider } from "./adapters/volcengine-asset-provider.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fastify from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { ZodError } from "zod";
import { DirectTextProviderAdapter } from "./adapters/direct-text-provider.js";
import { DirectMediaProviderAdapter } from "./adapters/direct-media-provider.js";
import { DirectProviderProxy } from "./adapters/direct-provider-proxy.js";
import type { AppConfig } from "./config/env.js";
import { openDatabase } from "./db/client.js";
import { PublicApiError, publicErrorBody } from "./domain/errors.js";
import { id } from "./lib/ids.js";
import { DatabaseStore } from "./repositories/database-store.js";
import { RedisService } from "./redis/redis-service.js";
import { UsageFlushWorker } from "./redis/usage-flush-worker.js";
import { BillingReconciliationWorker } from "./redis/billing-reconciliation-worker.js";
import { ConfigCacheWorker } from "./redis/config-cache-worker.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerConsoleRoutes } from "./routes/console.js";
import { registerV1Routes } from "./routes/v1.js";
import { AuthService } from "./services/auth-service.js";
import { BillingService } from "./services/billing-service.js";
import { GatewayService } from "./services/gateway-service.js";
import { RateLimitService } from "./services/rate-limit-service.js";
import { ReferenceAssetService, ReferenceAssetWorker } from "./services/reference-asset-service.js";
import { SessionService } from "./services/session-service.js";
import { TextBillingRecoveryWorker } from "./services/text-billing-recovery-worker.js";
import { MediaStorageService } from "./services/media-storage.js";
import { VolcengineControlPlaneClient } from "./adapters/volcengine-control-plane.js";
import { PersonAssetService } from "./services/person-asset-service.js";

export async function buildServer(config: AppConfig) {
  const app = fastify({
    logger: config.nodeEnv !== "test",
    requestIdHeader: false,
    genReqId: () => id("http"),
    bodyLimit: 2 * 1024 * 1024
  });

  const database = await openDatabase(config);
  let redis: RedisService | null = null;
  try {
    if (config.redisUrl !== "memory://") redis = await RedisService.connect(config);
  } catch (error) {
    await database.close();
    throw error;
  }
  const store = new DatabaseStore(database.db, config.tokenPepper, redis);
  let bootstrap;
  try {
    bootstrap = await store.bootstrapSystem({
      adminEmail: config.bootstrapAdminEmail,
      adminPassword: config.bootstrapAdminPassword
    });
  } catch (error) {
    await redis?.close();
    await database.close();
    throw error;
  }
  const rateLimit = new RateLimitService(redis);
  const billing = new BillingService(
    store,
    redis,
    (error) => app.log.error({ err: error }, "Redis coordination task failed"),
    config.billingEngine
  );
  const auth = new AuthService(store, rateLimit, config.tokenPepper, redis);
  const sessions = new SessionService(store, config.sessionPepper, config.nodeEnv === "production");
  const textProvider = new DirectTextProviderAdapter();
  const mediaProvider = new DirectMediaProviderAdapter();
  const providerProxy = new DirectProviderProxy();
  const controlPlane = new VolcengineControlPlaneClient(rateLimit);
  const referenceAssets = new ReferenceAssetService(store, new VolcengineAssetProvider(fetch, controlPlane));
  const personAssets = new PersonAssetService(store, controlPlane, config.publicBaseUrl);
  const mediaStorage = new MediaStorageService(config);
  const gateway = new GatewayService(
    store,
    auth,
    billing,
    rateLimit,
    textProvider,
    mediaProvider,
    providerProxy,
    referenceAssets,
    mediaStorage,
    (fields, message) => app.log.info(fields, message),
    personAssets,
    config.publicBaseUrl
  );
  const vod = new VodService(store, auth, billing, (error) => app.log.error({ err: error }, "VOD worker failed"));
  gateway.vod = vod;
  personAssets.vod = vod;
  const referenceAssetWorker = new ReferenceAssetWorker(
    store,
    referenceAssets,
    (taskId, payload) => gateway.submitPreparedVideoTask(taskId, payload),
    (taskId, code, message, state) => gateway.failPreparedVideoTask(taskId, code, message, state),
    250,
    id("asset-worker"),
    (error) => app.log.error({ err: error }, "Reference asset worker failed")
  );
  const usageWorker = redis
    ? new UsageFlushWorker(redis, store, config.usageFlushIntervalMs, (error) => app.log.error({ err: error }, "Usage flush failed"))
    : null;
  const billingWorker = redis && config.billingEngine === "redis"
    ? new BillingReconciliationWorker(
        redis,
        store,
        config.billingReconciliationIntervalMs,
        config.billingPendingLimit,
        config.billingOldestPendingLimitMs,
        (error) => app.log.error({ err: error }, "Billing reconciliation failed"),
        (entry) => billing.releaseOrphanReserve(entry),
        (task) => billing.recoverStaleTextTask(task),
        () => billing.repairAppliedTaskBilling().then(() => undefined)
      )
    : null;
  const configCacheWorker = redis
    ? new ConfigCacheWorker(store, config.configCacheRefreshIntervalMs, (error) => app.log.error({ err: error }, "Config cache refresh failed"))
    : null;
  const textBillingRecoveryWorker = config.billingEngine === "postgres"
    ? new TextBillingRecoveryWorker(store, (task) => billing.recoverStaleTextTask(task), () => billing.repairAppliedTaskBilling().then(() => undefined), 30_000, (error) => app.log.error({ err: error }, "Text billing recovery failed"))
    : null;
  try {
    await billingWorker?.initialize();
    await referenceAssetWorker.initialize();
  } catch (error) {
    await Promise.allSettled([redis?.close(), database.close()]);
    throw error;
  }
  usageWorker?.start();
  billingWorker?.start();
  configCacheWorker?.start();
  textBillingRecoveryWorker?.start();
  referenceAssetWorker.start();
  vod.start();
  const mediaReconciler = setInterval(() => { void gateway.reconcileUnsettledMediaTasks().catch((error) => app.log.error({ err:error }, "Media task reconciliation failed")); }, 30_000); mediaReconciler.unref();
  const syncImageWorker = setInterval(() => {
    void gateway.resumeImageFinalization().catch((error) => app.log.error({ err: error }, "Image finalization failed"));
    void gateway.processPersonVideos().catch((error) => app.log.error({ err: error }, "Person asset worker failed"));
    void gateway.processQueuedSyncImages().catch((error) => app.log.error({ err: error }, "Synchronous image worker failed"));
  }, 1000);

  app.addHook("onClose", async () => {
    clearInterval(syncImageWorker); clearInterval(mediaReconciler);
    await vod.stop();
    try {
      await referenceAssetWorker.stop();
    } finally {
      try {
        await configCacheWorker?.stop();
      } finally {
        try {
          await textBillingRecoveryWorker?.stop();
        } finally {
          try {
            await billingWorker?.stop();
          } finally {
            try {
              await usageWorker?.stop();
            } finally {
              try {
                await redis?.close();
              } finally {
                await database.close();
              }
            }
          }
        }
      }
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      const publicError = new PublicApiError(400, "invalid_request", "Request validation failed.", error.flatten());
      reply.status(400).send(publicErrorBody(publicError, request.id));
      return;
    }
    if (error instanceof PublicApiError) {
      reply.status(error.statusCode).send(publicErrorBody(error, request.id));
      return;
    }
    const fastifyError = error && typeof error === "object" ? (error as { statusCode?: number; code?: string }) : {};
    if (fastifyError.statusCode === 413 || fastifyError.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      const publicError = new PublicApiError(413, "request_too_large", "Request body exceeds the endpoint size limit.");
      reply.status(413).send(publicErrorBody(publicError, request.id));
      return;
    }
    request.log.error({ err: error }, "Unhandled request error");
    const publicError = new PublicApiError(500, "internal_error", "Internal server error.");
    reply.status(500).send(publicErrorBody(publicError, request.id));
  });

  await app.register(cors, { origin: true });
  await registerAuthRoutes(app, sessions);
  await registerV1Routes(app, gateway, personAssets);
  app.get("/media/:artifactId", async (request, reply) => {
    const { artifactId } = request.params as { artifactId: string };
    const query = request.query as { expires?: string; signature?: string };
    const expires = Number(query.expires);
    if (!mediaStorage.verifySignature(artifactId, expires, query.signature ?? "")) return reply.status(404).send({ error: "media_not_found" });
    const artifact = await store.getMediaArtifact(artifactId);
    if (!artifact || Date.parse(artifact.expiresAt) <= Date.now()) return reply.status(404).send({ error: "media_not_found" });
    try {
      const object = await mediaStorage.get(artifact.storageKey);
      if (!object.body) return reply.status(404).send({ error: "media_not_found" });
      const bytes = Buffer.from(await new Response(object.body).arrayBuffer());
      reply
        .header("content-type", artifact.mimeType)
        .header("content-disposition", `inline; filename="image${mediaExtension(artifact.mimeType)}"`)
        .header("cache-control", "private, max-age=3600");
      return reply.send(bytes);
    } catch { return reply.status(404).send({ error: "media_not_found" }); }
  });
  await registerConsoleRoutes(app, store, sessions, personAssets);
  await registerAdminRoutes(app, store, config, sessions, billing, gateway, referenceAssets);
  await registerVodRoutes(app, vod, sessions);

  const dirname = path.dirname(fileURLToPath(import.meta.url));
  await app.register(fastifyStatic, {
    root: path.join(dirname, "admin-ui"),
    prefix: "/admin/"
  });

  app.get("/health", async (_request, reply) => {
    const [databaseHealth, redisHealth, billingHealth, configHealth] = await Promise.allSettled([
      store.ping(),
      redis?.ping(),
      config.billingEngine === "redis" ? redis?.getBillingBacklogHealth() : Promise.resolve(null),
      configCacheWorker?.health() ?? Promise.resolve(null)
    ]);
    const databaseStatus = databaseHealth.status === "fulfilled" ? "ok" : "unavailable";
    const redisStatus = redis ? (redisHealth.status === "fulfilled" ? "ok" : "unavailable") : "memory";
    const billingStatus = config.billingEngine === "postgres"
      ? "postgres"
      : billingHealth.status === "fulfilled" && billingHealth.value?.status === "ok"
        ? "ok"
        : billingHealth.status === "fulfilled" && billingHealth.value?.status === "degraded"
          ? "degraded"
          : "unavailable";
    if (databaseStatus === "ok" && redisStatus !== "unavailable" && billingStatus !== "unavailable") {
      const configOutbox = configHealth.status === "fulfilled" ? configHealth.value : null;
      return { ok: billingStatus !== "degraded", service: "tokenhub", database: databaseStatus, redis: redisStatus, billing: billingStatus, configOutbox };
    }
    if (databaseHealth.status === "rejected") app.log.error({ err: databaseHealth.reason }, "PostgreSQL health check failed");
    if (redisHealth.status === "rejected") app.log.error({ err: redisHealth.reason }, "Redis health check failed");
    return reply.status(503).send({ ok: false, service: "tokenhub", database: databaseStatus, redis: redisStatus, billing: billingStatus });
  });
  app.get("/", async (_request, reply) => reply.redirect("/admin/"));

  return { app, store, vod, gateway, personAssets, redis, usageWorker, billingWorker, referenceAssetWorker, referenceAssets, billing, bootstrap, mediaStorage };
}

function mediaExtension(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case "image/jpeg": return ".jpg";
    case "image/webp": return ".webp";
    case "image/gif": return ".gif";
    case "image/avif": return ".avif";
    case "image/bmp": return ".bmp";
    case "image/tiff": return ".tiff";
    case "image/png": return ".png";
    default: return ".img";
  }
}
