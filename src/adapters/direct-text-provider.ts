import { hasUpstreamError, rememberUpstreamResponse, upstreamErrorCode, upstreamErrorMessage } from "../lib/failure-record.js";
import { id, unixNow } from "../lib/ids.js";
import type { ModelAdapter, Provider } from "../domain/types.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: unknown;
}

export interface TextUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  source: "provider" | "estimated";
}

interface TextResult {
  text: string;
  usage?: TextUsage;
}

export class DirectTextProviderAdapter {
  async raw(provider: Provider, adapter: ModelAdapter, payload: Record<string, unknown> = {}) {
    if (isEchoProvider(provider)) return echoOpenAiResponse(adapter, payload);
    return callRawTextProvider(provider, adapter, payload);
  }

  async openAiResponse(provider: Provider, adapter: ModelAdapter, options: Record<string, unknown> = {}) {
    if (isEchoProvider(provider)) return echoOpenAiResponse(adapter, options);
    return callOpenAiResponsesRaw(provider, adapter, options);
  }

  async chatCompletion(provider: Provider, adapter: ModelAdapter, messages: ChatMessage[], options: Record<string, unknown> = {}) {
    if (isEchoProvider(provider)) return echoOpenAiCompletion(adapter, messages);
    const result = await this.generateText(provider, adapter, messages, options);
    return openAiCompletion(adapter.adapterKey, messages, result.text, result.usage);
  }

  async chatStreamChunks(provider: Provider, adapter: ModelAdapter, messages: ChatMessage[], options: Record<string, unknown> = {}) {
    if (isEchoProvider(provider)) return echoOpenAiStream(adapter, messages);
    const result = await this.generateText(provider, adapter, messages, options);
    return wordsToOpenAiChunks(adapter.adapterKey, result.text);
  }

  async anthropicMessage(provider: Provider, adapter: ModelAdapter, messages: ChatMessage[], options: Record<string, unknown> = {}) {
    if (isEchoProvider(provider)) return echoAnthropicMessage(adapter, messages);
    const result = await this.generateText(provider, adapter, messages, options);
    return anthropicMessage(adapter.adapterKey, messages, result.text, result.usage);
  }

  async anthropicEvents(provider: Provider, adapter: ModelAdapter, messages: ChatMessage[], options: Record<string, unknown> = {}) {
    if (isEchoProvider(provider)) return echoAnthropicEvents(adapter, messages);
    const result = await this.generateText(provider, adapter, messages, options);
    return wordsToAnthropicEvents(adapter.adapterKey, messages, result.text);
  }

  private async generateText(provider: Provider, adapter: ModelAdapter, messages: ChatMessage[], options: Record<string, unknown>) {
    const strategy = String(adapter.requestMapping.strategy ?? provider.slug).toLowerCase();
    if (strategy.includes("anthropic") || provider.slug.includes("claude")) {
      return callAnthropicMessages(provider, adapter, messages, options);
    }
    if (strategy.includes("chat-compatible") || strategy.includes("chat.completions")) {
      return callOpenAiChatCompletions(provider, adapter, messages, options);
    }
    return callOpenAiResponses(provider, adapter, messages, options);
  }
}

async function callRawTextProvider(provider: Provider, adapter: ModelAdapter, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const apiKey = resolveSecret(provider.secretRef);
  const strategy = String(adapter.requestMapping.strategy ?? provider.slug).toLowerCase();
  const isAnthropic = strategy.includes("anthropic") || provider.slug.includes("claude");
  const response = await fetch(joinUrl(provider.baseUrl || (isAnthropic ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1"), adapter.endpoint || "/responses"), {
    method: adapter.method || "POST",
    headers: isAnthropic
      ? {
          "x-api-key": apiKey,
          "anthropic-version": String(provider.commonHeaders["anthropic-version"] ?? "2023-06-01"),
          "content-type": "application/json",
          ...withoutAnthropicVersion(provider.commonHeaders)
        }
      : {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          ...provider.commonHeaders
        },
    body: JSON.stringify(payload)
  });
  const parsedPayload = await parseTextProviderResponse(response);
  if (!response.ok || hasUpstreamError(parsedPayload)) throw providerError(response, parsedPayload, isAnthropic ? "anthropic_raw_direct_error" : "openai_raw_direct_error");
  return { ...parsedPayload, usage_source: parsedPayload.usage ? "provider" : "estimated" };
}

async function callOpenAiResponsesRaw(provider: Provider, adapter: ModelAdapter, options: Record<string, unknown>): Promise<Record<string, unknown>> {
  const apiKey = resolveSecret(provider.secretRef);
  const response = await fetch(joinUrl(provider.baseUrl || "https://api.openai.com/v1", adapter.endpoint || "/responses"), {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      ...provider.commonHeaders
    },
    body: JSON.stringify({
      ...safeObject(options),
      model: adapter.modelKey
    })
  });
  const payload = await parseTextProviderResponse(response);
  if (!response.ok || hasUpstreamError(payload)) throw providerError(response, payload, "openai_responses_direct_error");
  return { ...payload, usage_source: payload.usage ? "provider" : "estimated" };
}

async function parseTextProviderResponse(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    const payload: unknown = JSON.parse(text);
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : { data: payload };
  } catch {
    return { raw: text };
  }
}

async function callOpenAiResponses(provider: Provider, adapter: ModelAdapter, messages: ChatMessage[], options: Record<string, unknown>): Promise<TextResult> {
  const apiKey = resolveSecret(provider.secretRef);
  const response = await fetch(joinUrl(provider.baseUrl || "https://api.openai.com/v1", adapter.endpoint || "/responses"), {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      ...provider.commonHeaders
    },
    body: JSON.stringify({
      model: adapter.modelKey,
      input: messages.map((message) => ({
        role: message.role,
        content: contentToText(message.content)
      })),
      temperature: typeof options.temperature === "number" ? options.temperature : undefined,
      max_output_tokens: typeof options.max_tokens === "number" ? options.max_tokens : undefined,
      ...safeObject(options.settings),
      ...safeObject(options.extra_body)
    })
  });
  const payload = await parseTextProviderResponse(response);
  if (!response.ok || hasUpstreamError(payload)) throw providerError(response, payload, "openai_direct_error");
  return { text: extractOpenAiText(payload), usage: extractOpenAiUsage(payload) };
}

async function callOpenAiChatCompletions(provider: Provider, adapter: ModelAdapter, messages: ChatMessage[], options: Record<string, unknown>): Promise<TextResult> {
  const apiKey = resolveSecret(provider.secretRef);
  const response = await fetch(joinUrl(provider.baseUrl || "https://api.openai.com/v1", adapter.endpoint || "/chat/completions"), {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      ...provider.commonHeaders
    },
    body: JSON.stringify({
      model: adapter.modelKey,
      messages: messages.map((message) => ({
        role: message.role,
        content: contentToText(message.content)
      })),
      temperature: typeof options.temperature === "number" ? options.temperature : undefined,
      top_p: typeof options.top_p === "number" ? options.top_p : undefined,
      max_tokens: typeof options.max_tokens === "number" ? options.max_tokens : undefined,
      response_format: options.response_format && typeof options.response_format === "object" && !Array.isArray(options.response_format) ? options.response_format : undefined,
      ...safeObject(options.settings),
      ...safeObject(options.extra_body)
    })
  });
  const payload = await parseTextProviderResponse(response);
  if (!response.ok || hasUpstreamError(payload)) throw providerError(response, payload, "openai_chat_direct_error");
  return { text: extractOpenAiText(payload), usage: extractOpenAiUsage(payload) };
}

async function callAnthropicMessages(provider: Provider, adapter: ModelAdapter, messages: ChatMessage[], options: Record<string, unknown>): Promise<TextResult> {
  const apiKey = resolveSecret(provider.secretRef);
  const system = messages.find((message) => message.role === "system");
  const response = await fetch(joinUrl(provider.baseUrl || "https://api.anthropic.com/v1", adapter.endpoint || "/messages"), {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": String(provider.commonHeaders["anthropic-version"] ?? "2023-06-01"),
      "content-type": "application/json",
      ...withoutAnthropicVersion(provider.commonHeaders)
    },
    body: JSON.stringify({
      model: adapter.modelKey,
      system: system ? contentToText(system.content) : undefined,
      messages: messages
        .filter((message) => message.role !== "system")
        .map((message) => ({ role: message.role, content: contentToText(message.content) })),
      max_tokens: typeof options.max_tokens === "number" ? options.max_tokens : 1024,
      temperature: typeof options.temperature === "number" ? options.temperature : undefined,
      top_p: typeof options.top_p === "number" ? options.top_p : undefined,
      ...safeObject(options.settings),
      ...safeObject(options.extra_body)
    })
  });
  const payload = await parseTextProviderResponse(response);
  if (!response.ok || hasUpstreamError(payload)) throw providerError(response, payload, "anthropic_direct_error");
  return { text: extractAnthropicText(payload), usage: extractAnthropicUsage(payload) };
}

function resolveSecret(secretRef: string): string {
  if (secretRef.startsWith("env:")) {
    const key = secretRef.slice("env:".length);
    const value = process.env[key];
    if (!value) throw new Error(`Provider secret env var is missing: ${key}`);
    return value;
  }
  if (secretRef.startsWith("plain:")) return secretRef.slice("plain:".length);
  throw new Error("Provider API key is missing or uses an unsupported secret format.");
}

function providerError(response: Response, payload: Record<string, unknown>, fallbackCode: string) {
  rememberUpstreamResponse(payload, response);
  return Object.assign(new Error(upstreamErrorMessage(payload, `Provider request failed with status ${response.status}.`)), {
    statusCode: response.status >= 400 ? response.status : 502,
    code: upstreamErrorCode(payload, fallbackCode), payload
  });
}

function extractOpenAiText(payload: Record<string, unknown>): string {
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const firstChoice = choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : null;
  const message = firstChoice?.message && typeof firstChoice.message === "object" ? (firstChoice.message as Record<string, unknown>) : null;
  if (typeof message?.content === "string") return message.content;
  if (typeof payload.output_text === "string") return payload.output_text;
  const output = Array.isArray(payload.output) ? payload.output : [];
  const parts: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const content = Array.isArray((item as Record<string, unknown>).content) ? ((item as Record<string, unknown>).content as unknown[]) : [];
    for (const block of content) {
      if (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string") {
        parts.push(String((block as Record<string, unknown>).text));
      }
    }
  }
  return parts.join("").trim() || JSON.stringify(payload);
}

function extractAnthropicText(payload: Record<string, unknown>): string {
  const content = Array.isArray(payload.content) ? payload.content : [];
  return content
    .map((block) => (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string" ? String((block as Record<string, unknown>).text) : ""))
    .join("")
    .trim();
}

function extractOpenAiUsage(payload: Record<string, unknown>): TextUsage | undefined {
  const usagePayload = payload.usage && typeof payload.usage === "object" ? (payload.usage as Record<string, unknown>) : null;
  if (!usagePayload) return undefined;
  return {
    inputTokens: Number(usagePayload.input_tokens ?? usagePayload.prompt_tokens ?? 0),
    outputTokens: Number(usagePayload.output_tokens ?? usagePayload.completion_tokens ?? 0),
    cachedInputTokens: Number((usagePayload.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens ?? 0),
    source: "provider"
  };
}

function extractAnthropicUsage(payload: Record<string, unknown>): TextUsage | undefined {
  const usagePayload = payload.usage && typeof payload.usage === "object" ? (payload.usage as Record<string, unknown>) : null;
  if (!usagePayload) return undefined;
  return {
    inputTokens: Number(usagePayload.input_tokens ?? 0),
    outputTokens: Number(usagePayload.output_tokens ?? 0),
    cachedInputTokens: Number(usagePayload.cache_read_input_tokens ?? 0),
    source: "provider"
  };
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && "text" in item && typeof item.text === "string") return item.text;
        return "";
      })
      .join(" ")
      .trim();
  }
  return content == null ? "" : JSON.stringify(content);
}

function openAiCompletion(model: string, messages: ChatMessage[], text: string, providedUsage?: TextUsage) {
  const normalizedUsage = providedUsage ?? estimatedUsage(messages, text);
  return {
    id: id("chatcmpl"),
    object: "chat.completion",
    created: unixNow(),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: normalizedUsage.inputTokens,
      completion_tokens: normalizedUsage.outputTokens,
      total_tokens: normalizedUsage.inputTokens + normalizedUsage.outputTokens,
      cached_input_tokens: normalizedUsage.cachedInputTokens
    },
    usage_source: normalizedUsage.source
  };
}

function echoOpenAiResponse(adapter: ModelAdapter, options: Record<string, unknown>) {
  const input = options.input ?? "";
  const text = `Fake ${adapter.displayName} response: ${typeof input === "string" ? input.slice(0, 160) : JSON.stringify(input).slice(0, 160)}`;
  return {
    id: id("resp"),
    object: "response",
    created_at: unixNow(),
    model: adapter.adapterKey,
    output_text: text,
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    usage: {
      input_tokens: estimateTokens(JSON.stringify(input)),
      output_tokens: estimateTokens(text),
      total_tokens: estimateTokens(JSON.stringify(input)) + estimateTokens(text)
    },
    usage_source: "estimated"
  };
}

function anthropicMessage(model: string, messages: ChatMessage[], text: string, providedUsage?: TextUsage) {
  const normalizedUsage = providedUsage ?? estimatedUsage(messages, text);
  return {
    id: id("msg"),
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: normalizedUsage.inputTokens,
      output_tokens: normalizedUsage.outputTokens,
      cache_read_input_tokens: normalizedUsage.cachedInputTokens
    },
    usage_source: normalizedUsage.source
  };
}

function wordsToOpenAiChunks(model: string, text: string) {
  return text.split(" ").map((word, index, words) => ({
    id: id("chatcmpl"),
    object: "chat.completion.chunk",
    created: unixNow(),
    model,
    choices: [{ index: 0, delta: { content: `${word}${index === words.length - 1 ? "" : " "}` }, finish_reason: index === words.length - 1 ? "stop" : null }]
  }));
}

function wordsToAnthropicEvents(model: string, messages: ChatMessage[], text: string) {
  const words = text.split(" ");
  const messageId = id("msg");
  return [
    { event: "message_start", data: { type: "message_start", message: { id: messageId, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: usage(messages, text).prompt_tokens, output_tokens: 0 } } } },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    ...words.map((word, index) => ({ event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `${word}${index === words.length - 1 ? "" : " "}` } } })),
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: words.length } } },
    { event: "message_stop", data: { type: "message_stop" } }
  ];
}

function echoOpenAiCompletion(adapter: ModelAdapter, messages: ChatMessage[]) {
  return openAiCompletion(adapter.adapterKey, messages, `Echo ${adapter.displayName}: ${lastText(messages).slice(0, 160)}`);
}

function echoOpenAiStream(adapter: ModelAdapter, messages: ChatMessage[]) {
  return wordsToOpenAiChunks(adapter.adapterKey, `Echo ${adapter.displayName}: ${lastText(messages).slice(0, 160)}`);
}

function echoAnthropicMessage(adapter: ModelAdapter, messages: ChatMessage[]) {
  return anthropicMessage(adapter.adapterKey, messages, `Echo ${adapter.displayName}: ${lastText(messages).slice(0, 160)}`);
}

function echoAnthropicEvents(adapter: ModelAdapter, messages: ChatMessage[]) {
  return wordsToAnthropicEvents(adapter.adapterKey, messages, `Echo ${adapter.displayName}: ${lastText(messages).slice(0, 160)}`);
}

function usage(messages: ChatMessage[], text: string) {
  const promptTokens = estimateTokens(JSON.stringify(messages));
  const completionTokens = estimateTokens(text);
  return { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
}

function estimatedUsage(messages: ChatMessage[], text: string): TextUsage {
  return {
    inputTokens: estimateTokens(JSON.stringify(messages)),
    outputTokens: estimateTokens(text),
    cachedInputTokens: 0,
    source: "estimated"
  };
}

function safeObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function lastText(messages: ChatMessage[]): string {
  const last = [...messages].reverse().find((message) => message.role === "user") ?? messages[messages.length - 1];
  return last ? contentToText(last.content) : "";
}

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, "")}/${path.replace(/^\//, "")}`;
}

function isEchoProvider(provider: Provider) {
  return process.env.NODE_ENV === "test" && (provider.authMode === "none" || provider.baseUrl.includes("fake-provider.local"));
}

function withoutAnthropicVersion(headers: Record<string, string>) {
  const next = { ...headers };
  delete next["anthropic-version"];
  return next;
}
