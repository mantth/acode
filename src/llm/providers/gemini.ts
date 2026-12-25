import { randomUUID } from "node:crypto";
import { type StopReason, type TokenUsage, thinkingLevelToBudgetTokens } from "../../core/types.js";
import { createLLMHttpError } from "../retry.js";
import { parseSSEStream } from "../sse.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../types.js";
import { partitionSystemSegments } from "./prompt-cache.js";
import { type SessionIdHeaderOptions, SessionIdHeaderResolver } from "./session-header.js";

export interface GeminiProviderOptions extends SessionIdHeaderOptions {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiStreamChunk {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
    totalTokenCount?: number;
  };
}

function convertMessagesToGemini(
  request: LLMRequest,
  dynamicReminder: string | null,
): { contents: GeminiContent[]; fallbackSystemReminder: string | null } {
  const contents: GeminiContent[] = [];
  let lastUserIdx = -1;

  for (const msg of request.messages) {
    if (msg.role === "system") continue;

    if (msg.role === "user") {
      const parts: GeminiPart[] = [];
      for (const b of msg.content) {
        if (b.type === "text" && b.text) {
          parts.push({ text: b.text });
        } else if (b.type === "image") {
          parts.push({ inlineData: { mimeType: b.mediaType, data: b.data } });
        }
      }
      if (parts.length > 0) {
        lastUserIdx = contents.length;
        contents.push({ role: "user", parts });
      }
      continue;
    }

    if (msg.role === "assistant") {
      const parts: GeminiPart[] = [];
      for (const b of msg.content) {
        if (b.type === "text" && b.text) {
          parts.push({ text: b.text });
        } else if (b.type === "tool_call") {
          parts.push({
            functionCall: {
              name: b.name,
              args: b.arguments,
            },
          });
        }
      }
      if (parts.length > 0) contents.push({ role: "model", parts });
      continue;
    }

    if (msg.role === "tool") {
      const toolResultBlocks = msg.content.filter((b) => b.type === "tool_result");
      const parts: GeminiPart[] = toolResultBlocks.map((b) => ({
        functionResponse: {
          name: b.toolName,
          response: {
            output: b.content,
            isError: Boolean(b.isError),
          },
        },
      }));
      for (const b of toolResultBlocks) {
        if (!b.images || b.images.length === 0) continue;
        for (const img of b.images) {
          parts.push({ inlineData: { mimeType: img.mediaType, data: img.data } });
        }
      }
      if (parts.length > 0) contents.push({ role: "user", parts });
    }
  }

  let fallbackSystemReminder: string | null = null;
  if (dynamicReminder) {
    const lastUser = lastUserIdx >= 0 ? contents[lastUserIdx] : undefined;
    if (lastUser) {
      lastUser.parts.push({ text: dynamicReminder });
    } else {
      fallbackSystemReminder = dynamicReminder;
    }
  }

  return { contents, fallbackSystemReminder };
}

/**
 * Strips fields not accepted by Gemini Schema objects (e.g. $schema, additionalProperties).
 */
function sanitizeGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "$schema" || key === "additionalProperties") continue;
    if (key === "properties" && typeof value === "object" && value !== null) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(value as Record<string, unknown>)) {
        props[pk] =
          typeof pv === "object" && pv !== null && !Array.isArray(pv)
            ? sanitizeGeminiSchema(pv as Record<string, unknown>)
            : pv;
      }
      out.properties = props;
    } else if (
      key === "items" &&
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value)
    ) {
      out.items = sanitizeGeminiSchema(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function mapFinishReason(reason: string | undefined, hasToolCalls: boolean): StopReason {
  if (hasToolCalls) return "tool_use";
  if (reason === "MAX_TOKENS") return "length";
  return "stop";
}

/**
 * Native Google Gemini streaming adapter using streamGenerateContent?alt=sse.
 */
export class GeminiProvider implements LLMProvider {
  readonly name: string;
  readonly protocol = "gemini";
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly headers: Record<string, string>;
  private readonly sessionIdHeader: SessionIdHeaderResolver;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GeminiProviderOptions = {}) {
    this.name = options.name ?? "gemini";
    this.baseUrl = (options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(
      /\/+$/,
      "",
    );
    this.apiKey = options.apiKey;
    this.headers = options.headers ?? {};
    this.sessionIdHeader = new SessionIdHeaderResolver({
      sendSessionIdHeader: options.sendSessionIdHeader,
      sessionIdHeaderName: options.sessionIdHeaderName,
    });
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async *stream(request: LLMRequest): AsyncIterable<LLMStreamEvent> {
    const { stableParts, dynamicReminder } = partitionSystemSegments(request);
    const { contents, fallbackSystemReminder } = convertMessagesToGemini(request, dynamicReminder);
    const body: Record<string, unknown> = {
      contents,
    };

    const sysParts = fallbackSystemReminder
      ? [...stableParts, fallbackSystemReminder]
      : stableParts;
    if (sysParts.length > 0) {
      body.systemInstruction = { parts: sysParts.map((text) => ({ text })) };
    }

    const thinkingBudget =
      request.thinkingLevel === "off"
        ? undefined
        : (request.thinkingBudgetTokens ??
          (request.thinkingLevel ? thinkingLevelToBudgetTokens(request.thinkingLevel) : undefined));

    const generationConfig: Record<string, unknown> = {};
    if (request.maxTokens !== undefined) generationConfig.maxOutputTokens = request.maxTokens;
    if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
    if (thinkingBudget !== undefined) {
      generationConfig.thinkingConfig = {
        thinkingBudget,
        includeThoughts: true,
      };
    }
    if (Object.keys(generationConfig).length > 0) {
      body.generationConfig = generationConfig;
    }

    if (request.tools && request.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: sanitizeGeminiSchema(tool.parameters),
          })),
        },
      ];
    }

    const baseHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.headers,
    };
    if (this.apiKey) {
      baseHeaders["x-goog-api-key"] = this.apiKey;
    }
    const headers = this.sessionIdHeader.apply(baseHeaders, request.sessionId);

    const endpoint = `${this.baseUrl}/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`;
    const response = await this.fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: request.signal,
    });

    if (!response.ok) {
      throw await createLLMHttpError(this.name, response);
    }

    if (!response.body) {
      throw new Error(`[${this.name}] Response body is empty`);
    }

    let hasToolCalls = false;
    let finishReason: string | undefined;
    let usage: TokenUsage | undefined;

    for await (const sse of parseSSEStream(response.body, request.signal)) {
      let chunk: GeminiStreamChunk;
      try {
        chunk = JSON.parse(sse.data) as GeminiStreamChunk;
      } catch {
        continue;
      }

      if (chunk.usageMetadata) {
        const inputTokens = chunk.usageMetadata.promptTokenCount ?? 0;
        const outputTokens = chunk.usageMetadata.candidatesTokenCount ?? 0;
        usage = {
          inputTokens,
          outputTokens,
          cacheReadTokens: chunk.usageMetadata.cachedContentTokenCount,
          totalTokens: chunk.usageMetadata.totalTokenCount ?? inputTokens + outputTokens,
        };
        yield { type: "usage", usage };
      }

      const candidate = chunk.candidates?.[0];
      if (!candidate) continue;
      if (candidate.finishReason) {
        finishReason = candidate.finishReason;
      }

      const parts = candidate.content?.parts ?? [];
      for (const part of parts) {
        if (part.thought && part.text) {
          yield { type: "thinking_delta", delta: part.text };
        } else if (part.text) {
          yield { type: "text_delta", delta: part.text };
        } else if (part.functionCall) {
          hasToolCalls = true;
          const id = `gemini_call_${randomUUID().slice(0, 8)}`;
          yield {
            type: "tool_call_complete",
            id,
            name: part.functionCall.name,
            arguments: part.functionCall.args ?? {},
          };
        }
      }
    }

    if (request.signal?.aborted) {
      yield { type: "done", stopReason: "aborted", usage };
      return;
    }

    yield {
      type: "done",
      stopReason: mapFinishReason(finishReason, hasToolCalls),
      usage,
    };
  }

  async listModels(
    signal?: AbortSignal,
  ): Promise<
    Array<{ id: string; label?: string; contextWindow?: number; maxOutputTokens?: number }>
  > {
    const baseHeaders: Record<string, string> = { ...this.headers };
    if (this.apiKey) {
      baseHeaders["x-goog-api-key"] = this.apiKey;
    }
    const headers = this.sessionIdHeader.apply(baseHeaders);
    const response = await this.fetchImpl(`${this.baseUrl}/models`, {
      method: "GET",
      headers,
      signal,
    });
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `[${this.name}] GET /models failed (${response.status}): ${errorText.slice(0, 300)}`,
      );
    }
    const json = (await response.json()) as {
      models?: Array<{
        name?: string;
        displayName?: string;
        inputTokenLimit?: number;
        outputTokenLimit?: number;
      }>;
    };
    return (json.models ?? [])
      .filter(
        (
          m,
        ): m is {
          name: string;
          displayName?: string;
          inputTokenLimit?: number;
          outputTokenLimit?: number;
        } => typeof m.name === "string" && m.name.length > 0,
      )
      .map((m) => ({
        id: m.name.replace(/^models\//, ""),
        ...(m.displayName ? { label: m.displayName } : {}),
        ...(m.inputTokenLimit ? { contextWindow: m.inputTokenLimit } : {}),
        ...(m.outputTokenLimit ? { maxOutputTokens: m.outputTokenLimit } : {}),
      }));
  }
}
