import type { AgentMessage } from "../core/types.js";
import type { LLMToolSchema } from "../llm/types.js";

/**
 * Lightweight, dependency-free token estimator calibrated for both ASCII and CJK text.
 * - ASCII / Latin: ~4 characters per token
 * - Non-ASCII (CJK, emoji, etc.): ~1.5 characters per token
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 127) {
      asciiChars++;
    } else {
      nonAsciiChars++;
    }
  }
  return Math.ceil(asciiChars / 4 + nonAsciiChars / 1.5);
}

const ESTIMATED_TOKENS_PER_IMAGE = 1_200;

export function estimateMessageTokens(message: AgentMessage): number {
  let tokens = 6; // role + framing overhead
  for (const block of message.content) {
    if (block.type === "text") {
      tokens += estimateTextTokens(block.text);
    } else if (block.type === "image") {
      tokens += ESTIMATED_TOKENS_PER_IMAGE;
    } else if (block.type === "thinking") {
      tokens += estimateTextTokens(block.thinking);
    } else if (block.type === "tool_call") {
      tokens +=
        estimateTextTokens(block.name) + estimateTextTokens(JSON.stringify(block.arguments)) + 8;
    } else if (block.type === "tool_result") {
      tokens += estimateTextTokens(block.toolName) + estimateTextTokens(block.content) + 6;
      if (block.images && block.images.length > 0) {
        tokens += block.images.length * ESTIMATED_TOKENS_PER_IMAGE;
      }
    }
  }
  return tokens;
}

export function estimateToolsTokens(tools: LLMToolSchema[]): number {
  let tokens = 0;
  for (const tool of tools) {
    tokens +=
      estimateTextTokens(tool.name) +
      estimateTextTokens(tool.description) +
      estimateTextTokens(JSON.stringify(tool.parameters)) +
      12;
  }
  return tokens;
}

export interface TokenBudgetSummary {
  contextWindow: number;
  maxOutputTokens: number;
  availableInputBudget: number;
  compactionTriggerTokens: number;
  estimatedUsedTokens: number;
  shouldCompact: boolean;
}

export function evaluateTokenBudget(params: {
  contextWindow: number;
  maxOutputTokens: number;
  compactionThresholdRatio: number;
  systemText: string;
  messages: AgentMessage[];
  tools: LLMToolSchema[];
  lastObservedInputTokens?: number;
}): TokenBudgetSummary {
  const availableInputBudget = Math.max(2048, params.contextWindow - params.maxOutputTokens);
  const compactionTriggerTokens = Math.floor(
    availableInputBudget * params.compactionThresholdRatio,
  );

  const estimated =
    estimateTextTokens(params.systemText) +
    estimateToolsTokens(params.tools) +
    params.messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);

  const estimatedUsedTokens =
    params.lastObservedInputTokens !== undefined
      ? Math.max(estimated, params.lastObservedInputTokens)
      : estimated;

  return {
    contextWindow: params.contextWindow,
    maxOutputTokens: params.maxOutputTokens,
    availableInputBudget,
    compactionTriggerTokens,
    estimatedUsedTokens,
    shouldCompact: estimatedUsedTokens >= compactionTriggerTokens,
  };
}
