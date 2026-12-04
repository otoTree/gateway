import { effectiveVodPrice } from "../domain/vod.js";
import { retryableTextStatus, type ModelRoute } from "./text-routing.js";
import { createHash, randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { Readable, Transform } from "node:stream";
import type { FastifyRequest } from "fastify";
import { PublicApiError } from "../domain/errors.js";
import { SCOPES, scopeForCapability } from "../domain/scopes.js";
import type { ApiRequestLog, AuthContext, Capability, GatewayModel, GenerationTask, ModelAdapter, PricingRule, Provider } from "../domain/types.js";
import { failureRecord, hasUpstreamError, upstreamErrorCode, upstreamErrorMessage } from "../lib/failure-record.js";
import type { FailureRecord } from "../domain/types.js";
import { id, nowIso, unixNow } from "../lib/ids.js";
import { getPath, setPath } from "../lib/json-path.js";
import { imageUrlsToDataUrls } from "../lib/remote-image.js";
import type { DatabaseStore } from "../repositories/database-store.js";
import type { DirectMediaProviderAdapter } from "../adapters/direct-media-provider.js";
import type { DirectProviderProxy } from "../adapters/direct-provider-proxy.js";
import type { ChatMessage, DirectTextProviderAdapter, TextUsage } from "../adapters/direct-text-provider.js";
import {
  isRightApiImageAdapter,
  rightApiImageCreatePayload,
  rightApiImageTaskResult
} from "../adapters/rightapi-image-provider.js";
import { isVolcengineSyncImageAdapter } from "../adapters/volcengine-image-provider.js";
import { isTiptotipImageAdapter, tiptotipImageCreatePayload, tiptotipImageOutputs } from "../adapters/tiptotip-image-provider.js";
import type { AuthService } from "./auth-service.js";
import type { BillingService } from "./billing-service.js";
import type { RateLimitService } from "./rate-limit-service.js";
import { isSupportedModelAdapter, modelProtocolForAdapter, tokenAllowsModel, saleableGatewayModels } from "./token-model-access.js";
import { enabledAssetLibraries, tokenAllowsAssetLibrary } from "./asset-library-access.js";
import type { ReferenceAssetService } from "./reference-asset-service.js";
import { MediaStorageService } from "./media-storage.js";
import { isSeedance, seedancePayload, videoReservationSeconds, videoUsageOutputTokensPath } from "../adapters/volcengine-seedance.js";
import { readVideoTokenPricing, resolveVideoTokenPricing, videoReserveRate } from "../lib/video-token-pricing.js";
import type { PersonAssetService } from "./person-asset-service.js";
import { VOLCENGINE_ASSET_ACTIONS } from "../adapters/volcengine-control-plane.js";

const SYNC_IMAGE_URL_DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

export interface GatewayProxyResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer | Readable;
}

interface PreparedGenerationContext {
  preparationOwner?: string;
  auth: AuthContext;
  model: GatewayModel;
  adapter: ModelAdapter;
  routes?: ModelRoute[];
  provider: Provider;
  requestLogId: string;
  estimatedCredits: number;
  pricingRuleId: string;
  pricingRule: PricingRule;
  billingGroupId: string | null;
  billingMultiplier: number;
  releaseConcurrency: () => Promise<void>;
  estimateSettings: Record<string, unknown>;
}

interface ConfiguredImageResult {
  status: GenerationTask["status"];
  providerTaskId: string | null;
  outputs: Array<Record<string, unknown>>;
  errorCode: string | null;
  errorMessage: string | null;
}

interface ConfiguredVideoResult {
  status: GenerationTask["status"];
  providerTaskId: string | null;
  outputs: Array<Record<string, unknown>>;
  errorCode: string | null;
  errorMessage: string | null;
}

interface AdminMediaTaskPollResult {
  taskId: string;
  taskType: "image" | "video";
  attempted: boolean;
  skipped: boolean;
  finalStatus: GenerationTask["status"] | null;
  issueCode: string | null;
  issueMessage: string | null;
}

class SyncImageError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    readonly publicMessage: string,
    cause?: unknown,
    readonly providerType?: string
  ) {
    super(publicMessage, { cause });
    this.name = "SyncImageError";
  }
}

export class GatewayService {
  vod: import("./vod-service.js").VodService | null = null;
  private readonly activeSyncImageTasks = new Set<string>();
  private readonly personVideoWorkerOwner = id("person-video-worker");

  constructor(
    private readonly store: DatabaseStore,
    readonly auth: AuthService,
    private readonly billing: BillingService,
    private readonly rateLimit: RateLimitService,
    private readonly textProvider: DirectTextProviderAdapter,
    private readonly mediaProvider: DirectMediaProviderAdapter,
    private readonly providerProxy: DirectProviderProxy,
    private readonly referenceAssets: ReferenceAssetService | null = null,
    private readonly mediaStorage: MediaStorageService | null = null,
    private readonly syncImageLog: (fields: Record<string, unknown>, message: string) => void = (fields, message) => console.info(message, fields),
    private readonly personAssets: PersonAssetService | null = null,
    private readonly publicBaseUrl = ""
  ) {}

  async listModels(request: FastifyRequest, capability?: Capability) {
    const context = await this.auth.authenticate(request, SCOPES.modelsRead);
    const billingContext = await this.billing.accountBillingContext(context.account.id);
    const data = (await saleableGatewayModels(this.store))
      .filter((m) => (!capability || m.capability === capability) && tokenAllowsModel(context.token, m.modelKey) && context.token.allowedCapabilities.includes(m.capability))
      .map((m) => ({ id: m.modelKey, object: "model", created: unixNow(), owned_by: "tokenhub", metadata: {
        capability: m.capability, display_name: m.displayName, protocol: m.protocol,
        pricing: publicPricing(m.pricing, billingContext.billingMultiplier),
        pricing_options: m.pricingOptions.map((r) => publicPricing(r, billingContext.billingMultiplier)),
        billing_group_multiplier: billingContext.billingMultiplier
      } }));
    return { object: "list", data };
  }

  async listAssetLibraries(request: FastifyRequest) {
    const context = await this.auth.authenticate(request, SCOPES.assetsAccess);
    const data = (await enabledAssetLibraries(this.store))
      .filter((library) => tokenAllowsAssetLibrary(context.token, library.projectKey))
      .map((library) => ({
        id: library.projectKey,
        object: "asset_library",
        name: library.name,
        project_name: library.projectKey,
        description: library.description, provider_type: library.providerType ?? "legacy", readiness: library.readiness
      }));
    return { object: "list", data };
  }

  async passthroughAssetLibrary(
    request: FastifyRequest,
    body: Record<string, unknown>,
    providerEndpoint = request.url
  ): Promise<GatewayProxyResponse> {
    const auth = await this.auth.authenticate(request, SCOPES.assetsAccess);
    const projectKey = typeof body.ProjectName === "string" ? body.ProjectName.trim() : "";
    if (!projectKey) throw new PublicApiError(400, "project_name_required", "Asset library requests must include a top-level ProjectName.");

    const library = await this.store.getAssetLibraryByProjectKey(projectKey);
    if (!library) throw new PublicApiError(404, "asset_library_not_found", "Requested asset library was not found.");
    if (!library.enabled) throw new PublicApiError(403, "asset_library_disabled", "Requested asset library is disabled.");
    if (!tokenAllowsAssetLibrary(auth.token, library.projectKey)) {
      throw new PublicApiError(403, "asset_library_denied", "API token is not allowed to access this asset library.");
    }
    const provider = await this.store.getProvider(library.providerId);
    if (!provider || provider.status === "disabled") {
      throw new PublicApiError(503, "asset_service_unavailable", "The requested asset library is temporarily unavailable.");
    }

    const startedAt = nowIso();
    const action = assetAction(providerEndpoint);
    if (!action || !VOLCENGINE_ASSET_ACTIONS.has(action)) throw new PublicApiError(403, "asset_action_denied", "This asset Action is not allowed.");
    const requestLogId = id("apireq");
    const releaseConcurrency = onceAsync(
      await this.rateLimit.enterConcurrency(auth.token.id, auth.account.id, auth.token.rateLimit.concurrency)
    );
    const providerPayload = { ...body, ProjectName: library.upstreamProjectName };
    let logCreated = false;
    let usageRecorded = false;
    try {
      await this.store.upsertRequestLog({
        id: requestLogId,
        requestId: request.id,
        clientRequestId: headerValue(request.headers["x-request-id"]),
        idempotencyKey: null,
        accountId: auth.account.id,
        apiTokenId: auth.token.id,
        apiTokenNameSnapshot: auth.token.name,
        protocol: "asset",
        endpoint: providerEndpoint,
        method: request.method,
        model: null,
        provider: provider.slug,
        capability: null,
        assetLibraryId: library.id,
        assetLibraryKey: library.projectKey,
        assetAction: action,
        status: "received",
        statusCode: 202,
        generationTaskId: null,
        estimatedCredits: 0,
        capturedCredits: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        usageSource: null,
        pricingRuleId: null,
        billingGroupId: null,
        billingMultiplier: 1,
        requestBytes: requestByteLength(request, body),
        responseBytes: 0,
        durationMs: 0,
        sourceIp: auth.sourceIp,
        userAgent: headerValue(request.headers["user-agent"]),
        errorCode: null,
        errorMessage: null,
        metadata: {},
        createdAt: startedAt,
        updatedAt: startedAt
      });
      logCreated = true;
      const response = this.personAssets
        ? new Response(JSON.stringify(await this.personAssets.rpc(auth.account.id, library.projectKey, action, body)), { headers: { "content-type": "application/json" } })
        : await this.providerProxy.forwardTransparent(provider, providerEndpoint, request.method, request.headers, providerPayload);
      const responseBody = Buffer.from(await response.arrayBuffer());
      const responsePayload = parseResponsePayload(responseBody, response.headers.get("content-type"));
      const failed = !response.ok || Boolean(responsePayload && hasProviderError(responsePayload));
      await this.store.updateRequestLog(requestLogId, {
        status: failed ? "failed" : "completed",
        statusCode: response.status,
        responseBytes: responseBody.byteLength,
        durationMs: elapsedMs(startedAt),
        failureRecords: failed ? responseFailureRecords("asset_api", response, responsePayload, "asset_upstream_error") : [],
        errorCode: failed ? extractResponseErrorCode(responsePayload ?? {}, "asset_upstream_error") : null,
        errorMessage: failed ? truncateLogMessage(responsePayload ? extractErrorMessage(responsePayload) : `Upstream returned ${response.status}.`) : null
      });
      await this.billing.recordUsage(auth.account.id, auth.token.id, 0, 0);
      usageRecorded = true;
      return proxyResponse(response, responseBody);
    } catch (error) {
      if (logCreated) {
        await this.store.updateRequestLog(requestLogId, {
          status: "failed",
          statusCode: 502,
          durationMs: elapsedMs(startedAt),
          failureRecords: [failureRecord({ stage: "asset_api", error })],
          errorCode: "asset_service_unreachable",
          errorMessage: truncateLogMessage(error instanceof Error ? error.message : "Asset provider request failed.")
        });
      }
      if (!usageRecorded) await this.billing.recordUsage(auth.account.id, auth.token.id, 0, 0);
      if (error instanceof PublicApiError) throw error;
      throw new PublicApiError(502, "asset_service_unreachable", "The requested asset library could not be reached.");
    } finally {
      await releaseConcurrency();
    }
  }

  async chatCompletion(
    request: FastifyRequest,
    body: {
      model: string;
      messages: ChatMessage[];
      stream?: boolean;
      metadata?: Record<string, unknown>;
      temperature?: number;
      top_p?: number;
      max_tokens?: number;
      settings?: Record<string, unknown>;
      extra_body?: Record<string, unknown>;
    }
  ) {
    const context = await this.prepareGeneration(request, "text", body.model, body.metadata, "openai", "/v1/chat/completions", textEstimateSettings(body.messages, body.max_tokens));
    const passthrough = passthroughParameters(body);
    const providerBody = { ...body, settings: passthrough, extra_body: passthrough };
    let task: GenerationTask | null = null;
    try {
      task = await this.createTextTask(context, body);
      if (body.stream) {
        const chunks = await this.withTextFailover(context, task, (provider, adapter) => this.textProvider.chatStreamChunks(provider, { ...adapter, adapterKey: context.model.modelKey }, body.messages, providerBody));
        await this.completeTextTask(task, { streamed: true, chunk_count: chunks.length });
        return { task, chunks };
      }
      const response = await this.withTextFailover(context, task, (provider, adapter) => this.textProvider.chatCompletion(provider, { ...adapter, adapterKey: context.model.modelKey }, body.messages, providerBody));
      await this.completeTextTask(task, response);
      return { task, response };
    } catch (error) {
      if (task && this.isAmbiguousSubmitFailure(error)) await this.markSubmissionUnknown(task, error);
      else if (task) await this.failTextTask(task, error);
      else await this.abortPreparedRequest(context);
      await this.failRequest(context.requestLogId, error);
      throw error;
    } finally {
      await context.releaseConcurrency();
    }
  }

  async openAiResponse(
    request: FastifyRequest,
    body: {
      model: string;
      input: unknown;
      stream?: boolean;
      metadata?: Record<string, unknown>;
      max_output_tokens?: number;
      settings?: Record<string, unknown>;
      extra_body?: Record<string, unknown>;
    } & Record<string, unknown>
  ) {
    const context = await this.prepareGeneration(
      request,
      "text",
      body.model,
      body.metadata,
      "openai",
      "/v1/responses",
      responseEstimateSettings(body.input, typeof body.max_output_tokens === "number" ? body.max_output_tokens : undefined)
    );
    const providerBody = passthroughParameters(body);
    let task: GenerationTask | null = null;
    try {
      task = await this.createTextTask(context, body);
      const response = await this.withTextFailover(context, task, (provider, adapter) => this.textProvider.openAiResponse(provider, { ...adapter, adapterKey: context.model.modelKey }, providerBody));
      await this.completeTextTask(task, response);
      return { task, response };
    } catch (error) {
      if (task && this.isAmbiguousSubmitFailure(error)) await this.markSubmissionUnknown(task, error);
      else if (task) await this.failTextTask(task, error);
      else await this.abortPreparedRequest(context);
      await this.failRequest(context.requestLogId, error);
      throw error;
    } finally {
      await context.releaseConcurrency();
    }
  }

  async anthropicMessage(
    request: FastifyRequest,
    body: {
      model: string;
      messages: ChatMessage[];
      stream?: boolean;
      metadata?: Record<string, unknown>;
      system?: unknown;
      temperature?: number;
      top_p?: number;
      max_tokens?: number;
      settings?: Record<string, unknown>;
      extra_body?: Record<string, unknown>;
    }
  ) {
    const context = await this.prepareGeneration(request, "text", body.model, body.metadata, "anthropic", "/v1/messages", textEstimateSettings(body.messages, body.max_tokens));
    const passthrough = passthroughParameters(body);
    const providerBody = { ...body, settings: passthrough, extra_body: passthrough };
    let task: GenerationTask | null = null;
    try {
      task = await this.createTextTask(context, body);
      if (body.stream) {
        const events = await this.withTextFailover(context, task, (provider, adapter) => this.textProvider.anthropicEvents(provider, { ...adapter, adapterKey: context.model.modelKey }, body.messages, providerBody));
        await this.completeTextTask(task, { streamed: true, event_count: events.length });
        return { task, events };
      }
      const response = await this.withTextFailover(context, task, (provider, adapter) => this.textProvider.anthropicMessage(provider, { ...adapter, adapterKey: context.model.modelKey }, body.messages, providerBody));
      await this.completeTextTask(task, response);
      return { task, response };
    } catch (error) {
      if (task && this.isAmbiguousSubmitFailure(error)) await this.markSubmissionUnknown(task, error);
      else if (task) await this.failTextTask(task, error);
      else await this.abortPreparedRequest(context);
      await this.failRequest(context.requestLogId, error);
      throw error;
    } finally {
      await context.releaseConcurrency();
    }
  }

  async createMediaTask(
    request: FastifyRequest,
    capability: Exclude<Capability, "text">,
    body: {
      model: string;
      prompt?: string;
      reference_images?: string[];
      reference_videos?: string[];
      settings?: Record<string, unknown>;
      extra_body?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
      sync?: boolean;
    },
    providerEndpointOverride?: string
  ) {
    this.validateMediaInput(body);
    const endpoint = providerEndpointOverride ? `/v1${providerEndpointOverride}` : capability === "image" ? "/v1/images/generations" : "/v1/videos/generations";
    const context = await this.prepareGeneration(request, capability, body.model, body.metadata, "gateway", endpoint, passthroughParameters(body));
    let task: GenerationTask | null = null;
    try {
      const providerPayload = mediaProviderPayload(context.adapter, body);
      const providerAdapter = providerEndpointOverride ? { ...context.adapter, endpoint: providerEndpointOverride } : context.adapter;
      task = await this.store.createTask({
        accountId: context.auth.account.id,
        apiTokenId: context.auth.token.id,
        apiRequestId: context.requestLogId,
        requestId: id("req"),
        taskType: capability,
        provider: context.provider.slug,
        model: context.model.modelKey,
        modelAdapterKey: context.adapter.adapterKey,
        routeSnapshot: this.routeSnapshot(context.adapter, context.provider, context.pricingRule),
        status: "processing",
        providerTaskId: null,
        requestPayload: providerPayload,
        responsePayload: null,
        outputs: [],
        errorCode: null,
        errorMessage: null,
        estimatedCredits: context.estimatedCredits,
        capturedCredits: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        usageSource: null,
        pricingRuleId: context.pricingRuleId,
        pricingRuleSnapshot: context.pricingRule,
        billingGroupId: context.billingGroupId,
        billingMultiplier: context.billingMultiplier,
        billingStatus: "reserved",
        billingLedgerId: null,
        pollCount: 0,
        nextPollAt: null,
        startedAt: nowIso(),
        finishedAt: null
      });
      await this.store.updateRequestLog(context.requestLogId, { generationTaskId: task.id, status: "processing" });
      const providerResponse = await this.mediaProvider.create(context.provider, providerAdapter, providerPayload);
      const providerTaskId = extractString(providerResponse, stringValue(context.adapter.responseMapping.taskIdPath, "$.id"));
      const mappedStatus = mediaTaskStatus(providerResponse, context.adapter.responseMapping, capability, Boolean(providerTaskId));
      const records = mappedStatus === "failed" ? [failureRecord({ stage: "generation_create", payload: providerResponse, code: "provider_task_failed" })] : [];
      const outputs = extractOutputs(providerResponse, context.adapter.responseMapping);
      await this.store.updateRequestLog(context.requestLogId, {
        status: mappedStatus === "failed" ? "failed" : mappedStatus === "completed" ? "completed" : "processing",
        statusCode: 200,
        capturedCredits: mappedStatus === "completed" ? context.estimatedCredits : 0,
        errorCode: mappedStatus === "failed" ? extractResponseErrorCode(providerResponse, "provider_task_failed") : null,
        errorMessage: mappedStatus === "failed" ? extractErrorMessage(providerResponse) : null,
        failureRecords: records
      });
      const updatedTask =
        (await this.store.updateTask(task.id, {
          status: mappedStatus,
          providerTaskId,
          responsePayload: providerResponse,
          outputs,
          errorCode: mappedStatus === "failed" ? extractResponseErrorCode(providerResponse, "provider_task_failed") : null,
          errorMessage: mappedStatus === "failed" ? extractErrorMessage(providerResponse) : null,
          failureRecords: records,
          finishedAt: isTerminalTaskStatus(mappedStatus) ? nowIso() : null
        })) ?? task;
      if (mappedStatus === "completed") {
        await this.billing.capture(updatedTask, context.estimatedCredits);
        await this.billing.recordUsage(context.auth.account.id, context.auth.token.id, context.estimatedCredits, context.estimatedCredits);
      } else if (mappedStatus === "failed") {
        await this.billing.release(updatedTask);
        await this.billing.recordUsage(context.auth.account.id, context.auth.token.id, context.estimatedCredits, 0);
      } else {
        await this.billing.recordUsage(context.auth.account.id, context.auth.token.id, context.estimatedCredits, 0);
      }
      return providerResponse;
    } catch (error) {
      if (task) {
        await this.billing.release(task);
        await this.store.updateTask(task.id, {
          status: "failed",
          failureRecords: [failureRecord({ stage: "generation_create", error })],
          errorCode: errorCode(error, "media_provider_error"),
          errorMessage: error instanceof Error ? error.message : "Media generation failed.",
          finishedAt: nowIso()
        });
        await this.billing.recordUsage(task.accountId, task.apiTokenId!, task.estimatedCredits, 0);
      } else {
        await this.abortPreparedRequest(context);
      }
      const publicError = publicProviderError(error);
      await this.failRequest(context.requestLogId, publicError);
      throw publicError;
    } finally {
      await context.releaseConcurrency();
    }
  }

  async passthroughPath(
    request: FastifyRequest,
    body: Record<string, unknown>,
    providerEndpoint: string,
    requiredCapability?: Capability
  ): Promise<GatewayProxyResponse> {
    await this.auth.verifyRequestToken(request);
    const model = await this.requestedModelKey(body);
    if (!model) {
      if (requiredCapability === "text") throw new PublicApiError(404, "route_not_found", "Text passthrough requests must include a platform model ID.");
      return this.passthroughTaskQueryPath(request, body, providerEndpoint);
    }

    const gatewayModel = await this.store.getModel(model);
    if (!gatewayModel || !gatewayModel.enabled || gatewayModel.capability === "image") {
      throw new PublicApiError(404, "model_not_found", "Requested model is not available.");
    }

    const capability = gatewayModel.capability;
    if (requiredCapability && capability !== requiredCapability) {
      throw new PublicApiError(400, "capability_mismatch", `This endpoint only accepts ${requiredCapability} models.`);
    }
    if (capability === "video" && typeof body.resolution === "string") {
      body = { ...body, resolution: body.resolution.trim() };
    }
    const estimateSettings = capability === "text" ? genericTextEstimateSettings(body) : passthroughParameters(body);
    const context = await this.prepareGeneration(
      request,
      capability,
      model,
      recordValue(body.metadata),
      protocolForEndpoint(providerEndpoint),
      request.url,
      estimateSettings
    );
    const releaseConcurrency = context.releaseConcurrency;
    let task: GenerationTask | null = null;

    try {
      const providerPayload = providerPayloadForAdapter(context.adapter, body);
      if (capability === "video" && isSeedance(context.adapter)) {
        // Validate the model before reserving a persistent preparation job. Private references are resolved by the worker.
        Object.assign(providerPayload, seedancePayload(context.adapter, body));
        if (hasPrivateReferences(body)) {
          task = await this.createProxyVideoTask(context, providerPayload, { stage: "person_preparing" });
          task.routeSnapshot = { ...task.routeSnapshot, originalRequest: body };
          await this.store.updateTask(task.id, { routeSnapshot: task.routeSnapshot });
          await releaseConcurrency();
          return { statusCode: 202, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(this.taskResponse(task))) };
        }
      }
      if (capability === "video" && !isSeedance(context.adapter) && hasPrivateReferences(body)) {
        task = await this.createProxyVideoTask(context, providerPayload, { stage: "person_preparing" });
        task.routeSnapshot = { ...task.routeSnapshot, originalRequest: body };
        await this.store.updateTask(task.id, { routeSnapshot: task.routeSnapshot });
        await releaseConcurrency();
        return { statusCode: 202, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(this.taskResponse(task))) };
      }
      const preparation = capability === "video" && this.referenceAssets
        ? await this.referenceAssets.buildPreparation(context.adapter, providerPayload, context.auth.account.id)
        : null;
      if (preparation?.hasReferences) {
        task = await this.createProxyVideoTask(context, providerPayload, {
          stage: "asset_preparing",
          assetPreparation: {
            ...preparation.state,
            endpoint: providerEndpoint,
            method: request.method
          }
        });
        task.routeSnapshot = { ...task.routeSnapshot, originalRequest: body };
        await this.store.updateTask(task.id, { routeSnapshot: task.routeSnapshot });
        await context.releaseConcurrency();
        return {
          statusCode: 202,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify(this.taskResponse(task)))
        };
      }
      task = capability === "text" ? await this.createTextTask(context, providerPayload) : await this.createProxyVideoTask(context, providerPayload);
      if (capability === "video") { task.routeSnapshot = { ...task.routeSnapshot, originalRequest: body }; await this.store.updateTask(task.id, { routeSnapshot: task.routeSnapshot }); }
      const response = capability === "text"
        ? await this.forwardRoutedText(context, task, request, body, providerEndpoint)
        : capability === "video"
          ? await this.forwardRoutedVideo(context, task, request, body, providerEndpoint)
          : await this.providerProxy.forward(context.provider, context.adapter, providerEndpoint, request.method, request.headers, providerPayload);
      if (isStreamingResponse(response, body)) {
        return this.streamGenerationResponse(response, task, capability, estimateSettings, releaseConcurrency);
      }

      let responseBody: Buffer;
      try { responseBody = Buffer.from(await response.arrayBuffer()); }
      catch (error) { await this.markSubmissionUnknown(task, error); throw error; }
      const responsePayload = parseResponsePayload(responseBody, response.headers.get("content-type"));
      await this.finishGenerationResponse(task, capability, response, responsePayload, estimateSettings, responseBody.byteLength);
      if (task.stage === "submission_unknown") throw unknownSubmissionError(task);
      await releaseConcurrency();
      return proxyResponse(response, responseBody);
    } catch (error) {
      await releaseConcurrency();
      if (task?.taskType === "text" && task.stage !== "submission_unknown") await this.failTextTask(task, error);
      else if (task && task.stage !== "submission_unknown") await this.failProxyVideoTask(task, error);
      else if (!task) await this.abortPreparedRequest(context);
      const publicError = task?.stage === "submission_unknown" ? unknownSubmissionError(task) : upstreamUnavailableError(error);
      if (task?.stage !== "submission_unknown") await this.failRequest(context.requestLogId, publicError);
      throw publicError;
    }
  }

  private async forwardRoutedText(
    context: PreparedGenerationContext, task: GenerationTask, request: FastifyRequest,
    body: Record<string, unknown>, endpoint: string
  ): Promise<Response> {
    const routes = context.routes ?? [{ adapter: context.adapter, provider: context.provider }];
    const failures: FailureRecord[] = [];
    for (let index = 0; index < routes.length; index += 1) {
      const { adapter, provider } = routes[index]!;
      const payload = providerPayloadForAdapter(adapter, body);
      await this.activateRoute(context, task, adapter, provider, payload);
      let response: Response;
      try {
        response = await this.providerProxy.forward(provider, adapter, endpoint, request.method, request.headers, payload);
      } catch (error) {
        if (this.isAmbiguousSubmitFailure(error)) await this.markSubmissionUnknown(task, error);
        if (index + 1 === routes.length || !this.isSafePreSubmitFailure(error)) throw error;
        failures.push(failureRecord({ stage: `text_route:${provider.slug}`, error }));
        await this.appendRouteFailures(task, failures);
        continue;
      }
      if (retryableTextStatus(response.status) && index + 1 < routes.length) {
        const errorBody = Buffer.from(await response.arrayBuffer());
        const errorPayload = parseResponsePayload(errorBody, response.headers.get("content-type"));
        if (!retryableMediaSubmission(response.status, errorPayload)) return new Response(new Uint8Array(errorBody), { status: response.status, headers: response.headers });
        failures.push(...responseFailureRecords(`text_route:${provider.slug}`, response, errorPayload, `provider_http_${response.status}`));
        await this.appendRouteFailures(task, failures);
        continue;
      }
      return response;
    }
    throw new PublicApiError(503, "model_service_unavailable", "No available text channel.");
  }

  private async withTextFailover<T>(context: PreparedGenerationContext, task: GenerationTask, call: (provider: Provider, adapter: ModelAdapter) => Promise<T>): Promise<T> {
    const routes = context.routes ?? [{ adapter: context.adapter, provider: context.provider }];
    const failures: FailureRecord[] = [];
    for (let index = 0; index < routes.length; index += 1) {
      const route = routes[index]!;
      await this.activateRoute(context, task, route.adapter, route.provider, task.requestPayload);
      try {
        return await call(route.provider, route.adapter);
      } catch (error) {
        const status = Number((error as { statusCode?: unknown })?.statusCode ?? 0);
        if ((!retryableTextStatus(status) && !this.isSafePreSubmitFailure(error)) || index + 1 === routes.length) throw error;
        failures.push(failureRecord({ stage: `text_route:${route.provider.slug}`, error }));
        await this.appendRouteFailures(task, failures);
      }
    }
    throw new PublicApiError(503, "model_service_unavailable", "No available text channel.");
  }

  private async appendRouteFailures(task: GenerationTask, failures: FailureRecord[]) {
    const current = await this.store.getTask(task.id) ?? task;
    const combined = failures.slice((current.failureRecords ?? []).length);
    if (!combined.length) return;
    Object.assign(task, await this.store.updateTask(task.id, { failureRecords: combined }));
    if (task.apiRequestId) await this.store.updateRequestLog(task.apiRequestId, { failureRecords: combined });
  }

  private async forwardRoutedVideo(context: PreparedGenerationContext, task: GenerationTask, request: FastifyRequest, body: Record<string, unknown>, fallbackEndpoint: string): Promise<Response> {
    const routes = context.routes ?? [{ adapter: context.adapter, provider: context.provider }];
    const failures: FailureRecord[] = [];
    for (let index = 0; index < routes.length; index += 1) {
      const route = routes[index]!;
      const { adapter, provider } = route;
      let payload: Record<string, unknown>;
      try {
      assertRouteParameters(adapter, body);
      payload = providerPayloadForAdapter(adapter, body);
      if (task.assetPreparation?.libraryId && task.assetPreparation.libraryId !== adapter.assetLibraryId) throw new PublicApiError(400, "asset_route_incompatible", "The backup route cannot access these prepared assets.");
      if (adapter.assetLibraryId && (task.assetPreparation || hasPrivateReferences(body))) {
        const library = await this.store.getAssetLibrary(adapter.assetLibraryId);
        const control = library ? await this.store.getProvider(library.providerId) : null;
        if (!context.auth.token.scopes.includes(SCOPES.assetsAccess) || !library?.enabled || !control || !tokenAllowsAssetLibrary(context.auth.token, library.projectKey) || (control.config.upstreamAccountKey ?? control.id) !== (provider.config.upstreamAccountKey ?? provider.id) || library.upstreamProjectName !== String(provider.config.projectName ?? "default")) throw new PublicApiError(400, "asset_route_incompatible", "The route cannot access this private asset library/account/project.");
      }
      if (isSeedance(adapter) || hasPrivateReferences(body)) {
        const personPayload = this.personAssets ? await this.personAssets.prepare(context.auth.account.id, adapter, provider, body) : body;
        payload = isSeedance(adapter) ? seedancePayload(adapter, personPayload) : providerPayloadForAdapter(adapter, personPayload);
      }
      } catch (error) {
        if (index + 1 >= routes.length || (error instanceof PublicApiError && !["route_parameters_incompatible", "asset_route_incompatible", "seedance_parameter_invalid"].includes(error.code))) throw error;
        failures.push(failureRecord({ stage: `video_route_skip:${provider.slug}`, error }));
        await this.appendRouteFailures(task, failures); continue;
      }
      const preparedPayload = task.routeSnapshot?.preparedPayload;
      if (preparedPayload && typeof preparedPayload === "object") payload = providerPayloadForAdapter(adapter, preparedPayload as Record<string, unknown>);
      await this.activateRoute(context, task, adapter, provider, payload);
      if (isSeedance(adapter) && this.publicBaseUrl) {
        const callbackToken = randomBytes(32).toString("hex");
        payload.callback_url = new URL(`/callbacks/video/${task.id}/${callbackToken}`, this.publicBaseUrl).toString();
        task.routeSnapshot = { ...task.routeSnapshot, callbackHash: createHash("sha256").update(callbackToken).digest("hex") };
        await this.store.updateTask(task.id, { routeSnapshot: task.routeSnapshot });
      }
      const endpoint = adapter.endpoint && adapter.endpoint !== "/" ? adapter.endpoint : fallbackEndpoint;
      let response: Response;
      const releaseProvider = onceAsync(await this.rateLimit.enterProviderConcurrency(provider.id, providerRequestConcurrency(provider)));
      try {
        if (!await this.store.beginTaskSubmission(task.id, context.preparationOwner)) throw new PublicApiError(409, "submission_already_started", "Another worker has started this submission.");
        response = await this.providerProxy.forward(provider, adapter, endpoint, request.method, request.headers, payload);
      } catch (error) {
        await releaseProvider();
        if (error instanceof PublicApiError && error.code === "submission_already_started") { task.stage = "submission_unknown"; throw error; }
        if (this.isSafePreSubmitFailure(error)) await this.store.updateTask(task.id, { stage: "submitting" });
        if (this.isSafePreSubmitFailure(error) && index + 1 < routes.length) {
          failures.push(failureRecord({ stage: `video_route:${provider.slug}`, error }));
          await this.appendRouteFailures(task, failures);
          continue;
        }
        if (this.isAmbiguousSubmitFailure(error)) await this.markSubmissionUnknown(task, error);
        throw error;
      }
      let bytes: Buffer;
      try { bytes = Buffer.from(await response.arrayBuffer()); } catch (error) { await this.markSubmissionUnknown(task, error); throw error; } finally { await releaseProvider(); }
      const responsePayload = parseResponsePayload(bytes, response.headers.get("content-type"));
      const acceptedTaskId = responsePayload ? extractString(responsePayload, stringValue(adapter.responseMapping.taskIdPath, "$.id")) : null;
      const retryable = retryableMediaSubmission(response.status, responsePayload);
      if (retryable && index + 1 < routes.length && !acceptedTaskId) {
        failures.push(...responseFailureRecords(`video_route:${provider.slug}`, response, responsePayload, `provider_http_${response.status}`));
        await this.appendRouteFailures(task, failures);
        Object.assign(task, await this.store.updateTask(task.id, { stage: "submitting" }));
        // The response is fully consumed and explicitly rejects submission, so no upstream task can be duplicated.
        continue;
      }
      return new Response(new Uint8Array(bytes), { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    throw new PublicApiError(503, "video_provider_unavailable", "No available video channel accepted the request.");
  }

  async createConfiguredVideo(request: FastifyRequest, body: Record<string, unknown>): Promise<GatewayProxyResponse> {
    const verified = await this.auth.verifyRequestToken(request);
    const modelKey = await this.requestedModelKey(body);
    if (!modelKey) throw new PublicApiError(400, "model_required", "Video requests must include a platform model ID.");
    const model = await this.store.getModel(modelKey);
    const candidates = model ? (await this.auth.authorizeModel(verified, modelKey, "video")).routes : [];
    const channel = candidates[0]?.adapter ?? null;
    if (channel?.requestMapping.strategy === "tencent-vod-vega-video" && this.vod) return { statusCode: 202, headers: {}, body: Buffer.from(JSON.stringify(await this.vod.createRequest(request, body))) };
    if (!model || model.capability !== "video" || !channel) {
      throw new PublicApiError(404, "model_not_found", "Requested video model is not available.");
    }

    const endpoint = channel.endpoint.trim();
    if (!endpoint || (endpoint === "/" && !isAliyunYikeVideoAdapter(channel))) {
      throw new PublicApiError(503, "video_create_endpoint_missing", "The video model create endpoint is not configured.");
    }
    return this.passthroughPath(request, body, endpoint, "video");
  }

  private async createAliyunYikeVideo(request: FastifyRequest, body: Record<string, unknown>): Promise<GatewayProxyResponse> {
    const modelKey = await this.requestedModelKey(body);
    if (!modelKey) throw new PublicApiError(400, "model_required", "Video requests must include a platform model ID.");
    const estimateSettings = aliyunYikeBillingSettings(body);
    const context = await this.prepareGeneration(
      request,
      "video",
      modelKey,
      recordValue(body.metadata),
      "gateway",
      "/v1/videos/generations",
      estimateSettings,
      (adapter) => {
        if (!isAliyunYikeVideoAdapter(adapter)) {
          throw new PublicApiError(400, "capability_mismatch", "The requested video model is not configured for Alibaba Yike.");
        }
      }
    );
    let task: GenerationTask | null = null;
    let releaseProviderConcurrency: (() => Promise<void>) | null = null;
    try {
      const providerPayload = providerPayloadForAdapter(context.adapter, body);
      const preparation = this.referenceAssets
        ? await this.referenceAssets.buildPreparation(context.adapter, providerPayload, context.auth.account.id)
        : null;
      if (preparation?.hasReferences) {
        task = await this.createProxyVideoTask(context, providerPayload, {
          stage: "asset_preparing",
          assetPreparation: {
            ...preparation.state,
            endpoint: context.adapter.endpoint,
            method: "POST"
          }
        });
        await context.releaseConcurrency();
        return {
          statusCode: 202,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify(this.taskResponse(task)))
        };
      }
      releaseProviderConcurrency = onceAsync(
        await this.rateLimit.enterProviderConcurrency(context.provider.id, providerRequestConcurrency(context.provider))
      );
      task = await this.createProxyVideoTask(context, providerPayload);
      let response: Response;
      try {
        response = await this.providerProxy.forward(
          context.provider,
          context.adapter,
          context.adapter.endpoint,
          "POST",
          request.headers,
          providerPayload
        );
      } finally {
        await releaseProviderConcurrency();
      }

      const responseBody = Buffer.from(await response.arrayBuffer());
      const responsePayload = parseResponsePayload(responseBody, response.headers.get("content-type"));
      const result = aliyunYikeCreateResult(context.adapter, responsePayload, response.ok, response.status);
      const records = result.errorCode ? responseFailureRecords("generation_create", response, responsePayload, result.errorCode, result.errorMessage) : [];
      const updatedTask =
        (await this.store.updateTask(task.id, {
          status: result.status,
          providerTaskId: result.providerTaskId,
          responsePayload,
          outputs: result.outputs,
          errorCode: result.errorCode,
          errorMessage: result.errorMessage,
          failureRecords: records,
          finishedAt: isTerminalTaskStatus(result.status) ? nowIso() : null
        })) ?? task;
      await this.store.updateRequestLog(context.requestLogId, {
        status: requestStatusForTask(result.status),
        statusCode: response.status,
        responseBytes: responseBody.byteLength,
        durationMs: taskDurationMs(updatedTask),
        errorCode: result.errorCode,
        errorMessage: result.errorMessage,
        failureRecords: records,
      });
      if (result.status === "completed") {
        await this.billing.capture(updatedTask, updatedTask.estimatedCredits);
        await this.billing.settleTokenBudgetReservation(context.auth.token.id, context.requestLogId, updatedTask.estimatedCredits);
        await this.billing.recordUsage(
          context.auth.account.id,
          context.auth.token.id,
          context.estimatedCredits,
          updatedTask.estimatedCredits
        );
      } else if (result.status === "failed") {
        await this.billing.release(updatedTask);
        await this.billing.releaseTokenBudgetReservation(context.auth.token.id, context.requestLogId);
        await this.billing.recordUsage(context.auth.account.id, context.auth.token.id, context.estimatedCredits, 0);
      } else {
        await this.billing.recordUsage(context.auth.account.id, context.auth.token.id, context.estimatedCredits, 0);
      }
      return proxyResponse(response, responseBody);
    } catch (error) {
      if (task) await this.failProxyVideoTask(task, error);
      else if (!task) await this.abortPreparedRequest(context);
      const publicError = upstreamUnavailableError(error);
      await this.failRequest(context.requestLogId, publicError);
      throw publicError;
    } finally {
      if (releaseProviderConcurrency) await releaseProviderConcurrency();
      await context.releaseConcurrency();
    }
  }

  async createConfiguredImage(request: FastifyRequest, body: Record<string, unknown>): Promise<GatewayProxyResponse> {
    await this.auth.verifyRequestToken(request);
    const modelKey = typeof body.model === "string" ? body.model.trim() : "";
    if (!modelKey) throw new PublicApiError(400, "model_required", "Image requests must include a platform model ID.");
    const model = await this.store.getModel(modelKey);
    const available = model ? await this.store.modelAdaptersForModel(model.id) : [];
    if (!available.some((a) => isSupportedImageAdapter(a))) throw new PublicApiError(404, "model_not_found", "Requested image model is not available.");
    if (!model || model.capability !== "image") throw new PublicApiError(404, "model_not_found", "Requested image model is not available.");
    return this.createRoutedImage(request, body);
  }

  private async createRoutedImage(request: FastifyRequest, body: Record<string, unknown>): Promise<GatewayProxyResponse> {
    const context = await this.prepareGeneration(request, "image", String(body.model), recordValue(body.metadata), "gateway", "/v1/images/generations", body);
    if ((context.routes?.length ?? 1) === 1) {
      try {
        if (isTencentImageAdapter(context.adapter)) tencentImageCreatePayload(context.provider, context.adapter, body);
        else if (isRightApiImageAdapter(context.adapter)) await rightApiImageCreatePayload(context.adapter, body, { allowPrivateNetwork: process.env.NODE_ENV === "test" || process.env.VITEST === "true" });
        else if (isVolcengineSyncImageAdapter(context.adapter)) volcengineImageCreatePayload(context.adapter, body);
        else if (isTiptotipImageAdapter(context.adapter)) tiptotipImageCreatePayload(context.adapter, body);
        else await openAiImageCreatePayload(context.adapter, body);
      } catch (error) { await this.abortPreparedRequest(context); await context.releaseConcurrency(); throw error; }
    }
    const task = await this.store.createTask({
      id: isQueuedSyncImageAdapter(context.adapter) ? id("img") : id("task"),
      accountId: context.auth.account.id, apiTokenId: context.auth.token.id, apiRequestId: context.requestLogId,
      requestId: id("req"), taskType: "image", provider: context.provider.slug, model: context.model.modelKey,
      modelAdapterKey: context.adapter.adapterKey, routeSnapshot: { ...this.routeSnapshot(context.adapter, context.provider, context.pricingRule), originalRequest: body },
      status: "processing", stage: "direct", providerTaskId: null, requestPayload: redactImagePayload(body), responsePayload: null,
      outputs: [], errorCode: null, errorMessage: null, estimatedCredits: context.estimatedCredits, capturedCredits: 0,
      pricingRuleId: context.pricingRuleId, pricingRuleSnapshot: context.pricingRule, billingGroupId: context.billingGroupId,
      billingMultiplier: context.billingMultiplier, billingStatus: "reserved", billingLedgerId: null, pollCount: 0, nextPollAt: null,
      startedAt: nowIso(), finishedAt: null
    });
    await this.store.updateRequestLog(context.requestLogId, { generationTaskId: task.id, status: "processing" });
    if (isQueuedSyncImageAdapter(context.adapter)) {
      this.activeSyncImageTasks.add(task.id);
      void this.executeImageRoutes(context, task, body).catch(() => undefined).finally(() => this.activeSyncImageTasks.delete(task.id));
      return { statusCode: 202, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ ...this.taskResponse(task), ...(isTiptotipImageAdapter(context.adapter) ? { object: "image.generation" } : {}), id: task.id, images: [] })) };
    }
    return this.executeImageRoutes(context, task, body);
  }

  private async executeImageRoutes(context: PreparedGenerationContext, task: GenerationTask, body: Record<string, unknown>): Promise<GatewayProxyResponse> {
    const routes = context.routes ?? [{ adapter: context.adapter, provider: context.provider }];
    const failures: FailureRecord[] = [];
    let submitted = false;
    let gotOutput = false;
    try {
      for (let index = 0; index < routes.length; index++) {
        const { adapter, provider } = routes[index]!;
        let payload: Record<string, unknown>;
        try {
          assertRouteParameters(adapter, body);
          assertImageProtocolParameters(adapter, context.routes?.[0]?.adapter ?? context.adapter, body);
          payload = isTencentImageAdapter(adapter) ? tencentImageCreatePayload(provider, adapter, body)
            : isRightApiImageAdapter(adapter) ? await rightApiImageCreatePayload(adapter, body, { allowPrivateNetwork: process.env.NODE_ENV === "test" || process.env.VITEST === "true" })
            : isVolcengineSyncImageAdapter(adapter) ? volcengineImageCreatePayload(adapter, body)
            : isTiptotipImageAdapter(adapter) ? tiptotipImageCreatePayload(adapter, body)
            : await openAiImageCreatePayload(adapter, body);
        } catch (error) {
          failures.push(failureRecord({ stage: `image_route_skip:${provider.slug}`, error }));
          await this.appendRouteFailures(task, failures);
          if (index + 1 < routes.length) continue;
          throw error;
        }
        await this.activateRoute(context, task, adapter, provider, payload);
        const release = onceAsync(await this.rateLimit.enterProviderConcurrency(provider.id, providerRequestConcurrency(provider)));
        let response: Response;
        try {
          // Persist the boundary before sending: a process restart must not replay an in-flight submission.
          const refs = isOpenAiSyncImageAdapter(adapter) ? platformReferenceImages(body, adapter) ?? [] : [];
          const files = [];
          if (refs.length) {
            for (const [i, url] of refs.entries()) {
              const dataUrl = await this.referenceImageDataUrl(url);
              const match = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl);
              if (!match) throw new PublicApiError(422, "reference_image_fetch_failed", "Reference image could not be read.");
              files.push({ fieldName: refs.length > 1 ? "image[]" : "image", filename: `reference-${i}`, contentType: match[1]!, bytes: Buffer.from(match[2]!, "base64") });
            }
          }
          if (!await this.store.beginTaskSubmission(task.id)) throw new PublicApiError(409, "submission_already_started", "Another worker has started this submission.");
          submitted = true;
          if (refs.length) {
            response = await this.mediaProvider.forwardMultipart(provider, "/images/edits", Object.fromEntries(Object.entries(payload).filter(([key]) => !["reference_images", "image"].includes(key)).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)])), files);
          } else {
            response = await this.mediaProvider.forward(provider, adapter.endpoint || "/images/generations", adapter.method, payload,
              isTencentImageAdapter(adapter) ? String(adapter.requestMapping.action ?? "CreateAigcImageTask") : "");
          }
        } catch (error) {
          if (this.isSafePreSubmitFailure(error)) {
            submitted = false;
            await this.store.updateTask(task.id, { stage: "submitting" });
            if (index + 1 < routes.length) {
              failures.push(failureRecord({ stage: `image_route:${provider.slug}`, error })); await this.appendRouteFailures(task, failures); continue;
            }
          }
          throw error;
        } finally { await release(); }
        let bytes: Buffer;
        try { bytes = Buffer.from(await response.arrayBuffer()); } catch (error) { await this.markSubmissionUnknown(task, error); throw error; }
        const raw = parseResponsePayload(bytes, response.headers.get("content-type"));
        if (retryableMediaSubmission(response.status, raw) && index + 1 < routes.length) {
          const result = configuredImageCreateResult(adapter, raw, response.ok, response.status);
          if (!result.providerTaskId && !result.outputs.length) {
            submitted = false;
            failures.push(...responseFailureRecords(`image_route:${provider.slug}`, response, raw, `provider_http_${response.status}`));
            await this.appendRouteFailures(task, failures);
            await this.store.updateTask(task.id, { stage: "submitting" }); continue;
          }
        }
        let result = configuredImageCreateResult(adapter, raw, response.ok, response.status);
        const responseError = !response.ok || Boolean(raw && hasProviderError(raw));
        const synchronousOutput = isOpenAiSyncImageAdapter(adapter) && Boolean(syncImageOutput(raw))
          || isVolcengineSyncImageAdapter(adapter) && Boolean(raw && volcengineImageOutputs(raw, payload).length);
        if (responseError && result.providerTaskId) {
          // Acceptance wins over an inconsistent HTTP/error envelope. Query this
          // exact upstream task to establish its outcome before releasing credits.
          Object.assign(task, await this.store.updateTask(task.id, {
            providerTaskId: result.providerTaskId, status: "processing", stage: "provider_processing",
            responsePayload: raw ? redactImagePayload(raw) : null,
            failureRecords: responseFailureRecords(`image_route:${provider.slug}`, response, raw, "accepted_response_error")
          }));
          await this.billing.recordUsage(task.accountId, context.auth.token.id, task.estimatedCredits, 0, 1, `media-initial:${task.id}`);
          return proxyResponse(response, bytes);
        }
        if (responseError && !synchronousOutput && !result.outputs.length) {
          submitted = false;
          await this.failUpstreamTask(task, response, raw, bytes.byteLength);
          if (isQueuedSyncImageAdapter(adapter)) {
            const failed = { ...this.taskResponse((await this.store.getTask(task.id))!), ...(raw?.error ? { error: raw.error } : {}) };
            await this.store.updateTask(task.id, { responsePayload: failed });
          }
          return proxyResponse(response, bytes);
        }
        if (isTiptotipImageAdapter(adapter) && !responseError) {
          const items = tiptotipImageOutputs(raw);
          if (items.length) {
            gotOutput = true;
            await this.store.updateTask(task.id, { stage: "materializing", responsePayload: raw });
            const outputs = await this.materializeTiptotipImages(task, raw, body);
            result = { status: "completed", outputs, providerTaskId: null, errorCode: null, errorMessage: null };
          } else {
            result = { status: "processing", outputs: [], providerTaskId: null, errorCode: null, errorMessage: null };
          }
        } else if (isVolcengineSyncImageAdapter(adapter)) {
          const outputs = raw ? volcengineImageOutputs(raw, payload) : [];
          result = { status: outputs.length ? "completed" : "processing", outputs, providerTaskId: null, errorCode: null, errorMessage: null };
        } else if (isOpenAiSyncImageAdapter(adapter)) {
          const item = syncImageOutput(raw);
          if (item) {
            gotOutput = true;
            let url = item.url;
            if (!url && item.b64) {
              await this.store.updateTask(task.id, { stage: "materializing", responsePayload: raw });
              if (!this.mediaStorage) throw new PublicApiError(503, "media_storage_unavailable", "Image storage is not configured.");
              const decoded = decodeSyncImageBase64(item.b64);
              if (!decoded) throw new PublicApiError(502, "provider_result_invalid", "The generated image could not be decoded.");
              const stored = await this.mediaStorage.put(decoded.bytes, decoded.mimeType, `images/${task.id}${imageFileExtension(decoded.mimeType)}`);
              const expiresAt = new Date(Date.now() + this.mediaStorage.urlTtlSeconds * 1000).toISOString();
              const artifact = await this.store.createMediaArtifact({ taskId: task.id, accountId: task.accountId, storageKey: stored.storageKey, mimeType: decoded.mimeType, bytes: stored.bytes, sha256: stored.sha256, expiresAt });
              url = this.mediaStorage.signedUrl(artifact.id, Math.floor(Date.parse(expiresAt) / 1000));
            }
            result = { status: "completed", outputs: [{ url, mime_type: syncImageUrlMimeType(url ?? "", body.output_format), size: typeof body.size === "string" ? body.size : item.width && item.height ? `${item.width}x${item.height}` : "1024x1024" }], providerTaskId: null, errorCode: null, errorMessage: null };
          }
        }
        gotOutput = result.outputs.length > 0;
        if (gotOutput) await this.store.updateTask(task.id, { responsePayload: raw, outputs: result.outputs, stage: "materializing" });
        if (!result.providerTaskId && !gotOutput && !hasProviderError(raw ?? {}) && result.errorCode !== "provider_task_failed") {
          await this.markSubmissionUnknown(task, new Error("The success response contains neither a task ID nor image output."));
          return { statusCode: 202, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(this.taskResponse((await this.store.getTask(task.id))!))) };
        }
        Object.assign(task, await this.store.updateTask(task.id, {
          status: result.status, stage: taskStageForStatus(result.status), providerTaskId: result.providerTaskId,
          responsePayload: raw ? redactImagePayload(raw) : null, outputs: result.outputs, errorCode: result.errorCode, errorMessage: result.errorMessage,
          finishedAt: isTerminalTaskStatus(result.status) ? nowIso() : null
        }));
        if (result.status === "completed") await this.captureCompletedImageTask(task, result.outputs.length, true);
        else if (result.status === "failed") { await this.billing.release(task); await this.billing.releaseTokenBudgetReservation(context.auth.token.id, context.requestLogId); }
        else await this.billing.recordUsage(task.accountId, context.auth.token.id, task.estimatedCredits, 0, 1, `media-initial:${task.id}`);
        await this.store.updateRequestLog(context.requestLogId, { status: requestStatusForTask(result.status), statusCode: response.status, responseBytes: bytes.byteLength });
        if (isQueuedSyncImageAdapter(adapter)) {
          const canonical = { ...this.taskResponse((await this.store.getTask(task.id))!), id: task.id, object: "image.generation", images: result.outputs };
          await this.store.updateTask(task.id, { responsePayload: canonical });
          return { statusCode: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(canonical)) };
        }
        return proxyResponse(response, bytes);
      }
      throw new PublicApiError(503, "image_provider_unavailable", "No compatible image route is available.");
    } catch (error) {
      if (error instanceof PublicApiError && error.code === "submission_already_started" || task.errorCode === "billing_adjustment_pending") throw error;
      if (gotOutput) {
        await this.store.updateTask(task.id, { status: "processing", stage: "materializing", errorCode: "image_finalization_pending", errorMessage: "Image accepted; storage or settlement will be retried without generating again." });
      } else if (task.providerTaskId) {
        await this.store.updateTask(task.id, { errorCode: "image_settlement_pending", errorMessage: "The accepted image task will be reconciled on its original channel." });
      } else if (submitted && !this.isSafePreSubmitFailure(error)) await this.markSubmissionUnknown(task, error);
      else {
        await this.billing.release(task); await this.billing.releaseTokenBudgetReservation(context.auth.token.id, context.requestLogId);
        await this.store.updateTask(task.id, { status: "failed", stage: "failed", errorCode: errorCode(error, "image_route_failed"), errorMessage: error instanceof Error ? error.message : "Image submission failed.", failureRecords: [failureRecord({ stage: "image_submission", error })], finishedAt: nowIso() });
      }
      throw task.stage === "submission_unknown" ? unknownSubmissionError(task) : error;
    } finally { await context.releaseConcurrency(); }
  }

  private async enqueueSyncImage(context: PreparedGenerationContext, body: Record<string, unknown>, releaseProviderConcurrency: () => Promise<void>): Promise<GatewayProxyResponse> {
    if (isOpenAiSyncImageAdapter(context.adapter) && !this.mediaStorage) throw new PublicApiError(503, "media_storage_unavailable", "Image storage is not configured.");
    if (typeof body.prompt !== "string" || !body.prompt.trim()) throw new PublicApiError(400, "prompt_required", "Image requests must include a prompt.");
    if (isVolcengineSyncImageAdapter(context.adapter)) volcengineImageCreatePayload(context.adapter, body);
    const taskId = id("img");
    let task: GenerationTask | null = null;
    try {
      task = await this.store.createTask({
        id: taskId,
        accountId: context.auth.account.id, apiTokenId: context.auth.token.id, apiRequestId: context.requestLogId,
        requestId: id("req"), taskType: "image", provider: context.provider.slug, model: context.model.modelKey,
        modelAdapterKey: context.adapter.adapterKey, status: "processing", stage: "direct", providerTaskId: taskId,
        requestPayload: redactImagePayload(syncImageFields(body)), responsePayload: null, outputs: [], errorCode: null, errorMessage: null,
        estimatedCredits: context.estimatedCredits, capturedCredits: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, usageSource: null,
        pricingRuleId: context.pricingRuleId, pricingRuleSnapshot: context.pricingRule, billingGroupId: context.billingGroupId, billingMultiplier: context.billingMultiplier,
        billingStatus: "reserved", billingLedgerId: null, pollCount: 0, nextPollAt: null, startedAt: nowIso(), finishedAt: null
      });
      await this.store.updateRequestLog(context.requestLogId, { generationTaskId: task.id, status: "processing" });
      await releaseProviderConcurrency();
      void this.runQueuedSyncImage(context, body, task, taskId).catch(() => undefined);
    } catch (error) {
      const publicError = error instanceof PublicApiError ? error : upstreamUnavailableError(error);
      if (task) {
        await this.store.updateTask(task.id, {
          status: "failed",
          stage: "failed",
          errorCode: publicError.code,
          errorMessage: publicError.message,
          finishedAt: nowIso()
        });
      }
      throw publicError;
    }
    const processing = { id: taskId, object: "image.generation", status: "processing", stage: "processing", model: context.model.modelKey, images: [], usage: { estimated_credits: context.estimatedCredits, captured_credits: 0 }, error: null };
    return { statusCode: 202, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(processing)) };
  }

  private async runQueuedSyncImage(context: PreparedGenerationContext, body: Record<string, unknown>, existingTask: GenerationTask | null, taskId: string): Promise<void> {
    if (this.activeSyncImageTasks.has(taskId)) return;
    this.activeSyncImageTasks.add(taskId);
    let lease: (() => Promise<void>) | null = null;
    try {
      lease = onceAsync(await this.rateLimit.enterProviderConcurrency(context.provider.id, providerRequestConcurrency(context.provider)));
      await this.executeSyncImage(context, body, lease, taskId, existingTask);
    } catch {
      await context.releaseConcurrency();
    } finally {
      await lease?.();
      this.activeSyncImageTasks.delete(taskId);
    }
  }

  private async executeSyncImage(context: PreparedGenerationContext, body: Record<string, unknown>, releaseProviderConcurrency: () => Promise<void>, taskId = id("img"), existingTask: GenerationTask | null = null): Promise<GatewayProxyResponse> {
    if (isOpenAiSyncImageAdapter(context.adapter) && !this.mediaStorage) throw new PublicApiError(503, "media_storage_unavailable", "Image storage is not configured.");
    if (typeof body.prompt !== "string" || !body.prompt.trim()) throw new PublicApiError(400, "prompt_required", "Image requests must include a prompt.");
    let task: GenerationTask | null = null;
    try {
      task = existingTask ?? await this.store.createTask({
        id: taskId,
        accountId: context.auth.account.id, apiTokenId: context.auth.token.id, apiRequestId: context.requestLogId,
        requestId: id("req"), taskType: "image", provider: context.provider.slug, model: context.model.modelKey,
        modelAdapterKey: context.adapter.adapterKey, status: "processing", stage: "direct", providerTaskId: taskId,
        requestPayload: redactImagePayload(syncImageFields(body)), responsePayload: null, outputs: [], errorCode: null, errorMessage: null,
        estimatedCredits: context.estimatedCredits, capturedCredits: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, usageSource: null,
        pricingRuleId: context.pricingRuleId, pricingRuleSnapshot: context.pricingRule, billingGroupId: context.billingGroupId, billingMultiplier: context.billingMultiplier,
        billingStatus: "reserved", billingLedgerId: null, pollCount: 0, nextPollAt: null, startedAt: nowIso(), finishedAt: null
      });
      if (!existingTask) await this.store.updateRequestLog(context.requestLogId, { generationTaskId: task.id, status: "processing" });
      await this.store.updateTask(task.id, { stage: "provider_processing" });
      if (isVolcengineSyncImageAdapter(context.adapter)) {
        const providerPayload = volcengineImageCreatePayload(context.adapter, body);
        const providerStartedAt = Date.now();
        this.syncImageLog({ taskId: task.id, endpoint: context.adapter.endpoint }, "Volcengine sync image provider request started");
        let response: Response;
        try {
          response = await this.mediaProvider.forward(
            context.provider,
            context.adapter.endpoint || "/images/generations",
            "POST",
            providerPayload
          );
        } finally {
          await releaseProviderConcurrency();
        }
        const responseBody = Buffer.from(await response.arrayBuffer());
        const payload = parseResponsePayload(responseBody, response.headers.get("content-type"));
        this.syncImageLog(
          { taskId: task.id, statusCode: response.status, ok: response.ok, responseBytes: responseBody.byteLength, durationMs: Date.now() - providerStartedAt },
          "Volcengine sync image provider response received"
        );
        if (!response.ok || (payload && hasProviderError(payload))) {
          throw syncImageProviderHttpError(response.status, payload, response.headers);
        }
        if (!payload) throw new SyncImageError(502, "provider_response_invalid", "Upstream image provider returned a non-JSON response.");
        const images = volcengineImageOutputs(payload, providerPayload);
        if (!images.length) throw new SyncImageError(502, "provider_result_missing", "Upstream image provider returned no image URL.", { payload, statusCode: response.status, requestId: response.headers.get("x-request-id") });
        await this.store.updateTask(task.id, { stage: "materializing" });
        const captured = await this.captureCompletedImageTask(task, images.length, true);
        const canonical = {
          id: task.id,
          object: "image.generation",
          status: "completed",
          stage: "completed",
          model: context.model.modelKey,
          images,
          usage: { estimated_credits: task.estimatedCredits, captured_credits: captured },
          error: null
        };
        const updated = await this.store.updateTask(task.id, {
          status: "completed",
          stage: "completed",
          responsePayload: canonical,
          outputs: images,
          finishedAt: nowIso(),
          capturedCredits: captured
        });
        await this.store.updateRequestLog(context.requestLogId, {
          status: "completed",
          statusCode: 200,
          responseBytes: Buffer.byteLength(JSON.stringify(canonical)),
          durationMs: elapsedMs(task.startedAt),
          capturedCredits: captured
        });
        this.syncImageLog({ taskId: task.id, status: "completed", outputCount: images.length, capturedCredits: captured }, "Volcengine sync image task completed");
        return { statusCode: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(updated?.responsePayload ?? canonical)) };
      }
      if (!this.mediaStorage) throw new PublicApiError(503, "media_storage_unavailable", "Image storage is not configured.");
      const refs = platformReferenceImages(body, context.adapter) ?? [];
      const providerEndpoint = refs.length ? "/images/edits" : "/images/generations";
      const providerStartedAt = Date.now();
      this.syncImageLog({ taskId: task.id, endpoint: providerEndpoint, hasReferenceImage: refs.length > 0 }, "sync image provider request started");
      let response: Response;
      try {
        if (refs.length) {
          const files: Array<{ fieldName: string; filename: string; contentType: string; bytes: Buffer }> = [];
          for (const [index, referenceImage] of refs.entries()) {
            const dataUrl = await this.referenceImageDataUrl(referenceImage);
            const match = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl);
            if (!match) throw new PublicApiError(422, "reference_image_fetch_failed", "Reference image could not be downloaded.");
            files.push({
              fieldName: refs.length > 1 ? "image[]" : "image",
              filename: `reference-image-${index + 1}`,
              contentType: match[1]!,
              bytes: Buffer.from(match[2]!, "base64")
            });
          }
          await releaseProviderConcurrency();
          response = await this.mediaProvider.forwardMultipart(context.provider, providerEndpoint, {
            model: context.adapter.modelKey, prompt: String(body.prompt ?? ""), ...(typeof body.size === "string" ? { size: body.size } : {}), ...(typeof body.output_format === "string" ? { output_format: body.output_format } : {}), ...(body.output_compression != null ? { output_compression: String(body.output_compression) } : {})
          }, files);
        } else {
          const payload = { model: context.adapter.modelKey, prompt: String(body.prompt ?? ""), ...(typeof body.size === "string" ? { size: body.size } : {}), ...(typeof body.output_format === "string" ? { output_format: body.output_format } : {}), ...(body.output_compression != null ? { output_compression: body.output_compression } : {}) };
          try { response = await this.mediaProvider.forward(context.provider, providerEndpoint, "POST", payload); } finally { await releaseProviderConcurrency(); }
        }
      } catch (error) {
        this.syncImageLog({ taskId: task.id, endpoint: providerEndpoint, durationMs: Date.now() - providerStartedAt, ...syncImageDiagnosticFields(error) }, "sync image provider request failed");
        throw error;
      }
      this.syncImageLog({ taskId: task.id, endpoint: providerEndpoint, statusCode: response.status, ok: response.ok, durationMs: Date.now() - providerStartedAt }, "sync image provider response received");
      let responseBody: Buffer;
      try {
        responseBody = Buffer.from(await response.arrayBuffer());
      } catch (error) {
        this.syncImageLog({ taskId: task.id, stage: "provider_response_read", durationMs: Date.now() - providerStartedAt, error: error instanceof Error ? error.name : "unknown" }, "sync image provider response body read failed");
        throw new SyncImageError(502, "provider_response_read_failed", "Upstream image provider closed the response before it could be read.", error);
      }
      this.syncImageLog({ taskId: task.id, responseBytes: responseBody.byteLength, durationMs: Date.now() - providerStartedAt }, "sync image provider response body read completed");
      const payload = parseResponsePayload(responseBody, response.headers.get("content-type"));
      const output = syncImageOutput(payload);
      const b64 = output?.b64 ?? null;
      const outputUrl = output?.url ?? null;
      this.syncImageLog({ taskId: task.id, dataIsArray: Array.isArray(payload?.data), dataLength: Array.isArray(payload?.data) ? payload.data.length : 0, b64Present: Boolean(b64), b64Chars: b64?.length ?? 0, urlPresent: Boolean(outputUrl), outputSource: b64 ? "b64_json" : outputUrl ? "url" : "none" }, "sync image provider payload parsed");
      if (!response.ok || (payload && hasProviderError(payload))) {
        throw syncImageProviderHttpError(response.status, payload, response.headers);
      }
      if (!b64 && !outputUrl) throw new SyncImageError(502, "provider_result_missing", "Upstream image provider returned no image data or image URL.", { payload, statusCode: response.status, requestId: response.headers.get("x-request-id") });
      const imageSize = typeof body.size === "string"
        ? body.size
        : output?.width && output?.height
          ? `${output.width}x${output.height}`
          : "1024x1024";
      let image: { url: string; mime_type: string; size: string };
      if (!b64 && outputUrl) {
        const mimeType = syncImageUrlMimeType(outputUrl, body.output_format);
        image = { url: outputUrl, mime_type: mimeType, size: imageSize };
        this.syncImageLog({ taskId: task.id, outputHost: new URL(outputUrl).host, mimeType }, "sync image provider URL passed through");
      } else {
        await this.store.updateTask(task.id, { stage: "materializing" });
        const decoded = b64 ? decodeSyncImageBase64(b64) : null;
        if (!decoded) throw new SyncImageError(502, "provider_result_invalid", "Upstream image output is not a valid supported image.");
        const { bytes, mimeType } = decoded;
        this.syncImageLog({ taskId: task.id, materializedBytes: bytes.byteLength, mimeType, source: "b64_json" }, "sync image output materialized");
        let stored;
        try {
          stored = await this.mediaStorage.put(bytes, mimeType, `images/${task.id}${imageFileExtension(mimeType)}`);
        } catch (error) {
          throw new SyncImageError(503, "media_storage_unavailable", "Generated image could not be stored in object storage.", error);
        }
        this.syncImageLog({ taskId: task.id, storageKey: stored.storageKey, storedBytes: stored.bytes }, "sync image stored in object storage");
        const expiresAt = new Date(Date.now() + this.mediaStorage.urlTtlSeconds * 1000).toISOString();
        let artifact;
        try {
          artifact = await this.store.createMediaArtifact({ taskId: task.id, accountId: task.accountId, storageKey: stored.storageKey, mimeType, bytes: stored.bytes, sha256: stored.sha256, expiresAt });
        } catch (error) {
          throw new SyncImageError(503, "media_artifact_persist_failed", "Generated image was stored but its media record could not be saved.", error);
        }
        this.syncImageLog({ taskId: task.id, artifactId: artifact.id }, "sync image media artifact recorded");
        image = { url: this.mediaStorage.signedUrl(artifact.id, Math.floor(Date.parse(expiresAt) / 1000)), mime_type: mimeType, size: imageSize };
      }
      const captured = await this.captureCompletedImageTask(task, 1, true);
      const canonical = { id: task.id, object: "image.generation", status: "completed", stage: "completed", model: context.model.modelKey, images: [image], usage: { estimated_credits: task.estimatedCredits, captured_credits: captured }, error: null };
      const updated = await this.store.updateTask(task.id, { status: "completed", stage: "completed", responsePayload: canonical, outputs: [image], finishedAt: nowIso(), capturedCredits: captured });
      await this.store.updateRequestLog(context.requestLogId, { status: "completed", statusCode: 200, responseBytes: Buffer.byteLength(JSON.stringify(canonical)), durationMs: elapsedMs(task.startedAt), capturedCredits: captured });
      this.syncImageLog({ taskId: task.id, status: "completed", capturedCredits: captured }, "sync image task completed");
      return { statusCode: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(updated?.responsePayload ?? canonical)) };
    } catch (error) {
      if (task) {
        await this.billing.release(task);
        await this.billing.releaseTokenBudgetReservation(context.auth.token.id, context.requestLogId);
        const failure = syncImageFailure(error);
        const failed = {
          id: task.id,
          object: "image.generation",
          status: "failed",
          stage: "failed",
          model: context.model.modelKey,
          images: [],
          error: { code: failure.code, message: failure.message, ...(failure.type ? { type: failure.type } : {}) }
        };
        const records = [failureRecord({ stage: "image_generation", error, code: failure.code, message: failure.message, source: /^(media_|task_state_|billing_)/.test(failure.code) ? "platform" : undefined })];
        await this.store.updateTask(task.id, { failureRecords: records, status: "failed", stage: "failed", responsePayload: failed, errorCode: failed.error.code, errorMessage: failed.error.message, finishedAt: nowIso() });
        await this.store.updateRequestLog(context.requestLogId, { failureRecords: records, status: "failed", statusCode: failure.statusCode, errorCode: failed.error.code, errorMessage: failed.error.message });
        this.syncImageLog({ taskId: task.id, status: "failed", errorCode: failed.error.code, statusCode: failure.statusCode, ...syncImageDiagnosticFields(error) }, "sync image task failed");
        return { statusCode: failure.statusCode, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(failed)) };
      }
      throw error;
    } finally {
      await releaseProviderConcurrency();
      await context.releaseConcurrency();
    }
  }

  private async referenceImageDataUrl(url: string): Promise<string> {
    if (this.mediaStorage && url.startsWith(this.mediaStorage.publicBaseUrl + "/media/")) {
      const parsed = new URL(url);
      const artifactId = decodeURIComponent(parsed.pathname.split("/").pop() ?? "");
      const expires = Number(parsed.searchParams.get("expires"));
      if (!this.mediaStorage.verifySignature(artifactId, expires, parsed.searchParams.get("signature") ?? "")) throw new PublicApiError(422, "reference_image_fetch_failed", "Reference image URL is invalid or expired.");
      const artifact = await this.store.getMediaArtifact(artifactId);
      if (!artifact || Date.parse(artifact.expiresAt) <= Date.now()) throw new PublicApiError(422, "reference_image_fetch_failed", "Reference image URL is invalid or expired.");
      const object = await this.mediaStorage.get(artifact.storageKey);
      if (!object.body) throw new PublicApiError(422, "reference_image_fetch_failed", "Reference image could not be downloaded.");
      const bytes = Buffer.from(await new Response(object.body).arrayBuffer());
      return `data:${artifact.mimeType};base64,${bytes.toString("base64")}`;
    }
    return (await imageUrlsToDataUrls([url], { maxBytesPerImage: 10 * 1024 * 1024, maxTotalBytes: 10 * 1024 * 1024, timeoutMs: SYNC_IMAGE_URL_DOWNLOAD_TIMEOUT_MS, allowPrivateNetwork: process.env.NODE_ENV === "test" || process.env.VITEST === "true" }))[0]!;
  }

  private async executeConfiguredImageRequest(
    context: PreparedGenerationContext,
    requestPayload: Record<string, unknown>,
    invokeUpstream: () => Promise<Response>,
    releaseProviderConcurrency: () => Promise<void>
  ): Promise<GatewayProxyResponse> {
    let task: GenerationTask | null = null;
    try {
      task = await this.store.createTask({
        accountId: context.auth.account.id,
        apiTokenId: context.auth.token.id,
        apiRequestId: context.requestLogId,
        requestId: id("req"),
        taskType: "image",
        provider: context.provider.slug,
        model: context.model.modelKey,
        modelAdapterKey: context.adapter.adapterKey,
        status: "processing",
        providerTaskId: null,
        requestPayload: redactImagePayload(requestPayload),
        responsePayload: null,
        outputs: [],
        errorCode: null,
        errorMessage: null,
        estimatedCredits: context.estimatedCredits,
        capturedCredits: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        usageSource: null,
        pricingRuleId: context.pricingRuleId,
        pricingRuleSnapshot: context.pricingRule,
        billingGroupId: context.billingGroupId,
        billingMultiplier: context.billingMultiplier,
        billingStatus: "reserved",
        billingLedgerId: null,
        pollCount: 0,
        nextPollAt: null,
        startedAt: nowIso(),
        finishedAt: null
      });
      await this.store.updateRequestLog(context.requestLogId, { generationTaskId: task.id, status: "processing" });
      let response: Response;
      try {
        response = await invokeUpstream();
      } finally {
        await releaseProviderConcurrency();
      }
      const responseBody = Buffer.from(await response.arrayBuffer());
      const responsePayload = parseResponsePayload(responseBody, response.headers.get("content-type"));
      const result = configuredImageCreateResult(context.adapter, responsePayload, response.ok, response.status);
      const records = result.errorCode ? responseFailureRecords("generation_create", response, responsePayload, result.errorCode, result.errorMessage) : [];
      const updatedTask =
        (await this.store.updateTask(task.id, {
          status: result.status,
          providerTaskId: result.providerTaskId,
          responsePayload: responsePayload ? redactImagePayload(responsePayload) : null,
          outputs: result.outputs.map((output) => redactImagePayload(output)),
          errorCode: result.errorCode,
          errorMessage: result.errorMessage,
          failureRecords: records,
          finishedAt: isTerminalTaskStatus(result.status) ? nowIso() : null
        })) ?? task;
      await this.store.updateRequestLog(context.requestLogId, {
        status: result.status === "completed" ? "completed" : result.status === "failed" ? "failed" : "processing",
        statusCode: response.status,
        responseBytes: responseBody.byteLength,
        durationMs: elapsedMs(task.startedAt),
        errorCode: result.errorCode,
        errorMessage: result.errorMessage,
        failureRecords: records,
      });
      if (result.status === "completed") {
        await this.captureCompletedImageTask(updatedTask, result.outputs.length, true);
      } else if (result.status === "failed") {
        await this.billing.release(updatedTask);
        await this.billing.releaseTokenBudgetReservation(context.auth.token.id, context.requestLogId);
        await this.billing.recordUsage(context.auth.account.id, context.auth.token.id, context.estimatedCredits, 0);
      } else {
        await this.billing.recordUsage(context.auth.account.id, context.auth.token.id, context.estimatedCredits, 0);
      }
      return proxyResponse(response, responseBody);
    } catch (error) {
      if (task) {
        await this.billing.release(task);
        await this.billing.releaseTokenBudgetReservation(context.auth.token.id, context.requestLogId);
        await this.store.updateTask(task.id, {
          status: "failed",
          failureRecords: [failureRecord({ stage: "generation_create", error })],
          errorCode: errorCode(error, "image_service_unreachable"),
          errorMessage: error instanceof Error ? error.message : "Image service request failed.",
          finishedAt: nowIso()
        });
        await this.billing.recordUsage(task.accountId, task.apiTokenId!, task.estimatedCredits, 0);
      } else {
        await this.abortPreparedRequest(context);
      }
      const publicError = upstreamUnavailableError(error);
      await this.failRequest(context.requestLogId, publicError);
      throw publicError;
    } finally {
      await releaseProviderConcurrency();
      await context.releaseConcurrency();
    }
  }

  async queryConfiguredTask(request: FastifyRequest, taskId: string): Promise<GatewayProxyResponse> {
    const auth = await this.auth.authenticate(request, SCOPES.tasksRead);
    const task = await this.store.findTaskForToken(taskId, auth.token.id);
    if (!task || task.apiTokenId !== auth.token.id || (task.taskType !== "image" && task.taskType !== "video")) {
      throw new PublicApiError(404, "task_not_found", "Generation task was not found.");
    }
    if (task.taskType === "image") {
      const releaseConcurrency = onceAsync(
        await this.rateLimit.enterConcurrency(auth.token.id, auth.account.id, auth.token.rateLimit.concurrency)
      );
      try {
        return await this.queryConfiguredImageTask(task);
      } finally {
        await releaseConcurrency();
      }
    }
    return this.queryConfiguredVideoTask(task, request.headers);
  }

  async receiveVideoNotification(taskId: string, callbackToken: string, body: Record<string, unknown>) {
    const task = await this.store.getTask(taskId);
    const hash = createHash("sha256").update(callbackToken).digest("hex");
    if (!task || task.taskType !== "video" || task.routeSnapshot?.callbackHash !== hash) throw new PublicApiError(404, "callback_not_found", "The callback was not found.");
    const eventId = `video-notification:${task.id}:${createHash("sha256").update(JSON.stringify(body)).digest("hex")}`;
    await this.store.createPortraitIfAbsent(eventId, task.accountId, "video_notification", { taskId, payload: body, receivedAt: nowIso() });
    // The browser redirect and provider notification have independent contracts. Only the original channel query can finalize billing.
    await this.queryConfiguredVideoTask(task, {}).catch(() => undefined);
    return { received: true };
  }

  async resolveUnknownSubmission(taskId: string, upstreamTaskId: string | null, note: string, actorId: string | null = null) {
    const task = await this.store.getTask(taskId);
    if (!task || task.stage !== "submission_unknown") throw new PublicApiError(409, "task_not_ambiguous", "Only an unresolved submission can be reconciled manually.");
    if (task.routeSnapshot?.vod && this.vod) return this.vod.resolveVideo(task, upstreamTaskId, note, actorId);
    const pending = await this.store.listPendingLedger(1000, task.accountId);
    if (pending.some((entry) => entry.taskId === task.id || entry.metadata.taskId === task.id || task.apiRequestId != null && entry.apiRequestId === task.apiRequestId)) throw new PublicApiError(409, "billing_adjustment_pending", "Wait for pending ledger reconciliation before resolving this submission.");
    await this.store.putPortrait(id("resolution"), task.accountId, "submission_resolution", { taskId, upstreamTaskId, note, actorId, resolvedAt: nowIso() });
    if (upstreamTaskId) return this.store.updateTask(task.id, { providerTaskId: upstreamTaskId, stage: "provider_processing", errorCode: null, errorMessage: null });
    await this.billing.release(task);
    if (task.apiTokenId) await this.billing.releaseTokenBudgetReservation(task.apiTokenId, task.apiRequestId ?? task.id);
    const updated = await this.store.updateTask(task.id, { status: "failed", stage: "failed", errorCode: "submission_closed", errorMessage: note, finishedAt: nowIso() });
    if (task.apiRequestId) await this.store.updateRequestLog(task.apiRequestId, { status: "failed", errorCode: "submission_closed", errorMessage: note });
    return updated;
  }

  async reconcileUnsettledMediaTasks() {
    const tasks = await this.store.unsettledMediaTasks(50);
    const results = [];
    for (const task of tasks) {
      try {
        if (task.taskType === "video") await this.queryConfiguredVideoTask(task, {});
        else await this.queryConfiguredImageTask(task);
        results.push({ taskId: task.id, status: "checked" });
      } catch (error) { results.push({ taskId: task.id, status: "deferred", error: errorCode(error, "query_failed") }); }
    }
    return { attempted: results.length, results };
  }

  async pollProcessingMediaTasks() {
    const releaseOperation = onceAsync(await this.rateLimit.enterExclusiveOperation("poll-processing-media-tasks"));
    const startedAt = nowIso();
    try {
      const tasks = await this.store.listProcessingMediaTasks();
      const groups = new Map<string, GenerationTask[]>();
      for (const task of tasks) {
        const adapter = await this.taskAdapter(task);
        const groupKey = adapter?.providerId ?? `unconfigured:${task.id}`;
        const group = groups.get(groupKey) ?? [];
        group.push(task);
        groups.set(groupKey, group);
      }
      const groupedResults = await mapWithConcurrency([...groups.values()], 4, async (group) => {
        const results: AdminMediaTaskPollResult[] = [];
        for (const task of group) results.push(await this.pollProcessingMediaTask(task));
        return results;
      });
      const results = groupedResults.flat();
      const finishedAt = nowIso();
      const issues = results.filter((result) => result.issueCode || result.issueMessage);
      return {
        startedAt,
        finishedAt,
        durationMs: Math.max(Date.parse(finishedAt) - Date.parse(startedAt), 0),
        selectedCount: tasks.length,
        imageCount: tasks.filter((task) => task.taskType === "image").length,
        videoCount: tasks.filter((task) => task.taskType === "video").length,
        attemptedCount: results.filter((result) => result.attempted).length,
        completedCount: results.filter((result) => result.finalStatus === "completed").length,
        failedCount: results.filter((result) => result.finalStatus === "failed" || result.finalStatus === "expired").length,
        remainingProcessingCount: results.filter((result) => result.finalStatus === "processing" || result.finalStatus === "queued").length,
        skippedCount: results.filter((result) => result.skipped).length,
        queryErrorCount: issues.length,
        issues: issues.slice(0, 50).map((result) => ({
          taskId: result.taskId,
          taskType: result.taskType,
          code: result.issueCode,
          message: result.issueMessage
        })),
        omittedIssueCount: Math.max(issues.length - 50, 0)
      };
    } finally {
      await releaseOperation();
    }
  }

  async processQueuedSyncImages(): Promise<void> {
    const tasks = await this.store.listProcessingMediaTasks();
    for (const task of tasks) {
      if (!task.modelAdapterKey || this.activeSyncImageTasks.has(task.id) || task.stage === "submission_unknown" || task.stage === "materializing" || task.providerTaskId) continue;
      const adapter = await this.taskAdapter(task);
      if (!adapter || !isQueuedSyncImageAdapter(adapter)) continue;
      const [provider, account, token, model] = await Promise.all([
        this.store.getProvider(adapter.providerId),
        this.store.getAccount(task.accountId),
        task.apiTokenId ? this.store.getApiToken(task.apiTokenId) : Promise.resolve(null),
        this.store.getModel(task.model)
      ]);
      if (!provider || !account || !token || !model || !task.pricingRuleSnapshot) continue;
      const context: PreparedGenerationContext = {
        auth: { account, token, sourceIp: "worker" }, model, adapter, provider,
        requestLogId: task.apiRequestId ?? task.id, estimatedCredits: task.estimatedCredits,
        pricingRuleId: task.pricingRuleId ?? "", pricingRule: task.pricingRuleSnapshot,
        billingGroupId: task.billingGroupId, billingMultiplier: task.billingMultiplier,
        releaseConcurrency: async () => undefined, estimateSettings: task.requestPayload
      };
      if (task.routeSnapshot?.originalRequest) {
        const restored = await this.restoreRouteContext(task, adapter, provider);
        if (!restored) continue;
        this.activeSyncImageTasks.add(task.id);
        void this.executeImageRoutes(restored, task, restored.estimateSettings).catch(() => undefined).finally(() => this.activeSyncImageTasks.delete(task.id));
      } else void this.runQueuedSyncImage(context, task.requestPayload, task, task.id).catch(() => undefined);
    }
  }
  private async materializeTiptotipImages(task: GenerationTask, raw: Record<string, unknown> | null, body: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
    const outputs: Array<Record<string, unknown>> = [];
    for (const [index, item] of tiptotipImageOutputs(raw).entries()) {
      let url = item.url;
      let mimeType: string;
      if (url) {
        mimeType = syncImageUrlMimeType(url, body.output_format);
      } else {
        if (!this.mediaStorage) throw new PublicApiError(503, "media_storage_unavailable", "Image storage is not configured.");
        const decoded = item.b64 ? decodeSyncImageBase64(item.b64) : null;
        if (!decoded) throw new PublicApiError(502, "provider_result_invalid", "The generated image could not be decoded.");
        mimeType = decoded.mimeType;
        const stored = await this.mediaStorage.put(decoded.bytes, mimeType, `images/${task.id}-${index}${imageFileExtension(mimeType)}`);
        const expiresAt = new Date(Date.now() + this.mediaStorage.urlTtlSeconds * 1000).toISOString();
        const artifact = await this.store.createMediaArtifact({ taskId: task.id, accountId: task.accountId, storageKey: stored.storageKey, mimeType, bytes: stored.bytes, sha256: stored.sha256, expiresAt });
        url = this.mediaStorage.signedUrl(artifact.id, Math.floor(Date.parse(expiresAt) / 1000));
      }
      outputs.push({ url, mime_type: mimeType, size: item.size ?? body.size ?? body.resolution ?? "" });
    }
    return outputs;
  }

  async resumeImageFinalization(): Promise<void> {
    for (const task of await this.store.listProcessingMediaTasks()) {
      if (task.taskType !== "image" || task.stage !== "materializing" || this.activeSyncImageTasks.has(task.id)) continue;
      this.activeSyncImageTasks.add(task.id);
      try {
        let outputs = task.outputs;
        const adapter = await this.taskAdapter(task);
        if (!outputs.length && adapter && isTiptotipImageAdapter(adapter)) {
          outputs = await this.materializeTiptotipImages(task, task.responsePayload, task.requestPayload);
        }
        if (!outputs.length && adapter && isOpenAiSyncImageAdapter(adapter)) {
          const output = syncImageOutput(task.responsePayload);
          if (!output) continue;
          let url = output.url;
          if (!url && output.b64 && this.mediaStorage) {
            const decoded = decodeSyncImageBase64(output.b64);
            if (!decoded) continue;
            const stored = await this.mediaStorage.put(decoded.bytes, decoded.mimeType, `images/${task.id}${imageFileExtension(decoded.mimeType)}`);
            const expiresAt = new Date(Date.now() + this.mediaStorage.urlTtlSeconds * 1000).toISOString();
            const artifact = await this.store.createMediaArtifact({ taskId: task.id, accountId: task.accountId, storageKey: stored.storageKey, mimeType: decoded.mimeType, bytes: stored.bytes, sha256: stored.sha256, expiresAt });
            url = this.mediaStorage.signedUrl(artifact.id, Math.floor(Date.parse(expiresAt) / 1000));
          }
          if (url) outputs = [{ url }];
        }
        if (!outputs.length) continue;
        await this.store.updateTask(task.id, { outputs });
        await this.captureCompletedImageTask(task, outputs.length, true);
        const completed = await this.store.updateTask(task.id, { status: "completed", stage: "completed", outputs, errorCode: null, errorMessage: null, finishedAt: nowIso() });
        if (completed && adapter && isTiptotipImageAdapter(adapter)) {
          await this.store.updateTask(task.id, { responsePayload: { ...this.taskResponse(completed), object: "image.generation", images: outputs } });
        }
        if (task.apiRequestId) await this.store.updateRequestLog(task.apiRequestId, { status: "completed", capturedCredits: (await this.store.getTask(task.id))?.capturedCredits ?? 0 });
      } catch { /* Retain output and reservation for the next materialization attempt. */ }
      finally { this.activeSyncImageTasks.delete(task.id); }
    }
  }

  private async pollProcessingMediaTask(task: GenerationTask): Promise<AdminMediaTaskPollResult> {
    const current = await this.store.getTask(task.id);
    if (!current) {
      return {
        taskId: task.id,
        taskType: task.taskType as "image" | "video",
        attempted: false,
        skipped: true,
        finalStatus: null,
        issueCode: "task_not_found",
        issueMessage: "Task no longer exists."
      };
    }
    if (current.status !== "processing") {
      return {
        taskId: current.id,
        taskType: current.taskType as "image" | "video",
        attempted: false,
        skipped: true,
        finalStatus: current.status,
        issueCode: null,
        issueMessage: null
      };
    }
    if (!current.providerTaskId) {
      const adapter = current.modelAdapterKey ? await this.store.getModelAdapter(current.modelAdapterKey) : null;
      if (adapter && isQueuedSyncImageAdapter(adapter)) {
        return {
          taskId: current.id,
          taskType: current.taskType as "image" | "video",
          attempted: false,
          skipped: true,
          finalStatus: current.status,
          issueCode: null,
          issueMessage: null
        };
      }
      return {
        taskId: current.id,
        taskType: current.taskType as "image" | "video",
        attempted: false,
        skipped: true,
        finalStatus: current.status,
        issueCode: "provider_task_id_missing",
        issueMessage: "The processing task has no upstream task ID."
      };
    }

    try {
      if (current.taskType === "image") await this.queryConfiguredImageTask(current);
      else await this.queryConfiguredVideoTask(current, {});
      const updated = (await this.store.getTask(current.id)) ?? current;
      return {
        taskId: updated.id,
        taskType: updated.taskType as "image" | "video",
        attempted: true,
        skipped: false,
        finalStatus: updated.status,
        issueCode: null,
        issueMessage: null
      };
    } catch (error) {
      const updated = (await this.store.getTask(current.id)) ?? current;
      return {
        taskId: updated.id,
        taskType: updated.taskType as "image" | "video",
        attempted: true,
        skipped: false,
        finalStatus: updated.status,
        issueCode: errorCode(error, "media_task_poll_failed"),
        issueMessage: error instanceof Error ? error.message : "Media task query failed."
      };
    }
  }

  private async recordQueryFailure(task: GenerationTask, error: unknown): Promise<void> {
    const records = [failureRecord({ stage: "generation_query", error })];
    const result = await this.store.applyTaskPollResult(task.id, { failureRecords: records });
    if (task.apiRequestId) await this.store.updateRequestLog(task.apiRequestId, { failureRecords: records });
  }

  private async readTaskQueryResponse(task: GenerationTask, response: Response): Promise<Buffer> {
    try {
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      await this.recordQueryFailure(task, Object.assign(new Error("Upstream task query response could not be read.", { cause: error }), {
        code: "provider_response_read_failed", statusCode: response.status,
        requestId: response.headers.get("x-request-id") ?? response.headers.get("x-tt-logid")
      }));
      throw upstreamUnavailableError(error);
    }
  }

  private async queryConfiguredVideoTask(task: GenerationTask, downstreamHeaders: IncomingHttpHeaders): Promise<GatewayProxyResponse> {
    if (task.routeSnapshot?.vod && this.vod) { await this.vod.processVideo(task); return { statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify(this.vod.taskResponse((await this.store.getTask(task.id))!))) }; }
    const channel = await this.taskAdapter(task);
    const provider = channel ? await this.taskProvider(task, channel) : null;
    if (!channel || !provider) throw new PublicApiError(404, "task_not_found", "The task channel is no longer available.");
    if (!task.providerTaskId) {
      const payload = task.responsePayload ?? this.taskResponse(task);
      return { statusCode: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(payload)) };
    }

    if (isAliyunYikeVideoAdapter(channel)) {
      return this.queryAliyunYikeVideoTask(task, channel, provider, downstreamHeaders);
    }

    const endpointTemplate = stringValue(channel.poll.endpoint, "");
    if (!endpointTemplate) throw new PublicApiError(503, "video_query_endpoint_missing", "The video model query endpoint is not configured.");
    const method = stringValue(channel.poll.method, "GET").toUpperCase();
    const endpoint = endpointTemplate.replaceAll("{taskId}", encodeURIComponent(task.providerTaskId));
    let payload: Record<string, unknown> | null = null;
    if (!endpointTemplate.includes("{taskId}") || method !== "GET") {
      payload = {};
      setPath(payload, stringValue(channel.poll.taskIdPath, "$.id"), task.providerTaskId);
    }

    let response: Response;
    const releaseProviderConcurrency = onceAsync(
      await this.rateLimit.enterProviderConcurrency(provider.id, providerRequestConcurrency(provider))
    );
    try {
      response = await this.providerProxy.forward(provider, channel, endpoint, method, downstreamHeaders, payload);
    } catch (error) {
      await this.recordQueryFailure(task, error);
      throw upstreamUnavailableError(error);
    } finally {
      await releaseProviderConcurrency();
    }
    const responseBody = await this.readTaskQueryResponse(task, response);
    const responsePayload = parseResponsePayload(responseBody, response.headers.get("content-type"));
    await this.updateTaskFromPassthroughQuery(task, channel, response, responsePayload, responseBody.byteLength);
    return proxyResponse(response, responseBody);
  }

  private async queryAliyunYikeVideoTask(
    task: GenerationTask,
    adapter: ModelAdapter,
    provider: Provider,
    downstreamHeaders: IncomingHttpHeaders
  ): Promise<GatewayProxyResponse> {
    if (provider.status === "disabled") {
      throw new PublicApiError(503, "video_provider_unavailable", "The video model channel is temporarily unavailable.");
    }
    if (!task.providerTaskId) {
      const payload = task.responsePayload ?? this.taskResponse(task);
      return { statusCode: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(payload)) };
    }
    const endpointTemplate = stringValue(adapter.poll.endpoint, "");
    if (!endpointTemplate) throw new PublicApiError(503, "video_query_endpoint_missing", "The video model query endpoint is not configured.");
    const endpoint = endpointTemplate.replaceAll("{taskId}", encodeURIComponent(task.providerTaskId));
    const payload: Record<string, unknown> = { JobId: task.providerTaskId };

    let response: Response;
    const releaseProviderConcurrency = onceAsync(
      await this.rateLimit.enterProviderConcurrency(provider.id, providerRequestConcurrency(provider))
    );
    try {
      response = await this.providerProxy.forward(
        provider,
        adapter,
        endpoint,
        "POST",
        downstreamHeaders,
        payload,
        "GetVideoGenerationJob"
      );
    } catch (error) {
      await this.recordQueryFailure(task, error);
      throw upstreamUnavailableError(error);
    } finally {
      await releaseProviderConcurrency();
    }

    const responseBody = await this.readTaskQueryResponse(task, response);
    const responsePayload = parseResponsePayload(responseBody, response.headers.get("content-type"));
    const result = aliyunYikeTaskResult(responsePayload, response.ok, response.status, task.providerTaskId);
    const records = result.errorCode ? responseFailureRecords("generation_query", response, responsePayload, result.errorCode, result.errorMessage) : [];
    const pollResult = await this.store.applyTaskPollResult(task.id, {
      status: result.status,
      stage: taskStageForStatus(result.status),
      responsePayload,
      outputs: result.outputs,
      errorCode: result.errorCode,
      errorMessage: result.errorMessage,
      failureRecords: records,
    });
    const updatedTask = pollResult.task ?? task;
    if (!pollResult.applied && records.length && updatedTask.apiRequestId) {
      await this.store.updateRequestLog(updatedTask.apiRequestId, { failureRecords: records });
    }
    if (pollResult.applied && updatedTask.apiRequestId) {
      await this.store.updateRequestLog(updatedTask.apiRequestId, {
        status: requestStatusForTask(result.status),
        statusCode: response.status,
        capturedCredits: result.status === "completed" ? updatedTask.estimatedCredits : updatedTask.capturedCredits,
        responseBytes: responseBody.byteLength,
        durationMs: taskDurationMs(updatedTask),
        errorCode: result.errorCode,
        errorMessage: result.errorMessage,
        failureRecords: records,
      });
    }
    if (updatedTask.billingStatus === "reserved" && isTerminalTaskStatus(updatedTask.status)) await this.settleVideoTask(updatedTask, responsePayload ?? {}, false);
    return proxyResponse(response, responseBody);
  }

  private async queryConfiguredImageTask(task: GenerationTask): Promise<GatewayProxyResponse> {
    const adapter = await this.taskAdapter(task);
    const provider = adapter ? await this.taskProvider(task, adapter) : null;
    if (!adapter || !provider || provider.status === "disabled" || !isSupportedImageAdapter(adapter)) {
      throw new PublicApiError(404, "task_not_found", "The image task channel is no longer available.");
    }
    if (isQueuedSyncImageAdapter(adapter)) {
      if (isTiptotipImageAdapter(adapter)) {
        const body = { ...this.taskResponse(task), object: "image.generation", images: task.outputs };
        return { statusCode: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)) };
      }
      const body = task.responsePayload ?? this.syncImageProcessingResponse(task);
      return { statusCode: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)) };
    }
    if (!task.providerTaskId) {
      const body = task.responsePayload ?? this.taskResponse(task);
      return { statusCode: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)) };
    }
    let endpoint: string;
    let method: string;
    let queryPayload: Record<string, unknown> | null;
    let action = "";
    if (isTencentImageAdapter(adapter)) {
      endpoint = stringValue(adapter.poll.endpoint, "/");
      method = "POST";
      queryPayload = { SubAppId: tencentSubAppId(provider), TaskId: task.providerTaskId };
      action = stringValue(adapter.poll.action, "DescribeTaskDetail");
    } else {
      const endpointTemplate = stringValue(adapter.poll.endpoint, "");
      if (!endpointTemplate) throw new PublicApiError(503, "image_query_endpoint_missing", "The image model query endpoint is not configured.");
      method = stringValue(adapter.poll.method, "GET").toUpperCase();
      endpoint = endpointTemplate.replaceAll("{taskId}", encodeURIComponent(task.providerTaskId));
      queryPayload = null;
      if (!endpointTemplate.includes("{taskId}") || method !== "GET") {
        queryPayload = {};
        setPath(queryPayload, stringValue(adapter.poll.taskIdPath, "$.task_id"), task.providerTaskId);
      }
    }
    let response: Response;
    const releaseProviderConcurrency = onceAsync(
      await this.rateLimit.enterProviderConcurrency(provider.id, providerRequestConcurrency(provider))
    );
    try {
      response = await this.mediaProvider.forward(
        provider,
        endpoint,
        method,
        queryPayload,
        action
      );
    } catch (error) {
      await this.recordQueryFailure(task, error);
      throw upstreamUnavailableError(error);
    } finally {
      await releaseProviderConcurrency();
    }
    const responseBody = await this.readTaskQueryResponse(task, response);
    const responsePayload = parseResponsePayload(responseBody, response.headers.get("content-type"));
    const result = isTencentImageAdapter(adapter)
      ? tencentImageTaskResult(responsePayload, adapter.poll, response.ok, response.status)
      : isRightApiImageAdapter(adapter)
        ? rightApiImageTaskResult(responsePayload, adapter.poll, response.ok, response.status, true)
        : openAiImageTaskResult(responsePayload, adapter.poll, response.ok, response.status, true);
    const downstreamPayload = isTencentImageAdapter(adapter) ? correctTencentImageTaskResponseStatus(responsePayload, result.status) : responsePayload;
    const downstreamBody = downstreamPayload !== responsePayload ? Buffer.from(JSON.stringify(downstreamPayload)) : responseBody;
    const records = result.errorCode ? responseFailureRecords("generation_query", response, responsePayload, result.errorCode, result.errorMessage) : [];
    const pollResult = await this.store.applyTaskPollResult(task.id, {
      status: result.status,
      stage: taskStageForStatus(result.status),
      responsePayload: downstreamPayload ? redactImagePayload(downstreamPayload) : null,
      outputs: result.outputs.map((output) => redactImagePayload(output)),
      errorCode: result.errorCode,
      errorMessage: result.errorMessage,
      failureRecords: records,
    });
    const updatedTask = pollResult.task ?? task;
    if (!pollResult.applied && records.length && updatedTask.apiRequestId) {
      await this.store.updateRequestLog(updatedTask.apiRequestId, { failureRecords: records });
    }
    if (pollResult.applied && updatedTask.apiRequestId) {
      await this.store.updateRequestLog(updatedTask.apiRequestId, {
        status: result.status === "completed" ? "completed" : result.status === "failed" ? "failed" : "processing",
        statusCode: response.status,
        responseBytes: downstreamBody.byteLength,
        durationMs: elapsedMs(updatedTask.startedAt),
        errorCode: result.errorCode,
        errorMessage: result.errorMessage,
        failureRecords: records,
      });
    }
    if (updatedTask.status === "completed" && updatedTask.billingStatus === "reserved") {
      await this.captureCompletedImageTask(updatedTask, updatedTask.outputs.length, false);
    }
    if (updatedTask.status === "failed") {
      await this.billing.release(updatedTask);
      if (updatedTask.apiTokenId) {
        await this.billing.releaseTokenBudgetReservation(updatedTask.apiTokenId, updatedTask.apiRequestId ?? updatedTask.id);
        await this.billing.recordTaskUsage(updatedTask, 0);
      }
    }
    return proxyResponse(response, downstreamBody);
  }

  private async captureCompletedImageTask(task: GenerationTask, outputCount: number, initialUsageRecord: boolean): Promise<number> {
    const pricing = task.pricingRuleSnapshot ?? (task.pricingRuleId ? await this.store.getPricingRule(task.pricingRuleId) : null);
    if (!pricing) throw new PublicApiError(402, "pricing_missing", "The image task pricing rule is no longer available.");
    const actualCredits = this.billing.calculateCreditsWithMultiplier(
      pricing,
      { settings: { ...task.requestPayload, n: outputCount } },
      task.billingMultiplier
    );
    if (task.apiTokenId) {
      await this.billing.settleTokenBudgetReservation(task.apiTokenId, task.apiRequestId ?? task.id, actualCredits);
    }
    await this.billing.capture(task, actualCredits);
    if (task.apiTokenId) await this.billing.recordTaskUsage(task, actualCredits);
    if (task.apiRequestId) await this.store.updateRequestLog(task.apiRequestId, { capturedCredits: actualCredits });
    return actualCredits;
  }

  private async requestedModelKey(body: Record<string, unknown>): Promise<string> {
    if (typeof body.model === "string" && body.model.trim()) return body.model.trim();
    for (const gatewayModel of await this.store.listModels()) {
      const channel = await this.store.modelAdapterForModel(gatewayModel.id);
      if (!channel) continue;
      const value = getPath(body, stringValue(channel.requestMapping.modelPath, "$.model"));
      if (typeof value === "string" && value.trim() === gatewayModel.modelKey) return gatewayModel.modelKey;
    }
    return "";
  }

  private async passthroughTaskQueryPath(
    request: FastifyRequest,
    body: Record<string, unknown>,
    providerEndpoint: string
  ): Promise<GatewayProxyResponse> {
    const auth = await this.auth.authenticate(request, SCOPES.tasksRead);
    const task = await this.findTaskForPassthrough(auth, providerEndpoint, body);
    if (!task) throw new PublicApiError(404, "task_not_found", "No task belonging to this API token matches the request path or body.");
    const adapter = await this.taskAdapter(task);
    const provider = adapter ? await this.taskProvider(task, adapter) : null;
    if (!adapter || !provider || adapter.capability !== "video") {
      throw new PublicApiError(404, "task_not_found", "The task channel is no longer available.");
    }

    let response: Response;
    try {
      response = await this.providerProxy.forward(provider, adapter, providerEndpoint, request.method, request.headers, Object.keys(body).length ? body : null);
    } catch (error) {
      await this.recordQueryFailure(task, error);
      throw upstreamUnavailableError(error);
    }

    const responseBody = await this.readTaskQueryResponse(task, response);
    const responsePayload = parseResponsePayload(responseBody, response.headers.get("content-type"));
    await this.updateTaskFromPassthroughQuery(task, adapter, response, responsePayload, responseBody.byteLength);
    return proxyResponse(response, responseBody);
  }

  private async createProxyVideoTask(
    context: PreparedGenerationContext,
    body: Record<string, unknown>,
    options: {
      stage?: GenerationTask["stage"];
      assetPreparation?: GenerationTask["assetPreparation"];
    } = {}
  ): Promise<GenerationTask> {
    const task = await this.store.createTaskForRequest({
      accountId: context.auth.account.id,
      apiTokenId: context.auth.token.id,
      apiRequestId: context.requestLogId,
      requestId: id("req"),
      taskType: "video",
      provider: context.provider.slug,
      model: context.model.modelKey,
      modelAdapterKey: context.adapter.adapterKey,
      routeSnapshot: this.routeSnapshot(context.adapter, context.provider, context.pricingRule),
      status: "processing",
      stage: options.stage ?? "direct",
      providerTaskId: null,
      requestPayload: body,
      responsePayload: null,
      assetPreparation: options.assetPreparation ?? null,
      outputs: [],
      errorCode: null,
      errorMessage: null,
      estimatedCredits: context.estimatedCredits,
      capturedCredits: 0,
      billingStatus: "reserved",
      billingLedgerId: null,
      pollCount: 0,
      nextPollAt: null,
      startedAt: nowIso(),
      finishedAt: null,
      pricingRuleId: context.pricingRuleId,
      pricingRuleSnapshot: context.pricingRule,
      billingGroupId: context.billingGroupId,
      billingMultiplier: context.billingMultiplier
    });
    return task;
  }

  private async taskAdapter(task: GenerationTask): Promise<ModelAdapter | null> {
    const saved = task.routeSnapshot?.adapter;
    return saved && typeof saved === "object" ? structuredClone(saved) as ModelAdapter
      : task.modelAdapterKey ? this.store.getModelAdapter(task.modelAdapterKey) : null;
  }

  private async taskProvider(task: GenerationTask, adapter: ModelAdapter): Promise<Provider | null> {
    const current = await this.store.getProvider(String(task.routeSnapshot?.providerId ?? adapter.providerId));
    if (!current) return null;
    const snap = task.routeSnapshot;
    if (!snap) return current;
    if ((snap.upstreamAccountKey ?? null) !== (current.config.upstreamAccountKey ?? null)) {
      throw new PublicApiError(409, "task_provider_account_changed", "Restore the original upstream account before querying this task.");
    }
    return { ...current, baseUrl: String(snap.providerBaseUrl ?? current.baseUrl), authMode: (snap.providerAuthMode ?? current.authMode) as Provider["authMode"],
      config: { ...current.config, projectName: snap.projectName ?? current.config.projectName } };
  }

  private routeSnapshot(adapter: ModelAdapter, provider: Provider, pricingRule: PricingRule): Record<string, unknown> {
    return {
      adapter: structuredClone(adapter), providerId: provider.id, providerSlug: provider.slug,
      providerBaseUrl: provider.baseUrl, providerAuthMode: provider.authMode,
      upstreamAccountKey: provider.config.upstreamAccountKey ?? null,
      projectName: provider.config.projectName ?? null,
      pricingRule: structuredClone(pricingRule), capturedAt: nowIso()
    };
  }

  private routePricing(adapter: ModelAdapter, rule: PricingRule, settings: Record<string, unknown>): PricingRule {
    return resolveVideoTokenPricing(rule, isSeedance(adapter) ? seedancePayload(adapter, settings) : settings);
  }

  private routeEstimate(adapter: ModelAdapter, rule: PricingRule, settings: Record<string, unknown>, multiplier: number): number {
    let normalized = settings;
    if (adapter.capability === "image") normalized = imageReservationSettings(adapter, settings);
    if (adapter.capability === "video") {
      if (isSeedance(adapter) && Array.isArray(settings.content)) normalized = seedancePayload(adapter, settings);
      const seconds = videoReservationSeconds(adapter, isAliyunYikeVideoAdapter(adapter) ? { ...normalized, ...aliyunYikeBillingSettings(normalized) } : normalized);
      normalized = { ...normalized, duration: seconds, durationSec: seconds };
      if (rule.pricingMode === "token") {
        const rate = videoReserveRate(rule);
        if (!(Number.isFinite(rate) && rate > 0)) throw new PublicApiError(503, "video_reserve_rate_missing", "Token-priced video channels require a per-second reserve price greater than 0.");
        if (!videoUsageOutputTokensPath(adapter)) throw new PublicApiError(503, "video_usage_mapping_missing", "This channel requires an actual output-token usage mapping.");
        const reserveRule: PricingRule = { ...rule, pricingMode: "unit", billingUnit: "second", baseCredits: 0, unitCredits: rate };
        return this.billing.calculateCreditsWithMultiplier(reserveRule, { settings: normalized }, multiplier);
      }
    }
    return this.billing.calculateCreditsWithMultiplier(rule, { settings: normalized,
      inputTokens: Number(settings.estimatedInputTokens ?? 0), outputTokens: Number(settings.estimatedOutputTokens ?? 0) }, multiplier);
  }

  private async activateRoute(context: PreparedGenerationContext, task: GenerationTask, adapter: ModelAdapter, provider: Provider, payload: Record<string, unknown>) {
    const pricingRule = this.routePricing(adapter, await this.billing.findActivePricingRule(context.model.modelKey, context.model.capability, adapter.adapterKey), isSeedance(adapter) ? payload : context.estimateSettings);
    const settings = { ...context.estimateSettings };
    const target = this.routeEstimate(adapter, pricingRule, settings, context.billingMultiplier);
    const attempts = Array.isArray(task.routeSnapshot?.attempts) ? task.routeSnapshot.attempts : [];
    task.routeSnapshot = { ...task.routeSnapshot, attempts: [...attempts, { adapterKey: adapter.adapterKey, providerId: provider.id, upstreamModel: adapter.modelKey, startedAt: nowIso(), targetReserve: target }] };
    await this.store.updateTask(task.id, { routeSnapshot: task.routeSnapshot });
    const extended = await this.billing.extendTaskReservation(task, context.auth.token, target, adapter.adapterKey);
    context.adapter = adapter; context.provider = provider; context.pricingRule = pricingRule;
    context.pricingRuleId = pricingRule.id; context.estimatedCredits = extended;
    Object.assign(task, await this.store.updateTask(task.id, {
      provider: provider.slug, modelAdapterKey: adapter.adapterKey, routeSnapshot: { ...task.routeSnapshot, ...this.routeSnapshot(adapter, provider, pricingRule) },
      requestPayload: task.taskType === "image" ? redactImagePayload(payload) : payload, estimatedCredits: extended, pricingRuleId: pricingRule.id, pricingRuleSnapshot: pricingRule
    }));
    if (task.apiRequestId) await this.store.updateRequestLog(task.apiRequestId, { provider: provider.slug, pricingRuleId: pricingRule.id, estimatedCredits: extended });
  }

  private isSafePreSubmitFailure(error: unknown): boolean {
    const value = error as { code?: unknown; cause?: { code?: unknown; message?: unknown }; name?: unknown };
    const code = String(value?.code ?? value?.cause?.code ?? "");
    return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ERR_INVALID_URL"].includes(code) || value?.name === "InvalidURL" || value?.cause?.message === "bad port";
  }

  private isAmbiguousSubmitFailure(error: unknown): boolean {
    if (this.isSafePreSubmitFailure(error)) return false;
    const value = error as { statusCode?: unknown; name?: unknown; cause?: { code?: unknown } };
    if (Number.isFinite(Number(value?.statusCode)) && Number(value.statusCode) >= 400) return false;
    return value?.name === "TypeError" || value?.name === "AbortError" || ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "ECONNRESET", "UND_ERR_SOCKET"].includes(String(value?.cause?.code ?? ""));
  }

  private async markSubmissionUnknown(task: GenerationTask, error: unknown): Promise<void> {
    const failure = failureRecord({ stage: "submission", error, code: "submission_unknown", message: "Upstream acceptance could not be determined; the request was not resubmitted." });
    Object.assign(task, await this.store.updateTask(task.id, { status: "processing", stage: "submission_unknown", failureRecords: [failure], errorCode: "submission_unknown", errorMessage: "Upstream acceptance could not be determined." }));
    if (task.apiRequestId) await this.store.updateRequestLog(task.apiRequestId, { status: "processing", statusCode: 502, failureRecords: [failure], errorCode: "submission_unknown", errorMessage: "Upstream acceptance could not be determined." });
  }

  /** Called by the reference-asset worker after every input has become Active. */
  async submitPreparedVideoTask(taskId: string, payload: Record<string, unknown>, preparationOwner?: string): Promise<void> {
    const task = await this.store.getTask(taskId);
    if (!task || task.status !== "processing" || task.stage !== "submitting") return;
    if (preparationOwner && task.workerLeaseOwner !== preparationOwner) return;
    const adapter = await this.taskAdapter(task);
    const provider = adapter ? await this.taskProvider(task, adapter) : null;
    if (!adapter || !provider) {
      await this.failPreparedVideoTask(taskId, "model_not_found", "The prepared video model channel is no longer available.");
      return;
    }
    const endpoint = stringValue(task.assetPreparation?.endpoint, adapter.endpoint);
    const method = stringValue(task.assetPreparation?.method, adapter.method || "POST").toUpperCase();
    const context = await this.restoreRouteContext(task, adapter, provider);
    if (!context) return;
    context.preparationOwner = preparationOwner;
    if (this.personAssets && task.assetPreparation) await this.personAssets.recordPreparedAssets(task);
    task.routeSnapshot = { ...task.routeSnapshot, preparedPayload: payload };
    await this.store.updateTask(task.id, { routeSnapshot: task.routeSnapshot });
    try {
      const original = recordValue(task.routeSnapshot.originalRequest) ?? payload;
      const response = await this.forwardRoutedVideo(context, task, { method, headers: {} } as FastifyRequest, original, endpoint);
      const bytes = Buffer.from(await response.arrayBuffer());
      await this.finishGenerationResponse(task, "video", response, parseResponsePayload(bytes, response.headers.get("content-type")), original, bytes.byteLength);
    } catch (error) {
      if (String(task.stage) !== "submission_unknown") {
        await this.failProxyVideoTask(task, error);
        if (task.apiRequestId) await this.failRequest(task.apiRequestId, error);
      }
    }
  }

  private async restoreRouteContext(task: GenerationTask, adapter: ModelAdapter, provider: Provider): Promise<PreparedGenerationContext | null> {
    const [account, token, model] = await Promise.all([this.store.getAccount(task.accountId), task.apiTokenId ? this.store.getApiToken(task.apiTokenId) : null, this.store.getModel(task.model)]);
    if (!account || !token || !model || !task.pricingRuleSnapshot) return null;
    const auth = { account, token, sourceIp: "worker" };
    const routes = (await this.auth.authorizeModel(auth, model.modelKey, model.capability)).routes;
    return { auth, model, adapter, provider, routes, requestLogId: task.apiRequestId ?? task.id,
      estimatedCredits: task.estimatedCredits, pricingRuleId: task.pricingRuleId ?? "", pricingRule: task.pricingRuleSnapshot,
      billingGroupId: task.billingGroupId, billingMultiplier: task.billingMultiplier,
      releaseConcurrency: async () => undefined, estimateSettings: recordValue(task.routeSnapshot?.originalRequest) ?? task.requestPayload };
  }

  async processPersonVideos(): Promise<void> {
    if (!this.personAssets) return;
    for (const candidate of await this.store.listProcessingMediaTasks()) {
      if (candidate.routeSnapshot?.vod || candidate.taskType !== "video" || candidate.assetPreparation || !["person_preparing", "submitting"].includes(String(candidate.stage)) || this.activeSyncImageTasks.has(candidate.id)) continue;
      const task = await this.store.claimPersonVideoTask(candidate.id, this.personVideoWorkerOwner);
      if (!task) continue;
      this.activeSyncImageTasks.add(task.id);
      let retryPreparation = false;
      try {
        const adapter = await this.taskAdapter(task);
        const provider = adapter ? await this.taskProvider(task, adapter) : null;
        if (!adapter || !provider) continue;
        const body = recordValue(task.routeSnapshot?.originalRequest) ?? task.requestPayload;
        const prepared = await this.personAssets.prepare(task.accountId, adapter, provider, body);
        await this.submitPreparedVideoTask(task.id, isSeedance(adapter) ? seedancePayload(adapter, prepared) : providerPayloadForAdapter(adapter, prepared), this.personVideoWorkerOwner);
      } catch (error) {
        retryPreparation = error instanceof PublicApiError && error.code === "asset_processing";
        if (!retryPreparation && (await this.store.getTask(task.id))?.workerLeaseOwner === this.personVideoWorkerOwner) await this.failPreparedVideoTask(task.id, errorCode(error, "asset_preparation_failed"), error instanceof Error ? error.message : "Asset preparation failed.");
      } finally {
        this.activeSyncImageTasks.delete(task.id);
        await this.store.releasePersonVideoTask(task.id, this.personVideoWorkerOwner, retryPreparation);
      }
    }
  }

  async failPreparedVideoTask(taskId: string, code: string, message: string, state?: GenerationTask["assetPreparation"]): Promise<void> {
    const task = await this.store.getTask(taskId);
    if (!task || isTerminalTaskStatus(task.status) || task.billingStatus === "captured" || task.billingStatus === "released") return;
    await this.billing.release(task);
    const records = (state ?? task.assetPreparation)?.references.flatMap((reference) => reference.failureRecords ?? []) ?? [];
    const updated = await this.store.updateTask(task.id, {
      status: "failed",
      stage: "failed",
      assetPreparation: state ?? task.assetPreparation,
      failureRecords: records,
      errorCode: code,
      errorMessage: message,
      finishedAt: nowIso(),
      workerLeaseOwner: null,
      workerLeaseUntil: null
    });
    if (updated?.apiTokenId) {
      await this.billing.releaseTokenBudgetReservation(updated.apiTokenId, updated.apiRequestId ?? updated.id);
      await this.billing.recordTaskUsage(updated, 0);
    }
    if (updated?.apiRequestId) {
      await this.store.updateRequestLog(updated.apiRequestId, {
        status: "failed",
        statusCode: 502,
        durationMs: taskDurationMs(updated),
        failureRecords: records,
        errorCode: code,
        errorMessage: message
      });
    }
  }

  private streamGenerationResponse(
    response: Response,
    task: GenerationTask,
    capability: "text" | "video",
    estimateSettings: Record<string, unknown>,
    releaseConcurrency: () => Promise<void>
  ): GatewayProxyResponse {
    const source = Readable.fromWeb(response.body as never);
    let captured = Buffer.alloc(0);
    let responseBytes = 0;
    let sourceEnded = false;
    let lastHeartbeatAt = Date.now();
    let finalization: Promise<void> | null = null;
    const captureLimit = 2 * 1024 * 1024;
    const thisGateway = this;
    const finalize = (reason: "complete" | "source_error" | "client_disconnected", error?: unknown): Promise<void> => {
      if (finalization) return finalization;
      finalization = (async () => {
        try {
          if (reason === "source_error") {
            if (task.taskType === "text") await this.failTextTask(task, error);
            else await this.failProxyVideoTask(task, error);
            return;
          }

          const payload = parseStreamingPayload(captured);
          if (reason === "client_disconnected") {
            if (task.taskType === "text") {
              await this.completeTextTask(
                task,
                { ...payload, stream_interrupted: true },
                estimateSettings,
                response.status,
                responseBytes
              );
            } else {
              await this.failProxyVideoTask(task, new PublicApiError(499, "client_disconnected", "Client disconnected before the stream completed."));
            }
            return;
          }

          await this.finishGenerationResponse(task, capability, response, payload, estimateSettings, responseBytes);
        } catch (finalizeError) {
          if (task.taskType === "text") await this.failTextTask(task, finalizeError);
          else await this.failProxyVideoTask(task, finalizeError);
          throw finalizeError;
        } finally {
          await releaseConcurrency();
        }
      })();
      return finalization;
    };
    const stream = new Transform({
      transform(chunk, _encoding, callback) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        responseBytes += buffer.byteLength;
        captured = Buffer.concat([captured, buffer]);
        if (captured.byteLength > captureLimit) captured = captured.subarray(captured.byteLength - captureLimit);
        if (Date.now() - lastHeartbeatAt >= 30_000) {
          lastHeartbeatAt = Date.now();
          void thisGateway.store.touchTask(task.id).catch(() => undefined);
        }
        callback(null, buffer);
      },
      flush: (callback) => {
        void finalize("complete").then(
          () => callback(),
          (error) => callback(error instanceof Error ? error : new Error("Stream finalization failed."))
        );
      }
    });
    source.once("end", () => {
      sourceEnded = true;
    });
    source.on("error", (error) => {
      source.unpipe(stream);
      void finalize("source_error", error).then(
        () => stream.destroy(error),
        () => stream.destroy(error)
      );
    });
    stream.once("close", () => {
      if (sourceEnded || finalization) return;
      source.unpipe(stream);
      source.destroy();
      void finalize("client_disconnected").catch(() => undefined);
    });
    source.pipe(stream);
    return proxyResponse(response, stream);
  }

  private async finishGenerationResponse(
    task: GenerationTask,
    capability: "text" | "video",
    response: Response,
    responsePayload: Record<string, unknown> | null,
    estimateSettings: Record<string, unknown>,
    responseBytes: number
  ) {
    if (capability === "video" && responsePayload) {
      const adapter = await this.taskAdapter(task);
      const acceptedId = adapter ? extractString(responsePayload, stringValue(adapter.responseMapping.taskIdPath, "$.id")) : null;
      if (acceptedId) {
        if (!response.ok || hasProviderError(responsePayload)) {
          Object.assign(task, await this.store.updateTask(task.id, {
            providerTaskId: acceptedId, status: "processing", stage: "provider_processing", responsePayload,
            failureRecords: responseFailureRecords("generation_create", response, responsePayload, "accepted_response_error")
          }));
          await this.settleVideoTask(task, responsePayload, true);
          return;
        }
        await this.completeProxyVideoTask(task, responsePayload, response.status, responseBytes, response.headers.get("x-request-id"));
        return;
      }
    }
    if (!response.ok || Boolean(responsePayload && hasProviderError(responsePayload))) {
      await this.failUpstreamTask(task, response, responsePayload, responseBytes);
      return;
    }
    if (capability === "text") {
      await this.completeTextTask(task, responsePayload ?? {}, estimateSettings, response.status, responseBytes);
      return;
    }
    await this.completeProxyVideoTask(task, responsePayload ?? {}, response.status, responseBytes, response.headers.get("x-request-id") ?? response.headers.get("x-tt-logid"));
  }

  private async completeProxyVideoTask(task: GenerationTask, responsePayload: Record<string, unknown>, statusCode: number, responseBytes: number, requestId: string | null = null) {
    const adapter = await this.taskAdapter(task);
    if (!adapter) throw new PublicApiError(404, "model_not_found", "The task model no longer exists.");
    const yike = isAliyunYikeVideoAdapter(adapter) ? aliyunYikeCreateResult(adapter, responsePayload, true, statusCode) : null;
    const providerTaskId = yike?.providerTaskId ?? extractString(responsePayload, stringValue(adapter.responseMapping.taskIdPath, "$.id"));
    const mappedStatus = yike ? yike.status : mediaTaskStatus(responsePayload, adapter.responseMapping, "video", Boolean(providerTaskId));
    if (!providerTaskId && mappedStatus !== "failed" && mappedStatus !== "expired") { await this.markSubmissionUnknown(task, new Error("Success response omitted an upstream task ID.")); return; }
    const outputs = yike ? yike.outputs : isSeedance(adapter) ? seedanceOutputs(responsePayload) : mappedStatus === "failed" ? [] : extractOutputs(responsePayload, adapter.responseMapping);
    const failureCode =
      mappedStatus === "failed"
        ? extractResponseErrorCode(responsePayload, "provider_task_failed")
        : null;
    const errorMessage = mappedStatus === "failed" ? extractMappedErrorMessage(responsePayload, adapter.responseMapping) : null;
    const records = failureCode ? [failureRecord({ stage: "generation_create", payload: responsePayload,
      code: failureCode, message: errorMessage, httpStatus: statusCode, requestId })] : [];
    const updatedTask =
      (await this.store.updateTask(task.id, {
        status: mappedStatus,
        stage: taskStageForStatus(mappedStatus),
        providerTaskId,
        responsePayload,
        outputs,
        failureRecords: records,
          errorCode: failureCode,
        errorMessage,
        finishedAt: isTerminalTaskStatus(mappedStatus) ? nowIso() : null
      })) ?? task;

    const actualCredits = await this.settleVideoTask(updatedTask, responsePayload, true);
    if (task.apiRequestId) {
      await this.store.updateRequestLog(task.apiRequestId, {
        status: mappedStatus === "failed" ? "failed" : mappedStatus === "completed" ? "completed" : "processing",
        statusCode,
        capturedCredits: actualCredits ?? updatedTask.capturedCredits,
        responseBytes,
        durationMs: elapsedMs(task.startedAt),
        failureRecords: records,
          errorCode: failureCode,
        errorMessage
      });
    }
  }

  private async settleVideoTask(task: GenerationTask, payload: Record<string, unknown>, initial: boolean): Promise<number | null> {
    // Also recover a crash after persisting acceptance but before recording usage.
    if (task.apiTokenId) await this.billing.recordUsage(task.accountId, task.apiTokenId, task.estimatedCredits, 0, 1, `media-initial:${task.id}`);
    const terminalFailure = task.status === "failed" || task.status === "expired";
    if (!terminalFailure && task.status !== "completed") {
      return null;
    }
    let actual = 0;
    const usage = recordValue(payload.usage);
    if (!terminalFailure) {
      const rule = task.pricingRuleSnapshot;
      if (!rule) {
        await this.billing.capture(task, task.estimatedCredits);
        return task.estimatedCredits;
      }
      const adapter = await this.taskAdapter(task);
      if (rule.pricingMode === "token") {
        const path = adapter ? (videoUsageOutputTokensPath(adapter) ?? "$.usage.completion_tokens") : "$.usage.completion_tokens";
        const value = getPath(payload, path);
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
          await this.store.updateTask(task.id, { errorCode: "usage_pending", errorMessage: "Actual video token usage is missing; settlement is pending." });
          return null;
        }
        actual = this.billing.calculateCreditsWithMultiplier(rule, { outputTokens: value }, task.billingMultiplier);
        await this.store.updateTask(task.id, { outputTokens: value, usageSource: "provider" });
      } else {
        const duration = Number(payload.duration ?? usage.duration ?? task.requestPayload.durationSec ?? task.requestPayload.duration_seconds ?? task.requestPayload.duration ?? task.requestPayload.Duration ?? 1);
        if ((rule.billingUnit === "second" || rule.billingUnit === "minute") && !(duration > 0)) {
          await this.store.updateTask(task.id, { errorCode: "usage_pending", errorMessage: "Actual video duration is missing; settlement is pending." });
          return null;
        }
        actual = this.billing.calculateCreditsWithMultiplier(rule, { settings: { ...task.requestPayload, ...(duration > 0 ? { duration, durationSec: duration } : {}) } }, task.billingMultiplier);
      }
    }
    if (terminalFailure) await this.billing.release(task);
    else await this.billing.capture(task, actual);
    if (task.apiTokenId) await this.billing.recordTaskUsage(task, actual);
    if (task.errorCode === "usage_pending") await this.store.updateTask(task.id, { errorCode: null, errorMessage: null });
    if (task.apiRequestId) await this.store.updateRequestLog(task.apiRequestId, { capturedCredits: actual, outputTokens: Number(usage.completion_tokens ?? 0), usageSource: "provider" });
    return actual;
  }

  private async failUpstreamTask(task: GenerationTask, response: Response, responsePayload: Record<string, unknown> | null, responseBytes: number) {
    await this.billing.release(task);
    const message = responsePayload ? extractErrorMessage(responsePayload) : `Upstream request failed with status ${response.status}.`;
    const code = responsePayload ? extractResponseErrorCode(responsePayload, "provider_http_error") : "provider_http_error";
    const records = responseFailureRecords(task.taskType === "image" && (task.routeSnapshot?.adapter as ModelAdapter | undefined) && isQueuedSyncImageAdapter(task.routeSnapshot!.adapter as ModelAdapter) ? "image_generation" : "generation_create", response, responsePayload, code, message);
    await this.store.updateTask(task.id, {
      status: "failed",
      stage: "failed",
      responsePayload,
      failureRecords: records,
      errorCode: code,
      errorMessage: message,
      finishedAt: nowIso()
    });
    if (task.apiRequestId) {
      await this.store.updateRequestLog(task.apiRequestId, {
        status: "failed",
        statusCode: response.status,
        responseBytes,
        durationMs: elapsedMs(task.startedAt),
        failureRecords: records,
        errorCode: code,
        errorMessage: message
      });
    }
    if (task.apiTokenId) {
      await this.billing.releaseTokenBudgetReservation(task.apiTokenId, task.apiRequestId ?? task.id);
      await this.billing.recordTaskUsage(task, 0);
    }
  }

  private async failProxyVideoTask(task: GenerationTask, error: unknown) {
    const current = (await this.store.getTask(task.id)) ?? task;
    if (current.providerTaskId) {
      // Submission has already succeeded. Local logging/usage failures must not
      // refund an accepted task; its original-channel reconciler will resume it.
      await this.store.updateTask(current.id, { errorCode: "video_settlement_pending", errorMessage: "The accepted video task will be reconciled on its original channel." });
      return;
    }
    if (isTerminalTaskStatus(current.status) || current.billingStatus === "captured") {
      if (!current.finishedAt && isTerminalTaskStatus(current.status)) {
        await this.store.updateTask(current.id, { finishedAt: current.updatedAt });
      }
      return;
    }
    await this.billing.release(current);
    await this.store.updateTask(current.id, {
      status: "failed",
      stage: "failed",
      failureRecords: [failureRecord({ stage: "generation_create", error })],
      errorCode: errorCode(error, "model_service_unreachable"),
      errorMessage: error instanceof Error ? error.message : "Model service request failed.",
      finishedAt: nowIso()
    });
    if (current.apiTokenId) {
      await this.billing.releaseTokenBudgetReservation(current.apiTokenId, current.apiRequestId ?? current.id);
      await this.billing.recordTaskUsage(current, 0);
    }
  }

  private async findTaskForPassthrough(auth: AuthContext, endpoint: string, body: Record<string, unknown>): Promise<GenerationTask | null> {
    const identifiers = endpointIdentifiers(endpoint);
    for (const path of ["$.id", "$.task_id", "$.taskId", "$.data.id", "$.data.task_id", "$.data.taskId"]) {
      const bodyTaskId = extractString(body, path);
      if (bodyTaskId) identifiers.add(bodyTaskId);
    }
    for (const identifier of identifiers) {
      const task = await this.store.findTaskForToken(identifier, auth.token.id);
      if (task?.taskType === "video") return task;
    }
    const tasks = (await this.store.listTasksForToken(auth.token.id)).filter((task) => task.taskType === "video");
    for (const task of tasks) {
      if (identifiers.has(task.id) || (task.providerTaskId && identifiers.has(task.providerTaskId))) return task;
      const adapter = await this.taskAdapter(task);
      if (!adapter) continue;
      const taskIdPath = stringValue(adapter.poll.taskIdPath, "$.id");
      const bodyTaskId = extractString(body, taskIdPath) ?? extractString(body, "$.task_id") ?? extractString(body, "$.taskId");
      if (bodyTaskId && (bodyTaskId === task.id || bodyTaskId === task.providerTaskId)) return task;
    }
    return null;
  }

  private async updateTaskFromPassthroughQuery(
    task: GenerationTask,
    adapter: ModelAdapter,
    response: Response,
    responsePayload: Record<string, unknown> | null,
    responseBytes: number
  ) {
    if (!responsePayload) {
      const records = responseFailureRecords("generation_query", response, responsePayload, "invalid_query_response", `Task query returned status ${response.status} with an empty body.`);
      await this.store.applyTaskPollResult(task.id, {
        failureRecords: records,
        errorCode: response.ok ? "invalid_query_response" : "query_http_error",
        errorMessage: `Task query returned status ${response.status}.`
      });
      if (task.apiRequestId) await this.store.updateRequestLog(task.apiRequestId, { failureRecords: records });
      return;
    }

    const mapping = Object.keys(adapter.poll).length ? adapter.poll : adapter.responseMapping;
    const structuredProviderError = hasProviderError(responsePayload);
    const transientRateLimit = transientProviderRateLimit(responsePayload, response.status);
    const mappedStatus = transientRateLimit
      ? "processing"
      : structuredProviderError
        ? "failed"
        : mediaTaskStatus(responsePayload, mapping, "video", true);
    if (!response.ok && !transientRateLimit && mappedStatus !== "failed") {
      const records = responseFailureRecords("generation_query", response, responsePayload, "query_http_error");
      const result = await this.store.applyTaskPollResult(task.id, {
        failureRecords: records,
        errorCode: extractResponseErrorCode(responsePayload, "query_http_error"),
        errorMessage: extractErrorMessage(responsePayload)
      });
      if (task.apiRequestId) await this.store.updateRequestLog(task.apiRequestId, { failureRecords: records });
      return;
    }
    const outputs = isSeedance(adapter) ? seedanceOutputs(responsePayload) : mappedStatus === "failed" ? [] : extractOutputs(responsePayload, mapping);
    const failureCode =
      mappedStatus === "failed"
        ? extractResponseErrorCode(responsePayload, "provider_task_failed")
        : transientRateLimit?.code ?? null;
    const errorMessage =
      mappedStatus === "failed"
        ? extractMappedErrorMessage(responsePayload, mapping)
        : transientRateLimit?.message ?? null;
    const records = failureCode ? responseFailureRecords("generation_query", response, responsePayload, failureCode, errorMessage) : [];
    const pollResult = await this.store.applyTaskPollResult(task.id, {
      status: mappedStatus,
      stage: taskStageForStatus(mappedStatus),
      responsePayload,
      outputs,
      failureRecords: records,
      errorCode: failureCode,
      errorMessage
    });
    const updatedTask = pollResult.task ?? task;
    const actualCredits = await this.settleVideoTask(updatedTask, responsePayload, false);
    if (!pollResult.applied) {
      if (records.length && updatedTask.apiRequestId) await this.store.updateRequestLog(updatedTask.apiRequestId, { failureRecords: records });
      return;
    }
    if (updatedTask.apiRequestId) {
      await this.store.updateRequestLog(updatedTask.apiRequestId, {
        status: mappedStatus === "completed" ? "completed" : mappedStatus === "failed" ? "failed" : "processing",
        statusCode: response.status,
        capturedCredits: actualCredits ?? updatedTask.capturedCredits,
        responseBytes,
        failureRecords: records,
        errorCode: failureCode,
        errorMessage
      });
    }
  }

  async getTask(request: FastifyRequest, taskId: string) {
    const context = await this.auth.authenticate(request, SCOPES.tasksRead);
    const task = await this.store.findTaskForToken(taskId, context.token.id);
    if (!task) throw new PublicApiError(404, "task_not_found", "Generation task was not found.");
    if (task.apiTokenId !== context.token.id) {
      throw new PublicApiError(403, "task_denied", "API token cannot access this task.");
    }
    return this.queryMediaTaskOnDemand(task);
  }

  taskResponse(task: GenerationTask) {
    if (task.routeSnapshot?.vod && this.vod) return this.vod.taskResponse(task);
    return {
      id: task.id,
      object: "generation.task",
      modality: task.taskType,
      status: task.status,
      stage: task.stage ?? "direct",
      model: task.model,
      actual_model: (task.routeSnapshot?.adapter as Record<string, unknown> | undefined)?.modelKey ?? null,
      pricing: publicPricing(task.pricingRuleSnapshot, task.billingMultiplier),
      created: Math.floor(Date.parse(task.createdAt) / 1000),
      query_url: `/v1/tasks/${task.id}`,
      poll_url: `/v1/tasks/${task.id}`,
      usage: {
        estimated_credits: task.estimatedCredits,
        captured_credits: task.capturedCredits
      },
      outputs: task.outputs,
      asset_preparation: task.assetPreparation ? preparationResponse(task.assetPreparation) : null,
      error: task.errorCode
        ? {
            code: task.errorCode,
            message: task.errorMessage
          }
        : null
    };
  }

  private syncImageProcessingResponse(task: GenerationTask) {
    return {
      id: task.id,
      object: "image.generation",
      status: task.status,
      stage: task.stage ?? "processing",
      model: task.model,
      images: [],
      usage: {
        estimated_credits: task.estimatedCredits,
        captured_credits: task.capturedCredits
      },
      error: task.errorCode ? { code: task.errorCode, message: task.errorMessage } : null
    };
  }

  private async prepareGeneration(
    request: FastifyRequest,
    capability: Capability,
    model: string,
    metadata: Record<string, unknown> | undefined,
    protocol: "openai" | "anthropic" | "gateway" = "openai",
    endpoint = "/v1/chat/completions",
    settings: Record<string, unknown> = {},
    validateAdapter?: (adapter: ModelAdapter) => void
  ): Promise<PreparedGenerationContext> {
    const auth = await this.auth.authenticate(request, scopeForCapability(capability));
    const authorized = await this.auth.authorizeModel(auth, model, capability, endpoint);
    const gatewayModel = authorized.model;
    const billingContext = await this.billing.accountBillingContext(auth.account.id);
    const routes: typeof authorized.routes = [];
    let firstError: unknown;
    for (const route of authorized.routes) {
      try {
        validateAdapter?.(route.adapter);
        if (capability !== "text") assertRouteParameters(route.adapter, settings);
        if (capability === "video" && isSeedance(route.adapter)) seedancePayload(route.adapter, settings);
        if (capability === "video" && (hasPrivateReferences(settings) || (route.adapter.assetLibraryId && hasMediaReferences(settings)))) {
          if (!auth.token.scopes.includes(SCOPES.assetsAccess)) throw new PublicApiError(403, "scope_denied", "Private references require assets:access.");
          const library = route.adapter.assetLibraryId ? await this.store.getAssetLibrary(route.adapter.assetLibraryId) : null;
          if (!library?.enabled || !tokenAllowsAssetLibrary(auth.token, library.projectKey)) throw new PublicApiError(400, "asset_route_incompatible", "The channel's private asset library is unavailable or unauthorized.");
          const control = await this.store.getProvider(library.providerId);
          if (!control || control.status === "disabled" || (control.config.upstreamAccountKey ?? control.id) !== (route.provider.config.upstreamAccountKey ?? route.provider.id) || library.upstreamProjectName !== String(route.provider.config.projectName ?? "default")) throw new PublicApiError(400, "asset_route_incompatible", "The inference route cannot access the asset account/project.");
        }
        const rule = this.routePricing(route.adapter, await this.billing.findActivePricingRule(model, capability, route.adapter.adapterKey), settings);
        this.routeEstimate(route.adapter, rule, settings, billingContext.billingMultiplier);
        routes.push(route);
      } catch (error) { firstError ??= error; }
    }
    if (!routes.length) throw firstError ?? new PublicApiError(503, "model_service_unavailable", "No compatible channel is available.");
    const { adapter, provider } = routes[0]!;
    const pricingRule = this.routePricing(adapter, await this.billing.findActivePricingRule(model, capability, adapter.adapterKey), settings);
    const estimatedCredits = this.routeEstimate(adapter, pricingRule, settings, billingContext.billingMultiplier);
    const requestLogId = id("apireq");
    const releaseConcurrency = onceAsync(
      await this.rateLimit.enterConcurrency(auth.token.id, auth.account.id, auth.token.rateLimit.concurrency)
    );
    let logCreated = false;
    let tokenBudgetReserved = false;
    try {
      await this.store.upsertRequestLog({
        id: requestLogId,
        requestId: request.id,
        clientRequestId: headerValue(request.headers["x-request-id"]),
        idempotencyKey: headerValue(request.headers["idempotency-key"]),
        accountId: auth.account.id,
        apiTokenId: auth.token.id,
        apiTokenNameSnapshot: auth.token.name,
        protocol,
        endpoint,
        method: request.method,
        model,
        provider: provider.slug,
        capability,
        assetLibraryId: null,
        assetLibraryKey: null,
        assetAction: null,
        status: "received",
        statusCode: 202,
        generationTaskId: null,
        estimatedCredits,
        capturedCredits: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        usageSource: null,
        pricingRuleId: pricingRule.id,
        billingGroupId: billingContext.billingGroupId,
        billingMultiplier: billingContext.billingMultiplier,
        requestBytes: Number(request.headers["content-length"] ?? 0),
        responseBytes: 0,
        durationMs: 0,
        sourceIp: auth.sourceIp,
        userAgent: headerValue(request.headers["user-agent"]),
        errorCode: null,
        errorMessage: null,
        metadata: metadata ?? {},
        createdAt: nowIso(),
        updatedAt: nowIso()
      });
      logCreated = true;
      await this.billing.reserveGeneration(auth.token, estimatedCredits, requestLogId);
      tokenBudgetReserved = true;
      return {
        auth,
        model: gatewayModel,
        routes,
        adapter,
        provider,
        requestLogId,
        estimatedCredits,
        pricingRuleId: pricingRule.id,
        pricingRule,
        releaseConcurrency,
        estimateSettings: settings,
        ...billingContext
      };
    } catch (error) {
      if (tokenBudgetReserved) await this.billing.releaseTokenBudgetReservation(auth.token.id, requestLogId);
      if (logCreated) await this.failRequest(requestLogId, error);
      await releaseConcurrency();
      throw error;
    }
  }

  private async createTextTask(context: PreparedGenerationContext, body: Record<string, unknown>) {
    const task = await this.store.createTaskForRequest({
      accountId: context.auth.account.id,
      apiTokenId: context.auth.token.id,
      apiRequestId: context.requestLogId,
      requestId: id("req"),
      taskType: "text",
      provider: context.provider.slug,
      model: context.model.modelKey,
      modelAdapterKey: context.adapter.adapterKey,
      routeSnapshot: this.routeSnapshot(context.adapter, context.provider, context.pricingRule),
      status: "processing",
      providerTaskId: null,
      requestPayload: body,
      responsePayload: null,
      outputs: [],
      errorCode: null,
      errorMessage: null,
      estimatedCredits: context.estimatedCredits,
      capturedCredits: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      usageSource: null,
      pricingRuleId: context.pricingRuleId,
      pricingRuleSnapshot: context.pricingRule,
      billingGroupId: context.billingGroupId,
      billingMultiplier: context.billingMultiplier,
      billingStatus: "reserved",
      billingLedgerId: null,
      pollCount: 0,
      nextPollAt: null,
      startedAt: nowIso(),
      finishedAt: null
    });
    return task;
  }

  private async completeTextTask(
    task: GenerationTask,
    response: Record<string, unknown>,
    fallbackUsage: Record<string, unknown> = {},
    statusCode = 200,
    responseBytes = 0
  ) {
    const current = (await this.store.getTask(task.id)) ?? task;
    if (current.status === "failed" || current.status === "expired" || current.billingStatus === "released") return;
    task = current;
    const usage = textUsageFromResponse(response, fallbackUsage);
    const rule = task.pricingRuleSnapshot ?? (task.pricingRuleId ? await this.store.getPricingRule(task.pricingRuleId) : null);
    if (!rule) throw new PublicApiError(402, "pricing_missing", "The pricing rule used by this task is no longer available.");
    const actualCredits = this.billing.calculateCreditsWithMultiplier(rule, usage, task.billingMultiplier);
    await this.billing.capture(task, actualCredits);
    await this.store.updateTask(task.id, {
      status: "completed",
      responsePayload: response,
      outputs: [{ type: "text", response }],
      capturedCredits: actualCredits,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      usageSource: usage.source,
      finishedAt: nowIso()
    });
    if (task.apiRequestId && task.apiTokenId) {
      await this.store.updateRequestLog(task.apiRequestId, {
        status: "completed",
        statusCode,
        capturedCredits: actualCredits,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        usageSource: usage.source,
        pricingRuleId: task.pricingRuleId,
        responseBytes,
        durationMs: elapsedMs(task.startedAt)
      });
      await this.billing.recordTaskUsage(task, actualCredits);
      await this.billing.settleTokenBudgetReservation(task.apiTokenId, task.apiRequestId, actualCredits);
    }
  }

  private async failTextTask(task: GenerationTask, error: unknown) {
    const current = (await this.store.getTask(task.id)) ?? task;
    if (isTerminalTaskStatus(current.status) || current.billingStatus === "captured") {
      if (!current.finishedAt && isTerminalTaskStatus(current.status)) {
        await this.store.updateTask(current.id, { finishedAt: current.updatedAt });
      }
      return;
    }
    await this.billing.release(current);
    const records = [failureRecord({ stage: "text_generation", error })];
    await this.store.updateTask(current.id, {
      status: "failed",
      failureRecords: records,
      errorCode: errorCode(error, "provider_error"),
      errorMessage: error instanceof Error ? error.message : "Text generation failed.",
      finishedAt: nowIso()
    });
    if (current.apiTokenId) {
      await this.billing.recordTaskUsage(current, 0);
      if (current.apiRequestId) await this.billing.releaseTokenBudgetReservation(current.apiTokenId, current.apiRequestId);
    }
    if (current.apiRequestId) {
      const statusCode = error instanceof PublicApiError ? error.statusCode : 502;
      await this.store.updateRequestLog(current.apiRequestId, {
        status: "failed",
        statusCode,
        durationMs: elapsedMs(current.startedAt),
        failureRecords: records,
        errorCode: errorCode(error, "provider_error"),
        errorMessage: error instanceof Error ? error.message : "Text generation failed."
      });
    }
  }

  private async abortPreparedRequest(context: PreparedGenerationContext): Promise<void> {
    const released = await this.billing.releaseRequestReservation(
      context.auth.account.id,
      context.estimatedCredits,
      context.requestLogId,
      context.auth.token.id
    );
    if (released) await this.billing.releaseTokenBudgetReservation(context.auth.token.id, context.requestLogId);
  }

  private async queryMediaTaskOnDemand(task: GenerationTask) {
    if (task.taskType !== "image" && task.taskType !== "video") return this.taskResponse(task);
    if (task.taskType === "image") {
      const adapter = await this.taskAdapter(task);
      if (adapter && isTiptotipImageAdapter(adapter)) return { ...this.taskResponse(task), object: "image.generation", images: task.outputs };
    }
    if (!task.providerTaskId) return task.responsePayload ?? this.taskResponse(task);
    const adapter = await this.taskAdapter(task);
    const provider = adapter ? await this.taskProvider(task, adapter) : null;
    if (!adapter || !provider) return task.responsePayload ?? this.taskResponse(task);

    try {
      const providerResponse = await this.mediaProvider.query(provider, adapter, task.providerTaskId);
      const mappedStatus = mediaTaskStatus(providerResponse, adapter.poll, task.taskType, true);
      const outputs = extractOutputs(providerResponse, adapter.poll);
      const records = mappedStatus === "failed" ? [failureRecord({ stage: "generation_query", payload: providerResponse, code: "provider_task_failed" })] : [];
      const pollResult = await this.store.applyTaskPollResult(task.id, {
        status: mappedStatus,
        responsePayload: providerResponse,
        outputs,
        errorCode: mappedStatus === "failed" ? extractResponseErrorCode(providerResponse, "provider_task_failed") : null,
        errorMessage: mappedStatus === "failed" ? extractErrorMessage(providerResponse) : null,
        failureRecords: records
      });
      const updatedTask = pollResult.task ?? task;
      if (!pollResult.applied) {
        if (records.length && updatedTask.apiRequestId) await this.store.updateRequestLog(updatedTask.apiRequestId, { failureRecords: records });
        return providerResponse;
      }
      if (mappedStatus === "completed" && updatedTask.billingStatus === "reserved") {
        await this.billing.capture(updatedTask, updatedTask.estimatedCredits);
        if (updatedTask.apiRequestId) {
          await this.store.updateRequestLog(updatedTask.apiRequestId, {
            status: "completed",
            statusCode: 200,
            capturedCredits: updatedTask.estimatedCredits
          });
        }
        if (updatedTask.apiTokenId) {
          await this.billing.recordUsage(updatedTask.accountId, updatedTask.apiTokenId, 0, updatedTask.estimatedCredits, 0);
        }
      }
      if ((mappedStatus === "failed" || mappedStatus === "expired") && updatedTask.billingStatus === "reserved") {
        await this.billing.release(updatedTask);
        if (updatedTask.apiRequestId) {
          await this.store.updateRequestLog(updatedTask.apiRequestId, {
            status: "failed",
            statusCode: 200,
            errorCode: extractResponseErrorCode(providerResponse, "provider_task_failed"),
            errorMessage: extractErrorMessage(providerResponse),
            failureRecords: records
          });
        }
      }
      return providerResponse;
    } catch (error) {
      const records = [failureRecord({ stage: "generation_query", error })];
      const pollResult = await this.store.applyTaskPollResult(task.id, {
        status: "failed",
        failureRecords: records,
        errorCode: errorCode(error, "media_query_failed"),
        errorMessage: error instanceof Error ? error.message : "Media task query failed."
      });
      const publicError = publicProviderError(error);
      const failedTask = pollResult.task ?? task;
      if (!pollResult.applied && failedTask.apiRequestId) {
        await this.store.updateRequestLog(failedTask.apiRequestId, { failureRecords: records });
      }
      if (pollResult.applied && failedTask.status === "failed") {
        if (failedTask.billingStatus === "reserved") await this.billing.release(failedTask);
        if (failedTask.apiRequestId) await this.failRequest(failedTask.apiRequestId, publicError, records);
      }
      throw publicError;
    }
  }

  private async failRequest(requestLogId: string, error: unknown, records?: FailureRecord[]) {
    const failures = records ?? [failureRecord({ stage: "request", error })];
    if (error instanceof PublicApiError) {
      await this.store.updateRequestLog(requestLogId, {
        status: failures.some((failure) => failure.source !== "platform") ? "failed" : "rejected",
        statusCode: error.statusCode,
        errorCode: error.code,
        failureRecords: failures,
        errorMessage: error.message
      });
      return;
    }
    await this.store.updateRequestLog(requestLogId, {
      status: "failed",
      statusCode: 500,
      failureRecords: failures,
      errorCode: errorCode(error, "internal_error"),
      errorMessage: "Internal server error"
    });
  }

  private validateMediaInput(body: {
    reference_images?: string[];
    reference_videos?: string[];
  }) {
    if ((body.reference_images?.length ?? 0) > 8) {
      throw new PublicApiError(400, "too_many_reference_images", "At most 8 reference images are allowed.");
    }
    if ((body.reference_videos?.length ?? 0) > 4) {
      throw new PublicApiError(400, "too_many_reference_videos", "At most 4 reference videos are allowed.");
    }
  }
}

function headerValue(value: unknown): string | null {
  if (Array.isArray(value)) return String(value[0] ?? "");
  if (typeof value === "string") return value;
  return null;
}

function textEstimateSettings(messages: ChatMessage[], maxTokens: number | undefined): Record<string, unknown> {
  return {
    estimatedInputTokens: estimateTokens(JSON.stringify(messages)),
    estimatedOutputTokens: maxTokens ?? 1024
  };
}

function responseEstimateSettings(input: unknown, maxTokens: number | undefined): Record<string, unknown> {
  return {
    estimatedInputTokens: estimateTokens(JSON.stringify(input)),
    estimatedOutputTokens: maxTokens ?? 1024
  };
}

function genericTextEstimateSettings(body: Record<string, unknown>): Record<string, unknown> {
  const maxTokens = Number(body.max_tokens ?? body.max_output_tokens ?? 1024);
  return {
    estimatedInputTokens: estimateTokens(JSON.stringify(body.messages ?? body.input ?? body.prompt ?? body.content ?? body)),
    estimatedOutputTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 1024
  };
}

function textUsageFromResponse(response: Record<string, unknown>, fallback: Record<string, unknown> = {}): TextUsage {
  const usage = response.usage && typeof response.usage === "object" ? (response.usage as Record<string, unknown>) : {};
  const hasProviderUsage = Object.keys(usage).length > 0;
  return {
    inputTokens: Number(usage.prompt_tokens ?? usage.input_tokens ?? fallback.estimatedInputTokens ?? 0),
    outputTokens: Number(usage.completion_tokens ?? usage.output_tokens ?? fallback.estimatedOutputTokens ?? 0),
    cachedInputTokens: Number(usage.cached_input_tokens ?? usage.cache_read_input_tokens ?? 0),
    source: hasProviderUsage ? "provider" : "estimated"
  };
}

function passthroughParameters(body: Record<string, unknown>): Record<string, unknown> {
  const blocked = new Set(["model", "messages", "input", "settings", "extra_body"]);
  const passthrough: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (!blocked.has(key)) passthrough[key] = value;
  }
  for (const [key, value] of Object.entries(recordValue(body.settings))) {
    if (!blocked.has(key)) passthrough[key] = value;
  }
  for (const [key, value] of Object.entries(recordValue(body.extra_body))) {
    if (!blocked.has(key)) passthrough[key] = value;
  }
  return passthrough;
}

function aliyunYikeBillingSettings(body: Record<string, unknown>): Record<string, unknown> {
  const settings = passthroughParameters(body);
  // Yike exposes RPC query parameters with PascalCase names. Billing rules
  // use the gateway's lowercase setting names, so add aliases without
  // changing the payload that is sent upstream.
  if (settings.duration == null && body.Duration != null) settings.duration = body.Duration;
  if (settings.durationSec == null && body.Duration != null) settings.durationSec = body.Duration;
  if (settings.n == null && body.N != null) settings.n = body.N;
  return settings;
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function isTencentImageAdapter(adapter: ModelAdapter): boolean {
  return adapter.capability === "image" && adapter.requestMapping?.strategy === "tencent-vod-aigc-image";
}

function isAliyunYikeVideoAdapter(adapter: ModelAdapter): boolean {
  return adapter.capability === "video" && adapter.requestMapping?.strategy === "aliyun-yike-video";
}

function aliyunYikeCreateResult(
  _adapter: ModelAdapter,
  payload: Record<string, unknown> | null,
  responseOk: boolean,
  statusCode: number
): ConfiguredVideoResult {
  const providerTaskId = payload ? extractString(payload, "$.JobId") : null;
  const providerError = aliyunYikeProviderError(payload);
  if (!payload || !responseOk || providerError || !providerTaskId) {
    return {
      status: "failed",
      providerTaskId,
      outputs: [],
      errorCode: providerError?.code ?? (!responseOk ? `provider_http_${statusCode}` : "provider_response_invalid"),
      errorMessage:
        providerError?.message ??
        (!payload ? "Alibaba Yike returned a non-JSON response." : !responseOk ? `Alibaba Yike returned HTTP ${statusCode}.` : "Alibaba Yike did not return JobId.")
    };
  }
  // Most Yike create responses contain only JobId and RequestId. Some gateways
  // can return an immediate terminal result, though, so apply the same status
  // and output rules here instead of forcing an unnecessary follow-up query.
  const status = extractString(payload, "$.VideoGenerationJob.Status");
  if (status) return aliyunYikeTaskResult(payload, responseOk, statusCode);
  return { status: "processing", providerTaskId, outputs: [], errorCode: null, errorMessage: null };
}

function aliyunYikeTaskResult(
  payload: Record<string, unknown> | null,
  responseOk: boolean,
  statusCode: number,
  knownProviderTaskId: string | null = null
): ConfiguredVideoResult {
  const providerTaskId = payload ? extractString(payload, "$.JobId") ?? knownProviderTaskId : knownProviderTaskId;
  const transientRateLimit = transientProviderRateLimit(payload, statusCode);
  if (knownProviderTaskId && transientRateLimit) {
    return {
      status: "processing",
      providerTaskId,
      outputs: [],
      errorCode: transientRateLimit.code,
      errorMessage: transientRateLimit.message
    };
  }
  const providerError = aliyunYikeProviderError(payload);
  if (!payload || !responseOk || providerError) {
    return {
      status: "failed",
      providerTaskId,
      outputs: [],
      errorCode: providerError?.code ?? (!responseOk ? `provider_http_${statusCode}` : "provider_task_failed"),
      errorMessage:
        providerError?.message ?? (!payload ? "Alibaba Yike returned a non-JSON response." : `Alibaba Yike returned HTTP ${statusCode}.`)
    };
  }

  const status = extractString(payload, "$.VideoGenerationJob.Status")?.toLowerCase() ?? "";
  // The Yike task contract is fixed. Keeping these terminal values in code
  // also protects existing channel rows that were saved before the normalized
  // mapping was introduced.
  const successStatuses = ["finished"];
  const failureStatuses = ["failed", "failure", "canceled", "cancelled", "aborted"];
  const outputValue = getPath(payload, "$.VideoGenerationJob.Output");
  const outputs = aliyunYikeOutputRecords(outputValue);
  if (failureStatuses.includes(status)) {
    return {
      status: "failed",
      providerTaskId,
      outputs: [],
      errorCode: aliyunYikeTaskErrorCode(payload, "provider_task_failed"),
      errorMessage: aliyunYikeTaskErrorMessage(payload, "Alibaba Yike video task failed.")
    };
  }
  if (successStatuses.includes(status)) {
    if (!outputs.some((output) => containsHttpUrl(output))) {
      return {
        status: "failed",
        providerTaskId,
        outputs: [],
        errorCode: "provider_result_missing",
        errorMessage: "Alibaba Yike video task finished without a valid output URL."
      };
    }
    return { status: "completed", providerTaskId, outputs, errorCode: null, errorMessage: null };
  }
  // Created, Queuing and Executing are intentionally all processing states.
  return { status: "processing", providerTaskId, outputs: [], errorCode: null, errorMessage: null };
}

function aliyunYikeProviderError(payload: Record<string, unknown> | null): { code: string; message: string } | null {
  if (!payload) return null;
  if (hasProviderError(payload)) {
    return {
      code: extractResponseErrorCode(payload, "provider_task_failed"),
      message: extractErrorMessage(payload)
    };
  }
  const job = recordValue(payload.VideoGenerationJob);
  const rawCode = payload.Code ?? payload.code ?? job.ErrorCode ?? job.ErrCode;
  const code = rawCode == null ? "" : String(rawCode).trim();
  if (code && !["0", "200", "success", "ok"].includes(code.toLowerCase())) {
    return {
      code,
      message: String(payload.Message ?? payload.message ?? job.ErrorMessage ?? "Alibaba Yike request failed.")
    };
  }
  return null;
}

function aliyunYikeTaskErrorCode(payload: Record<string, unknown>, fallback: string): string {
  return aliyunYikeProviderError(payload)?.code ?? extractResponseErrorCode(payload, fallback);
}

function aliyunYikeTaskErrorMessage(payload: Record<string, unknown>, fallback: string): string {
  const mapped = getPath(payload, "$.VideoGenerationJob.ErrorMessage");
  if (typeof mapped === "string" && mapped.trim()) return mapped.trim();
  return aliyunYikeProviderError(payload)?.message ?? fallback;
}

function aliyunYikeOutputRecords(value: unknown): Array<Record<string, unknown>> {
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return [];
    try {
      return aliyunYikeOutputRecords(JSON.parse(text) as unknown);
    } catch {
      return /^https?:\/\//i.test(text) ? [{ url: text }] : [];
    }
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (item && typeof item === "object" && !Array.isArray(item)) return [item as Record<string, unknown>];
      return aliyunYikeOutputRecords(item);
    });
  }
  if (value && typeof value === "object") return [value as Record<string, unknown>];
  return [];
}

function containsHttpUrl(value: unknown, depth = 0): boolean {
  if (depth > 5) return false;
  if (typeof value === "string") return /^https?:\/\/\S+$/i.test(value.trim());
  if (Array.isArray(value)) return value.some((item) => containsHttpUrl(item, depth + 1));
  if (value && typeof value === "object") return Object.values(value as Record<string, unknown>).some((item) => containsHttpUrl(item, depth + 1));
  return false;
}

function requestStatusForTask(status: GenerationTask["status"]): ApiRequestLog["status"] {
  if (status === "completed") return "completed";
  if (status === "failed" || status === "expired") return "failed";
  return "processing";
}

function taskDurationMs(task: GenerationTask): number {
  if (!task.startedAt) return 0;
  const end = task.finishedAt ? Date.parse(task.finishedAt) : Date.now();
  return Math.max(end - Date.parse(task.startedAt), 0);
}

function preparationResponse(state: NonNullable<GenerationTask["assetPreparation"]>) {
  const references = state.references.map((reference) => ({
    path: reference.path,
    asset_type: reference.assetType,
    status: reference.status,
    asset_id: reference.assetId,
    failures: (reference.failureRecords ?? []).map(({ response: _response, ...record }) => record),
    error: reference.errorCode
      ? { code: reference.errorCode, message: reference.errorMessage }
      : null
  }));
  return {
    library_id: state.libraryId,
    status: references.some((reference) => reference.status === "failed")
      ? "failed"
      : references.every((reference) => reference.status === "active")
        ? "ready"
        : "processing",
    references,
    failed_count: references.filter((reference) => reference.status === "failed").length,
    active_count: references.filter((reference) => reference.status === "active").length
  };
}

function isOpenAiImageAdapter(adapter: ModelAdapter): boolean {
  return adapter.capability === "image" && adapter.requestMapping?.strategy === "openai-images-async";
}

function isOpenAiSyncImageAdapter(adapter: ModelAdapter): boolean {
  return adapter.capability === "image" && adapter.requestMapping?.strategy === "openai-images-sync";
}

function isQueuedSyncImageAdapter(adapter: ModelAdapter): boolean {
  return isOpenAiSyncImageAdapter(adapter) || isVolcengineSyncImageAdapter(adapter) || isTiptotipImageAdapter(adapter);
}

function isSupportedImageAdapter(adapter: ModelAdapter): boolean {
  return isTencentImageAdapter(adapter) || isOpenAiImageAdapter(adapter) || isQueuedSyncImageAdapter(adapter) || isRightApiImageAdapter(adapter);
}

function syncImageFields(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [
    "model",
    "prompt",
    "size",
    "output_format",
    "output_compression",
    "reference_images",
    "layer_decomposition",
    "optimize_prompt_options",
    "background",
    "sequential_image_generation",
    "sequential_image_generation_options",
    "tools",
    "watermark"
  ]) if (body[key] !== undefined) out[key] = body[key];
  return out;
}

function volcengineImageCreatePayload(adapter: ModelAdapter, body: Record<string, unknown>): Record<string, unknown> {
  if (Object.prototype.hasOwnProperty.call(body, "image")) {
    throw new PublicApiError(
      400,
      "direct_reference_payload_forbidden",
      "Submit HTTP(S) URLs through reference_images instead of sending the upstream image field directly."
    );
  }
  const referenceImages = platformReferenceImages(body, adapter);
  const payload = providerPayloadForAdapter(adapter, body);
  delete payload.reference_images;
  delete payload.metadata;
  delete payload.n;
  delete payload.async;
  if (referenceImages?.length) payload.image = referenceImages.length === 1 ? referenceImages[0] : referenceImages;
  payload.stream = false;
  payload.response_format = "url";
  return payload;
}

function volcengineImageOutputs(payload: Record<string, unknown>, requestPayload: Record<string, unknown>): Array<Record<string, unknown>> {
  if (!Array.isArray(payload.data)) return [];
  return payload.data.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const item = entry as Record<string, unknown>;
    if (typeof item.url !== "string" || !item.url.trim()) return [];
    const outputFormat = stringValue(item.output_format, stringValue(requestPayload.output_format, "jpeg")).toLowerCase();
    const mimeFormat = outputFormat === "jpg" ? "jpeg" : outputFormat;
    return [{ ...item, url: item.url.trim(), mime_type: `image/${mimeFormat}`, size: stringValue(item.size, stringValue(requestPayload.size, "")) }];
  });
}

async function openAiImageCreatePayload(adapter: ModelAdapter, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const payload = providerPayloadForAdapter(adapter, body);
  const mapping = recordValue(adapter.requestMapping.referenceImages);
  const path = stringValue(mapping.path, "$.reference_images");
  const format = stringValue(mapping.format, "string_array");
  const referenceImages = platformReferenceImages(payload, adapter);
  if (format === "data_url_array" && referenceImages === null && getPath(payload, path) != null) {
    throw new PublicApiError(
      400,
      "direct_reference_payload_forbidden",
      "Submit HTTP(S) URLs through reference_images instead of sending the upstream reference-image field directly."
    );
  }
  if (referenceImages) {
    delete payload.reference_images;
    setPath(payload, path, await formatReferenceImages(referenceImages, format, mapping));
  }
  return payload;
}

function tencentSubAppId(provider: Provider): number {
  const subAppId = Number(provider.config?.subAppId);
  if (!Number.isSafeInteger(subAppId) || subAppId <= 0) {
    throw new PublicApiError(503, "image_channel_invalid", "Tencent VOD SubAppId is not configured correctly.");
  }
  return subAppId;
}

function tencentImageCreatePayload(provider: Provider, adapter: ModelAdapter, body: Record<string, unknown>): Record<string, unknown> {
  const payload = cloneRecord(body);
  const referenceImages = platformReferenceImages(payload, adapter);
  delete payload.model;
  delete payload.reference_images;
  const modelName = stringValue(adapter.requestMapping.modelName, "");
  const modelVersion = stringValue(adapter.requestMapping.modelVersion, "");
  if (!modelName || !modelVersion) {
    throw new PublicApiError(503, "image_model_mapping_invalid", "Tencent image model name or version is not configured.");
  }
  payload.SubAppId = tencentSubAppId(provider);
  payload.ModelName = modelName;
  payload.ModelVersion = modelVersion;
  const nativeFileInfos = Array.isArray(payload.FileInfos) ? payload.FileInfos : [];
  if (referenceImages || nativeFileInfos.length) {
    payload.FileInfos = [
      ...(referenceImages ?? []).map((url) => ({ Type: "Url", Url: url })),
      ...nativeFileInfos.map((fileInfo) => (typeof fileInfo === "string" ? { Type: "Url", Url: fileInfo.trim() } : fileInfo))
    ];
  }
  return payload;
}

function platformReferenceImages(payload: Record<string, unknown>, adapter: ModelAdapter): string[] | null {
  if (!Object.prototype.hasOwnProperty.call(payload, "reference_images")) return null;
  if (!Array.isArray(payload.reference_images)) {
    throw new PublicApiError(400, "invalid_reference_images", "reference_images must be an array of HTTP(S) image URLs.");
  }

  const images = payload.reference_images.map((value) => {
    if (typeof value !== "string" || !value.trim()) {
      throw new PublicApiError(400, "invalid_reference_images", "Every reference image must be an HTTP(S) URL string.");
    }
    const url = value.trim();
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("unsupported_protocol");
    } catch {
      throw new PublicApiError(400, "invalid_reference_images", "Every reference image must be a valid HTTP(S) URL.");
    }
    return url;
  });

  const mapping = recordValue(adapter.requestMapping.referenceImages);
  const configuredMax = isTencentImageAdapter(adapter) ? adapter.parameterSchema.maxReferenceImages : mapping.max;
  if (isOpenAiSyncImageAdapter(adapter)) return images;
  const max = configuredMax == null ? 32 : positiveInteger(configuredMax, 32);
  if (images.length > max) {
    throw new PublicApiError(400, "too_many_reference_images", `This image model accepts at most ${max} reference images.`);
  }
  return images;
}

async function formatReferenceImages(images: string[], format: string, mapping: Record<string, unknown>): Promise<unknown> {
  if (format === "single_string") {
    if (images.length > 1) {
      throw new PublicApiError(400, "too_many_reference_images", "This image model accepts only one reference image.");
    }
    return images[0] ?? "";
  }
  if (format === "url_object_array") return images.map((url) => ({ url }));
  if (format === "data_url_array") {
    return imageUrlsToDataUrls(images, {
      maxBytesPerImage: boundedPositiveInteger(mapping.maxBytesPerImage, 10 * 1024 * 1024, 20 * 1024 * 1024),
      maxTotalBytes: boundedPositiveInteger(mapping.maxTotalBytes, 24 * 1024 * 1024, 32 * 1024 * 1024),
      timeoutMs: boundedPositiveInteger(mapping.fetchTimeoutMs, 15_000, 60_000),
      allowPrivateNetwork: process.env.NODE_ENV === "test" || process.env.VITEST === "true"
    });
  }
  return images;
}

function imageReservationSettings(adapter: ModelAdapter, body: Record<string, unknown>): Record<string, unknown> {
  const quantity = recordValue(adapter.requestMapping.quantity);
  const defaultQuantity = positiveInteger(quantity.default, 1);
  const maxQuantity = positiveInteger(quantity.max, defaultQuantity);
  if (quantity.reserveStrategy === "max") return { ...cloneRecord(body), n: maxQuantity };
  const path = stringValue(quantity.path, "$.OutputConfig.OutputImageCount");
  const rawValue = path ? getPath(body, path) : undefined;
  const requested = rawValue == null ? defaultQuantity : Number(rawValue);
  if (!Number.isSafeInteger(requested) || requested <= 0) {
    throw new PublicApiError(400, "invalid_image_count", "Image output count must be a positive integer.");
  }
  if (requested > maxQuantity) {
    throw new PublicApiError(400, "image_count_exceeded", `Image output count cannot exceed ${maxQuantity}.`);
  }
  return { ...cloneRecord(body), n: requested };
}

function redactImagePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const redact = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(redact);
    if (typeof value === "string" && /^data:image\/[^;]+;base64,/i.test(value)) {
      const normalized = value.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
      const decoded = Buffer.from(normalized, "base64");
      return {
        type: "base64",
        omitted: true,
        bytes: decoded.byteLength,
        sha256: createHash("sha256").update(decoded).digest("hex")
      };
    }
    if (!value || typeof value !== "object") return value;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (["base64", "b64_json"].includes(key.toLowerCase()) && typeof entry === "string") {
        const normalized = entry.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
        const decoded = Buffer.from(normalized, "base64");
        next[key] = {
          type: "base64",
          omitted: true,
          bytes: decoded.byteLength,
          sha256: createHash("sha256").update(decoded).digest("hex")
        };
      } else {
        next[key] = redact(entry);
      }
    }
    return next;
  };
  return redact(payload) as Record<string, unknown>;
}

function decodeSyncImageBase64(value: string): { bytes: Buffer; mimeType: string } | null {
  const match = /^data:([^;,\s]+);base64,(.*)$/s.exec(value.trim());
  const declaredMime = match?.[1]?.toLowerCase();
  const encoded = (match?.[2] ?? value).replace(/\s+/g, "");
  if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1) return null;
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length) return null;
  const mimeType = declaredMime?.startsWith("image/") ? declaredMime : detectImageMime(bytes);
  return mimeType ? { bytes, mimeType } : null;
}

function syncImageOutput(payload: Record<string, unknown> | null): { b64?: string; url?: string; width?: number; height?: number } | null {
  if (!Array.isArray(payload?.data)) return null;
  for (const entry of payload.data) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const b64 = typeof item.b64_json === "string" && item.b64_json.trim() ? item.b64_json.trim() : undefined;
    const url = typeof item.url === "string" && item.url.trim() ? item.url.trim() : undefined;
    if (!b64 && !url) continue;
    const width = typeof item.width === "number" && Number.isSafeInteger(item.width) && item.width > 0 ? item.width : undefined;
    const height = typeof item.height === "number" && Number.isSafeInteger(item.height) && item.height > 0 ? item.height : undefined;
    return { b64, url, width, height };
  }
  return null;
}

function syncImageUrlMimeType(value: string, requestedFormat: unknown): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SyncImageError(502, "provider_result_invalid", "Upstream image provider returned an invalid image URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SyncImageError(502, "provider_result_invalid", "Upstream image provider returned an invalid image URL.");
  }
  const extension = /\.([a-z0-9]+)$/i.exec(url.pathname)?.[1]?.toLowerCase();
  const format = extension || (typeof requestedFormat === "string" ? requestedFormat.trim().toLowerCase() : "");
  switch (format) {
    case "jpg":
    case "jpeg": return "image/jpeg";
    case "webp": return "image/webp";
    case "gif": return "image/gif";
    case "avif": return "image/avif";
    case "bmp": return "image/bmp";
    case "tif":
    case "tiff": return "image/tiff";
    case "png":
    default: return "image/png";
  }
}

function detectImageMime(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a")) return "image/gif";
  return null;
}

function imageFileExtension(mimeType: string): string {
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

function syncImageProviderHttpError(statusCode: number, payload: Record<string, unknown> | null, headers: Headers): SyncImageError {
  const code = payload ? extractResponseErrorCode(payload, `provider_http_${statusCode}`) : `provider_http_${statusCode}`;
  const message = payload ? extractErrorMessage(payload) : `Upstream image provider returned HTTP ${statusCode}.`;
  const providerError = payload ? recordValue(payload.error) : {};
  const type = typeof providerError.type === "string" && providerError.type.trim() ? providerError.type.trim() : undefined;
  return new SyncImageError(statusCode >= 400 ? statusCode : 502, code, message, { payload, statusCode, requestId: headers.get("x-request-id") ?? headers.get("x-tt-logid") }, type);
}

function syncImageFailure(error: unknown): { statusCode: number; code: string; message: string; type?: string } {
  if (error instanceof PublicApiError) return { statusCode: error.statusCode, code: error.code, message: error.message };
  if (error instanceof SyncImageError) return {
    statusCode: error.statusCode,
    code: error.code,
    message: error.publicMessage,
    ...(error.providerType ? { type: error.providerType } : {})
  };
  const candidate = error && typeof error === "object" ? error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown } : {};
  const cause = candidate.cause && typeof candidate.cause === "object" ? candidate.cause as { code?: unknown } : {};
  const code = typeof candidate.code === "string" ? candidate.code : typeof cause.code === "string" ? cause.code : "";
  const message = typeof candidate.message === "string" ? candidate.message : "";
  const causeMessage = candidate.cause && typeof candidate.cause === "object" && typeof (candidate.cause as { message?: unknown }).message === "string"
    ? (candidate.cause as { message: string }).message
    : "";
  if (code === "23514" && `${message} ${causeMessage}`.includes("generation_tasks_stage_valid")) {
    return { statusCode: 503, code: "task_state_persist_failed", message: "Image task state could not be persisted. Database migrations may be incomplete." };
  }
  if (candidate.name === "TimeoutError" || candidate.name === "AbortError" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT") {
    return { statusCode: 504, code: "provider_timeout", message: "Upstream image provider timed out." };
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return { statusCode: 502, code: "provider_dns_failed", message: "Upstream image provider hostname could not be resolved." };
  }
  if (code === "ECONNREFUSED") {
    return { statusCode: 502, code: "provider_connection_refused", message: "Upstream image provider refused the connection." };
  }
  if (code === "ECONNRESET" || code === "EPIPE") {
    return { statusCode: 502, code: "provider_connection_reset", message: "Upstream image provider closed the connection unexpectedly." };
  }
  return { statusCode: 502, code: "provider_unreachable", message: "Upstream image provider could not be reached." };
}

function syncImageDiagnosticFields(error: unknown): Record<string, string> {
  const candidate = error && typeof error === "object" ? error as { name?: unknown; code?: unknown; cause?: unknown } : {};
  const cause = candidate.cause && typeof candidate.cause === "object" ? candidate.cause as { name?: unknown; code?: unknown } : {};
  const fields: Record<string, string> = {};
  if (typeof candidate.name === "string") fields.errorName = candidate.name;
  if (typeof candidate.code === "string") fields.errorCode = candidate.code;
  if (typeof cause.name === "string") fields.causeName = cause.name;
  if (typeof cause.code === "string") fields.causeCode = cause.code;
  return fields;
}

function configuredImageCreateResult(
  adapter: ModelAdapter,
  payload: Record<string, unknown> | null,
  responseOk: boolean,
  statusCode: number
): ConfiguredImageResult {
  if (isRightApiImageAdapter(adapter)) {
    return rightApiImageTaskResult(payload, adapter.responseMapping, responseOk, statusCode, false);
  }
  if (!isTencentImageAdapter(adapter)) {
    return openAiImageTaskResult(payload, adapter.responseMapping, responseOk, statusCode, false);
  }
  if (!payload) {
    return {
      status: "failed",
      providerTaskId: null,
      outputs: [],
      errorCode: "provider_response_invalid",
      errorMessage: "Tencent VOD returned a non-JSON response."
    };
  }
  const providerTaskId = extractString(payload, stringValue(adapter.responseMapping.taskIdPath, "$.Response.TaskId"));
  const responseError = tencentResponseError(payload);
  if (!responseOk || responseError || !providerTaskId) {
    return {
      status: "failed",
      providerTaskId,
      outputs: [],
      errorCode: responseError?.code ?? (!responseOk ? `provider_http_${statusCode}` : "provider_response_invalid"),
      errorMessage: responseError?.message ?? (!providerTaskId ? "Tencent VOD did not return Response.TaskId." : `Tencent VOD returned HTTP ${statusCode}.`)
    };
  }
  return { status: "processing", providerTaskId, outputs: [], errorCode: null, errorMessage: null };
}

function openAiImageTaskResult(
  payload: Record<string, unknown> | null,
  mapping: Record<string, unknown>,
  responseOk: boolean,
  statusCode: number,
  hasKnownProviderTaskId: boolean
): ConfiguredImageResult {
  if (!payload) {
    return {
      status: "failed",
      providerTaskId: null,
      outputs: [],
      errorCode: "provider_response_invalid",
      errorMessage: "The image provider returned a non-JSON response."
    };
  }
  const providerTaskId =
    extractString(payload, stringValue(mapping.taskIdPath, "$.task_id")) ??
    extractString(payload, stringValue(mapping.taskIdFallbackPath, "$.id"));
  const transientRateLimit = transientProviderRateLimit(payload, statusCode);
  if (hasKnownProviderTaskId && transientRateLimit) {
    return {
      status: "processing",
      providerTaskId,
      outputs: [],
      errorCode: transientRateLimit.code,
      errorMessage: transientRateLimit.message
    };
  }
  if (!responseOk) {
    return {
      status: "failed",
      providerTaskId,
      outputs: [],
      errorCode: extractResponseErrorCode(payload, `provider_http_${statusCode}`),
      errorMessage: extractMappedErrorMessage(payload, mapping)
    };
  }
  const mappedError = getPath(payload, stringValue(mapping.errorPath, "$.error.message"));
  if ((typeof mappedError === "string" && mappedError.trim()) || hasProviderError(payload)) {
    return {
      status: "failed",
      providerTaskId,
      outputs: [],
      errorCode: extractResponseErrorCode(payload, "provider_task_failed"),
      errorMessage: extractMappedErrorMessage(payload, mapping)
    };
  }
  const outputs = validOpenAiImageOutputs(payload, mapping);
  const statusValue = extractString(payload, stringValue(mapping.statusPath, "$.status"))?.toLowerCase() ?? "";
  const successStatuses = stringArray(mapping.successStatuses, ["completed", "succeeded", "success", "done"]);
  const failureStatuses = stringArray(mapping.failureStatuses, ["failed", "error", "aborted", "canceled", "cancelled"]);
  if (failureStatuses.includes(statusValue)) {
    return {
      status: "failed",
      providerTaskId,
      outputs: [],
      errorCode: extractResponseErrorCode(payload, "provider_task_failed"),
      errorMessage: extractMappedErrorMessage(payload, mapping)
    };
  }
  if (successStatuses.includes(statusValue) || (!statusValue && outputs.length > 0)) {
    if (outputs.length === 0) {
      return {
        status: "failed",
        providerTaskId,
        outputs: [],
        errorCode: "provider_result_missing",
        errorMessage: "The image task completed without a valid image output."
      };
    }
    return { status: "completed", providerTaskId, outputs, errorCode: null, errorMessage: null };
  }
  if (!providerTaskId && !hasKnownProviderTaskId) {
    return {
      status: "failed",
      providerTaskId: null,
      outputs: [],
      errorCode: "provider_response_invalid",
      errorMessage: "The image provider did not return task_id, id, or an immediate image result."
    };
  }
  return { status: "processing", providerTaskId, outputs: [], errorCode: null, errorMessage: null };
}

function validOpenAiImageOutputs(payload: Record<string, unknown>, mapping: Record<string, unknown>): Array<Record<string, unknown>> {
  return extractOutputs(payload, mapping).filter((output) =>
    [output.url, output.b64_json, output.file_id, output.fileId].some((value) => typeof value === "string" && Boolean(value.trim()))
  );
}

function hasProviderError(payload: Record<string, unknown>): boolean {
  return hasUpstreamError(payload);
}

function transientProviderRateLimit(
  payload: Record<string, unknown> | null,
  statusCode?: number
): { code: string; message: string } | null {
  if (statusCode === 429) {
    return {
      code: payload ? extractResponseErrorCode(payload, "rate_limited") : "rate_limited",
      message: payload ? extractErrorMessage(payload) : "Provider rate limit reached."
    };
  }
  if (!payload) return null;
  const error = recordValue(payload.error);
  const responseError = recordValue(recordValue(payload.Response).Error);
  const candidates = [error.code, error.Code, payload.code, payload.Code, responseError.code, responseError.Code].filter(
    (value): value is string | number => typeof value === "string" || typeof value === "number"
  );
  const normalizedCodes = new Set([
    "rate_limited",
    "rate_limit_exceeded",
    "too_many_requests",
    "too_many_request",
    "request_limit_exceeded",
    "requestlimitexceeded",
    "throttled",
    "throttling"
  ]);
  const matchingCode = candidates.find((value) => normalizedCodes.has(String(value).trim().toLowerCase().replace(/[\s-]+/g, "_")));
  const message = extractErrorMessage(payload);
  if (!matchingCode && !/too many requests|rate[ -]?limit|throttl/i.test(message)) return null;
  return {
    code: matchingCode ? String(matchingCode).trim() : "rate_limited",
    message
  };
}

function tencentResponseError(payload: Record<string, unknown>): { code: string; message: string } | null {
  const response = recordValue(payload.Response);
  const error = recordValue(response.Error);
  if (Object.keys(error).length === 0) return null;
  return {
    code: String(error.Code ?? "provider_error"),
    message: String(error.Message ?? "Tencent VOD request failed.")
  };
}

function tencentImageTaskResult(
  payload: Record<string, unknown> | null,
  mapping: Record<string, unknown>,
  responseOk: boolean,
  statusCode: number
): { status: GenerationTask["status"]; outputs: Array<Record<string, unknown>>; errorCode: string | null; errorMessage: string | null } {
  if (!payload) {
    const transientRateLimit = transientProviderRateLimit(payload, statusCode);
    if (transientRateLimit) {
      return { status: "processing", outputs: [], errorCode: transientRateLimit.code, errorMessage: transientRateLimit.message };
    }
    return { status: "failed", outputs: [], errorCode: "provider_response_invalid", errorMessage: "Tencent VOD returned a non-JSON response." };
  }
  const transientRateLimit = transientProviderRateLimit(payload, statusCode);
  if (transientRateLimit) {
    return { status: "processing", outputs: [], errorCode: transientRateLimit.code, errorMessage: transientRateLimit.message };
  }
  const responseError = tencentResponseError(payload);
  if (responseError) return { status: "failed", outputs: [], errorCode: responseError.code, errorMessage: responseError.message };
  if (!responseOk) {
    return { status: "failed", outputs: [], errorCode: `provider_http_${statusCode}`, errorMessage: `Tencent VOD returned HTTP ${statusCode}.` };
  }
  const aigcTask = recordValue(getPath(payload, "$.Response.AigcImageTask"));
  const rawErrCode = aigcTask.ErrCode ?? 0;
  const errCode = Number(rawErrCode);
  const errCodeExt = typeof aigcTask.ErrCodeExt === "string" ? aigcTask.ErrCodeExt.trim() : "";
  const message = String(aigcTask.Message ?? "Tencent image task failed.");
  const hasErrCode = Number.isFinite(errCode) ? errCode !== 0 : String(rawErrCode).trim() !== "" && String(rawErrCode).trim() !== "0";
  if (hasErrCode) {
    return { status: "failed", outputs: [], errorCode: errCodeExt || `provider_error_${String(rawErrCode)}`, errorMessage: message };
  }
  if (errCodeExt) return { status: "failed", outputs: [], errorCode: errCodeExt, errorMessage: message };
  const status = extractString(payload, stringValue(mapping.statusPath, "$.Response.Status"))?.toUpperCase() ?? "";
  if (status === "ABORTED") return { status: "failed", outputs: [], errorCode: "provider_task_aborted", errorMessage: message };
  const outputValue = getPath(payload, stringValue(mapping.outputPath, "$.Response.AigcImageTask.Output.FileInfos"));
  const outputs = Array.isArray(outputValue)
    ? outputValue.filter((item): item is Record<string, unknown> => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return false;
        const record = item as Record<string, unknown>;
        return Boolean((typeof record.FileUrl === "string" && record.FileUrl) || (typeof record.FileId === "string" && record.FileId));
      })
    : [];
  if (status === "FINISH" && outputs.length > 0) return { status: "completed", outputs, errorCode: null, errorMessage: null };
  if (status === "FINISH") {
    return { status: "failed", outputs: [], errorCode: "provider_result_missing", errorMessage: "Tencent image task finished without FileUrl or FileId." };
  }
  return { status: "processing", outputs: [], errorCode: null, errorMessage: null };
}

function correctTencentImageTaskResponseStatus(
  payload: Record<string, unknown> | null,
  status: GenerationTask["status"]
): Record<string, unknown> | null {
  if (!payload || status !== "failed") return payload;
  const response = payload.Response;
  if (!response || typeof response !== "object" || Array.isArray(response)) return payload;
  const responseRecord = response as Record<string, unknown>;
  if (responseRecord.Status === "ABORTED") return payload;
  return { ...payload, Response: { ...responseRecord, Status: "ABORTED" } };
}

function positiveInteger(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function boundedPositiveInteger(value: unknown, fallback: number, maximum: number): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number <= maximum ? number : fallback;
}

function providerRequestConcurrency(provider: Provider): number {
  return positiveInteger(provider.config?.requestConcurrency, 1);
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function mediaProviderPayload(adapter: ModelAdapter, body: Record<string, unknown>): Record<string, unknown> {
  return providerPayloadForAdapter(adapter, body);
}

function providerPayloadForAdapter(adapter: ModelAdapter, body: Record<string, unknown>): Record<string, unknown> {
  const payload = cloneRecord(body);
  const modelPath = stringValue(adapter.requestMapping.modelPath, "$.model");
  if (modelPath !== "$.model") delete payload.model;
  setPath(payload, modelPath, adapter.modelKey);
  return payload;
}

function cloneRecord(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function extractString(payload: Record<string, unknown>, path: string): string | null {
  const value = getPath(payload, path);
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number") return String(value);
  return null;
}

function extractOutputs(payload: Record<string, unknown>, mapping: Record<string, unknown>): Array<Record<string, unknown>> {
  const value = getPath(payload, stringValue(mapping.outputPath, "$.data"));
  if (Array.isArray(value)) return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item));
  if (value && typeof value === "object") return [value as Record<string, unknown>];
  return [];
}

function mediaTaskStatus(
  payload: Record<string, unknown>,
  mapping: Record<string, unknown>,
  capability: Exclude<Capability, "text">,
  hasProviderTaskId: boolean
): GenerationTask["status"] {
  if (hasProviderError(payload)) return "failed";
  const statusValue = extractString(payload, stringValue(mapping.statusPath, "$.status"))?.toLowerCase();
  const successStatuses = stringArray(mapping.successStatuses, ["completed", "succeeded", "success", "done"]);
  const failureStatuses = stringArray(mapping.failureStatuses, ["failed", "error", "canceled", "cancelled"]);
  if (statusValue === "expired") return "expired";
  if (statusValue === "queued") return "queued";
  if (statusValue && successStatuses.includes(statusValue)) return "completed";
  if (statusValue && failureStatuses.includes(statusValue)) return "failed";
  if (!statusValue && capability === "image" && !hasProviderTaskId) return "completed";
  return "processing";
}

function retryableMediaSubmission(status: number, payload: Record<string, unknown> | null): boolean {
  const code = payload ? extractResponseErrorCode(payload, "").toLowerCase() : "";
  if (/invalid.?param|invalid.?request|bad.?request|content.?filter|content.?policy|moderation|safety|sensitive|audit|risk.?control/.test(code)) return false;
  if (status === 408 || status === 429 || status >= 500) return true;
  if (status < 200 || status >= 300 || !payload || !hasProviderError(payload)) return false;
  return /thrott|rate.?limit|overload|busy|temporar|service.?unavailable|capacity/.test(code);
}

function isTerminalTaskStatus(status: GenerationTask["status"]): boolean {
  return status === "completed" || status === "failed" || status === "expired";
}

function taskStageForStatus(status: GenerationTask["status"]): NonNullable<GenerationTask["stage"]> {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (status === "expired") return "expired";
  return "provider_processing";
}

function stringArray(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback;
  const items = value.filter((item): item is string => typeof item === "string").map((item) => item.toLowerCase());
  return items.length ? items : fallback;
}

function extractErrorMessage(payload: Record<string, unknown>): string {
  return upstreamErrorMessage(payload, "Upstream returned a failure without a readable reason; inspect the recorded response.");
}

function extractMappedErrorMessage(payload: Record<string, unknown>, mapping: Record<string, unknown>): string {
  const path = typeof mapping.errorPath === "string" ? mapping.errorPath.trim() : "";
  if (path) {
    const value = getPath(payload, path);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return extractErrorMessage(payload);
}

function errorCode(error: unknown, fallback: string): string {
  if (error instanceof PublicApiError) return error.code;
  if (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string") return String((error as { code: string }).code);
  return fallback;
}

function publicProviderError(error: unknown) {
  if (error instanceof PublicApiError) return error;
  if (error && typeof error === "object" && typeof (error as { statusCode?: unknown }).statusCode === "number") {
    const statusCode = Number((error as { statusCode: number }).statusCode);
    const code = errorCode(error, "provider_error");
    const message = error instanceof Error ? error.message : "Provider request failed.";
    return Object.assign(new PublicApiError(statusCode >= 400 && statusCode < 600 ? statusCode : 502, code, message), { cause: error });
  }
  return error;
}

function protocolForEndpoint(endpoint: string): "openai" | "anthropic" | "gateway" {
  const path = endpoint.split("?")[0].toLowerCase();
  if (path.endsWith("/messages")) return "anthropic";
  if (path.endsWith("/responses") || path.endsWith("/chat/completions")) return "openai";
  return "gateway";
}

function isStreamingResponse(response: Response, body: Record<string, unknown>): boolean {
  if (!response.ok || !response.body) return false;
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  return body.stream === true || contentType.includes("text/event-stream") || contentType.includes("application/x-ndjson");
}

function proxyResponse(response: Response, body: Buffer | Readable): GatewayProxyResponse {
  return {
    statusCode: response.status,
    headers: proxyResponseHeaders(response.headers),
    body
  };
}

function proxyResponseHeaders(headers: Headers): Record<string, string> {
  const blocked = new Set(["connection", "content-encoding", "content-length", "keep-alive", "set-cookie", "transfer-encoding", "upgrade"]);
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (!blocked.has(key.toLowerCase())) result[key] = value;
  });
  return result;
}

function parseResponsePayload(body: Buffer, contentType: string | null): Record<string, unknown> | null {
  if (body.byteLength === 0) return null;
  const text = body.toString("utf8");
  const shouldParseJson = contentType?.toLowerCase().includes("json") || /^[\s]*[{[]/.test(text);
  if (shouldParseJson) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      return { data: parsed };
    } catch {
      return { raw: text };
    }
  }
  return { raw: text };
}

function parseStreamingPayload(body: Buffer): Record<string, unknown> {
  const text = body.toString("utf8");
  const records: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const candidate = line.startsWith("data:") ? line.slice("data:".length).trim() : line.trim();
    if (!candidate || candidate === "[DONE]" || (!candidate.startsWith("{") && !candidate.startsWith("["))) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) records.push(parsed as Record<string, unknown>);
    } catch {
      // Partial chunks are expected while observing a transparent stream.
    }
  }
  const last = [...records].reverse().find((record) => hasProviderError(record)) ?? records.at(-1) ?? { streamed: true };
  const usage: Record<string, unknown> = {};
  for (const record of records) {
    const directUsage = recordValue(record.usage);
    const messageUsage = recordValue(recordValue(record.message).usage);
    for (const [key, value] of Object.entries({ ...messageUsage, ...directUsage })) {
      if (typeof value === "number") usage[key] = Math.max(Number(usage[key] ?? 0), value);
    }
  }
  return Object.keys(usage).length ? { ...last, usage } : last;
}

function assetAction(endpoint: string): string | null {
  const url = new URL(endpoint, "http://gateway.local");
  const action = url.searchParams.get("Action") ?? url.searchParams.get("action");
  return action?.trim() || null;
}

function requestByteLength(request: FastifyRequest, body: Record<string, unknown>): number {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > 0) return declared;
  return Buffer.byteLength(JSON.stringify(body));
}

function truncateLogMessage(message: string): string {
  return message.length > 2000 ? `${message.slice(0, 1997)}...` : message;
}

function onceAsync(callback: () => Promise<void>): () => Promise<void> {
  let called = false;
  return async () => {
    if (called) return;
    called = true;
    await callback();
  };
}

function elapsedMs(startedAt: string | null): number {
  if (!startedAt) return 0;
  return Math.max(Date.now() - Date.parse(startedAt), 0);
}

function upstreamUnavailableError(error: unknown): PublicApiError {
  if (error instanceof PublicApiError) return error;
  const message = error instanceof Error ? error.message : "Model service request failed.";
  return Object.assign(new PublicApiError(502, "model_service_unreachable", message), { cause: error });
}

function unknownSubmissionError(task: GenerationTask): PublicApiError {
  return new PublicApiError(502, "submission_unknown", "Upstream acceptance is unknown. Do not resubmit; contact the administrator with this task ID.", { task_id: task.id, query_url: `/v1/tasks/${task.id}`, credits_reserved: true });
}

function extractResponseErrorCode(payload: Record<string, unknown>, fallback: string): string {
  return upstreamErrorCode(payload, fallback);
}

function responseFailureRecords(stage: string, response: Response, payload: Record<string, unknown> | null,
  code: string, message?: string | null): FailureRecord[] {
  return [failureRecord({ stage, payload, code, message, source: "upstream", httpStatus: response.status,
    requestId: response.headers.get("x-request-id") ?? response.headers.get("x-tt-logid") })];
}

function endpointIdentifiers(endpoint: string): Set<string> {
  const url = new URL(endpoint, "http://gateway.local");
  const values = new Set<string>();
  for (const segment of url.pathname.split("/")) {
    if (!segment) continue;
    try {
      values.add(decodeURIComponent(segment));
    } catch {
      values.add(segment);
    }
  }
  for (const value of url.searchParams.values()) values.add(value);
  return values;
}

function allowedParameterKeys(schema: Record<string, unknown>): string[] {
  if (Array.isArray(schema.allowedParams)) return schema.allowedParams.filter((item): item is string => typeof item === "string");
  if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
    return Object.keys(schema.properties as Record<string, unknown>);
  }
  return [];
}

function publicPricing(rule: unknown, billingMultiplier = 1) {
  if (!rule || typeof rule !== "object") return null;
  const pricing = rule as Record<string, unknown>;
  if (recordValue(pricing.metadata).vod) return { mode: "vod", vod: effectiveVodPrice(recordValue(pricing.metadata).vod, billingMultiplier) };
  if (pricing.pricingMode === "token" || pricing.capability === "text") {
    const table = pricing.capability === "video" ? readVideoTokenPricing(recordValue(pricing.metadata).videoTokenPricing) : null;
    const selection = recordValue(pricing.metadata).videoTokenPricingSelection;
    return {
      mode: "token",
      input_credits_per_million_tokens: multipliedPricingValue(pricing.inputCreditsPerMillionTokens, billingMultiplier),
      output_credits_per_million_tokens: multipliedPricingValue(pricing.outputCreditsPerMillionTokens, billingMultiplier),
      cached_input_credits_per_million_tokens: multipliedPricingValue(pricing.cachedInputCreditsPerMillionTokens, billingMultiplier),
      minimum_credits: multipliedPricingValue(pricing.minimumCredits, billingMultiplier),
      ...(table ? { video_token_pricing: Object.fromEntries(Object.entries(table).map(([resolution, pair]) => [resolution, {
        without_video_input: multipliedPricingValue(pair.withoutVideoInput, billingMultiplier),
        with_video_input: multipliedPricingValue(pair.withVideoInput, billingMultiplier)
      }])) } : {}),
      ...(table && selection ? { video_token_pricing_selection: {
        resolution: recordValue(selection).resolution, has_video_input: recordValue(selection).hasVideoInput
      } } : {})
    };
  }
  return {
    mode: "unit",
    billing_unit: pricing.billingUnit,
    base_credits: multipliedPricingValue(pricing.baseCredits, billingMultiplier),
    unit_credits: multipliedPricingValue(pricing.unitCredits, billingMultiplier)
  };
}

function multipliedPricingValue(value: unknown, multiplier: number): number {
  return Math.round((Number(value ?? 0) * multiplier + Number.EPSILON) * 1_000_000_000) / 1_000_000_000;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function seedanceOutputs(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const content = recordValue(payload.content);
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  return [["video", content.video_url ?? content.file_url], ["last_frame", content.last_frame_url]]
    .filter(([, url]) => typeof url === "string" && /^https?:\/\//.test(url))
    .map(([type, url]) => ({ type, url, expires_at: expiresAt, retention: "upstream_24h", download_notice: "Seedance 2.5 links may also have download-count limits." }));
}

function assertRouteParameters(adapter: ModelAdapter, body: Record<string, unknown>): void {
  const keys = allowedParameterKeys(adapter.parameterSchema);
  if (!keys.length) return;
  const ignored = new Set(["model", "metadata", "person_group_id", "settings", "extra_body"]);
  const unsupported = Object.keys(passthroughParameters(body)).filter((key) => !ignored.has(key) && !keys.includes(key));
  if (unsupported.length) throw new PublicApiError(400, "route_parameters_incompatible", `The route cannot preserve parameters: ${unsupported.join(", ")}.`);
}

function hasPrivateReferences(body: Record<string, unknown>): boolean {
  return Boolean(body.person_group_id) || (Array.isArray(body.content) && body.content.some((item) => item && typeof item === "object" && (item.person_group_id || JSON.stringify(item).includes("asset://"))));
}

function hasMediaReferences(body: Record<string, unknown>): boolean {
  return Array.isArray(body.content) && body.content.some((item) => item && typeof item === "object" && ["image_url", "video_url", "audio_url"].includes(String(item.type)));
}

function assertImageProtocolParameters(adapter: ModelAdapter, primary: ModelAdapter, body: Record<string, unknown>) {
  const native = ["ModelName", "ModelVersion", "Input", "OutputConfig", "SessionContext", "SubAppId"];
  const tencent = isTencentImageAdapter(adapter);
  if (!tencent && native.some((key) => body[key] !== undefined)) throw new PublicApiError(400, "route_parameters_incompatible", "This route cannot preserve Tencent image parameters.");
  if (tencent && !isTencentImageAdapter(primary) && Object.keys(body).some((key) => !["model", "prompt", "n", "size", "reference_images", "metadata"].includes(key))) throw new PublicApiError(400, "route_parameters_incompatible", "This route cannot preserve the image request parameters.");
}
