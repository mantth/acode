import { type StopReason, type TokenUsage, thinkingLevelToBudgetTokens } from "../../core/types.js";
import { createLLMHttpError } from "../retry.js";
import { parseSSEStream, safeJsonParseObject } from "../sse.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../types.js";
import { partitionSystemSegments } from "./prompt-cache.js";
import { type SessionIdHeaderOptions, SessionIdHeaderResolver } from "./session-header.js";

export interface AnthropicProviderOptions extends SessionIdHeaderOptions {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

interface AnthropicSystemBlock {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral" };
}

interface AnthropicMessage {
  role: "user" | "assistant";
  content: Array<Record<string, unknown>>;
}

function buildSystemBlocks(stableParts: string[]): AnthropicSystemBlock[] {
  return stableParts.map((text, idx) => ({
    type: "text",
    text,
    ...(idx === stableParts.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}),
  }));
}

function attachCacheControlToLastEligibleBlock(msg: AnthropicMessage | undefined): boolean {
  if (!msg) return false;
  for (let i = msg.content.length - 1; i >= 0; i--) {
    const block = msg.content[i];
    if (!block) continue;
    if (block.type === "thinking") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.length === 0) {
      continue;
    }
    block.cache_control = { type: "ephemeral" };
    return true;
  }
  return false;
}

function convertMessagesToAnthropic(
  request: LLMRequest,
  dynamicReminder: string | null,
): { messages: AnthropicMessage[]; fallbackSystemReminder: string | null } {
  const out: AnthropicMessage[] = [];
  let lastUserMsgIdx = -1;

  for (const msg of request.messages) {
    if (msg.role === "system") continue;

    if (msg.role === "user") {
      const blocks: Array<Record<string, unknown>> = [];
      for (const b of msg.content) {
        if (b.type === "text" && b.text) {
          blocks.push({ type: "text", text: b.text });
        } else if (b.type === "image") {
          blocks.push({
            type: "image",
            source: {
              type: "base64",
              media_type: b.mediaType,
              data: b.data,
            },
          });
        }
      }
      if (blocks.length > 0) {
        lastUserMsgIdx = out.length;
        out.push({ role: "user", content: blocks });
      }
      continue;
    }

    if (msg.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      for (const b of msg.content) {
        if (b.type === "thinking") {
          blocks.push({
            type: "thinking",
            thinking: b.thinking,
            ...(b.signature ? { signature: b.signature } : {}),
          });
        } else if (b.type === "text" && b.text.length > 0) {
          blocks.push({ type: "text", text: b.text });
        } else if (b.type === "tool_call") {
          blocks.push({
            type: "tool_use",
            id: b.id,
            name: b.name,
            input: b.arguments,
          });
        }
      }
      if (blocks.length > 0) {
        out.push({ role: "assistant", content: blocks });
      }
      continue;
    }

    if (msg.role === "tool") {
      const toolResultBlocks = msg.content
        .filter((b) => b.type === "tool_result")
        .map((b) => {
          const content: string | Array<Record<string, unknown>> =
            b.images && b.images.length > 0
              ? [
                  ...(b.content ? [{ type: "text", text: b.content }] : []),
                  ...b.images.map((img) => ({
                    type: "image",
                    source: {
                      type: "base64",
                      media_type: img.mediaType,
                      data: img.data,
                    },
                  })),
                ]
              : b.content;
          return {
            type: "tool_result",
            tool_use_id: b.toolCallId,
            content,
            ...(b.isError ? { is_error: true } : {}),
          };
        });
      if (toolResultBlocks.length > 0) {
        // Merge consecutive user/tool_result turns as required by Anthropic API
        const prev = out[out.length - 1];
        if (prev && prev.role === "user") {
          prev.content.push(...toolResultBlocks);
        } else {
          out.push({ role: "user", content: toolResultBlocks });
        }
      }
    }
  }

  // Place cache breakpoints on conversation history before appending dynamic tail reminders
  // (system + tools use at most 2 breakpoints, leaving 2 for history within Anthropic's 4-breakpoint cap).
  if (out.length >= 2) {
    attachCacheControlToLastEligibleBlock(out[out.length - 2]);
  }
  const hasTrailingToolResult =
    out.length >= 1 &&
    out[out.length - 1]?.role === "user" &&
    out[out.length - 1]?.content.some((b) => b.type === "tool_result");
  if (hasTrailingToolResult) {
    attachCacheControlToLastEligibleBlock(out[out.length - 1]);
  }

  let fallbackSystemReminder: string | null = null;
  if (dynamicReminder) {
    const lastUser = lastUserMsgIdx >= 0 ? out[lastUserMsgIdx] : undefined;
    if (lastUser) {
      lastUser.content.push({ type: "text", text: dynamicReminder });
    } else {
      fallbackSystemReminder = dynamicReminder;
    }
  }

  return { messages: out, fallbackSystemReminder };
}

function mapStopReason(reason: string | undefined, hasToolCalls: boolean): StopReason {
  if (reason === "tool_use") return "tool_use";
  if (reason === "max_tokens") return "length";
  if (reason === "end_turn" || reason === "stop_sequence") {
    return hasToolCalls ? "tool_use" : "stop";
  }
  return hasToolCalls ? "tool_use" : "stop";
}

/**
 * Native Anthropic Messages API adapter with prompt caching hints and thinking block streaming.
 */
export class AnthropicProvider implements LLMProvider {
  readonly name: string;
  readonly protocol = "anthropic";
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly headers: Record<string, string>;
  private readonly sessionIdHeader: SessionIdHeaderResolver;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AnthropicProviderOptions = {}) {
    this.name = options.name ?? "anthropic";
    this.baseUrl = (options.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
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
    const systemBlocks = buildSystemBlocks(stableParts);
    const { messages, fallbackSystemReminder } = convertMessagesToAnthropic(
      request,
      dynamicReminder,
    );
    if (fallbackSystemReminder) {
      systemBlocks.push({ type: "text", text: fallbackSystemReminder });
    }

    const thinkingBudget =
      request.thinkingLevel === "off"
        ? undefined
        : (request.thinkingBudgetTokens ??
          (request.thinkingLevel ? thinkingLevelToBudgetTokens(request.thinkingLevel) : undefined));

    const maxTokens =
      thinkingBudget !== undefined
        ? Math.max(request.maxTokens ?? 8192, thinkingBudget + 1024)
        : (request.maxTokens ?? 8192);

    const body: Record<string, unknown> = {
      model: request.model,
      max_tokens: maxTokens,
      messages,
      stream: true,
    };

    if (systemBlocks.length > 0) {
      body.system = systemBlocks;
    }
    if (request.temperature !== undefined && !thinkingBudget) {
      body.temperature = request.temperature;
    }
    if (thinkingBudget) {
      body.thinking = {
        type: "enabled",
        budget_tokens: thinkingBudget,
      };
    }
    if (request.tools && request.tools.length > 0) {
      const lastToolIdx = request.tools.length - 1;
      body.tools = request.tools.map((tool, index) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
        ...(index === lastToolIdx ? { cache_control: { type: "ephemeral" } } : {}),
      }));
    }

    const baseHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...this.headers,
    };
    if (this.apiKey) {
      baseHeaders["x-api-key"] = this.apiKey;
    }
    const headers = this.sessionIdHeader.apply(baseHeaders, request.sessionId);

    const endpoint = `${this.baseUrl}/v1/messages`;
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

    const toolBlocks = new Map<number, { id: string; name: string; jsonBuf: string }>();
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let stopReason: string | undefined;

    for await (const sse of parseSSEStream(response.body, request.signal)) {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(sse.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const eventType = sse.event ?? String(data.type ?? "");

      if (eventType === "message_start") {
        const msg = data.message as { usage?: Record<string, number> } | undefined;
        if (msg?.usage) {
          inputTokens = msg.usage.input_tokens ?? 0;
          cacheReadTokens = msg.usage.cache_read_input_tokens ?? 0;
          cacheWriteTokens = msg.usage.cache_creation_input_tokens ?? 0;
        }
      } else if (eventType === "content_block_start") {
        const index = Number(data.index ?? 0);
        const cb = data.content_block as Record<string, unknown> | undefined;
        if (cb?.type === "tool_use") {
          const id = String(cb.id ?? `tool_${index}`);
          const name = String(cb.name ?? "");
          toolBlocks.set(index, { id, name, jsonBuf: "" });
          yield {
            type: "tool_call_delta",
            index,
            id,
            name,
            argumentsDelta: "",
          };
        }
      } else if (eventType === "content_block_delta") {
        const index = Number(data.index ?? 0);
        const delta = data.delta as Record<string, unknown> | undefined;
        if (!delta) continue;

        if (delta.type === "text_delta" && typeof delta.text === "string") {
          yield { type: "text_delta", delta: delta.text };
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          yield { type: "thinking_delta", delta: delta.thinking };
        } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          yield { type: "thinking_signature", signature: delta.signature };
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const tb = toolBlocks.get(index);
          if (tb) {
            tb.jsonBuf += delta.partial_json;
            yield {
              type: "tool_call_delta",
              index,
              id: tb.id,
              name: tb.name,
              argumentsDelta: delta.partial_json,
            };
          }
        }
      } else if (eventType === "content_block_stop") {
        const index = Number(data.index ?? 0);
        const tb = toolBlocks.get(index);
        if (tb) {
          yield {
            type: "tool_call_complete",
            id: tb.id,
            name: tb.name,
            arguments: safeJsonParseObject(tb.jsonBuf),
          };
        }
      } else if (eventType === "message_delta") {
        const delta = data.delta as { stop_reason?: string } | undefined;
        if (delta?.stop_reason) {
          stopReason = delta.stop_reason;
        }
        const usageObj = data.usage as { output_tokens?: number } | undefined;
        if (usageObj?.output_tokens !== undefined) {
          outputTokens = usageObj.output_tokens;
        }
      } else if (eventType === "error") {
        const err = data.error as { message?: string } | undefined;
        throw new Error(`[${this.name}] Stream error: ${err?.message ?? sse.data}`);
      }
    }

    const usage: TokenUsage = {
      inputTokens,
      outputTokens,
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    };
    yield { type: "usage", usage };

    if (request.signal?.aborted) {
      yield { type: "done", stopReason: "aborted", usage };
      return;
    }

    yield {
      type: "done",
      stopReason: mapStopReason(stopReason, toolBlocks.size > 0),
      usage,
    };
  }

  async listModels(signal?: AbortSignal): Promise<Array<{ id: string; label?: string }>> {
    const baseHeaders: Record<string, string> = {
      "anthropic-version": "2023-06-01",
      ...this.headers,
    };
    if (this.apiKey) {
      baseHeaders["x-api-key"] = this.apiKey;
    }
    const headers = this.sessionIdHeader.apply(baseHeaders);
    const response = await this.fetchImpl(`${this.baseUrl}/v1/models`, {
      method: "GET",
      headers,
      signal,
    });
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `[${this.name}] GET /v1/models failed (${response.status}): ${errorText.slice(0, 300)}`,
      );
    }
    const json = (await response.json()) as {
      data?: Array<{
        id?: string;
        display_name?: string;
        max_input_tokens?: number;
        context_window?: number;
        max_tokens?: number;
        max_output_tokens?: number;
      }>;
    };
    return (json.data ?? [])
      .filter(
        (m): m is NonNullable<typeof m> & { id: string } =>
          typeof m.id === "string" && m.id.length > 0,
      )
      .map((m) => {
        const contextWindow = m.max_input_tokens ?? m.context_window;
        const maxOutputTokens = m.max_tokens ?? m.max_output_tokens;
        return {
          id: m.id,
          ...(m.display_name ? { label: m.display_name } : {}),
          ...(typeof contextWindow === "number" && contextWindow > 0 ? { contextWindow } : {}),
          ...(typeof maxOutputTokens === "number" && maxOutputTokens > 0
            ? { maxOutputTokens }
            : {}),
        };
      });
  }
}
