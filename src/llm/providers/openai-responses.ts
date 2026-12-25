import type { StopReason, TokenUsage } from "../../core/types.js";
import { createLLMHttpError } from "../retry.js";
import { parseSSEStream, safeJsonParseObject } from "../sse.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent, RemoteModelInfo } from "../types.js";
import { fetchOpenAICompatModels } from "./openai-models.js";
import { partitionSystemSegments } from "./prompt-cache.js";
import { type SessionIdHeaderOptions, SessionIdHeaderResolver } from "./session-header.js";

export interface OpenAIResponsesProviderOptions extends SessionIdHeaderOptions {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /** Whether to let the server store response state (default: false for stateless local history) */
  store?: boolean;
  /** Optional explicit reasoning effort override ("low" | "medium" | "high" | "xhigh") */
  reasoningEffort?: "low" | "medium" | "high" | "xhigh";
  fetchImpl?: typeof fetch;
}

type ResponsesContentPart =
  | { type: "input_text" | "output_text"; text: string }
  | { type: "input_image"; image_url: string };

type ResponsesInputItem =
  | {
      type: "message";
      role: "developer" | "user" | "assistant";
      content: string | ResponsesContentPart[];
    }
  | {
      type: "function_call";
      call_id: string;
      name: string;
      arguments: string;
    }
  | {
      type: "function_call_output";
      call_id: string;
      output: string | ResponsesContentPart[];
    };

function convertMessagesToResponsesInput(
  request: LLMRequest,
  dynamicReminder: string | null,
): { items: ResponsesInputItem[]; fallbackInstructionReminder: string | null } {
  const items: ResponsesInputItem[] = [];
  let lastUserIdx = -1;

  for (const msg of request.messages) {
    if (msg.role === "system") {
      const text = msg.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      if (text) {
        items.push({ type: "message", role: "developer", content: text });
      }
      continue;
    }

    if (msg.role === "user") {
      const contentParts: ResponsesContentPart[] = [];
      for (const b of msg.content) {
        if (b.type === "text" && b.text) {
          contentParts.push({ type: "input_text", text: b.text });
        } else if (b.type === "image") {
          contentParts.push({
            type: "input_image",
            image_url: `data:${b.mediaType};base64,${b.data}`,
          });
        }
      }
      if (contentParts.length === 0) {
        contentParts.push({ type: "input_text", text: "" });
      }
      lastUserIdx = items.length;
      items.push({
        type: "message",
        role: "user",
        content: contentParts,
      });
      continue;
    }

    if (msg.role === "assistant") {
      const text = msg.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");

      if (text) {
        items.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text }],
        });
      }

      for (const block of msg.content) {
        if (block.type === "tool_call") {
          items.push({
            type: "function_call",
            call_id: block.id,
            name: block.name,
            arguments: JSON.stringify(block.arguments),
          });
        }
      }
      continue;
    }

    if (msg.role === "tool") {
      for (const block of msg.content) {
        if (block.type === "tool_result") {
          const output: string | ResponsesContentPart[] =
            block.images && block.images.length > 0
              ? [
                  ...(block.content ? [{ type: "input_text" as const, text: block.content }] : []),
                  ...block.images.map((img) => ({
                    type: "input_image" as const,
                    image_url: `data:${img.mediaType};base64,${img.data}`,
                  })),
                ]
              : block.content;
          items.push({
            type: "function_call_output",
            call_id: block.toolCallId,
            output,
          });
        }
      }
    }
  }

  let fallbackInstructionReminder: string | null = null;
  if (dynamicReminder) {
    const target = lastUserIdx >= 0 ? items[lastUserIdx] : undefined;
    if (target && target.type === "message" && target.role === "user") {
      if (Array.isArray(target.content)) {
        target.content.push({ type: "input_text", text: dynamicReminder });
      } else {
        target.content = target.content
          ? `${target.content}\n\n${dynamicReminder}`
          : dynamicReminder;
      }
    } else {
      fallbackInstructionReminder = dynamicReminder;
    }
  }

  return { items, fallbackInstructionReminder };
}

function mapThinkingBudgetToEffort(budgetTokens: number): "low" | "medium" | "high" | "xhigh" {
  if (budgetTokens <= 2048) return "low";
  if (budgetTokens <= 8192) return "medium";
  if (budgetTokens <= 16_384) return "high";
  return "xhigh";
}

interface PendingFunctionCall {
  index: number;
  itemId?: string;
  callId: string;
  name: string;
  args: string;
  emitted: boolean;
}

/**
 * Native OpenAI Responses API (/v1/responses) streaming adapter.
 * Supports OpenAI official API and OpenAI Responses-compatible gateways/proxies.
 */
export class OpenAIResponsesProvider implements LLMProvider {
  readonly name: string;
  readonly protocol = "openai-responses";
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly headers: Record<string, string>;
  private readonly sessionIdHeader: SessionIdHeaderResolver;
  private readonly store: boolean;
  private readonly reasoningEffort?: "low" | "medium" | "high" | "xhigh";
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAIResponsesProviderOptions = {}) {
    this.name = options.name ?? "openai-responses";
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.headers = options.headers ?? {};
    this.sessionIdHeader = new SessionIdHeaderResolver({
      sendSessionIdHeader: options.sendSessionIdHeader,
      sessionIdHeaderName: options.sessionIdHeaderName,
    });
    this.store = options.store ?? false;
    this.reasoningEffort = options.reasoningEffort;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async *stream(request: LLMRequest): AsyncIterable<LLMStreamEvent> {
    const { stableParts, dynamicReminder } = partitionSystemSegments(request);
    const { items, fallbackInstructionReminder } = convertMessagesToResponsesInput(
      request,
      dynamicReminder,
    );
    const body: Record<string, unknown> = {
      model: request.model,
      input: items,
      stream: true,
      store: this.store,
    };

    const instructionParts = fallbackInstructionReminder
      ? [...stableParts, fallbackInstructionReminder]
      : stableParts;
    if (instructionParts.length > 0) {
      body.instructions = instructionParts.join("\n\n");
    }

    if (request.maxTokens !== undefined) {
      body.max_output_tokens = request.maxTokens;
    }

    const effort =
      request.thinkingLevel === "off"
        ? undefined
        : (request.thinkingLevel ??
          this.reasoningEffort ??
          (request.thinkingBudgetTokens !== undefined
            ? mapThinkingBudgetToEffort(request.thinkingBudgetTokens)
            : undefined));

    if (effort) {
      body.reasoning = {
        effort,
        summary: "auto",
      };
    }

    if (request.temperature !== undefined && !effort) {
      body.temperature = request.temperature;
    }

    if (request.tools && request.tools.length > 0) {
      // Responses API uses flat function tool definitions (unlike Chat Completions)
      body.tools = request.tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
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

    const endpoint = `${this.baseUrl}/responses`;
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

    const callsByIndex = new Map<number, PendingFunctionCall>();
    const callsByItemId = new Map<string, PendingFunctionCall>();
    let emittedToolCalls = 0;
    let usage: TokenUsage | undefined;
    let incompleteReason: string | undefined;

    for await (const sse of parseSSEStream(response.body, request.signal)) {
      if (sse.data === "[DONE]") {
        break;
      }

      let data: Record<string, unknown>;
      try {
        data = JSON.parse(sse.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const eventType = String(data.type ?? sse.event ?? "");

      if (eventType === "response.output_text.delta") {
        if (typeof data.delta === "string" && data.delta.length > 0) {
          yield { type: "text_delta", delta: data.delta };
        }
      } else if (
        eventType === "response.reasoning_summary_text.delta" ||
        eventType === "response.reasoning_text.delta"
      ) {
        if (typeof data.delta === "string" && data.delta.length > 0) {
          yield { type: "thinking_delta", delta: data.delta };
        }
      } else if (eventType === "response.output_item.added") {
        const outputIndex = Number(data.output_index ?? callsByIndex.size);
        const item = data.item as Record<string, unknown> | undefined;
        if (item?.type === "function_call") {
          const itemId = typeof item.id === "string" ? item.id : undefined;
          const callId = String(item.call_id ?? item.id ?? `call_${outputIndex}`);
          const name = String(item.name ?? "");
          const initialArgs = typeof item.arguments === "string" ? item.arguments : "";
          const pending: PendingFunctionCall = {
            index: outputIndex,
            itemId,
            callId,
            name,
            args: initialArgs,
            emitted: false,
          };
          callsByIndex.set(outputIndex, pending);
          if (itemId) callsByItemId.set(itemId, pending);

          yield {
            type: "tool_call_delta",
            index: outputIndex,
            id: callId,
            name,
            argumentsDelta: initialArgs,
          };
        }
      } else if (eventType === "response.function_call_arguments.delta") {
        const outputIndex = typeof data.output_index === "number" ? data.output_index : undefined;
        const itemId = typeof data.item_id === "string" ? data.item_id : undefined;
        const delta = typeof data.delta === "string" ? data.delta : "";

        let pending =
          (outputIndex !== undefined ? callsByIndex.get(outputIndex) : undefined) ??
          (itemId ? callsByItemId.get(itemId) : undefined);

        if (!pending) {
          const idx = outputIndex ?? callsByIndex.size;
          pending = {
            index: idx,
            itemId,
            callId: itemId ?? `call_${idx}`,
            name: "",
            args: "",
            emitted: false,
          };
          callsByIndex.set(idx, pending);
          if (itemId) callsByItemId.set(itemId, pending);
        }

        pending.args += delta;
        yield {
          type: "tool_call_delta",
          index: pending.index,
          id: pending.callId,
          name: pending.name || undefined,
          argumentsDelta: delta,
        };
      } else if (eventType === "response.function_call_arguments.done") {
        const outputIndex = typeof data.output_index === "number" ? data.output_index : undefined;
        const itemId = typeof data.item_id === "string" ? data.item_id : undefined;
        const pending =
          (outputIndex !== undefined ? callsByIndex.get(outputIndex) : undefined) ??
          (itemId ? callsByItemId.get(itemId) : undefined);

        if (pending) {
          if (typeof data.name === "string" && data.name) {
            pending.name = data.name;
          }
          if (typeof data.arguments === "string") {
            pending.args = data.arguments;
          }
        }
      } else if (eventType === "response.output_item.done") {
        const outputIndex = typeof data.output_index === "number" ? data.output_index : undefined;
        const item = data.item as Record<string, unknown> | undefined;
        if (item?.type === "function_call") {
          const itemId = typeof item.id === "string" ? item.id : undefined;
          const pending =
            (outputIndex !== undefined ? callsByIndex.get(outputIndex) : undefined) ??
            (itemId ? callsByItemId.get(itemId) : undefined);

          const callId = String(
            item.call_id ?? pending?.callId ?? item.id ?? `call_${outputIndex ?? 0}`,
          );
          const name = String(item.name ?? pending?.name ?? "");
          const rawArgs =
            typeof item.arguments === "string" ? item.arguments : (pending?.args ?? "");

          if (pending) {
            pending.emitted = true;
          }
          emittedToolCalls++;
          yield {
            type: "tool_call_complete",
            id: callId,
            name,
            arguments: safeJsonParseObject(rawArgs),
          };
        }
      } else if (eventType === "response.completed" || eventType === "response.incomplete") {
        const respObj = data.response as
          | {
              usage?: {
                input_tokens?: number;
                output_tokens?: number;
                total_tokens?: number;
                input_tokens_details?: { cached_tokens?: number };
              };
              incomplete_details?: { reason?: string };
            }
          | undefined;

        if (eventType === "response.incomplete") {
          incompleteReason = respObj?.incomplete_details?.reason ?? "incomplete";
        }

        if (respObj?.usage) {
          const inputTokens = respObj.usage.input_tokens ?? 0;
          const outputTokens = respObj.usage.output_tokens ?? 0;
          const cached = respObj.usage.input_tokens_details?.cached_tokens;
          usage = {
            inputTokens,
            outputTokens,
            ...(cached !== undefined && cached > 0 ? { cacheReadTokens: cached } : {}),
            totalTokens: respObj.usage.total_tokens ?? inputTokens + outputTokens,
          };
          yield { type: "usage", usage };
        }
      } else if (eventType === "response.failed") {
        const respObj = data.response as { error?: { message?: string } } | undefined;
        throw new Error(`[${this.name}] Response failed: ${respObj?.error?.message ?? sse.data}`);
      } else if (eventType === "error") {
        const errObj = data.error as { message?: string } | undefined;
        const msg = errObj?.message ?? (typeof data.message === "string" ? data.message : sse.data);
        throw new Error(`[${this.name}] Stream error: ${msg}`);
      }
    }

    if (request.signal?.aborted) {
      yield { type: "done", stopReason: "aborted", usage };
      return;
    }

    // Flush any function calls that were streamed without a trailing response.output_item.done
    const sortedIndices = [...callsByIndex.keys()].sort((a, b) => a - b);
    for (const idx of sortedIndices) {
      const pending = callsByIndex.get(idx);
      if (!pending || pending.emitted) continue;
      pending.emitted = true;
      emittedToolCalls++;
      yield {
        type: "tool_call_complete",
        id: pending.callId,
        name: pending.name,
        arguments: safeJsonParseObject(pending.args),
      };
    }

    const stopReason: StopReason =
      emittedToolCalls > 0
        ? "tool_use"
        : incompleteReason === "max_output_tokens"
          ? "length"
          : "stop";

    yield {
      type: "done",
      stopReason,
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
