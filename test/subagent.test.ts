import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { AgentEvent } from "../src/core/types.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import { builtinCommandsPlugin } from "../src/plugins/builtin-commands.js";
import type { AgentPlugin } from "../src/plugins/types.js";

describe("Sub-Agent Derivation (SubAgentManager + spawn_subagent / spawn_subagents)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("spawns an isolated read-only research sub-agent via tool call, tracks lineage, and emits events", async () => {
    const homeDir = makeTempDir("acode-sub-home-");
    const wsRoot = makeTempDir("acode-sub-ws-");
    writeFileSync(join(wsRoot, "notes.txt"), "SECRET_LINE=42\n", "utf8");

    let childToolNames: string[] = [];
    let parentCallCount = 0;

    const routerProvider: LLMProvider = {
      name: "mock",
      protocol: "mock",
      async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        const isChild = (req.systemSegments ?? []).some((s) =>
          s.text.includes("# Sub-Agent Execution Context"),
        );

        if (isChild) {
          childToolNames = (req.tools ?? []).map((t) => t.name);
          const hasToolResult = req.messages.some((m) => m.role === "tool");
          if (!hasToolResult) {
            yield {
              type: "tool_call_complete",
              id: "child_tc_read",
              name: "read",
              arguments: { path: "notes.txt" },
            };
            yield { type: "done", stopReason: "tool_use" };
          } else {
            yield { type: "text_delta", delta: "Found SECRET_LINE=42 in notes.txt." };
            yield {
              type: "done",
              stopReason: "stop",
              usage: { inputTokens: 30, outputTokens: 12, totalTokens: 42 },
            };
          }
          return;
        }

        // Parent agent flow
        parentCallCount++;
        if (parentCallCount === 1) {
          yield {
            type: "tool_call_complete",
            id: "parent_tc_sub",
            name: "spawn_subagent",
            arguments: {
              role: "research",
              task: "Read notes.txt and report the value of SECRET_LINE",
              contextSummary: "Looking for config value in workspace",
            },
          };
          yield { type: "done", stopReason: "tool_use" };
        } else {
          yield { type: "text_delta", delta: "Sub-agent reported SECRET_LINE=42." };
          yield { type: "done", stopReason: "stop" };
        }
      },
    };

    const mockPlugin: AgentPlugin = {
      name: "mock-provider",
      setup(api) {
        api.registerProvider("mock", routerProvider);
      },
    };

    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      overrides: {
        defaultProvider: "mock",
        defaultModel: "mock-main",
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config,
      plugins: [builtinCommandsPlugin, mockPlugin],
      connectMcp: false,
    });

    const events: AgentEvent[] = [];
    runtime.eventBus.subscribe((ev) => {
      events.push(ev);
    });

    try {
      await runtime.prompt("Delegate reading notes.txt to a research sub-agent");

      // Research sub-agent must be strictly read-only (no write/edit/bash/spawn_subagent)
      expect(childToolNames).toContain("read");
      expect(childToolNames).toContain("grep");
      expect(childToolNames).not.toContain("write");
      expect(childToolNames).not.toContain("edit");
      expect(childToolNames).not.toContain("bash");
      expect(childToolNames).not.toContain("spawn_subagent");

      // Parent EventBus received subagent_start and subagent_end
      const startEv = events.find((e) => e.type === "subagent_start");
      const endEv = events.find((e) => e.type === "subagent_end");
      expect(startEv?.type === "subagent_start" && startEv.role).toBe("research");
      expect(startEv?.type === "subagent_start" && startEv.depth).toBe(1);
      expect(endEv?.type === "subagent_end" && endEv.stopReason).toBe("stop");

      // Lineage persisted in SQLite & JSONL
      const subs = runtime.listSubAgents();
      expect(subs).toHaveLength(1);
      const sub = subs[0];
      expect(sub?.sessionId).toMatch(/^sub_/);
      expect(sub?.parentSessionId).toBe(runtime.getSessionInfo().sessionId);
      expect(sub?.depth).toBe(1);
      expect(sub?.role).toBe("research");
      if (sub) {
        expect(runtime.repo.getJsonlStore(sub.sessionId).exists()).toBe(true);
      }

      // /subagents command reports the child session
      const cmdOut: string[] = [];
      await runtime.runCommand("/subagents", (m) => cmdOut.push(m));
      expect(cmdOut.join("\n")).toContain("role=research, depth=1");
    } finally {
      await runtime.dispose();
    }
  });

  it("runs spawn_subagents in parallel with bounded maxConcurrent and supports model overrides", async () => {
    const homeDir = makeTempDir("acode-sub-par-home-");
    const wsRoot = makeTempDir("acode-sub-par-ws-");

    let inFlight = 0;
    let peakInFlight = 0;
    const seenModels: string[] = [];

    const delayedProvider: LLMProvider = {
      name: "fast",
      protocol: "mock",
      async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        seenModels.push(req.model);
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 35));
        inFlight--;
        const promptBlock = req.messages[0]?.content[0];
        const taskText = promptBlock?.type === "text" ? promptBlock.text : "";
        yield { type: "text_delta", delta: `Result for ${taskText}` };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const plugin: AgentPlugin = {
      name: "fast-provider",
      setup(api) {
        api.registerProvider("fast", delayedProvider);
      },
    };

    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      overrides: {
        defaultProvider: "fast",
        defaultModel: "main-model",
        subAgents: {
          enabled: true,
          maxDepth: 2,
          maxConcurrent: 2,
          defaultMaxInnerSteps: 10,
          defaultMaxToolCallsPerTurn: 0,
        },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config,
      plugins: [plugin],
      connectMcp: false,
    });

    try {
      const results = await runtime.spawnSubAgentsParallel([
        { task: "Task-A", role: "research", provider: "fast", model: "mini-1" },
        { task: "Task-B", role: "research", provider: "fast", model: "mini-2" },
        { task: "Task-C", role: "worker", provider: "fast", model: "mini-3" },
        { task: "Task-D", role: "worker", provider: "fast", model: "mini-4" },
      ]);

      expect(peakInFlight).toBeLessThanOrEqual(2);
      expect(results.map((r) => r.output)).toEqual([
        "Result for Task-A",
        "Result for Task-B",
        "Result for Task-C",
        "Result for Task-D",
      ]);
      expect(seenModels.sort()).toEqual(["mini-1", "mini-2", "mini-3", "mini-4"]);
      expect(runtime.listSubAgents()).toHaveLength(4);
    } finally {
      await runtime.dispose();
    }
  });

  it("enforces maxDepth recursion guard and cascades parent AbortSignal", async () => {
    const homeDir = makeTempDir("acode-sub-guard-home-");
    const wsRoot = makeTempDir("acode-sub-guard-ws-");

    let depth1Tools: string[] = [];

    const mockProvider: LLMProvider = {
      name: "mock",
      protocol: "mock",
      async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        depth1Tools = (req.tools ?? []).map((t) => t.name);
        yield { type: "text_delta", delta: "ok" };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      overrides: {
        defaultProvider: "mock",
        defaultModel: "mock-1",
        subAgents: {
          enabled: true,
          maxDepth: 1,
          maxConcurrent: 2,
          defaultMaxInnerSteps: 5,
          defaultMaxToolCallsPerTurn: 0,
        },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config,
      plugins: [
        {
          name: "mock",
          setup(api) {
            api.registerProvider("mock", mockProvider);
          },
        },
      ],
      connectMcp: false,
    });

    try {
      // Depth-1 worker should NOT receive spawn_subagent when maxDepth === 1
      await runtime.spawnSubAgent({ task: "Depth 1 work", role: "worker" });
      expect(depth1Tools).not.toContain("spawn_subagent");
      expect(depth1Tools).not.toContain("spawn_subagents");

      // Direct attempt at depth > maxDepth throws cleanly
      await expect(
        runtime.subAgentManager.spawn(
          { task: "Too deep" },
          {
            parentSessionId: runtime.getSessionInfo().sessionId,
            parentDepth: 1,
            defaultProvider: "mock",
            defaultModel: "mock-1",
          },
        ),
      ).rejects.toThrow(/Maximum sub-agent nesting depth/);

      // Pre-aborted parent signal stops sub-agent immediately with stopReason="aborted"
      const abortController = new AbortController();
      abortController.abort();
      const abortedRes = await runtime.spawnSubAgent({
        task: "Should abort immediately",
        signal: abortController.signal,
      });
      expect(abortedRes.stopReason).toBe("aborted");
    } finally {
      await runtime.dispose();
    }
  });

  it("resolves sub-agent provider, model, and thinkingLevel from config defaults, per-role overrides, and env vars", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "acode-subagent-cfg-"));
    tempDirs.push(tmpBase);

    const observed: Array<{ model: string; thinkingLevel?: string }> = [];
    const mockProvider: LLMProvider = {
      name: "mock-sub-cfg",
      protocol: "openai-compat",
      async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        observed.push({ model: req.model, thinkingLevel: req.thinkingLevel });
        yield { type: "text_delta", delta: `done:${req.model}` };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const mockPlugin: AgentPlugin = {
      name: "mock-sub-cfg-plugin",
      setup(api) {
        api.registerProvider("mock-sub-cfg", mockProvider);
      },
    };

    const config = loadConfig({
      workspaceRoot: tmpBase,
      homeDir: join(tmpBase, "home"),
      env: {
        ACODE_SUBAGENT_MODEL: "env-default-model",
        ACODE_SUBAGENT_THINKING: "low",
      },
      overrides: {
        defaultProvider: "mock-sub-cfg",
        defaultModel: "parent-model",
        subAgents: {
          roles: {
            research: {
              model: "fast-research-model",
              thinkingLevel: "off",
            },
            worker: {
              model: "strong-worker-model",
              thinkingLevel: "high",
            },
          },
        },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: tmpBase,
      config,
      plugins: [mockPlugin],
      connectMcp: false,
    });

    try {
      // 1. Custom role without role override -> uses subAgents.defaultModel & defaultThinkingLevel from env/config
      const customRes = await runtime.spawnSubAgent({
        task: "Check something",
        role: "reviewer",
      });
      expect(customRes.model).toBe("env-default-model");
      expect(observed.at(-1)).toEqual({ model: "env-default-model", thinkingLevel: "low" });

      // 2. Role with explicit config override ("research") -> uses role model & thinkingLevel
      const researchRes = await runtime.spawnSubAgent({
        task: "Inspect repo",
        role: "research",
      });
      expect(researchRes.model).toBe("fast-research-model");
      expect(observed.at(-1)).toEqual({ model: "fast-research-model", thinkingLevel: "off" });

      // 3. Role with explicit config override ("worker")
      const workerRes = await runtime.spawnSubAgent({
        task: "Implement fix",
        role: "worker",
      });
      expect(workerRes.model).toBe("strong-worker-model");
      expect(observed.at(-1)).toEqual({ model: "strong-worker-model", thinkingLevel: "high" });

      // 4. Per-call explicit override beats role & global defaults
      const explicitRes = await runtime.spawnSubAgent({
        task: "Override once",
        role: "worker",
        model: "one-off-model",
        thinkingLevel: "medium",
      });
      expect(explicitRes.model).toBe("one-off-model");
      expect(observed.at(-1)).toEqual({ model: "one-off-model", thinkingLevel: "medium" });
    } finally {
      await runtime.dispose();
    }
  });
});
