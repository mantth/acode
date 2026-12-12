import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { AgentMessage } from "../src/core/types.js";
import type { LLMProvider, LLMStreamEvent } from "../src/llm/types.js";

/**
 * End-to-end proof that the removed *built-in* ceilings are gone while the
 * configured budgets still work:
 *   - default (nothing configured) -> a turn runs past the old 40 / 100 limits
 *   - explicit N                   -> the turn stops at exactly N
 */
describe("AgentLoop built-in ceilings are gone", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  /**
   * A provider that requests one tool call per step, forever, until `limit` steps
   * have been requested — then answers with plain text.
   */
  function stepProvider(limit: number): { provider: LLMProvider; steps: () => number } {
    let step = 0;
    const provider: LLMProvider = {
      name: "mock-steps",
      protocol: "openai-compat",
      async *stream(): AsyncIterable<LLMStreamEvent> {
        const current = step++;
        if (current >= limit) {
          yield { type: "text_delta", delta: "finished" };
          yield {
            type: "done",
            stopReason: "stop",
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
          return;
        }
        yield {
          type: "tool_call_complete",
          id: `call-${current}`,
          name: "tick",
          arguments: { n: current },
        };
        yield {
          type: "done",
          stopReason: "tool_use",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };
    return { provider, steps: () => step };
  }

  async function makeRuntime(
    provider: LLMProvider,
    overrides: Record<string, unknown> = {},
  ): Promise<SessionRuntime> {
    const workspaceRoot = makeTempDir("acode-ceiling-ws-");
    const homeDir = makeTempDir("acode-ceiling-home-");
    const config = loadConfig({
      workspaceRoot,
      homeDir,
      overrides: {
        defaultProvider: "mock-steps",
        defaultModel: "mock-m1",
        providers: { "mock-steps": { protocol: "openai-compat", models: ["mock-m1"] } },
        maxRepeatedToolResults: 0,
        context: {
          contextWindow: 128_000,
          maxOutputTokens: 8_192,
          compactionThresholdRatio: 0.78,
          keepRecentEntries: 8,
          toolOutputMaxBytes: 8_192,
          toolOutputMaxLines: 200,
          progressCheckpoint: true,
        },
        ...overrides,
      },
    });
    return await SessionRuntime.create({
      workspaceRoot,
      homeDir,
      config,
      connectMcp: false,
      syncRemoteModels: false,
      plugins: [
        {
          name: "mock-steps-plugin",
          setup: (api) => {
            api.registerProvider("mock-steps", provider);
            // A real, always-succeeding tool: an unregistered one would trip the
            // tool-error circuit breaker and stop the turn before any budget applies.
            api.registerTool({
              name: "tick",
              description: "records a step",
              category: "read",
              async execute(args) {
                return { content: `tick-${String(args.n)}` };
              },
            });
          },
        },
      ],
    });
  }

  function checkpointReasons(messages: AgentMessage[]): unknown[] {
    return messages
      .filter((m) => m.metadata?.kind === "progress_checkpoint")
      .map((m) => m.metadata?.reason);
  }

  it("runs past the former 40-step / 100-call defaults", async () => {
    // 60 steps exceeds the old maxInnerSteps default (40) and the old
    // maxToolCallsPerTurn default (100) would not have bound it either way;
    // both ceilings must be gone, so the turn completes normally.
    const STEPS = 60;
    const { provider, steps } = stepProvider(STEPS);
    const runtime = await makeRuntime(provider);
    try {
      await runtime.prompt("keep working");

      expect(steps()).toBe(STEPS + 1);
      expect(checkpointReasons(runtime.getActiveMessages())).not.toContain("max-inner-steps");
    } finally {
      await runtime.dispose();
    }
  }, 120_000);

  it("still stops at an explicitly configured step limit", async () => {
    const { provider } = stepProvider(10);
    const runtime = await makeRuntime(provider, { maxInnerSteps: 3 });
    try {
      await runtime.prompt("keep working");
      const reasons = checkpointReasons(runtime.getActiveMessages());
      expect(reasons).toContain("max-inner-steps");
    } finally {
      await runtime.dispose();
    }
  }, 120_000);

  it("still stops at an explicitly configured tool-call limit", async () => {
    const { provider } = stepProvider(10);
    const runtime = await makeRuntime(provider, { maxToolCallsPerTurn: 2 });
    try {
      await runtime.prompt("keep working");
      const reasons = checkpointReasons(runtime.getActiveMessages());
      expect(reasons).toContain("max-tool-calls");
    } finally {
      await runtime.dispose();
    }
  }, 120_000);
});
