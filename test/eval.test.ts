import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { EvalsConfigSchema } from "../src/config/types.js";
import {
  compareEvalReports,
  createEvalTools,
  describeSuite,
  type EvalSuiteInput,
  EvalSuiteSchema,
  EvalTaskSchema,
  formatEvalReport,
  loadEvalSuite,
  runEvalSuite,
  toWorkspaceRelative,
} from "../src/core/eval.js";
import { createRuntimeContainer } from "../src/core/runtime-container.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { ToolExecutionContext } from "../src/core/types.js";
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

/**
 * Scripted provider: the eval harness must be judged on its own plumbing, so the model
 * is faked. Each script entry is one assistant step.
 */
type ScriptStep = { tool: string; args: Record<string, unknown> } | { text: string };

function scriptedProvider(script: ScriptStep[], name = "mock-eval"): LLMProvider {
  let step = 0;
  return {
    name,
    protocol: "openai-compat",
    async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
      const current = script[step] ?? { text: "done" };
      step += 1;
      if ("tool" in current) {
        yield {
          type: "tool_call_complete",
          id: `call_${step}`,
          name: current.tool,
          arguments: current.args,
        };
        yield {
          type: "done",
          stopReason: "tool_use",
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        };
        return;
      }
      yield { type: "text_delta", delta: current.text };
      yield {
        type: "done",
        stopReason: "stop",
        usage: { inputTokens: 150, outputTokens: 30, cacheReadTokens: 400, totalTokens: 180 },
      };
    },
  };
}

function toolCtx(workspaceRoot: string): ToolExecutionContext {
  return {
    sessionId: "s",
    workspaceId: "w",
    workspaceRoot,
    scratchDir: workspaceRoot,
    signal: new AbortController().signal,
  };
}

function baseConfig(workspaceRoot: string, homeDir: string) {
  return loadConfig({
    workspaceRoot,
    homeDir,
    overrides: { defaultProvider: "mock-eval", defaultModel: "mock-m1" },
  });
}

describe("Eval harness (comparison tier of the self-iteration loop)", () => {
  describe("suite loading", () => {
    it("validates suites and rejects malformed check types", () => {
      const suite = EvalSuiteSchema.parse({
        name: "demo",
        tasks: [{ id: "t1", prompt: "do it", checks: [{ type: "file_exists", path: "a.txt" }] }],
      });
      expect(suite.tasks).toHaveLength(1);
      // setup/checks default so tiny suites stay terse
      const minimal = EvalTaskSchema.parse({ id: "t2", prompt: "go" });
      expect(minimal.setup).toEqual({});
      expect(minimal.checks).toEqual([]);

      expect(() =>
        EvalSuiteSchema.parse({
          name: "bad",
          tasks: [{ id: "x", prompt: "p", checks: [{ type: "nope" }] }],
        }),
      ).toThrow();
    });

    it("loads the bundled smoke suite from disk", () => {
      const suite = loadEvalSuite("evals/smoke.json");
      expect(suite.name).toBe("acode-smoke");
      expect(suite.tasks.length).toBeGreaterThanOrEqual(5);
      const ids = suite.tasks.map((t) => t.id);
      expect(ids).toContain("create-new-file");
      expect(new Set(ids).size).toBe(ids.length);
      expect(describeSuite(suite)).toContain("check:");
    });

    it("resolves setup paths relative to the workspace without escaping it", () => {
      expect(toWorkspaceRelative(process.cwd(), "src/a.ts")).toBe(join("src", "a.ts"));
      // An absolute target outside the workspace always resolves to a parent-relative path.
      expect(toWorkspaceRelative(process.cwd(), resolve(process.cwd(), "..", "outside.txt"))).toBe(
        "..".concat(sep, "outside.txt"),
      );
    });
  });

  describe("task execution & deterministic checks", () => {
    it("passes a task whose scripted steps satisfy every check", async () => {
      const homeDir = makeTempDir("acode-eval-home-");
      const ws = makeTempDir("acode-eval-ws-");
      const suite: EvalSuiteInput = {
        name: "write-file",
        tasks: [
          {
            id: "writes-hello",
            setup: { "README.md": "# Demo\n" },
            prompt: "create hello.txt",
            checks: [
              { type: "file_exists", path: "hello.txt" },
              { type: "file_contains", path: "hello.txt", text: "hello world" },
              { type: "tool_called", tool: "write" },
              { type: "max_tool_errors", max: 0 },
            ],
          },
        ],
      };

      const report = await runEvalSuite({
        suite,
        provider: scriptedProvider([
          { tool: "write", args: { path: "hello.txt", content: "hello world" } },
          { text: "created" },
        ]),
        model: "mock-m1",
        config: baseConfig(ws, homeDir),
      });

      expect(report.passed).toBe(1);
      expect(report.failed).toBe(0);
      expect(report.passRate).toBe(1);
      expect(report.tasks[0]?.checks.every((c) => c.passed)).toBe(true);
      // Metrics come from the trace produced by the isolated runtime.
      expect(report.tasks[0]?.metrics?.toolCalls).toBe(1);
      expect(report.tasks[0]?.metrics?.turns).toBe(1);
    }, 60_000);

    it("fails a task when a check does not hold and reports which one", async () => {
      const homeDir = makeTempDir("acode-eval-home-fail-");
      const ws = makeTempDir("acode-eval-ws-fail-");
      const suite: EvalSuiteInput = {
        name: "missing-write",
        tasks: [
          {
            id: "should-write",
            prompt: "create answer.txt",
            checks: [
              { type: "file_exists", path: "answer.txt", description: "agent created answer.txt" },
              { type: "tool_called", tool: "write" },
            ],
          },
        ],
      };

      const report = await runEvalSuite({
        suite,
        // Model only reads; it never writes.
        provider: scriptedProvider([{ text: "I would rather not" }]),
        model: "mock-m1",
        config: baseConfig(ws, homeDir),
      });

      expect(report.passed).toBe(0);
      expect(report.failed).toBe(1);
      expect(report.passRate).toBe(0);
      const failed = report.tasks[0]?.checks.filter((c) => !c.passed) ?? [];
      expect(failed.length).toBe(2);
      expect(failed[0]?.description).toBe("agent created answer.txt");

      const rendered = formatEvalReport(report);
      expect(rendered).toContain("should-write");
      expect(rendered).toContain("FAIL");
      expect(rendered).toContain("✗ agent created answer.txt");
    }, 60_000);

    it("isolates tasks: each runs in its own workspace so setup never leaks", async () => {
      const homeDir = makeTempDir("acode-eval-home-iso-");
      const ws = makeTempDir("acode-eval-ws-iso-");
      const suite: EvalSuiteInput = {
        name: "isolation",
        tasks: [
          {
            id: "task-a",
            setup: { "only-in-a.txt": "A\n" },
            prompt: "read only-in-a.txt",
            checks: [{ type: "file_exists", path: "only-in-a.txt" }],
          },
          {
            id: "task-b",
            prompt: "nothing to do",
            checks: [
              // File seeded for task A must not exist in task B's workspace.
              { type: "file_absent", path: "only-in-a.txt" },
            ],
          },
        ],
      };

      const report = await runEvalSuite({
        suite,
        provider: scriptedProvider([
          { tool: "read", args: { path: "only-in-a.txt" } },
          { text: "ok" },
        ]),
        model: "mock-m1",
        config: baseConfig(ws, homeDir),
      });

      expect(report.total).toBe(2);
      expect(report.tasks[0]?.passed).toBe(true);
      expect(report.tasks[1]?.passed).toBe(true);
    }, 90_000);

    it("honors `only` filtering and `skip`", async () => {
      const homeDir = makeTempDir("acode-eval-home-only-");
      const ws = makeTempDir("acode-eval-ws-only-");
      const suite: EvalSuiteInput = EvalSuiteSchema.parse({
        name: "filtering",
        tasks: [
          { id: "run-me", prompt: "hi", checks: [] },
          { id: "not-run", prompt: "hi", checks: [] },
          { id: "skipped", prompt: "hi", checks: [], skip: true },
        ],
      });

      const report = await runEvalSuite({
        suite,
        provider: scriptedProvider([{ text: "ok" }]),
        model: "mock-m1",
        config: baseConfig(ws, homeDir),
        only: ["run-me", "skipped"],
      });

      expect(report.tasks.map((t) => t.id)).toEqual(["run-me", "skipped"]);
      expect(report.skipped).toBe(1);
      // Skipped tasks do not drag the pass rate down.
      expect(report.passRate).toBe(1);
    }, 60_000);

    it("survives a task that throws instead of aborting the suite", async () => {
      const homeDir = makeTempDir("acode-eval-home-throw-");
      const ws = makeTempDir("acode-eval-ws-throw-");
      const throwing: LLMProvider = {
        name: "mock-eval",
        protocol: "openai-compat",
        // biome-ignore lint/correctness/useYield: intentionally throws before any yield
        async *stream(): AsyncIterable<LLMStreamEvent> {
          throw new Error("provider exploded");
        },
      };

      const suite: EvalSuiteInput = EvalSuiteSchema.parse({
        name: "resilience",
        tasks: [
          { id: "boom", prompt: "hi", checks: [{ type: "file_exists", path: "x" }] },
          { id: "after", prompt: "hi", checks: [{ type: "file_absent", path: "x" }] },
        ],
      });

      const report = await runEvalSuite({
        suite,
        provider: throwing,
        model: "mock-m1",
        config: baseConfig(ws, homeDir),
      });

      expect(report.total).toBe(2);
      expect(report.tasks[1]).toBeDefined();
      expect(report.tasks[0]?.passed).toBe(false);
    }, 90_000);

    it("persists per-run JSON reports when outputDir is set", async () => {
      const homeDir = makeTempDir("acode-eval-home-out-");
      const ws = makeTempDir("acode-eval-ws-out-");
      const outDir = makeTempDir("acode-eval-out-");

      const report = await runEvalSuite({
        suite: EvalSuiteSchema.parse({
          name: "persist me",
          tasks: [{ id: "one", prompt: "hi", checks: [] }],
        }),
        provider: scriptedProvider([{ text: "ok" }]),
        model: "mock-m1",
        config: baseConfig(ws, homeDir),
        outputDir: outDir,
      });

      expect(existsSync(outDir)).toBe(true);
      const files = readdirSync(outDir);
      expect(files.length).toBe(1);
      const written = readFileSync(join(outDir, files[0] as string), "utf8");
      const parsed = JSON.parse(written) as { suite: string; passRate: number };
      expect(parsed.suite).toBe("persist me");
      expect(parsed.passRate).toBe(report.passRate);
    }, 60_000);
  });

  describe("report comparison", () => {
    const makeReport = (passRate: number, ids: { id: string; passed: boolean }[]) => ({
      suite: "s",
      startedAt: "2026-01-01T00:00:00.000Z",
      durationMs: 1000,
      total: ids.length,
      passed: ids.filter((i) => i.passed).length,
      failed: ids.filter((i) => !i.passed).length,
      skipped: 0,
      passRate,
      tasks: ids.map((i) => ({
        id: i.id,
        skipped: false,
        passed: i.passed,
        durationMs: 10,
        checks: [],
        failedChecks: i.passed ? 0 : 1,
      })),
      aggregate: {
        avgTurns: 1,
        avgToolCalls: 2,
        avgToolErrorRate: 0.1,
        totalInputTokens: 100,
        totalOutputTokens: 20,
        avgCacheHitRatio: 0.5,
      },
    });

    it("identifies regressions and newly fixed tasks", () => {
      const before = makeReport(1 / 3, [
        { id: "a", passed: true },
        { id: "b", passed: false },
        { id: "c", passed: false },
      ]);
      const after = makeReport(2 / 3, [
        { id: "a", passed: false },
        { id: "b", passed: true },
        { id: "c", passed: false },
      ]);

      const diff = compareEvalReports(before, after);
      expect(diff.regressions).toEqual(["a"]);
      expect(diff.fixed).toEqual(["b"]);
      expect(diff.stillFailing).toEqual(["c"]);
      expect(diff.passRateDelta).toBeCloseTo(1 / 3, 5);
      expect(diff.summary).toContain("regressions: a");
      expect(diff.summary).toContain("fixed: b");
    });

    it("reports no verdict changes for identical runs", () => {
      const report = makeReport(1, [{ id: "a", passed: true }]);
      const diff = compareEvalReports(report, report);
      expect(diff.regressions).toEqual([]);
      expect(diff.fixed).toEqual([]);
      expect(diff.summary).toContain("no task-level verdict changes");
    });
  });

  describe("eval_run tool", () => {
    it("is gated behind evals.enabled", async () => {
      const homeDir = makeTempDir("acode-eval-home-tool-");
      const ws = makeTempDir("acode-eval-ws-tool-");
      writeFileSync(
        join(ws, "suite.json"),
        JSON.stringify({ name: "t", tasks: [{ id: "x", prompt: "hi", checks: [] }] }),
        "utf8",
      );
      const config = loadConfig({
        workspaceRoot: ws,
        homeDir,
        overrides: { defaultProvider: "mock-eval", defaultModel: "mock-m1" },
      });

      const [disabledTool] = createEvalTools({
        workspaceRoot: ws,
        config,
        resolveProvider: () => scriptedProvider([{ text: "ok" }]),
      });
      const disabled = await disabledTool?.execute({ suitePath: "suite.json" }, toolCtx(ws));
      expect(disabled?.isError).toBe(true);
      expect(disabled?.content).toContain("disabled");

      const enabledConfig = loadConfig({
        workspaceRoot: ws,
        homeDir,
        overrides: {
          defaultProvider: "mock-eval",
          defaultModel: "mock-m1",
          evals: EvalsConfigSchema.parse({ enabled: true }),
        },
      });
      const [tool] = createEvalTools({
        workspaceRoot: ws,
        config: enabledConfig,
        resolveProvider: () => scriptedProvider([{ text: "ok" }]),
      });

      const missing = await tool?.execute({ suitePath: "nope.json" }, toolCtx(ws));
      expect(missing?.isError).toBe(true);
      expect(missing?.content).toContain("not found");

      const ran = await tool?.execute({ suitePath: "suite.json" }, toolCtx(ws));
      expect(ran?.details?.passed).toBe(1);
      expect(ran?.content).toContain("Eval suite");
    }, 60_000);

    it("is only registered when evals.enabled is true", async () => {
      const homeDir = makeTempDir("acode-eval-home-reg-");
      const ws = makeTempDir("acode-eval-ws-reg-");

      const offContainer = await createRuntimeContainer({
        workspaceRoot: ws,
        homeDir,
        config: loadConfig({
          workspaceRoot: ws,
          homeDir,
          overrides: {
            defaultProvider: "mock-eval",
            defaultModel: "mock-m1",
            providers: { "mock-eval": { protocol: "openai-compat", models: ["mock-m1"] } },
          },
        }),
        connectMcp: false,
        syncRemoteModels: false,
      });
      try {
        expect(offContainer.toolRegistry.get("eval_run")).toBeUndefined();
        // Tracing is on by default so the measurement tool is always available.
        expect(offContainer.toolRegistry.get("trace_summary")).toBeDefined();
      } finally {
        await offContainer.backgroundProcesses.stopAll();
        offContainer.sqlite.close();
      }
    });
  });

  describe("integration with a real runtime", () => {
    it("exposes eval_run on the tool registry and runs through SessionRuntime", async () => {
      const homeDir = makeTempDir("acode-eval-home-int-");
      const ws = makeTempDir("acode-eval-ws-int-");
      writeFileSync(
        join(ws, "suite.json"),
        JSON.stringify({
          name: "int",
          tasks: [
            {
              id: "writes",
              prompt: "write hi.txt",
              checks: [{ type: "file_exists", path: "hi.txt" }],
            },
          ],
        }),
        "utf8",
      );

      const config = loadConfig({
        workspaceRoot: ws,
        homeDir,
        overrides: {
          defaultProvider: "mock-eval",
          defaultModel: "mock-m1",
          evals: EvalsConfigSchema.parse({ enabled: true }),
        },
      });

      const runtime = await SessionRuntime.create({
        workspaceRoot: ws,
        homeDir,
        config,
        connectMcp: false,
        syncRemoteModels: false,
        plugins: [
          {
            name: "p",
            setup: (api) => api.registerProvider("mock-eval", scriptedProvider([{ text: "ok" }])),
          },
        ],
      });

      try {
        const tool = runtime.toolRegistry.get("eval_run");
        expect(tool).toBeDefined();
        expect(tool?.category).toBe("execute");

        const ctx: ToolExecutionContext = {
          sessionId: runtime.getSessionInfo().sessionId,
          workspaceId: runtime.workspace.workspaceId,
          workspaceRoot: ws,
          scratchDir: ws,
          signal: new AbortController().signal,
        };
        const result = await tool?.execute({ suitePath: "suite.json" }, ctx);
        // The scripted provider never writes, so the task fails — but the plumbing works.
        expect(result?.details?.failed).toBe(1);
        expect(result?.content).toContain("writes");
      } finally {
        await runtime.dispose();
      }
    }, 90_000);
  });
});
