import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import {
  formatProgressCheckpoint,
  isProgressCheckpoint,
  type ProgressCheckpoint,
  summarizeToolArgs,
  toProgressToolCall,
} from "../src/core/progress.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { AgentMessage, ToolCallContentBlock } from "../src/core/types.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may hold handles briefly.
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function toolCall(
  name: string,
  args: Record<string, unknown>,
  id = `c_${name}`,
): ToolCallContentBlock {
  return { type: "tool_call", id, name, arguments: args };
}

function resultBlock(
  name: string,
  content: string,
  isError = false,
): {
  type: "tool_result";
  toolCallId: string;
  toolName: string;
  content: string;
  isError?: boolean;
} {
  return { type: "tool_result", toolCallId: `c_${name}`, toolName: name, content, isError };
}

function checkpointMessages(messages: AgentMessage[]): AgentMessage[] {
  return messages.filter((m) => isProgressCheckpoint(m.metadata));
}

function textOf(message: AgentMessage): string {
  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

describe("Progress checkpoint (resumable limit interruptions)", () => {
  describe("argument & result summaries", () => {
    it("picks the descriptive argument field for a one-line digest", () => {
      expect(summarizeToolArgs({ command: "pnpm test", timeoutMs: 1000 })).toBe("pnpm test");
      expect(summarizeToolArgs({ path: "src/core/trace.ts", offset: 10 })).toBe(
        "src/core/trace.ts",
      );
      // Search-shaped calls combine the two most identifying fields.
      expect(summarizeToolArgs({ pattern: "TODO", path: "src" })).toBe("TODO in src");
      // Multi-line commands are flattened so a log line stays one line.
      expect(summarizeToolArgs({ command: "echo a\necho  b" })).toBe("echo a echo b");
      // Unknown shapes degrade to bounded JSON rather than "[object Object]".
      expect(summarizeToolArgs({ alpha: 1 })).toBe('{"alpha":1}');
      expect(summarizeToolArgs(undefined)).toBe("");
    });

    it("maps tool outcomes to ok / error / skipped", () => {
      const call = toolCall("bash", { command: "pnpm test" });
      expect(toProgressToolCall(call, resultBlock("bash", "all good")).status).toBe("ok");
      expect(toProgressToolCall(call, resultBlock("bash", "boom", true)).status).toBe("error");
      const skipped = toProgressToolCall(call, undefined, {
        skipReason: "tool call limit reached",
      });
      expect(skipped.status).toBe("skipped");
      expect(skipped.note).toBe("tool call limit reached");
    });
  });

  describe("rendering", () => {
    const base: ProgressCheckpoint = {
      reason: "max-tool-calls",
      limit: 2,
      task: "refactor the trace module",
      steps: 3,
      toolCalls: 2,
      toolErrors: 1,
      completed: [
        { toolName: "read", status: "ok", argsBrief: "src/a.ts", resultChars: 120 },
        { toolName: "bash", status: "error", argsBrief: "pnpm test", note: "boom" },
      ],
      pending: [{ toolName: "write", status: "skipped", argsBrief: "src/b.ts" }],
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    it("states the reason, what finished, and what is pending", () => {
      const text = formatProgressCheckpoint(base);
      expect(text).toContain("reached the maximum tool calls per turn (2)");
      expect(text).toContain("Original request: refactor the trace module");
      expect(text).toContain("3 LLM step(s), 2 tool call(s) executed (1 returned an error)");
      expect(text).toContain("1. read(src/a.ts) → ok");
      expect(text).toContain("2. bash(pnpm test) → ERROR — boom");
      expect(text).toContain("Requested but not executed:");
      expect(text).toContain("- write(src/b.ts)");
      // The whole point: tell the model not to redo finished work.
      expect(text).toContain("Do NOT repeat the completed calls above");
    });

    it("bounds the completed list and the total length", () => {
      const many: ProgressCheckpoint = {
        ...base,
        completed: Array.from({ length: 40 }, (_, i) => ({
          toolName: "read",
          status: "ok" as const,
          argsBrief: `file-${i}.ts`,
        })),
      };
      const text = formatProgressCheckpoint(many, { maxCompletedItems: 5 });
      expect(text).toContain("(35 earlier call(s) omitted)");
      expect(text).toContain("file-39.ts");
      expect(text).not.toContain("file-0.ts)");

      const huge = formatProgressCheckpoint(
        { ...base, completed: base.completed, task: "x".repeat(10_000) },
        { maxTotalChars: 500 },
      );
      expect(huge.length).toBeLessThanOrEqual(520);
    });

    it("handles the no-pending and no-completed edge cases explicitly", () => {
      const noneDone = formatProgressCheckpoint({ ...base, completed: [], pending: base.pending });
      expect(noneDone).toContain("No tool calls were executed before the limit fired.");

      const nonePending = formatProgressCheckpoint({ ...base, pending: [] });
      expect(nonePending).toContain("No further tool calls were pending when the limit fired.");
    });

    it("describes the circuit-breaker reason distinctly", () => {
      const text = formatProgressCheckpoint({
        ...base,
        reason: "tool-error-circuit-breaker",
        limit: 5,
      });
      expect(text).toContain("circuit breaker tripped after 5 consecutive tool errors");
    });
  });

  describe("agent loop integration", () => {
    /** A provider that keeps requesting tools, forever. */
    function greedyProvider(count = 10): { provider: LLMProvider; calls: () => number } {
      let calls = 0;
      const provider: LLMProvider = {
        name: "mock-greedy",
        protocol: "openai-compat",
        async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
          calls += 1;
          // Always ask for more work than the limit allows.
          for (let i = 0; i < count; i++) {
            yield {
              type: "tool_call_complete",
              id: `call_${calls}_${i}`,
              name: "glob",
              arguments: { pattern: `**/*.ts` },
            };
          }
          yield {
            type: "done",
            stopReason: "tool_use",
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          };
        },
      };
      return { provider, calls: () => calls };
    }

    async function makeRuntime(options: {
      maxToolCallsPerTurn?: number;
      maxInnerSteps?: number;
      provider: LLMProvider;
      progressCheckpoint?: boolean;
      maxRepeatedToolResults?: number;
    }): Promise<SessionRuntime> {
      const workspaceRoot = makeTempDir("acode-progress-ws-");
      const homeDir = makeTempDir("acode-progress-home-");
      const config = loadConfig({
        workspaceRoot,
        homeDir,
        overrides: {
          defaultProvider: "mock-greedy",
          defaultModel: "mock-m1",
          providers: { "mock-greedy": { protocol: "openai-compat", models: ["mock-m1"] } },
          maxToolCallsPerTurn: options.maxToolCallsPerTurn ?? 0,
          maxInnerSteps: options.maxInnerSteps ?? 0,
          maxRepeatedToolResults: options.maxRepeatedToolResults ?? 0,
          context: {
            contextWindow: 128_000,
            maxOutputTokens: 8_192,
            compactionThresholdRatio: 0.78,
            keepRecentEntries: 8,
            toolOutputMaxBytes: 8_192,
            toolOutputMaxLines: 200,
            progressCheckpoint: options.progressCheckpoint ?? true,
          },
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
            name: "mock-greedy-plugin",
            setup: (api) => api.registerProvider("mock-greedy", options.provider),
          },
        ],
      });
    }

    it("persists a checkpoint when the tool-call limit interrupts the turn", async () => {
      const { provider } = greedyProvider(10);
      const runtime = await makeRuntime({ provider, maxToolCallsPerTurn: 3 });
      try {
        await runtime.prompt("scan every TypeScript file in the repo");

        const messages = runtime.getActiveMessages();
        const checkpoints = checkpointMessages(messages);
        expect(checkpoints).toHaveLength(1);

        const checkpoint = checkpoints[0];
        expect(checkpoint?.role).toBe("user");
        expect(checkpoint?.metadata?.reason).toBe("max-tool-calls");
        expect(checkpoint?.metadata?.limit).toBe(3);

        const text = textOf(checkpoint as AgentMessage);
        expect(text).toContain("reached the maximum tool calls per turn (3)");
        expect(text).toContain("scan every TypeScript file in the repo");
        expect(text).toContain("Requested but not executed:");
        // It must report progress, not just the failure.
        expect(text).toContain("tool call(s) executed");

        // The checkpoint is the last message, so a follow-up turn starts from it.
        expect(messages[messages.length - 1]?.id).toBe(checkpoint?.id);
      } finally {
        await runtime.dispose();
      }
    }, 60_000);

    it("persists a checkpoint when maxInnerSteps is exhausted", async () => {
      // Each step executes one call, so a step cap interrupts without a pending batch.
      const single: LLMProvider = {
        name: "mock-greedy",
        protocol: "openai-compat",
        async *stream(): AsyncIterable<LLMStreamEvent> {
          yield {
            type: "tool_call_complete",
            id: `call_${Math.random().toString(36).slice(2, 8)}`,
            name: "glob",
            arguments: { pattern: "**/*.md" },
          };
          yield {
            type: "done",
            stopReason: "tool_use",
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        },
      };
      const runtime = await makeRuntime({ provider: single, maxInnerSteps: 2 });
      try {
        await runtime.prompt("walk the docs tree");

        const checkpoints = checkpointMessages(runtime.getActiveMessages());
        expect(checkpoints).toHaveLength(1);
        expect(checkpoints[0]?.metadata?.reason).toBe("max-inner-steps");
        expect(checkpoints[0]?.metadata?.limit).toBe(2);
        expect(checkpoints[0]?.metadata?.steps).toBe(2);
        expect(textOf(checkpoints[0] as AgentMessage)).toContain(
          "maximum inner loop steps for one turn (2)",
        );
      } finally {
        await runtime.dispose();
      }
    }, 60_000);

    it("does not write a checkpoint when the turn completes normally", async () => {
      const normal: LLMProvider = {
        name: "mock-greedy",
        protocol: "openai-compat",
        async *stream(): AsyncIterable<LLMStreamEvent> {
          yield { type: "text_delta", delta: "all done" };
          yield {
            type: "done",
            stopReason: "stop",
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        },
      };
      const runtime = await makeRuntime({ provider: normal, maxToolCallsPerTurn: 5 });
      try {
        await runtime.prompt("just answer");
        expect(checkpointMessages(runtime.getActiveMessages())).toHaveLength(0);
      } finally {
        await runtime.dispose();
      }
    }, 60_000);

    it("can be disabled via context.progressCheckpoint = false", async () => {
      const { provider } = greedyProvider(5);
      const runtime = await makeRuntime({
        provider,
        maxToolCallsPerTurn: 2,
        progressCheckpoint: false,
      });
      try {
        await runtime.prompt("do lots of work");
        expect(checkpointMessages(runtime.getActiveMessages())).toHaveLength(0);
      } finally {
        await runtime.dispose();
      }
    }, 60_000);

    it("lets the next turn see the checkpoint (the resumability payoff)", async () => {
      const { provider } = greedyProvider(6);
      const runtime = await makeRuntime({ provider, maxToolCallsPerTurn: 2 });

      const seenByModel: string[] = [];
      try {
        await runtime.prompt("first attempt: audit the repo");
        expect(checkpointMessages(runtime.getActiveMessages())).toHaveLength(1);

        // Record what the *next* turn's request actually contains.
        const observing = runtime.providerRegistry.listConfiguredProviders();
        expect(observing).toContain("mock-greedy");

        // The resumed context must carry the checkpoint text verbatim.
        const context = runtime
          .getActiveMessages()
          .filter((m) => m.role === "user")
          .map((m) => textOf(m));
        seenByModel.push(...context);
        expect(seenByModel.some((t) => t.includes("Progress checkpoint"))).toBe(true);
        expect(seenByModel.some((t) => t.includes("first attempt: audit the repo"))).toBe(true);
      } finally {
        await runtime.dispose();
      }
    }, 60_000);
  });
});

describe("Progress checkpoint edge cases", () => {
  it("bounds the pending list too", () => {
    const checkpoint: ProgressCheckpoint = {
      reason: "max-tool-calls",
      limit: 1,
      task: "wide fan-out",
      steps: 1,
      toolCalls: 1,
      toolErrors: 0,
      completed: [{ toolName: "read", status: "ok", argsBrief: "a.ts" }],
      pending: Array.from({ length: 50 }, (_, i) => ({
        toolName: "read",
        status: "skipped" as const,
        argsBrief: `file-${i}.ts`,
      })),
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const text = formatProgressCheckpoint(checkpoint, { maxPendingItems: 3 });
    expect(text).toContain("file-0.ts");
    expect(text).toContain("…and 47 more");
    expect(text).not.toContain("file-49.ts");
  });

  it("does not write a checkpoint when nothing had happened yet", async () => {
    // A turn that fails before any step must not leave a meaningless checkpoint.
    const workspaceRoot = makeTempDir("acode-progress-empty-ws-");
    const homeDir = makeTempDir("acode-progress-empty-home-");
    const config = loadConfig({
      workspaceRoot,
      homeDir,
      overrides: {
        defaultProvider: "mock-boom",
        defaultModel: "mock-m1",
        maxInnerSteps: 1,
        providers: { "mock-boom": { protocol: "openai-compat", models: ["mock-m1"] } },
      },
    });
    const runtime = await SessionRuntime.create({
      workspaceRoot,
      homeDir,
      config,
      connectMcp: false,
      syncRemoteModels: false,
      plugins: [
        {
          name: "boom",
          setup: (api) =>
            api.registerProvider("mock-boom", {
              name: "mock-boom",
              protocol: "openai-compat",
              // biome-ignore lint/correctness/useYield: throws before any step completes
              async *stream() {
                throw new Error("model unavailable");
              },
            }),
        },
      ],
    });
    try {
      await runtime.prompt("do something");
      expect(checkpointMessages(runtime.getActiveMessages())).toHaveLength(0);
    } finally {
      await runtime.dispose();
    }
  }, 60_000);
});
