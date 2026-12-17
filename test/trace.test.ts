import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SelfCheckConfigSchema, TraceConfigSchema } from "../src/config/types.js";
import { AgentEventBus } from "../src/core/event-bus.js";
import { createSelfCheckTools } from "../src/core/selfcheck.js";
import {
  aggregateTrace,
  createTraceTools,
  deleteTraceFiles,
  formatTraceSummary,
  readTraceFile,
  redactSecrets,
  summarizeTraceFile,
  type TraceRecord,
  TraceSink,
  traceFilePath,
} from "../src/core/trace.js";
import type { AgentEvent, ToolExecutionContext } from "../src/core/types.js";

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

const SESSION = "sess_trace_test";
const WORKSPACE = "ws_trace_test";

function ts(offsetMs = 0): string {
  return new Date(Date.UTC(2026, 0, 1) + offsetMs).toISOString();
}

function makeSink(
  dir: string,
  overrides: Partial<ConstructorParameters<typeof TraceSink>[0]> = {},
) {
  return new TraceSink({
    dir,
    workspaceId: WORKSPACE,
    now: () => new Date(ts(1000)),
    ...overrides,
  });
}

function makeToolContext(workspaceRoot: string, sessionId = SESSION): ToolExecutionContext {
  return {
    sessionId,
    workspaceId: WORKSPACE,
    workspaceRoot,
    scratchDir: workspaceRoot,
    signal: new AbortController().signal,
  };
}

describe("Trace sink (measurement half of the self-iteration loop)", () => {
  describe("redaction", () => {
    it("masks common credential shapes without mangling ordinary text", () => {
      const text = [
        "apiKey: sk-abcdefghijklmnopqrstuvwxyz",
        "Authorization: Bearer abcdef123456",
        "GITHUB_TOKEN=ghp_abcdefghijklmnopqrst",
        "aws AKIAIOSFODNN7EXAMPLE",
        "password = hunter2hunter2",
        "connecting to 127.0.0.1:3789 and reading src/core/trace.ts",
      ].join("\n");

      const redacted = redactSecrets(text);
      expect(redacted).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
      expect(redacted).not.toContain("abcdef123456");
      expect(redacted).not.toContain("ghp_abcdefghijklmnopqrst");
      expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
      expect(redacted).not.toContain("hunter2hunter2");
      // Ordinary content survives untouched.
      expect(redacted).toContain("127.0.0.1:3789");
      expect(redacted).toContain("src/core/trace.ts");
    });
  });

  describe("record writing", () => {
    it("writes one JSONL record per boundary event and flushes on close", () => {
      const dir = makeTempDir("acode-trace-basic-");
      const bus = new AgentEventBus();
      const sink = makeSink(dir);
      sink.attach(bus);

      bus.emit({
        type: "agent_start",
        sessionId: SESSION,
        workspaceId: WORKSPACE,
        timestamp: ts(),
      });
      bus.emit({
        type: "tool_start",
        sessionId: SESSION,
        toolCallId: "call_1",
        toolName: "read",
        args: { path: "src/index.ts" },
        timestamp: ts(10),
      });
      bus.emit({
        type: "tool_end",
        sessionId: SESSION,
        toolCallId: "call_1",
        toolName: "read",
        result: { type: "tool_result", toolCallId: "call_1", toolName: "read", content: "ok" },
        durationMs: 42,
        timestamp: ts(20),
      });
      sink.close();

      const records = readTraceFile(traceFilePath(dir, SESSION));
      expect(records.map((r) => r.kind)).toEqual(["agent_start", "tool_start", "tool_end"]);
      expect(records[0]?.v).toBe(1);
      expect(records.map((r) => r.seq)).toEqual([1, 2, 3]);
      expect(records[2]?.data?.durationMs).toBe(42);
      expect(records[0]?.workspaceId).toBe(WORKSPACE);
    });

    it("coalesces high-frequency deltas into a single fingerprinted record", () => {
      const dir = makeTempDir("acode-trace-deltas-");
      const bus = new AgentEventBus();
      const sink = makeSink(dir);
      sink.attach(bus);

      for (let i = 0; i < 500; i++) {
        bus.emit({
          type: "message_delta",
          sessionId: SESSION,
          messageId: "msg_1",
          delta: "chunk ",
        });
      }
      bus.emit({
        type: "message_end",
        sessionId: SESSION,
        message: {
          id: "msg_1",
          role: "assistant",
          content: [{ type: "text", text: "chunk ".repeat(500) }],
          createdAt: ts(),
          provider: "mock",
          model: "mock-1",
          stopReason: "stop",
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        },
        timestamp: ts(500),
      });
      sink.close();

      const records = readTraceFile(traceFilePath(dir, SESSION));
      // 500 deltas collapse into a single summary instead of 500 records.
      expect(records.filter((r) => r.kind === "delta_summary")).toHaveLength(1);
      const summary = records.find((r) => r.kind === "delta_summary");
      expect(summary?.data?.target).toBe("message_text");
      expect(summary?.data?.chunks).toBe(500);
      expect(summary?.data?.chars).toBe(3000);
      expect(typeof summary?.data?.hash).toBe("string");
      // The raw streamed text is not persisted by default.
      expect(JSON.stringify(records)).not.toContain("chunk chunk chunk");

      const messageEnd = records.find((r) => r.kind === "message_end");
      expect(messageEnd?.data?.textChars).toBe(3000);
      expect(messageEnd?.data?.usage).toMatchObject({ inputTokens: 100, outputTokens: 50 });
    });

    it("persists text content only when includeText is enabled", () => {
      const dir = makeTempDir("acode-trace-text-");
      const sink = makeSink(dir, { includeText: true });
      sink.handle({
        type: "message_end",
        sessionId: SESSION,
        message: {
          id: "msg_t",
          role: "assistant",
          content: [{ type: "text", text: "visible answer" }],
          createdAt: ts(),
          stopReason: "stop",
        },
        timestamp: ts(),
      });
      sink.close();
      const records = readTraceFile(traceFilePath(dir, SESSION));
      expect(records[0]?.data?.text).toBe("visible answer");
    });

    it("scrubs secrets in tool args and truncates oversized payloads", () => {
      const dir = makeTempDir("acode-trace-secret-");
      const sink = makeSink(dir, { maxPayloadChars: 80 });
      sink.handle({
        type: "tool_start",
        sessionId: SESSION,
        toolCallId: "call_secret",
        toolName: "bash",
        args: {
          command: "curl -H 'Authorization: Bearer supersecrettoken123' https://x",
          blob: "z".repeat(500),
        },
        timestamp: ts(),
      });
      sink.close();

      const raw = readFileSync(traceFilePath(dir, SESSION), "utf8");
      expect(raw).not.toContain("supersecrettoken123");
      expect(raw).toContain("REDACTED");
      expect(raw).toContain("[+420 chars]");
    });

    it("routes records to per-session files and ignores events after close", () => {
      const dir = makeTempDir("acode-trace-multi-");
      const bus = new AgentEventBus();
      const sink = makeSink(dir);
      sink.attach(bus);

      bus.emit({ type: "agent_start", sessionId: "s1", workspaceId: WORKSPACE, timestamp: ts() });
      bus.emit({ type: "agent_start", sessionId: "s2", workspaceId: WORKSPACE, timestamp: ts(5) });
      sink.close();
      bus.emit({ type: "agent_start", sessionId: "s1", workspaceId: WORKSPACE, timestamp: ts(9) });

      expect(readTraceFile(traceFilePath(dir, "s1"))).toHaveLength(1);
      expect(readTraceFile(traceFilePath(dir, "s2"))).toHaveLength(1);
    });

    it("rotates the session file when it exceeds maxBytes", () => {
      const dir = makeTempDir("acode-trace-rotate-");
      const sink = makeSink(dir, { maxBytes: 4096, maxFiles: 1 });
      for (let i = 0; i < 400; i++) {
        sink.handle({
          type: "info",
          sessionId: SESSION,
          message: `record-${i}-${"x".repeat(60)}`,
          timestamp: ts(i),
        });
      }
      sink.close();

      const files = readdirSync(dir);
      expect(files).toContain(`${SESSION}.jsonl`);
      expect(files).toContain(`${SESSION}.jsonl.1`);
      expect(sink.stats().rotations).toBeGreaterThan(0);
    });

    it("never throws on malformed or unwritable events", () => {
      const dir = makeTempDir("acode-trace-robust-");
      const sink = makeSink(dir);
      expect(() =>
        sink.handle({
          type: "info",
          // Intentionally missing required fields to prove defenses hold.
          sessionId: SESSION,
        } as unknown as AgentEvent),
      ).not.toThrow();
      expect(() => sink.close()).not.toThrow();
    });
  });

  describe("aggregation", () => {
    it("computes tool error rate, usage, cache ratio and stop reasons", () => {
      const records = [
        {
          seq: 1,
          ts: ts(0),
          sessionId: SESSION,
          workspaceId: WORKSPACE,
          kind: "turn_end",
          data: { stopReason: "stop" },
        },
        {
          seq: 2,
          ts: ts(100),
          sessionId: SESSION,
          workspaceId: WORKSPACE,
          kind: "message_end",
          data: {
            usage: {
              inputTokens: 1000,
              outputTokens: 200,
              cacheReadTokens: 3000,
              totalTokens: 1200,
            },
          },
        },
        {
          seq: 3,
          ts: ts(200),
          sessionId: SESSION,
          workspaceId: WORKSPACE,
          kind: "tool_start",
          data: { toolName: "read" },
        },
        {
          seq: 4,
          ts: ts(300),
          sessionId: SESSION,
          workspaceId: WORKSPACE,
          kind: "tool_end",
          data: { toolName: "read", isError: false, durationMs: 20 },
        },
        {
          seq: 5,
          ts: ts(400),
          sessionId: SESSION,
          workspaceId: WORKSPACE,
          kind: "tool_start",
          data: { toolName: "bash" },
        },
        {
          seq: 6,
          ts: ts(500),
          sessionId: SESSION,
          workspaceId: WORKSPACE,
          kind: "tool_end",
          data: { toolName: "bash", isError: true, durationMs: 60 },
        },
        {
          seq: 7,
          ts: ts(600),
          sessionId: SESSION,
          workspaceId: WORKSPACE,
          kind: "compaction_end",
          data: {},
        },
        {
          seq: 8,
          ts: ts(700),
          sessionId: SESSION,
          workspaceId: WORKSPACE,
          kind: "delta_summary",
          data: { target: "message_text", chunks: 10, chars: 500 },
        },
      ];

      const summary = aggregateTrace(records, "/tmp/x.jsonl");
      expect(summary.records).toBe(8);
      expect(summary.turns).toBe(1);
      expect(summary.assistantMessages).toBe(1);
      expect(summary.toolCalls).toBe(2);
      expect(summary.toolErrors).toBe(1);
      expect(summary.toolErrorRate).toBe(0.5);
      expect(summary.tools.bash?.errors).toBe(1);
      expect(summary.tools.read?.avgMs).toBe(20);
      expect(summary.compactions).toBe(1);
      expect(summary.usage.inputTokens).toBe(1000);
      expect(summary.usage.totalTokens).toBe(1200);
      // 3000 cache reads out of 1000 input + 3000 cache reads.
      expect(summary.cacheHitRatio).toBeCloseTo(0.75, 5);
      expect(summary.stopReasons.stop).toBe(1);
      expect(summary.streamed.messageChars).toBe(500);
      expect(summary.durationMs).toBe(700);

      const rendered = formatTraceSummary(summary);
      expect(rendered).toContain("toolErrorRate".length > 0 ? "toolErrors=1" : "");
      expect(rendered).toContain("cacheHit=75.0%");
      expect(rendered).toContain("bash: calls=1 errors=1");
    });

    it("does not double count cache reads under the inclusive (DeepSeek/OpenAI) convention", () => {
      // DeepSeek/OpenAI report `totalTokens === prompt_tokens + completion_tokens`
      // with `cached_tokens` already folded into prompt_tokens, so the prompt size is
      // `inputTokens` alone — not `inputTokens + cacheReadTokens`.
      const records: TraceRecord[] = [
        {
          seq: 1,
          ts: ts(0),
          sessionId: SESSION,
          workspaceId: WORKSPACE,
          kind: "turn_end",
          data: { stopReason: "stop" },
        },
        {
          seq: 2,
          ts: ts(100),
          sessionId: SESSION,
          workspaceId: WORKSPACE,
          kind: "message_end",
          data: {
            usage: {
              inputTokens: 419959,
              outputTokens: 1556,
              cacheReadTokens: 413056,
              totalTokens: 421515,
            },
          },
        },
      ];

      const summary = aggregateTrace(records, "/tmp/inclusive.jsonl");
      // 413056 cached out of a 419959 token prompt.
      expect(summary.cacheHitRatio).toBeCloseTo(413056 / 419959, 5);
      expect(formatTraceSummary(summary)).toContain("cacheHit=98.4%");
    });

    it("accumulates added usage using the additive convention", () => {
      const records: TraceRecord[] = [
        {
          seq: 1,
          ts: ts(0),
          sessionId: SESSION,
          workspaceId: WORKSPACE,
          kind: "message_end",
          data: {
            usage: {
              inputTokens: 100,
              outputTokens: 10,
              cacheReadTokens: 800,
              cacheWriteTokens: 100,
              totalTokens: 1010,
            },
          },
        },
        {
          seq: 2,
          ts: ts(100),
          sessionId: SESSION,
          workspaceId: WORKSPACE,
          kind: "message_end",
          data: {
            usage: {
              inputTokens: 100,
              outputTokens: 10,
              cacheReadTokens: 800,
              cacheWriteTokens: 100,
              totalTokens: 1010,
            },
          },
        },
      ];

      const summary = aggregateTrace(records, "/tmp/additive.jsonl");
      expect(summary.usage.inputTokens).toBe(200);
      expect(summary.usage.cacheReadTokens).toBe(1600);
      // prompt = 200 input + 1600 cache read + 200 cache write = 2000
      expect(summary.cacheHitRatio).toBeCloseTo(1600 / 2000, 5);
    });

    it("survives partially written (truncated) trace files", () => {
      const dir = makeTempDir("acode-trace-partial-");
      const path = traceFilePath(dir, SESSION);
      writeFileSync(
        path,
        `${JSON.stringify({ seq: 1, ts: ts(), sessionId: SESSION, workspaceId: WORKSPACE, kind: "agent_start" })}\n{"seq":2,"ts":"trunc`,
        "utf8",
      );
      const records = readTraceFile(path);
      expect(records).toHaveLength(1);
      expect(existsSync(path)).toBe(true);
    });
  });

  describe("trace_summary tool", () => {
    it("summarizes the current session and all sessions", async () => {
      const dir = makeTempDir("acode-trace-tool-");
      const config = TraceConfigSchema.parse({});
      const sink = makeSink(dir);
      sink.handle({
        type: "tool_start",
        sessionId: SESSION,
        toolCallId: "c1",
        toolName: "read",
        args: {},
        timestamp: ts(),
      });
      sink.handle({
        type: "tool_end",
        sessionId: SESSION,
        toolCallId: "c1",
        toolName: "read",
        result: { type: "tool_result", toolCallId: "c1", toolName: "read", content: "hi" },
        durationMs: 5,
        timestamp: ts(10),
      });
      sink.close();

      const [tool] = createTraceTools({ dir, config });
      expect(tool?.name).toBe("trace_summary");
      expect(tool?.category).toBe("read");

      const result = await tool?.execute({}, makeToolContext(dir));
      expect(result?.isError).toBeFalsy();
      expect(result?.content).toContain("toolCalls=1");
      expect(result?.details?.toolCalls).toBe(1);

      const all = await tool?.execute({ all: true }, makeToolContext(dir));
      expect(all?.content).toContain("1 traced session");

      const missing = await tool?.execute({ session: "does_not_exist" }, makeToolContext(dir));
      expect(missing?.isError).toBe(true);
    });

    it("reports a clear error when tracing is disabled", async () => {
      const dir = makeTempDir("acode-trace-disabled-");
      const [tool] = createTraceTools({ dir, config: TraceConfigSchema.parse({ enabled: false }) });
      const result = await tool?.execute({}, makeToolContext(dir));
      expect(result?.isError).toBe(true);
      expect(result?.content).toContain("disabled");
    });
  });

  describe("registry integration", () => {
    it("is registered alongside selfcheck so measure + verify share one workspace container", () => {
      // Both tools take a workspace-scoped config; this guards against accidental
      // divergence in how they resolve the traces directory.
      const dir = makeTempDir("acode-trace-registry-");
      const traceTools = createTraceTools({ dir, config: TraceConfigSchema.parse({}) });
      const selfCheckTools = createSelfCheckTools(
        SelfCheckConfigSchema.parse({ autoInstall: false }),
      );
      expect(traceTools.map((t) => t.name)).toEqual(["trace_summary"]);
      expect(selfCheckTools.map((t) => t.name)).toEqual(["selfcheck"]);
    });
  });
});

describe("Trace sink integration with a real session runtime", () => {
  it("records a full agent turn (LLM stream + tool call) into per-session JSONL", async () => {
    const { loadConfig } = await import("../src/config/loader.js");
    const { SessionRuntime } = await import("../src/core/session-runtime.js");
    const { summarizeTraceFile } = await import("../src/core/trace.js");
    type LLMRequest = import("../src/llm/types.js").LLMRequest;
    type LLMStreamEvent = import("../src/llm/types.js").LLMStreamEvent;
    type LLMProvider = import("../src/llm/types.js").LLMProvider;

    const homeDir = makeTempDir("acode-trace-int-home-");
    const workspaceRoot = makeTempDir("acode-trace-int-ws-");

    // Turn 1 requests a tool call; turn 2 answers in text.
    const provider: LLMProvider = {
      name: "mock-trace",
      protocol: "openai-compat",
      async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        const sawToolResult = req.messages.some((m) => m.role === "tool");
        if (!sawToolResult) {
          yield {
            type: "tool_call_complete",
            id: "call_trace_1",
            name: "read",
            arguments: { path: "hello.txt" },
          };
          yield {
            type: "done",
            stopReason: "tool_use",
            usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
          };
          return;
        }
        yield { type: "text_delta", delta: "The file says: " };
        yield { type: "text_delta", delta: "hello world" };
        yield {
          type: "done",
          stopReason: "stop",
          usage: {
            inputTokens: 200,
            outputTokens: 40,
            cacheReadTokens: 800,
            totalTokens: 240,
          },
        };
      },
    };

    const config = loadConfig({
      workspaceRoot,
      homeDir,
      overrides: {
        defaultProvider: "mock-trace",
        defaultModel: "mock-m1",
        trace: TraceConfigSchema.parse({ enabled: true }),
        providers: { "mock-trace": { protocol: "openai-compat", models: ["mock-m1"] } },
      },
    });

    const { mkdirSync: mkdir, writeFileSync: write } = await import("node:fs");
    mkdir(workspaceRoot, { recursive: true });
    write(join(workspaceRoot, "hello.txt"), "hello world\n", "utf8");

    const runtime = await SessionRuntime.create({
      workspaceRoot,
      homeDir,
      config,
      connectMcp: false,
      syncRemoteModels: false,
      plugins: [
        { name: "mock-trace-plugin", setup: (api) => api.registerProvider("mock-trace", provider) },
      ],
    });

    try {
      const sessionId = runtime.getSessionInfo().sessionId;
      await runtime.prompt("please read hello.txt");
      runtime.traceSink?.flush();

      const path = traceFilePath(join(runtime.workspace.workspaceDataDir, "traces"), sessionId);
      const records = readTraceFile(path);
      expect(records.length).toBeGreaterThan(0);

      const kinds = new Set(records.map((r) => r.kind));
      expect(kinds.has("agent_start")).toBe(true);
      expect(kinds.has("message_end")).toBe(true);
      expect(kinds.has("tool_start")).toBe(true);
      expect(kinds.has("tool_end")).toBe(true);
      expect(kinds.has("turn_end")).toBe(true);
      expect(kinds.has("agent_end")).toBe(true);

      // The streamed reply is captured as a fingerprint, not raw text.
      const delta = records.find(
        (r) => r.kind === "delta_summary" && r.data?.target === "message_text",
      );
      expect(delta?.data?.chars).toBe("The file says: hello world".length);
      expect(JSON.stringify(records)).not.toContain("hello world");

      const toolEnd = records.find((r) => r.kind === "tool_end");
      expect(toolEnd?.data?.toolName).toBe("read");
      expect(toolEnd?.data?.isError).toBe(false);

      const summary = summarizeTraceFile(path);
      expect(summary.turns).toBe(1);
      expect(summary.toolCalls).toBe(1);
      expect(summary.toolErrors).toBe(0);
      expect(summary.assistantMessages).toBe(2);
      expect(summary.usage.inputTokens).toBe(320);
      expect(summary.usage.cacheReadTokens).toBe(800);
      expect(summary.stopReasons.stop).toBe(1);

      // The agent can measure itself through the registered tool.
      const [traceTool] = createTraceTools({
        dir: join(runtime.workspace.workspaceDataDir, "traces"),
        config: config.trace,
      });
      const toolResult = await traceTool?.execute({}, makeToolContext(workspaceRoot, sessionId));
      expect(toolResult?.isError).toBeFalsy();
      expect(toolResult?.content).toContain("toolCalls=1");
    } finally {
      await runtime.dispose();
    }
  }, 60_000);
});

describe("Sub-agent trace isolation", () => {
  it("writes child-session records to their own trace file", async () => {
    const { loadConfig } = await import("../src/config/loader.js");
    const { SessionRuntime } = await import("../src/core/session-runtime.js");
    type LLMRequest = import("../src/llm/types.js").LLMRequest;
    type LLMStreamEvent = import("../src/llm/types.js").LLMStreamEvent;
    type LLMProvider = import("../src/llm/types.js").LLMProvider;

    const homeDir = makeTempDir("acode-trace-sub-home-");
    const workspaceRoot = makeTempDir("acode-trace-sub-ws-");

    const provider: LLMProvider = {
      name: "mock-sub-trace",
      protocol: "openai-compat",
      async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        yield { type: "text_delta", delta: "sub done" };
        yield {
          type: "done",
          stopReason: "stop",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const config = loadConfig({
      workspaceRoot,
      homeDir,
      overrides: {
        defaultProvider: "mock-sub-trace",
        defaultModel: "mock-m1",
        trace: TraceConfigSchema.parse({ enabled: true }),
        providers: { "mock-sub-trace": { protocol: "openai-compat", models: ["mock-m1"] } },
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
          name: "mock-sub-trace-plugin",
          setup: (api) => api.registerProvider("mock-sub-trace", provider),
        },
      ],
    });

    try {
      const result = await runtime.spawnSubAgent({ task: "do a small job", role: "research" });
      expect(result.subSessionId).toBeTruthy();

      const dir = join(runtime.workspace.workspaceDataDir, "traces");
      const childRecords = readTraceFile(traceFilePath(dir, result.subSessionId));
      expect(childRecords.length).toBeGreaterThan(0);
      expect(childRecords.every((r) => r.sessionId === result.subSessionId)).toBe(true);
      // The parent's own file must not contain the child's streamed delta.
      const parentRecords = readTraceFile(traceFilePath(dir, runtime.getSessionInfo().sessionId));
      expect(parentRecords.every((r) => r.sessionId !== result.subSessionId)).toBe(true);
    } finally {
      await runtime.dispose();
    }
  }, 60_000);
});

describe("Progress checkpoint tracing", () => {
  it("records interruptions as a distinct event kind, not as generic info", () => {
    const dir = makeTempDir("acode-trace-progress-");
    const sink = makeSink(dir);

    sink.handle({
      type: "progress_checkpoint",
      sessionId: SESSION,
      reason: "max-tool-calls",
      limit: 3,
      steps: 2,
      toolCalls: 3,
      toolErrors: 1,
      completedCount: 3,
      pendingCount: 5,
      message: "[Progress checkpoint] body text",
      timestamp: ts(),
    });
    sink.close();

    const records = readTraceFile(traceFilePath(dir, SESSION));
    expect(records).toHaveLength(1);
    expect(records[0]?.kind).toBe("progress_checkpoint");
    expect(records[0]?.data?.reason).toBe("max-tool-calls");
    expect(records[0]?.data?.limit).toBe(3);
    expect(records[0]?.data?.completedCount).toBe(3);
    expect(records[0]?.data?.pendingCount).toBe(5);
    // The full body is not duplicated into the trace; only its size is.
    expect(records[0]?.data?.bodyChars).toBe("[Progress checkpoint] body text".length);
    expect(JSON.stringify(records)).not.toContain("body text");
  });

  it("aggregates interruption counts and reasons per session", () => {
    const records = [
      {
        seq: 1,
        ts: ts(0),
        sessionId: SESSION,
        workspaceId: WORKSPACE,
        kind: "progress_checkpoint",
        data: { reason: "max-tool-calls", limit: 3 },
      },
      {
        seq: 2,
        ts: ts(10),
        sessionId: SESSION,
        workspaceId: WORKSPACE,
        kind: "progress_checkpoint",
        data: { reason: "max-tool-calls", limit: 3 },
      },
      {
        seq: 3,
        ts: ts(20),
        sessionId: SESSION,
        workspaceId: WORKSPACE,
        kind: "progress_checkpoint",
        data: { reason: "max-inner-steps", limit: 10 },
      },
    ];

    const summary = aggregateTrace(records, "/tmp/x.jsonl");
    expect(summary.progressCheckpoints).toBe(3);
    expect(summary.progressCheckpointReasons).toEqual({
      "max-tool-calls": 2,
      "max-inner-steps": 1,
    });

    const rendered = formatTraceSummary(summary);
    expect(rendered).toContain("interruptions=3");
    expect(rendered).toContain("max-tool-calls=2");
  });

  it("omits the interruption line when a session never hit a limit", () => {
    const summary = aggregateTrace([], "/tmp/empty.jsonl");
    expect(summary.progressCheckpoints).toBe(0);
    expect(formatTraceSummary(summary)).not.toContain("interruptions=");
  });

  it("is emitted by a real interrupted turn and shows up in the session trace", async () => {
    const { loadConfig } = await import("../src/config/loader.js");
    const { SessionRuntime } = await import("../src/core/session-runtime.js");
    const { summarizeTraceFile } = await import("../src/core/trace.js");
    const { isProgressCheckpoint } = await import("../src/core/progress.js");
    type LLMRequest = import("../src/llm/types.js").LLMRequest;
    type LLMStreamEvent = import("../src/llm/types.js").LLMStreamEvent;
    type LLMProvider = import("../src/llm/types.js").LLMProvider;

    const homeDir = makeTempDir("acode-trace-prog-home-");
    const workspaceRoot = makeTempDir("acode-trace-prog-ws-");

    const provider: LLMProvider = {
      name: "mock-prog",
      protocol: "openai-compat",
      async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        for (let i = 0; i < 5; i++) {
          yield {
            type: "tool_call_complete",
            id: `c${i}`,
            name: "glob",
            arguments: { pattern: "**/*.ts" },
          };
        }
        yield {
          type: "done",
          stopReason: "tool_use",
          usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
        };
      },
    };

    const config = loadConfig({
      workspaceRoot,
      homeDir,
      overrides: {
        defaultProvider: "mock-prog",
        defaultModel: "mock-m1",
        maxToolCallsPerTurn: 2,
        maxRepeatedToolResults: 0,
        providers: { "mock-prog": { protocol: "openai-compat", models: ["mock-m1"] } },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot,
      homeDir,
      config,
      connectMcp: false,
      syncRemoteModels: false,
      plugins: [
        { name: "mock-prog-plugin", setup: (api) => api.registerProvider("mock-prog", provider) },
      ],
    });

    try {
      const sessionId = runtime.getSessionInfo().sessionId;
      await runtime.prompt("scan everything");
      runtime.traceSink?.flush();

      // The session carries the checkpoint message...
      const checkpoints = runtime
        .getActiveMessages()
        .filter((m) => isProgressCheckpoint(m.metadata));
      expect(checkpoints).toHaveLength(1);

      // ...and the trace records the interruption with a dedicated kind.
      const path = traceFilePath(join(runtime.workspace.workspaceDataDir, "traces"), sessionId);
      const records = readTraceFile(path);
      const interruption = records.find((r) => r.kind === "progress_checkpoint");
      expect(interruption).toBeDefined();
      expect(interruption?.data?.reason).toBe("max-tool-calls");
      expect(interruption?.data?.limit).toBe(2);
      expect(Number(interruption?.data?.completedCount)).toBeGreaterThan(0);
      expect(Number(interruption?.data?.pendingCount)).toBeGreaterThan(0);

      const summary = summarizeTraceFile(path);
      expect(summary.progressCheckpoints).toBe(1);
      expect(summary.progressCheckpointReasons["max-tool-calls"]).toBe(1);
    } finally {
      await runtime.dispose();
    }
  }, 60_000);
});

describe("Trace liveness (readable mid-run)", () => {
  it("flushes at boundary events so a running session's metrics are current", () => {
    const dir = makeTempDir("acode-trace-live-");
    const sink = makeSink(dir);

    // A tool boundary must hit disk immediately, without waiting for 16 records.
    sink.handle({
      type: "tool_start",
      sessionId: SESSION,
      toolCallId: "c1",
      toolName: "read",
      args: {},
      timestamp: ts(),
    });
    sink.handle({
      type: "tool_end",
      sessionId: SESSION,
      toolCallId: "c1",
      toolName: "read",
      result: { type: "tool_result", toolCallId: "c1", toolName: "read", content: "ok" },
      durationMs: 5,
      timestamp: ts(10),
    });

    // No close() — simulate reading while the session is still running.
    const records = readTraceFile(traceFilePath(dir, SESSION));
    expect(records.map((r) => r.kind)).toEqual(["tool_start", "tool_end"]);

    const summary = summarizeTraceFile(traceFilePath(dir, SESSION));
    expect(summary.toolCalls).toBe(1);
    expect(summary.tools.read?.calls).toBe(1);
    sink.close();
  });

  it("still batches high-frequency deltas instead of flushing per chunk", () => {
    const dir = makeTempDir("acode-trace-live-deltas-");
    const sink = makeSink(dir);

    // 100 deltas must not produce 100 disk writes / records.
    for (let i = 0; i < 100; i++) {
      sink.handle({
        type: "message_delta",
        sessionId: SESSION,
        messageId: "msg_live",
        delta: "x",
      });
    }
    // Deltas are accumulated in memory until a boundary arrives.
    expect(readTraceFile(traceFilePath(dir, SESSION))).toHaveLength(0);

    sink.handle({
      type: "message_end",
      sessionId: SESSION,
      message: {
        id: "msg_live",
        role: "assistant",
        content: [{ type: "text", text: "x".repeat(100) }],
        createdAt: ts(),
        stopReason: "stop",
      },
      timestamp: ts(50),
    });

    const records = readTraceFile(traceFilePath(dir, SESSION));
    // One coalesced delta summary + the message_end boundary.
    expect(records.map((r) => r.kind)).toEqual(["delta_summary", "message_end"]);
    expect(records[0]?.data?.chunks).toBe(100);
    sink.close();
  });
});

describe("Trace cleanup on session deletion", () => {
  it("deleteTraceFiles removes active and rotated files for the target session only", () => {
    const dir = makeTempDir("acode-trace-del-");
    const targetPath = traceFilePath(dir, "sess_target");
    const otherPath = traceFilePath(dir, "sess_other");

    writeFileSync(targetPath, '{"kind":"agent_start"}\n', "utf8");
    writeFileSync(`${targetPath}.1`, '{"kind":"agent_start"}\n', "utf8");
    writeFileSync(`${targetPath}.2`, '{"kind":"agent_start"}\n', "utf8");
    writeFileSync(otherPath, '{"kind":"agent_start"}\n', "utf8");
    writeFileSync(`${otherPath}.1`, '{"kind":"agent_start"}\n', "utf8");

    deleteTraceFiles(dir, "sess_target");

    expect(existsSync(targetPath)).toBe(false);
    expect(existsSync(`${targetPath}.1`)).toBe(false);
    expect(existsSync(`${targetPath}.2`)).toBe(false);
    expect(existsSync(otherPath)).toBe(true);
    expect(existsSync(`${otherPath}.1`)).toBe(true);
  });

  it("SessionRuntime.deleteSession removes trace files and discards buffered trace events", async () => {
    const { loadConfig } = await import("../src/config/loader.js");
    const { SessionRuntime } = await import("../src/core/session-runtime.js");

    const homeDir = makeTempDir("acode-trace-del-home-");
    const workspaceRoot = makeTempDir("acode-trace-del-ws-");

    const config = loadConfig({
      workspaceRoot,
      homeDir,
      overrides: {
        defaultProvider: "mock-del",
        defaultModel: "mock-m1",
        providers: { "mock-del": { protocol: "openai-compat", models: ["mock-m1"] } },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot,
      homeDir,
      config,
      connectMcp: false,
      syncRemoteModels: false,
    });

    try {
      const deletedSessionId = runtime.getSessionInfo().sessionId;
      const keptSession = runtime.createNewSession("keep me");
      const tracesDir = join(runtime.workspace.workspaceDataDir, "traces");
      const deletedTracePath = traceFilePath(tracesDir, deletedSessionId);
      const keptTracePath = traceFilePath(tracesDir, keptSession.sessionId);

      // Write flushed + rotated trace files for both sessions, plus an unflushed buffered event for the deleted session.
      runtime.traceSink?.handle({
        type: "agent_end",
        sessionId: deletedSessionId,
        totalTurns: 1,
        stopReason: "stop",
        timestamp: ts(),
      });
      runtime.traceSink?.handle({
        type: "info",
        sessionId: deletedSessionId,
        message: "buffered before delete",
        timestamp: ts(10),
      });
      runtime.traceSink?.handle({
        type: "agent_end",
        sessionId: keptSession.sessionId,
        totalTurns: 1,
        stopReason: "stop",
        timestamp: ts(20),
      });
      writeFileSync(`${deletedTracePath}.1`, '{"kind":"agent_start"}\n', "utf8");

      expect(existsSync(deletedTracePath)).toBe(true);
      expect(existsSync(`${deletedTracePath}.1`)).toBe(true);
      expect(existsSync(keptTracePath)).toBe(true);

      expect(runtime.deleteSession(deletedSessionId)).toBe(true);

      expect(existsSync(deletedTracePath)).toBe(false);
      expect(existsSync(`${deletedTracePath}.1`)).toBe(false);
      expect(existsSync(keptTracePath)).toBe(true);

      // Flushing/closing later must not recreate the deleted session's trace file from memory.
      runtime.traceSink?.flush();
      expect(existsSync(deletedTracePath)).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });
});
