import type { AgentMessage, TokenUsage } from "../types";

export interface CacheHitStats {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalPromptTokens: number;
  /** Ratio in [0, 1] */
  hitRate: number;
  /** Formatted percentage string, e.g. "82.4%" */
  hitRateLabel: string;
}

/**
 * Computes prompt cache hit rate accurately across both provider accounting conventions:
 * - Anthropic: `inputTokens` excludes `cacheReadTokens` & `cacheWriteTokens`
 * - OpenAI / Gemini / DeepSeek: `inputTokens` already includes `cacheReadTokens`
 */
export function computeCacheHitStats(usage: TokenUsage, provider?: string): CacheHitStats {
  const inputTokens = Math.max(0, usage.inputTokens ?? 0);
  const outputTokens = Math.max(0, usage.outputTokens ?? 0);
  const cacheReadTokens = Math.max(0, usage.cacheReadTokens ?? 0);
  const cacheWriteTokens = Math.max(0, usage.cacheWriteTokens ?? 0);
  const totalTokens = Math.max(0, usage.totalTokens ?? 0);

  const isAdditiveConvention =
    provider === "anthropic" ||
    cacheWriteTokens > 0 ||
    cacheReadTokens > inputTokens ||
    (cacheReadTokens > 0 && totalTokens > inputTokens + outputTokens);

  const totalPromptTokens = isAdditiveConvention
    ? inputTokens + cacheReadTokens + cacheWriteTokens
    : inputTokens;

  const hitRate =
    totalPromptTokens > 0 ? Math.min(1, Math.max(0, cacheReadTokens / totalPromptTokens)) : 0;

  return {
    cacheReadTokens,
    cacheWriteTokens,
    totalPromptTokens,
    hitRate,
    hitRateLabel: formatPercent(hitRate),
  };
}

export function formatPercent(ratio: number): string {
  const pct = Math.min(100, Math.max(0, ratio * 100));
  if (pct === 0) return "0%";
  if (pct === 100) return "100%";
  return `${pct.toFixed(1)}%`;
}

/**
 * Computes per-turn aggregated cache hit stats keyed by the final assistant message ID of each turn.
 * Also returns the latest turn's stats and session-wide cumulative stats across loaded messages.
 */
export function computeSessionCacheStats(messages: AgentMessage[]): {
  byAssistantMessageId: Map<string, CacheHitStats>;
  latestTurn: CacheHitStats | null;
  sessionTotal: CacheHitStats | null;
} {
  const byAssistantMessageId = new Map<string, CacheHitStats>();
  let sessionRead = 0;
  let sessionWrite = 0;
  let sessionPrompt = 0;

  let turnRead = 0;
  let turnWrite = 0;
  let turnPrompt = 0;
  let lastAssistantIdInTurn: string | null = null;
  let latestTurn: CacheHitStats | null = null;

  const flushTurn = () => {
    if (lastAssistantIdInTurn && turnPrompt > 0) {
      const hitRate = Math.min(1, Math.max(0, turnRead / turnPrompt));
      const stats: CacheHitStats = {
        cacheReadTokens: turnRead,
        cacheWriteTokens: turnWrite,
        totalPromptTokens: turnPrompt,
        hitRate,
        hitRateLabel: formatPercent(hitRate),
      };
      byAssistantMessageId.set(lastAssistantIdInTurn, stats);
      latestTurn = stats;
    }
    turnRead = 0;
    turnWrite = 0;
    turnPrompt = 0;
    lastAssistantIdInTurn = null;
  };

  for (const msg of messages) {
    if (msg.role === "user") {
      flushTurn();
      continue;
    }
    if (msg.role === "assistant") {
      lastAssistantIdInTurn = msg.id;
      if (msg.usage) {
        const step = computeCacheHitStats(msg.usage, msg.provider);
        turnRead += step.cacheReadTokens;
        turnWrite += step.cacheWriteTokens;
        turnPrompt += step.totalPromptTokens;

        sessionRead += step.cacheReadTokens;
        sessionWrite += step.cacheWriteTokens;
        sessionPrompt += step.totalPromptTokens;

        // Also store per-step fallback so intermediate tool messages have stats if inspected
        byAssistantMessageId.set(msg.id, step);
      }
    }
  }
  flushTurn();

  const sessionTotal: CacheHitStats | null =
    sessionPrompt > 0
      ? {
          cacheReadTokens: sessionRead,
          cacheWriteTokens: sessionWrite,
          totalPromptTokens: sessionPrompt,
          hitRate: Math.min(1, Math.max(0, sessionRead / sessionPrompt)),
          hitRateLabel: formatPercent(Math.min(1, Math.max(0, sessionRead / sessionPrompt))),
        }
      : null;

  return { byAssistantMessageId, latestTurn, sessionTotal };
}

export interface TurnSpeedStats {
  outputTokens: number;
  durationMs: number;
  tokensPerSecond: number;
  /** Formatted speed string, e.g. "42.6 tok/s" */
  speedLabel: string;
}

export function formatTokenSpeed(tokensPerSecond: number): string {
  if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return "0 tok/s";
  if (tokensPerSecond >= 100) return `${Math.round(tokensPerSecond)} tok/s`;
  return `${tokensPerSecond.toFixed(1)} tok/s`;
}

/**
 * Computes per-turn aggregated output token speed keyed by the final successful assistant message
 * ID of each turn. Mirrors `computeSessionCacheStats` so multi-step tool turns report the turn's
 * combined LLM output tokens divided by combined LLM generation time.
 */
export function computeSessionSpeedStats(messages: AgentMessage[]): Map<string, TurnSpeedStats> {
  const byAssistantMessageId = new Map<string, TurnSpeedStats>();

  let turnOutputTokens = 0;
  let turnDurationMs = 0;
  let lastAssistantMsg: AgentMessage | null = null;

  const flushTurn = () => {
    if (
      lastAssistantMsg &&
      lastAssistantMsg.stopReason !== "aborted" &&
      lastAssistantMsg.stopReason !== "error" &&
      turnOutputTokens > 0 &&
      turnDurationMs > 0
    ) {
      const tokensPerSecond = turnOutputTokens / (turnDurationMs / 1000);
      byAssistantMessageId.set(lastAssistantMsg.id, {
        outputTokens: turnOutputTokens,
        durationMs: turnDurationMs,
        tokensPerSecond,
        speedLabel: formatTokenSpeed(tokensPerSecond),
      });
    }
    turnOutputTokens = 0;
    turnDurationMs = 0;
    lastAssistantMsg = null;
  };

  for (const msg of messages) {
    if (msg.role === "user") {
      flushTurn();
      continue;
    }
    if (msg.role === "assistant") {
      lastAssistantMsg = msg;
      const out = msg.usage?.outputTokens ?? 0;
      const dur = msg.durationMs ?? 0;
      if (out > 0 && dur > 0) {
        turnOutputTokens += out;
        turnDurationMs += dur;
      }
    }
  }
  flushTurn();

  return byAssistantMessageId;
}
