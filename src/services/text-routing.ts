import type { ModelAdapter, Provider } from "../domain/types.js";
import { modelProtocolForAdapter } from "./token-model-access.js";

export interface ModelRoute {
  adapter: ModelAdapter;
  provider: Provider;
}

export function textProtocolForEndpoint(endpoint: string): string | null {
  const path = endpoint.split("?")[0].replace(/\/$/, "");
  if (path.endsWith("/messages")) return "anthropic-messages";
  if (path.endsWith("/responses")) return "openai-responses";
  if (path.endsWith("/chat/completions")) return "openai-chat-compatible";
  return null;
}

export function routesForTextEndpoint(routes: ModelRoute[], endpoint?: string): ModelRoute[] {
  const protocol = endpoint ? textProtocolForEndpoint(endpoint) : null;
  // A single existing channel continues to support custom passthrough paths.
  if (!protocol) return routes;
  return routes.filter(({ adapter }) => {
    const strategy = String(adapter.requestMapping.strategy ?? "");
    return !["openai-chat-compatible", "openai-responses", "anthropic-messages"].includes(strategy)
      || modelProtocolForAdapter(adapter) === protocol;
  });
}

export function retryableTextStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}
