import type { AgentMessage, StopReason, ThinkingLevel, TokenUsage } from "../core/types.js";

export interface LLMToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LLMRequest {
  model: string;
  /** Stable conversation id for provider-side routing and prompt caching (e.g. x-opencode-session). */
  sessionId?: string;
  systemPrompt?: string;
  /** Optional secondary system segments (e.g., workspace instructions / memories) */
  systemSegments?: Array<{ text: string; cacheable?: boolean }>;
  messages: AgentMessage[];
  tools?: LLMToolSchema[];
  maxTokens?: number;
  temperature?: number;
  thinkingLevel?: ThinkingLevel;
  thinkingBudgetTokens?: number;
  signal?: AbortSignal;
}

export type LLMStreamEvent =
  | { type: "thinking_delta"; delta: string }
  | { type: "thinking_signature"; signature: string }
  | { type: "text_delta"; delta: string }
  | {
      type: "tool_call_delta";
      index: number;
      id?: string;
      name?: string;
      argumentsDelta: string;
    }
  | {
      type: "tool_call_complete";
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    }
  | {
      type: "usage";
      usage: Partial<TokenUsage>;
    }
  | {
      type: "done";
      stopReason: StopReason;
      usage?: TokenUsage;
    };

export interface RemoteModelInfo {
  id: string;
  label?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface ListedModel extends RemoteModelInfo {
  provider: string;
  source: "config" | "remote";
  isDefault?: boolean;
}

export interface LLMProvider {
  readonly name: string;
  readonly protocol: string;
  stream(request: LLMRequest): AsyncIterable<LLMStreamEvent>;
  listModels?(signal?: AbortSignal): Promise<RemoteModelInfo[]>;
}
