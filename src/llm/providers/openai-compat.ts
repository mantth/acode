import type { AgentMessage, StopReason, TokenUsage } from "../../core/types.js";
import { createLLMHttpError } from "../retry.js";
import { parseSSEStream, safeJsonParseObject } from "../sse.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent, RemoteModelInfo } from "../types.js";
import { fetchOpenAICompatModels } from "./openai-models.js";
import { partitionSystemSegments } from "./prompt-cache.js";
import { type SessionIdHeaderOptions, SessionIdHeaderResolver } from "./session-header.js";

export interface OpenAICompatProviderOptions extends SessionIdHeaderOptions {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

interface OpenAIChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | Array<Record<string, unknown>> | null;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

interface OpenAIStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
}

function convertMessagesToOpenAI(request: LLMRequest): OpenAIChatMessage[] {
  const out: OpenAIChatMessage[] = [];
  const { stableParts, dynamicReminder } = partitionSystemSegments(request);
  const stableSystemText = stableParts.length > 0 ? stableParts.join("\n\n") : undefined;
  if (stableSystemText) {
    out.push({ role: "system", content: stableSystemText });
  }

  let lastUserIdx = -1;

  for (const msg of request.messages) {
    if (msg.role === "system") {
      const text = msg.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      if (text) out.push({ role: "system", content: text });
      continue;
    }

    if (msg.role === "user") {
      const hasImages = msg.content.some((b) => b.type === "image");
      if (!hasImages) {
        const text = msg.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("\n");
        lastUserIdx = out.length;
        out.push({ role: "user", content: text });
        continue;
      }
      const parts: Array<Record<string, unknown>> = [];
      for (const b of msg.content) {
        if (b.type === "text" && b.text) {
          parts.push({ type: "text", text: b.text });
        } else if (b.type === "image") {
          parts.push({
            type: "image_url",
            image_url: { url: `data:${b.mediaType};base64,${b.data}` },
          });
        }
      }
      lastUserIdx = out.length;
      out.push({ role: "user", content: parts });
      continue;
    }

    if (msg.role === "assistant") {
      const text = msg.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
      const toolCalls = msg.content
        .filter((b) => b.type === "tool_call")
        .map((b) => ({
          id: b.id,
          type: "function" as const,
          function: {
            name: b.name,
            arguments: JSON.stringify(b.arguments),
          },
        }));

      const assistantMsg: OpenAIChatMessage = {
        role: "assistant",
        content: text || (toolCalls.length > 0 ? null : ""),
      };
      if (toolCalls.length > 0) {
        assistantMsg.tool_calls = toolCalls;
      }
      out.push(assistantMsg);
      continue;
    }

    if (msg.role === "tool") {
      const toolImages: Array<{
        toolName: string;
        mediaType: string;
        data: string;
        filename?: string;
      }> = [];
      for (const block of msg.content) {
        if (block.type === "tool_result") {
          out.push({
            role: "tool",
            tool_call_id: block.toolCallId,
            name: block.toolName,
            content: block.content,
          });
          if (block.images && block.images.length > 0) {
            for (const img of block.images) {
              toolImages.push({
                toolName: block.toolName,
                mediaType: img.mediaType,
                data: img.data,
                filename: img.filename,
              });
            }
          }
        }
      }
      if (toolImages.length > 0) {
        const first = toolImages[0];
        const parts: Array<Record<string, unknown>> = [
          {
            type: "text",
            text:
              toolImages.length === 1 && first
                ? `[Inline image returned by tool "${first.toolName}"${first.filename ? `: ${first.filename}` : ""}]`
                : `[${toolImages.length} inline images returned by preceding tool calls]`,
          },
          ...toolImages.map((img) => ({
            type: "image_url",
            image_url: { url: `data:${img.mediaType};base64,${img.data}` },
          })),
        ];
        out.push({ role: "user", content: parts });
      }
    }
  }

  // Attach dynamic per-turn segments to the latest user message instead of messages[0],
  // preserving the byte-identical prefix cache across all prior conversation turns.
  if (dynamicReminder) {
    if (lastUserIdx >= 0) {
      const target = out[lastUserIdx];
      if (target) {
        if (typeof target.content === "string") {
          target.content = target.content
            ? `${target.content}\n\n${dynamicReminder}`
            : dynamicReminder;
        } else if (Array.isArray(target.content)) {
          target.content.push({ type: "text", text: dynamicReminder });
        } else {
          target.content = dynamicReminder;
        }
      }
    } else if (out[0]?.role === "system" && typeof out[0].content === "string") {
      out[0].content = `${out[0].content}\n\n${dynamicReminder}`;
    } else {
      out.unshift({ role: "system", content: dynamicReminder });
    }
  }

  return out;
}

function mapFinishReason(reason: string | null | undefined, hasToolCalls: boolean): StopReason {
  if (reason === "tool_calls" || (hasToolCalls && reason === "stop")) return "tool_use";
  if (reason === "length") return "length";
  if (reason === "stop") return "stop";
  return hasToolCalls ? "tool_use" : "stop";
}

/**
 * OpenAI Chat Completions & universal OpenAI-compatible adapter.
 * Works with OpenAI, DeepSeek, OpenRouter, Ollama, vLLM, Qwen, Moonshot, Groq, etc.
 */
export class OpenAICompatProvider implements LLMProvider {
  readonly name: string;
  readonly protocol = "openai-compat";
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly headers: Record<string, string>;
  private readonly sessionIdHeader: SessionIdHeaderResolver;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAICompatProviderOptions = {}) {
    this.name = options.name ?? "openai-compat";
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.headers = options.headers ?? {};
    this.sessionIdHeader = new SessionIdHeaderResolver({
      sendSessionIdHeader: options.sendSessionIdHeader,
      sessionIdHeaderName: options.sessionIdHeaderName,
    });
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async *stream(request: LLMRequest): AsyncIterable<LLMStreamEvent> {
    const messages = convertMessagesToOpenAI(request);
    const body: Record<string, unknown> = {
      model: request.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };

    if (request.maxTokens !== undefined) {
      body.max_tokens = request.maxTokens;
    }

    const reasoningEffort =
      request.thinkingLevel && request.thinkingLevel !== "off" ? request.thinkingLevel : undefined;
    if (reasoningEffort) {
      body.reasoning_effort = reasoningEffort;
    }
    if (request.temperature !== undefined && !reasoningEffort) {
      body.temperature = request.temperature;
    }
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
    }

    const baseHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.headers,
    };
    if (this.apiKey) {
      baseHeaders.Authorization = `Bearer ${this.apiKey}`;
    }
    const headers = this.sessionIdHeader.apply(baseHeaders, request.sessionId);

    const endpoint = `${this.baseUrl}/chat/completions`;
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

    const toolBuffers = new Map<number, { id: string; name: string; args: string }>();
    let finishReason: string | null | undefined;
    let usage: TokenUsage | undefined;

    for await (const sse of parseSSEStream(response.body, request.signal)) {
      if (sse.data === "[DONE]") {
        break;
      }

      let chunk: OpenAIStreamChunk;
      try {
        chunk = JSON.parse(sse.data) as OpenAIStreamChunk;
      } catch {
        continue;
      }

      if (chunk.usage) {
        const inputTokens = chunk.usage.prompt_tokens ?? 0;
        const outputTokens = chunk.usage.completion_tokens ?? 0;
        usage = {
          inputTokens,
          outputTokens,
          cacheReadTokens:
            chunk.usage.prompt_tokens_details?.cached_tokens ?? chunk.usage.prompt_cache_hit_tokens,
          totalTokens: chunk.usage.total_tokens ?? inputTokens + outputTokens,
        };
        yield { type: "usage", usage };
      }

      const choice = chunk.choices?.[0];
      if (!choice) continue;

      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
      }

      const delta = choice.delta;
      if (!delta) continue;

      const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
      if (reasoningDelta) {
        yield { type: "thinking_delta", delta: reasoningDelta };
      }

      if (delta.content) {
        yield { type: "text_delta", delta: delta.content };
      }

      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const existing = toolBuffers.get(idx) ?? {
            id: tc.id ?? `call_${idx}`,
            name: "",
            args: "",
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (tc.function?.arguments) existing.args += tc.function.arguments;
          toolBuffers.set(idx, existing);

          yield {
            type: "tool_call_delta",
            index: idx,
            id: existing.id,
            name: tc.function?.name,
            argumentsDelta: tc.function?.arguments ?? "",
          };
        }
      }
    }

    if (request.signal?.aborted) {
      yield { type: "done", stopReason: "aborted", usage };
      return;
    }

    const sortedIndices = [...toolBuffers.keys()].sort((a, b) => a - b);
    for (const idx of sortedIndices) {
      const tc = toolBuffers.get(idx);
      if (!tc) continue;
      yield {
        type: "tool_call_complete",
        id: tc.id,
        name: tc.name,
        arguments: safeJsonParseObject(tc.args),
      };
    }

    yield {
      type: "done",
      stopReason: mapFinishReason(finishReason, sortedIndices.length > 0),
      usage,
    };
  }

  async listModels(signal?: AbortSignal): Promise<RemoteModelInfo[]> {
    return await fetchOpenAICompatModels({
      providerName: this.name,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      headers: this.sessionIdHeader.apply(this.headers),
      fetchImpl: this.fetchImpl,
      signal,
    });
  }
}

export function formatMessagesForDebug(messages: AgentMessage[]): string {
  return `${messages.length} messages`;
}
