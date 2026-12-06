import { describe, expect, it } from "vitest";
import type { TokenUsage } from "../src/core/types.js";
import {
  cacheHitRatioFrom,
  computeCacheHitRatio,
  isAdditiveCacheConvention,
  resolvePromptTokenAccounting,
} from "../src/llm/usage.js";

describe("prompt cache accounting", () => {
  describe("additive (Anthropic) convention", () => {
    // Anthropic: input_tokens excludes cache counters and totalTokens sums all four.
    const usage: TokenUsage = {
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 3000,
      cacheWriteTokens: 500,
      totalTokens: 4700,
    };

    it("detects the convention", () => {
      expect(isAdditiveCacheConvention(usage)).toBe(true);
      expect(isAdditiveCacheConvention(usage, "anthropic")).toBe(true);
    });

    it("adds cache counters to the prompt size", () => {
      expect(resolvePromptTokenAccounting(usage).promptTokens).toBe(4500);
      expect(computeCacheHitRatio(usage)).toBeCloseTo(3000 / 4500, 6);
    });

    it("honours an explicit anthropic provider even without counter evidence", () => {
      const bare: TokenUsage = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };
      expect(isAdditiveCacheConvention(bare)).toBe(false);
      expect(isAdditiveCacheConvention(bare, "anthropic")).toBe(true);
    });
  });

  describe("inclusive (DeepSeek / OpenAI / Gemini) convention", () => {
    // Real DeepSeek numbers: prompt_tokens already contains the cached prefix.
    const usage: TokenUsage = {
      inputTokens: 419959,
      outputTokens: 1556,
      cacheReadTokens: 413056,
      totalTokens: 421515,
    };

    it("detects the convention from totalTokens === input + output", () => {
      expect(isAdditiveCacheConvention(usage)).toBe(false);
    });

    it("uses inputTokens as the prompt size without double counting", () => {
      expect(resolvePromptTokenAccounting(usage).promptTokens).toBe(419959);
      expect(computeCacheHitRatio(usage)).toBeCloseTo(413056 / 419959, 6);
      // The old `inputTokens + cacheReadTokens` denominator produced ~49.6% here.
      expect(computeCacheHitRatio(usage)).toBeGreaterThan(0.98);
    });
  });

  describe("edge cases", () => {
    it("returns 0 when no prompt tokens are known", () => {
      const empty: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      expect(computeCacheHitRatio(empty)).toBe(0);
      expect(computeCacheHitRatio({ inputTokens: 0, outputTokens: 5, totalTokens: 5 })).toBe(0);
    });

    it("returns 0 when nothing was cached", () => {
      const cold: TokenUsage = { inputTokens: 500, outputTokens: 20, totalTokens: 520 };
      expect(computeCacheHitRatio(cold)).toBe(0);
    });

    it("clamps an impossible ratio to 1", () => {
      expect(cacheHitRatioFrom(100, 500)).toBe(1);
    });

    it("treats cache writes alone as evidence of the additive convention", () => {
      const writeOnly: TokenUsage = {
        inputTokens: 900,
        outputTokens: 10,
        cacheWriteTokens: 400,
        totalTokens: 1310,
      };
      expect(isAdditiveCacheConvention(writeOnly)).toBe(true);
      expect(resolvePromptTokenAccounting(writeOnly).promptTokens).toBe(1300);
    });
  });
});
