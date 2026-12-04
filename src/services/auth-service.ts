import type { FastifyRequest } from "fastify";
import { PublicApiError } from "../domain/errors.js";
import { hashToken } from "../lib/crypto.js";
import { ipAllowed } from "../lib/ip.js";
import type { AuthContext, Capability } from "../domain/types.js";
import type { DatabaseStore } from "../repositories/database-store.js";
import type { RedisService } from "../redis/redis-service.js";
import type { RateLimitService } from "./rate-limit-service.js";
import { routesForTextEndpoint, type ModelRoute } from "./text-routing.js";
import { tokenAllowsModel } from "./token-model-access.js";
import { isSupportedModelAdapter } from "./token-model-access.js";

export class AuthService {
  constructor(
    private readonly store: DatabaseStore,
    private readonly rateLimit: RateLimitService,
    private readonly pepper: string,
    private readonly redis: RedisService | null = null
  ) {}

  async verifyRequestToken(request: FastifyRequest): Promise<AuthContext> {
    const rawToken = extractApiToken(request);
    const token = await this.store.findTokenByHash(hashToken(rawToken, this.pepper));
    if (!token) throw new PublicApiError(401, "invalid_api_token", "API token is invalid.");
    if (token.status !== "active") throw new PublicApiError(401, "token_inactive", "API token is not active.");
    if (token.expiresAt && Date.parse(token.expiresAt) <= Date.now()) {
      throw new PublicApiError(401, "token_expired", "API token has expired.");
    }
    const account = await this.store.getAccount(token.accountId);
    if (!account || account.status !== "active") throw new PublicApiError(403, "account_inactive", "Account is not active.");
    const sourceIp = request.ip;
    if (!ipAllowed(sourceIp, token.ipAllowlist)) throw new PublicApiError(403, "ip_denied", "Source IP is not allowed.");
    return { account, token, sourceIp };
  }

  async authenticate(request: FastifyRequest, requiredScope: string): Promise<AuthContext> {
    const context = await this.verifyRequestToken(request);
    const { token } = context;
    if (!token.scopes.includes(requiredScope)) throw new PublicApiError(403, "scope_denied", "API token scope does not allow this endpoint.");

    await this.rateLimit.checkRpm(token.id, token.rateLimit.rpm);
    if (await this.shouldTouchToken(token.id)) await this.store.touchToken(token.id);
    return context;
  }

  async authorizeModel(context: AuthContext, modelKey: string, capability: Capability, endpoint?: string) {
    const model = await this.store.getModel(modelKey);
    if (!model || !model.enabled) throw new PublicApiError(404, "model_not_found", "Requested model is not available.");
    if (model.capability !== capability) throw new PublicApiError(400, "capability_mismatch", "Model capability does not match endpoint.");
    if (!tokenAllowsModel(context.token, modelKey)) throw new PublicApiError(403, "model_denied", "API token is not allowed to use this model.");
    if (!context.token.allowedCapabilities.includes(capability)) throw new PublicApiError(403, "capability_denied", "API token is not allowed to use this capability.");
    const adapters = await this.store.modelAdaptersForModel(model.id);
    const candidates: ModelRoute[] = [];
    for (const adapter of adapters) {
      if (!adapter.enabled || adapter.capability !== capability || !isSupportedModelAdapter(adapter)) continue;
      const provider = await this.store.getProvider(adapter.providerId);
      if (provider && provider.status !== "disabled") candidates.push({ adapter, provider });
    }
    let routes = capability === "text" ? routesForTextEndpoint(candidates, endpoint) : candidates;
    if (!routes.length) throw new PublicApiError(503, "model_service_unavailable", "No available channel supports this model and request protocol.");
    routes.sort((a, b) => (a.adapter.priority ?? 100) - (b.adapter.priority ?? 100)
      || a.adapter.createdAt.localeCompare(b.adapter.createdAt) || a.adapter.id.localeCompare(b.adapter.id));
    return { model, ...routes[0], routes };
  }

  private async shouldTouchToken(tokenId: string): Promise<boolean> {
    if (!this.redis) return true;
    try {
      return await this.redis.shouldTouchToken(tokenId);
    } catch {
      return true;
    }
  }
}

export function extractApiToken(request: FastifyRequest): string {
  const auth = request.headers.authorization;
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice("bearer ".length).trim();
  const header = request.headers["x-api-key"];
  const key = Array.isArray(header) ? header[0] : header;
  if (key) return key;
  throw new PublicApiError(401, "missing_api_token", "API token is required.");
}
