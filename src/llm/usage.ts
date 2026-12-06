import type { TokenUsage } from "../core/types.js";

/**
 * Providers disagree on whether `inputTokens` already folds in cache reads/writes.
 *
 * - Additive ("exclusive") convention — Anthropic: `input_tokens` EXCLUDES
 *   `cache_read_input_tokens` / `cache_creation_input_tokens`, and `totalTokens`
 *   is the sum of all four.
 * - Inclusive convention — OpenAI-compatible (DeepSeek), Gemini: `prompt_tokens`
 *   (mapped to `inputTokens`) ALREADY CONTAINS the cached prefix; cache counters
 *   are a breakdown of `inputTokens`, not extra tokens.
 *
 * Dividing by `inputTokens + cacheReadTokens` therefore double-counts the cached
 * part for DeepSeek/OpenAI/Gemini and halves the reported hit rate. Always derive
 * the prompt denominator through this module instead of adding the fields ad hoc.
 */
export interface PromptTokenAccounting {
  /** Total prompt tokens actually sent to the model. */
  promptTokens: number;
  /** True when cache counters are reported separately from `inputTokens`. */
  additiveConvention: boolean;
}

function nonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Infers the accounting convention from the shape of a usage record.
 *
 * Two independent signals, because neither alone is sufficient:
 * - `cacheReadTokens > inputTokens` / `cacheWriteTokens > 0` can only happen under
 *   the additive convention (an inclusive record cannot have a subset larger than
 *   the whole).
 * - Inclusive providers report `totalTokens === inputTokens + outputTokens`,
 *   whereas additive ones report a strictly larger total once caching is active.
 */
export function isAdditiveCacheConvention(usage: TokenUsage, provider?: string): boolean {
  if (provider === "anthropic") return true;
  const inputTokens = nonNegative(usage.inputTokens);
  const outputTokens = nonNegative(usage.outputTokens);
  const cacheReadTokens = nonNegative(usage.cacheReadTokens);
  const cacheWriteTokens = nonNegative(usage.cacheWriteTokens);
  const totalTokens = nonNegative(usage.totalTokens);

  if (cacheWriteTokens > 0) return true;
  if (cacheReadTokens > inputTokens) return true;
  if (cacheReadTokens > 0 && totalTokens > inputTokens + outputTokens) return true;
  return false;
}

export function resolvePromptTokenAccounting(
  usage: TokenUsage,
  provider?: string,
): PromptTokenAccounting {
  const inputTokens = nonNegative(usage.inputTokens);
  const additiveConvention = isAdditiveCacheConvention(usage, provider);
  const promptTokens = additiveConvention
    ? inputTokens + nonNegative(usage.cacheReadTokens) + nonNegative(usage.cacheWriteTokens)
    : inputTokens;
  return { promptTokens, additiveConvention };
}

/**
 * Prompt cache hit rate in [0, 1] from an already-resolved prompt size.
 *
 * Split out from {@link computeCacheHitRatio} so aggregators (e.g. trace summaries)
 * that already know the convention from the underlying records need not re-infer it.
 */
export function cacheHitRatioFrom(promptTokens: number, cacheReadTokens: number): number {
  if (!(promptTokens > 0)) return 0;
  const ratio = nonNegative(cacheReadTokens) / promptTokens;
  return Math.min(1, Math.max(0, ratio));
}

/**
 * Prompt cache hit rate in [0, 1]: cache reads divided by the full prompt.
 *
 * Returns 0 when the prompt size is unknown, which keeps callers from surfacing a
 * misleading `NaN`/`Infinity` in metrics and UI labels.
 */
export function computeCacheHitRatio(usage: TokenUsage, provider?: string): number {
  const { promptTokens } = resolvePromptTokenAccounting(usage, provider);
  return cacheHitRatioFrom(promptTokens, nonNegative(usage.cacheReadTokens));
}
