import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentLoop } from "../src/core/agent-loop.js";
import { AgentEventBus } from "../src/core/event-bus.js";
import type { AgentEvent, AgentMessage } from "../src/core/types.js";
import { computeRetryDelayMs, LLMHttpError, parseRetryAfterMs } from "../src/llm/retry.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import { ToolRegistry } from "../src/tools/registry.js";

function createScriptedProvider(
  scripts: Array<(req: LLMRequest) => LLMStreamEvent[]>,
): LLMProvider & { calls: LLMRequest[] } {
  const calls: LLMRequest[] = [];
  let idx = 0;
  return {
    name: "scripted",
    protocol: "mock",
    calls,
    async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
      calls.push(req);
      const script = scripts[idx++];
      if (!script) {
        yield { type: "text_delta", delta: "done" };
        yield { type: "done", stopReason: "stop" };
        return;
      }
      for (const ev of script(req)) {
        yield ev;
      }
    },
  };
}

describe("AgentLoop (pi-style two-layer loop)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "acode-loop-"));
    tempDirs.push(dir);
    return dir;
  }

  it("executes inner loop tool calls and outer loop follow-up turns", async () => {
    const dir = makeTempDir();
    const eventBus = new AgentEventBus();
    const events: AgentEvent[] = [];
    eventBus.subscribe((e) => {
      events.push(e);
    });

    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: "add",
      description: "Add two numbers",
      category: "read",
      parameters: z.object({ a: z.number(), b: z.number() }),
      async execute(args) {
        const a = Number(args.a);
        const b = Number(args.b);
        return { content: String(a + b) };
      },
    });

    const history: AgentMessage[] = [];
    const provider = createScriptedProvider([
      // Turn 1, Step 1: call tool
      () => [
        { type: "thinking_delta", delta: "Computing sum" },
        { type: "tool_call_complete", id: "tc_1", name: "add", arguments: { a: 2, b: 3 } },
        {
          type: "done",
          stopReason: "tool_use",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        },
      ],
      // Turn 1, Step 2: respond using tool output
      () => [
        { type: "text_delta", delta: "The sum is 5." },
        {
          type: "done",
          stopReason: "stop",
          usage: { inputTokens: 20, outputTokens: 6, totalTokens: 26 },
        },
      ],
      // Turn 2 (queued follow-up): final reply
      () => [
        { type: "text_delta", delta: "Follow-up handled!" },
        {
          type: "done",
          stopReason: "stop",
          usage: { inputTokens: 25, outputTokens: 4, totalTokens: 29 },
        },
      ],
    ]);

    const loop = new AgentLoop({
      sessionId: "sess_1",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      maxInnerSteps: 10,
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus,
      toolRegistry,
      getProvider: () => ({ provider, providerName: "scripted", model: "mock-1" }),
      buildLLMRequest: async (signal) => ({
        model: "mock-1",
        messages: [...history],
        tools: toolRegistry.toLLMSchemas(),
        signal,
      }),
      onPersistMessage: (msg) => {
        history.push(msg);
      },
    });

    // Queue a follow-up turn while first turn is running
    eventBus.subscribe((ev) => {
      if (ev.type === "tool_end" && ev.toolCallId === "tc_1") {
        loop.followUp("Now say follow-up handled");
      }
    });

    await loop.run("What is 2 + 3?");

    expect(provider.calls).toHaveLength(3);
    const turnEnds = events.filter((e) => e.type === "turn_end");
    expect(turnEnds).toHaveLength(2);
    const agentEnd = events.find((e) => e.type === "agent_end");
    expect(agentEnd?.type === "agent_end" && agentEnd.totalTurns).toBe(2);
    expect(history.some((m) => m.role === "tool")).toBe(true);
  });

  it("supports mid-turn steering: skips remaining tools and redirects LLM immediately", async () => {
    const dir = makeTempDir();
    const eventBus = new AgentEventBus();
    const events: AgentEvent[] = [];
    eventBus.subscribe((e) => {
      events.push(e);
    });

    const executedTools: string[] = [];
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: "step_one",
      description: "First step",
      category: "execute",
      async execute() {
        executedTools.push("step_one");
        return { content: "step_one_ok" };
      },
    });
    toolRegistry.register({
      name: "step_two",
      description: "Second step (should be skipped by steering)",
      category: "execute",
      async execute() {
        executedTools.push("step_two");
        return { content: "step_two_ok" };
      },
    });

    const history: AgentMessage[] = [];
    const provider = createScriptedProvider([
      () => [
        { type: "tool_call_complete", id: "tc_a", name: "step_one", arguments: {} },
        { type: "tool_call_complete", id: "tc_b", name: "step_two", arguments: {} },
        { type: "done", stopReason: "tool_use" },
      ],
      () => [
        { type: "text_delta", delta: "Redirected per steering." },
        { type: "done", stopReason: "stop" },
      ],
    ]);

    const loop = new AgentLoop({
      sessionId: "sess_steer",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      maxInnerSteps: 10,
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus,
      toolRegistry,
      getProvider: () => ({ provider, providerName: "scripted", model: "mock-1" }),
      buildLLMRequest: async (signal) => ({
        model: "mock-1",
        messages: [...history],
        tools: toolRegistry.toLLMSchemas(),
        signal,
      }),
      onPersistMessage: (msg) => {
        history.push(msg);
      },
    });

    // Inject steering while step_one completes
    eventBus.subscribe((ev) => {
      if (ev.type === "tool_end" && ev.toolName === "step_one") {
        loop.steer("Stop and do something else instead!");
      }
    });

    await loop.run("Run both steps");

    expect(executedTools).toEqual(["step_one"]);
    const steeringEvent = events.find((e) => e.type === "steering_injected");
    expect(steeringEvent?.type === "steering_injected" && steeringEvent.skippedToolCalls).toBe(1);

    // Ensure skipped tool_result was still recorded so tool_call/tool_result pairing stays valid
    const toolMsg = history.find((m) => m.role === "tool");
    expect(toolMsg?.content).toHaveLength(2);
    const secondResult = toolMsg?.content[1];
    expect(secondResult?.type === "tool_result" && secondResult.isError).toBe(true);
  });

  it("truncates oversized tool output and spills full text to session scratch file", async () => {
    const dir = makeTempDir();
    const scratchDir = join(dir, "scratch");
    const eventBus = new AgentEventBus();
    const toolRegistry = new ToolRegistry();
    const bigText = Array.from({ length: 300 }, (_, i) => `line-${i + 1}: ${"x".repeat(40)}`).join(
      "\n",
    );

    toolRegistry.register({
      name: "big_output",
      description: "Returns large text",
      category: "read",
      async execute() {
        return { content: bigText };
      },
    });

    const history: AgentMessage[] = [];
    const provider = createScriptedProvider([
      () => [
        { type: "tool_call_complete", id: "tc_big", name: "big_output", arguments: {} },
        { type: "done", stopReason: "tool_use" },
      ],
      () => [
        { type: "text_delta", delta: "Saw truncated output." },
        { type: "done", stopReason: "stop" },
      ],
    ]);

    const loop = new AgentLoop({
      sessionId: "sess_big",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir,
      maxInnerSteps: 5,
      toolOutputMaxBytes: 1024,
      toolOutputMaxLines: 40,
      eventBus,
      toolRegistry,
      getProvider: () => ({ provider, providerName: "scripted", model: "mock-1" }),
      buildLLMRequest: async (signal) => ({
        model: "mock-1",
        messages: [...history],
        tools: toolRegistry.toLLMSchemas(),
        signal,
      }),
      onPersistMessage: (msg) => {
        history.push(msg);
      },
    });

    await loop.run("Get big output");

    const toolMsg = history.find((m) => m.role === "tool");
    const block = toolMsg?.content[0];
    expect(block?.type).toBe("tool_result");
    if (block?.type === "tool_result") {
      expect(block.truncated).toBe(true);
      expect(block.artifactPath).toBeTruthy();
      if (block.artifactPath) {
        expect(readFileSync(block.artifactPath, "utf8")).toBe(bigText);
      }
    }
  });

  it("truncates oversized read tool output without writing a duplicate scratch artifact", async () => {
    const dir = makeTempDir();
    const scratchDir = join(dir, "scratch");
    const eventBus = new AgentEventBus();
    const toolRegistry = new ToolRegistry();
    const bigText = Array.from({ length: 200 }, (_, i) => `${i + 1}: line ${i + 1} content`).join(
      "\n",
    );

    toolRegistry.register({
      name: "read",
      description: "mock read tool",
      category: "read",
      parameters: z.object({ path: z.string() }),
      async execute() {
        return { content: bigText };
      },
    });

    const provider = createScriptedProvider([
      () => [
        {
          type: "tool_call_complete",
          id: "call_read_big",
          name: "read",
          arguments: { path: "big.txt" },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      () => [
        { type: "text_delta", delta: "Will narrow offset/limit." },
        { type: "done", stopReason: "stop" },
      ],
    ]);

    const history: AgentMessage[] = [];
    const loop = new AgentLoop({
      sessionId: "s-read-trunc",
      workspaceId: "ws-read-trunc",
      workspaceRoot: dir,
      scratchDir,
      toolOutputMaxBytes: 1000,
      toolOutputMaxLines: 40,
      eventBus,
      toolRegistry,
      getProvider: () => ({ provider, providerName: "scripted", model: "mock-1" }),
      buildLLMRequest: async (signal) => ({
        model: "mock-1",
        messages: [...history],
        tools: toolRegistry.toLLMSchemas(),
        signal,
      }),
      onPersistMessage: (msg) => {
        history.push(msg);
      },
    });

    await loop.run("Read big.txt");

    const toolMsg = history.find((m) => m.role === "tool");
    const block = toolMsg?.content[0];
    expect(block?.type).toBe("tool_result");
    if (block?.type === "tool_result") {
      expect(block.truncated).toBe(true);
      expect(block.artifactPath).toBeUndefined();
      expect(block.content).toContain("narrower offset/limit");
      expect(block.content).not.toContain("Full output saved to:");
    }
    expect(existsSync(scratchDir)).toBe(false);
  });

  it("supports unlimited maxInnerSteps (0) and enforces maxToolCallsPerTurn with valid tool_result pairing", async () => {
    const dir = makeTempDir();
    const eventBus = new AgentEventBus();
    const events: AgentEvent[] = [];
    eventBus.subscribe((e) => {
      events.push(e);
    });

    const executed: string[] = [];
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: "noop",
      description: "No-op tool",
      category: "read",
      async execute(args) {
        executed.push(String(args.n));
        return { content: `ok:${String(args.n)}` };
      },
    });

    const history: AgentMessage[] = [];
    const provider = createScriptedProvider([
      () => [
        { type: "tool_call_complete", id: "c1", name: "noop", arguments: { n: 1 } },
        { type: "tool_call_complete", id: "c2", name: "noop", arguments: { n: 2 } },
        { type: "tool_call_complete", id: "c3", name: "noop", arguments: { n: 3 } },
        { type: "done", stopReason: "tool_use" },
      ],
    ]);

    const loop = new AgentLoop({
      sessionId: "sess_cap",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      maxInnerSteps: 0, // unlimited steps
      maxToolCallsPerTurn: 2, // cap individual tool calls to 2
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus,
      toolRegistry,
      getProvider: () => ({ provider, providerName: "scripted", model: "mock-1" }),
      buildLLMRequest: async (signal) => ({
        model: "mock-1",
        messages: [...history],
        tools: toolRegistry.toLLMSchemas(),
        signal,
      }),
      onPersistMessage: (msg) => {
        history.push(msg);
      },
    });

    await loop.run("Run 3 tools");

    expect(executed).toEqual(["1", "2"]);
    const toolMsg = history.find((m) => m.role === "tool");
    expect(toolMsg?.content).toHaveLength(3);
    const third = toolMsg?.content[2];
    expect(third?.type === "tool_result" && third.isError).toBe(true);
    expect(third?.type === "tool_result" && third.content).toContain("maximum tool calls per turn");

    const turnEnd = events.find((e) => e.type === "turn_end");
    expect(turnEnd?.type === "turn_end" && turnEnd.stopReason).toBe("length");
  });

  it("triggers maxConsecutiveToolErrors circuit breaker and resets counter after a successful tool", async () => {
    const dir = makeTempDir();
    const eventBus = new AgentEventBus();
    const events: AgentEvent[] = [];
    eventBus.subscribe((e) => {
      events.push(e);
    });

    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: "flaky",
      description: "Succeeds or fails based on ok flag",
      category: "read",
      async execute(args) {
        if (args.ok) return { content: "ok" };
        return { content: "boom", isError: true };
      },
    });

    const history: AgentMessage[] = [];
    const provider = createScriptedProvider([
      // Step 1: fail -> succeed (resets consecutive errors back to 0!)
      () => [
        { type: "tool_call_complete", id: "f1", name: "flaky", arguments: { ok: false } },
        { type: "tool_call_complete", id: "s1", name: "flaky", arguments: { ok: true } },
        { type: "done", stopReason: "tool_use" },
      ],
      // Step 2: fail -> fail (hits breaker=2) -> third call skipped
      () => [
        { type: "tool_call_complete", id: "f2", name: "flaky", arguments: { ok: false } },
        { type: "tool_call_complete", id: "f3", name: "flaky", arguments: { ok: false } },
        { type: "tool_call_complete", id: "s2", name: "flaky", arguments: { ok: true } },
        { type: "done", stopReason: "tool_use" },
      ],
    ]);

    const loop = new AgentLoop({
      sessionId: "sess_breaker",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      maxInnerSteps: 0,
      maxConsecutiveToolErrors: 2,
      maxRepeatedToolResults: 0,
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus,
      toolRegistry,
      getProvider: () => ({ provider, providerName: "scripted", model: "mock-1" }),
      buildLLMRequest: async (signal) => ({
        model: "mock-1",
        messages: [...history],
        tools: toolRegistry.toLLMSchemas(),
        signal,
      }),
      onPersistMessage: (msg) => {
        history.push(msg);
      },
    });

    await loop.run("Test circuit breaker");

    expect(provider.calls).toHaveLength(2);
    const infoEv = events.find((e) => e.type === "info" && e.message.includes("Circuit breaker"));
    expect(infoEv).toBeDefined();
    const turnEnd = events.find((e) => e.type === "turn_end");
    expect(turnEnd?.type === "turn_end" && turnEnd.stopReason).toBe("error");
  });

  it("retries transient LLM errors (429/503) with backoff and does not retry 401 or mid-stream failures", async () => {
    expect(parseRetryAfterMs("2")).toBe(2000);
    expect(computeRetryDelayMs(2, { baseDelayMs: 500, maxDelayMs: 5000, random: () => 0 })).toBe(
      1000,
    );
    expect(computeRetryDelayMs(1, { baseDelayMs: 500, maxDelayMs: 5000, retryAfterMs: 2500 })).toBe(
      2500,
    );

    const dir = makeTempDir();
    const eventBus = new AgentEventBus();
    const events: AgentEvent[] = [];
    eventBus.subscribe((e) => {
      events.push(e);
    });

    const toolRegistry = new ToolRegistry();
    const history: AgentMessage[] = [];
    let attemptCount = 0;

    const flakyProvider: LLMProvider = {
      name: "flaky-llm",
      protocol: "mock",
      async *stream(): AsyncIterable<LLMStreamEvent> {
        attemptCount++;
        if (attemptCount === 1) {
          throw new LLMHttpError({
            provider: "flaky-llm",
            statusCode: 429,
            statusText: "Too Many Requests",
            retryAfterMs: 5,
          });
        }
        if (attemptCount === 2) {
          throw new LLMHttpError({
            provider: "flaky-llm",
            statusCode: 503,
            statusText: "Service Unavailable",
          });
        }
        yield { type: "text_delta", delta: "Recovered after retries!" };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const loop = new AgentLoop({
      sessionId: "sess_retry",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      llmMaxRetries: 3,
      llmRetryBaseDelayMs: 5,
      llmRetryMaxDelayMs: 20,
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus,
      toolRegistry,
      getProvider: () => ({ provider: flakyProvider, providerName: "flaky-llm", model: "m1" }),
      buildLLMRequest: async (signal) => ({
        model: "m1",
        messages: [...history],
        tools: [],
        signal,
      }),
      onPersistMessage: (msg) => {
        history.push(msg);
      },
    });

    await loop.run("Hello");
    expect(attemptCount).toBe(3);
    const retryInfos = events.filter((e) => e.type === "info" && e.message.includes("retrying"));
    expect(retryInfos).toHaveLength(2);
    expect(
      history.some(
        (m) =>
          m.role === "assistant" &&
          m.content.some((b) => b.type === "text" && b.text === "Recovered after retries!"),
      ),
    ).toBe(true);

    // Non-retryable 401 should fail immediately on first attempt
    let authAttempts = 0;
    const authFailProvider: LLMProvider = {
      name: "auth-fail",
      protocol: "mock",
      stream(): AsyncIterable<LLMStreamEvent> {
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                authAttempts++;
                throw new LLMHttpError({
                  provider: "auth-fail",
                  statusCode: 401,
                  statusText: "Unauthorized",
                });
              },
            };
          },
        };
      },
    };
    const authLoop = new AgentLoop({
      sessionId: "sess_auth_fail",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      llmMaxRetries: 3,
      llmRetryBaseDelayMs: 5,
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus: new AgentEventBus(),
      toolRegistry,
      getProvider: () => ({ provider: authFailProvider, providerName: "auth-fail", model: "m1" }),
      buildLLMRequest: async (signal) => ({ model: "m1", messages: [], tools: [], signal }),
      onPersistMessage: () => {},
    });
    await authLoop.run("Hi");
    expect(authAttempts).toBe(1);

    // Mid-stream failure after partial output must NOT retry (prevents duplicate text)
    let midStreamAttempts = 0;
    const midStreamProvider: LLMProvider = {
      name: "mid-stream",
      protocol: "mock",
      async *stream(): AsyncIterable<LLMStreamEvent> {
        midStreamAttempts++;
        yield { type: "text_delta", delta: "partial " };
        throw new Error("socket hang up");
      },
    };
    const midLoop = new AgentLoop({
      sessionId: "sess_mid_stream",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      llmMaxRetries: 3,
      llmRetryBaseDelayMs: 5,
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus: new AgentEventBus(),
      toolRegistry,
      getProvider: () => ({
        provider: midStreamProvider,
        providerName: "mid-stream",
        model: "m1",
      }),
      buildLLMRequest: async (signal) => ({ model: "m1", messages: [], tools: [], signal }),
      onPersistMessage: () => {},
    });
    await midLoop.run("Hi");
    expect(midStreamAttempts).toBe(1);
  });

  it("executes consecutive read-only tool calls in parallel while keeping mutating calls sequential and preserving result order", async () => {
    const dir = makeTempDir();
    const eventBus = new AgentEventBus();
    const toolRegistry = new ToolRegistry();

    let activeReads = 0;
    let peakParallelReads = 0;
    let writeSawConcurrentActivity = false;

    toolRegistry.register({
      name: "slow_read",
      description: "Read-only mock tool",
      category: "read",
      async execute(args) {
        activeReads++;
        peakParallelReads = Math.max(peakParallelReads, activeReads);
        await new Promise((r) => setTimeout(r, Number(args.delayMs ?? 30)));
        activeReads--;
        return { content: `read:${String(args.id)}` };
      },
    });

    toolRegistry.register({
      name: "slow_write",
      description: "Mutating mock tool",
      category: "write",
      async execute(args) {
        if (activeReads > 0) {
          writeSawConcurrentActivity = true;
        }
        await new Promise((r) => setTimeout(r, 15));
        return { content: `write:${String(args.id)}` };
      },
    });

    const history: AgentMessage[] = [];
    const provider = createScriptedProvider([
      () => [
        {
          type: "tool_call_complete",
          id: "c1",
          name: "slow_read",
          arguments: { id: "1", delayMs: 40 },
        },
        {
          type: "tool_call_complete",
          id: "c2",
          name: "slow_read",
          arguments: { id: "2", delayMs: 20 },
        },
        {
          type: "tool_call_complete",
          id: "c3",
          name: "slow_read",
          arguments: { id: "3", delayMs: 30 },
        },
        { type: "tool_call_complete", id: "c4", name: "slow_write", arguments: { id: "W" } },
        {
          type: "tool_call_complete",
          id: "c5",
          name: "slow_read",
          arguments: { id: "4", delayMs: 25 },
        },
        {
          type: "tool_call_complete",
          id: "c6",
          name: "slow_read",
          arguments: { id: "5", delayMs: 10 },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      () => [
        { type: "text_delta", delta: "All done" },
        { type: "done", stopReason: "stop" },
      ],
    ]);

    const loop = new AgentLoop({
      sessionId: "sess_parallel",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      maxParallelTools: 4,
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus,
      toolRegistry,
      getProvider: () => ({ provider, providerName: "scripted", model: "mock-1" }),
      buildLLMRequest: async (signal) => ({
        model: "mock-1",
        messages: [...history],
        tools: toolRegistry.toLLMSchemas(),
        signal,
      }),
      onPersistMessage: (msg) => {
        history.push(msg);
      },
    });

    await loop.run("Run parallel reads and a write");

    expect(peakParallelReads).toBeGreaterThanOrEqual(2);
    expect(writeSawConcurrentActivity).toBe(false);

    const toolMsg = history.find((m) => m.role === "tool");
    const resultIds = toolMsg?.content
      .filter((b) => b.type === "tool_result")
      .map((b) => `${b.toolCallId}:${b.content}`);
    expect(resultIds).toEqual([
      "c1:read:1",
      "c2:read:2",
      "c3:read:3",
      "c4:write:W",
      "c5:read:4",
      "c6:read:5",
    ]);
  });

  it("stops repeating an unchanged successful read-only call, even with unlimited steps", async () => {
    const dir = makeTempDir();
    const events: AgentEvent[] = [];
    const eventBus = new AgentEventBus();
    eventBus.subscribe((event) => {
      events.push(event);
    });
    const history: AgentMessage[] = [];
    const toolRegistry = new ToolRegistry();
    let executions = 0;
    toolRegistry.register({
      name: "inspect",
      description: "Read without changing anything",
      category: "read",
      async execute() {
        executions++;
        return { content: "unchanged result" };
      },
    });
    const repeatedCall = () => [
      {
        type: "tool_call_complete" as const,
        id: "repeat",
        name: "inspect",
        arguments: { path: "same.txt" },
      },
      { type: "done" as const, stopReason: "tool_use" as const },
    ];
    const provider = createScriptedProvider([repeatedCall, repeatedCall]);
    const loop = new AgentLoop({
      sessionId: "sess_repeat",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      maxInnerSteps: 0,
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus,
      toolRegistry,
      getProvider: () => ({ provider, providerName: "scripted", model: "mock-1" }),
      buildLLMRequest: async (signal) => ({ model: "m1", messages: history, signal }),
      onPersistMessage: (message) => {
        history.push(message);
      },
    });

    await loop.run("Inspect");
    expect(executions).toBe(2);
    expect(provider.calls).toHaveLength(2);
    expect(
      events.some(
        (event) => event.type === "progress_checkpoint" && event.reason === "repeated-tool-results",
      ),
    ).toBe(true);
  });

  it("does not deduplicate mutating calls with identical arguments", async () => {
    const dir = makeTempDir();
    const history: AgentMessage[] = [];
    const toolRegistry = new ToolRegistry();
    let executions = 0;
    toolRegistry.register({
      name: "mutate",
      description: "Write state",
      category: "write",
      async execute() {
        executions++;
        return { content: "unchanged result" };
      },
    });
    const mutate = () => [
      { type: "tool_call_complete" as const, id: "write", name: "mutate", arguments: { value: 1 } },
      { type: "done" as const, stopReason: "tool_use" as const },
    ];
    const provider = createScriptedProvider([
      mutate,
      mutate,
      () => [
        { type: "text_delta", delta: "Both calls executed" },
        { type: "done", stopReason: "stop" },
      ],
    ]);
    const loop = new AgentLoop({
      sessionId: "sess_mutate",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus: new AgentEventBus(),
      toolRegistry,
      getProvider: () => ({ provider, providerName: "scripted", model: "mock-1" }),
      buildLLMRequest: async (signal) => ({ model: "m1", messages: history, signal }),
      onPersistMessage: (message) => {
        history.push(message);
      },
    });

    await loop.run("Run the mutation twice");
    expect(executions).toBe(2);
    expect(history.some((message) => message.metadata?.kind === "progress_checkpoint")).toBe(false);
  });

  it("terminates a silent LLM stream with an idle-timeout checkpoint", async () => {
    const dir = makeTempDir();
    const history: AgentMessage[] = [];
    const events: AgentEvent[] = [];
    const eventBus = new AgentEventBus();
    eventBus.subscribe((event) => {
      events.push(event);
    });
    const silentProvider: LLMProvider = {
      name: "silent",
      protocol: "mock",
      // Never yields; exercises cancellation of a non-cooperative provider iterator.
      async *stream() {
        await new Promise<void>(() => {});
      },
    };
    const loop = new AgentLoop({
      sessionId: "sess_silent",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      llmIdleTimeoutMs: 15,
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus,
      toolRegistry: new ToolRegistry(),
      getProvider: () => ({ provider: silentProvider, providerName: "silent", model: "m1" }),
      buildLLMRequest: async (signal) => ({ model: "m1", messages: history, signal }),
      onPersistMessage: (message) => {
        history.push(message);
      },
    });

    await loop.run("Wait for a silent provider");
    expect(
      events.some(
        (event) => event.type === "progress_checkpoint" && event.reason === "llm-idle-timeout",
      ),
    ).toBe(true);
  });

  it("treats maxInnerSteps/maxToolCallsPerTurn 0 as truly unlimited (no built-in ceiling)", async () => {
    const dir = makeTempDir();
    const history: AgentMessage[] = [];
    const events: AgentEvent[] = [];
    const eventBus = new AgentEventBus();
    eventBus.subscribe((event) => {
      events.push(event);
    });
    const toolRegistry = new ToolRegistry();
    // 520 steps x 1 tool call exceeds both former built-in ceilings (200 steps / 500 calls);
    // the provider then finishes normally, proving the loop was never cut short by a cap.
    const TARGET_STEPS = 520;
    toolRegistry.register({
      name: "next",
      description: "Deterministic uninteresting work",
      category: "write",
      async execute(args) {
        return { content: `step-${String(args.n)}` };
      },
    });
    let step = 0;
    let calls = 0;
    const provider: LLMProvider = {
      name: "endless",
      protocol: "mock",
      async *stream() {
        calls++;
        const current = step++;
        if (current >= TARGET_STEPS) {
          yield { type: "text_delta", delta: "Finished after many steps." };
          yield { type: "done", stopReason: "stop" };
          return;
        }
        yield {
          type: "tool_call_complete",
          id: `call-${current}`,
          name: "next",
          arguments: { n: current },
        };
        yield { type: "done", stopReason: "tool_use" };
      },
    };
    const loop = new AgentLoop({
      sessionId: "sess_endless",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      maxInnerSteps: 0,
      maxToolCallsPerTurn: 0,
      maxRepeatedToolResults: 0,
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus,
      toolRegistry,
      getProvider: () => ({ provider, providerName: "endless", model: "m1" }),
      buildLLMRequest: async (signal) => ({ model: "m1", messages: history, signal }),
      onPersistMessage: (message) => {
        history.push(message);
      },
    });

    await loop.run("Run as long as needed");

    const end = events.find((event) => event.type === "agent_end");
    expect(end?.type === "agent_end" && end.stopReason).toBe("stop");
    expect(calls).toBe(TARGET_STEPS + 1);
    expect(history.some((message) => message.metadata?.kind === "progress_checkpoint")).toBe(false);
  });

  it("still enforces an explicitly configured step limit", async () => {
    const dir = makeTempDir();
    const history: AgentMessage[] = [];
    const events: AgentEvent[] = [];
    const eventBus = new AgentEventBus();
    eventBus.subscribe((event) => {
      events.push(event);
    });
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: "next",
      description: "Deterministic uninteresting work",
      category: "write",
      async execute(args) {
        return { content: `step-${String(args.n)}` };
      },
    });
    let step = 0;
    let calls = 0;
    const provider: LLMProvider = {
      name: "endless",
      protocol: "mock",
      async *stream() {
        calls++;
        const current = step++;
        yield {
          type: "tool_call_complete",
          id: `call-${current}`,
          name: "next",
          arguments: { n: current },
        };
        yield { type: "done", stopReason: "tool_use" };
      },
    };
    const loop = new AgentLoop({
      sessionId: "sess_limited",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      maxInnerSteps: 3,
      maxToolCallsPerTurn: 3,
      maxRepeatedToolResults: 0,
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus,
      toolRegistry,
      getProvider: () => ({ provider, providerName: "endless", model: "m1" }),
      buildLLMRequest: async (signal) => ({ model: "m1", messages: history, signal }),
      onPersistMessage: (message) => {
        history.push(message);
      },
    });

    await loop.run("Stop after three steps");
    const end = events.find((event) => event.type === "agent_end");
    expect(end?.type === "agent_end" && end.stopReason).toBe("length");
    expect(calls).toBe(3);
    const checkpoint = history.find((message) => message.metadata?.kind === "progress_checkpoint");
    expect(checkpoint?.metadata?.reason).toBe("max-inner-steps");
    expect(checkpoint?.metadata?.limit).toBe(3);
  });

  it("retries one empty response, then stops with an explicit checkpoint", async () => {
    const dir = makeTempDir();
    const history: AgentMessage[] = [];
    const events: AgentEvent[] = [];
    const eventBus = new AgentEventBus();
    eventBus.subscribe((event) => {
      events.push(event);
    });
    const provider = createScriptedProvider([
      () => [{ type: "done", stopReason: "stop" }],
      () => [{ type: "done", stopReason: "stop" }],
    ]);
    const loop = new AgentLoop({
      sessionId: "sess_empty",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus,
      toolRegistry: new ToolRegistry(),
      getProvider: () => ({ provider, providerName: "scripted", model: "m1" }),
      buildLLMRequest: async (signal) => ({ model: "m1", messages: history, signal }),
      onPersistMessage: (message) => {
        history.push(message);
      },
    });

    await loop.run("Answer something");
    expect(provider.calls).toHaveLength(2);
    expect(
      events.some(
        (event) => event.type === "progress_checkpoint" && event.reason === "empty-model-response",
      ),
    ).toBe(true);
  });

  it("returns a tool error when a plugin ignores cancellation past its timeout grace", async () => {
    const dir = makeTempDir();
    const history: AgentMessage[] = [];
    const events: AgentEvent[] = [];
    const eventBus = new AgentEventBus();
    eventBus.subscribe((event) => {
      events.push(event);
    });
    const toolRegistry = new ToolRegistry();
    let sawAbort = false;
    toolRegistry.register({
      name: "stuck",
      description: "Never settles",
      category: "custom",
      async execute(_args, context) {
        context.signal.addEventListener("abort", () => {
          sawAbort = true;
        });
        return new Promise(() => {});
      },
    });
    const provider = createScriptedProvider([
      () => [
        { type: "tool_call_complete", id: "stuck-call", name: "stuck", arguments: {} },
        { type: "done", stopReason: "tool_use" },
      ],
    ]);
    const loop = new AgentLoop({
      sessionId: "sess_stuck",
      workspaceId: "ws_1",
      workspaceRoot: dir,
      scratchDir: join(dir, "scratch"),
      toolExecutionTimeoutMs: 10,
      toolTimeoutGraceMs: 5,
      toolOutputMaxBytes: 4096,
      toolOutputMaxLines: 100,
      eventBus,
      toolRegistry,
      getProvider: () => ({ provider, providerName: "scripted", model: "mock-1" }),
      buildLLMRequest: async (signal) => ({ model: "m1", messages: history, signal }),
      onPersistMessage: (message) => {
        history.push(message);
      },
    });

    await loop.run("Run a stuck tool");
    expect(sawAbort).toBe(true);
    expect(events.filter((event) => event.type === "tool_end")).toHaveLength(1);
    const toolMessage = history.find((message) => message.role === "tool");
    expect(toolMessage?.content[0]).toMatchObject({ type: "tool_result", isError: true });
  });

  it("honors configurable maxEmptyResponseRetries (0 = no retry, N = N retries)", async () => {
    const dir = makeTempDir();
    const runWithRetries = async (maxEmptyResponseRetries: number, totalEmptySteps: number) => {
      const history: AgentMessage[] = [];
      const events: AgentEvent[] = [];
      const eventBus = new AgentEventBus();
      eventBus.subscribe((event) => {
        events.push(event);
      });
      const provider = createScriptedProvider(
        Array.from({ length: totalEmptySteps }, () => () => [
          { type: "done" as const, stopReason: "stop" as const },
        ]),
      );
      const loop = new AgentLoop({
        sessionId: `sess_empty_${maxEmptyResponseRetries}`,
        workspaceId: "ws_1",
        workspaceRoot: dir,
        scratchDir: join(dir, "scratch"),
        maxEmptyResponseRetries,
        toolOutputMaxBytes: 4096,
        toolOutputMaxLines: 100,
        eventBus,
        toolRegistry: new ToolRegistry(),
        getProvider: () => ({ provider, providerName: "scripted", model: "m1" }),
        buildLLMRequest: async (signal) => ({ model: "m1", messages: history, signal }),
        onPersistMessage: (message) => {
          history.push(message);
        },
      });
      await loop.run("Answer");
      return { calls: provider.calls.length, events };
    };

    const zero = await runWithRetries(0, 3);
    expect(zero.calls).toBe(1);
    expect(
      zero.events.some(
        (e) => e.type === "progress_checkpoint" && e.reason === "empty-model-response",
      ),
    ).toBe(true);

    const three = await runWithRetries(3, 5);
    expect(three.calls).toBe(4);
    expect(
      three.events.some(
        (e) =>
          e.type === "progress_checkpoint" && e.reason === "empty-model-response" && e.limit === 3,
      ),
    ).toBe(true);
  });

  it("honors configurable maxConsecutiveLengthResponses (custom N and 0 = disabled)", async () => {
    const dir = makeTempDir();
    const runWithLimit = async (maxConsecutiveLengthResponses: number) => {
      const history: AgentMessage[] = [];
      const events: AgentEvent[] = [];
      const eventBus = new AgentEventBus();
      eventBus.subscribe((event) => {
        events.push(event);
      });
      const toolRegistry = new ToolRegistry();
      toolRegistry.register({
        name: "step",
        description: "Do step",
        category: "write",
        async execute(args) {
          return { content: `ok-${String(args.i)}` };
        },
      });
      const truncatedStep = (i: number) => () => [
        { type: "tool_call_complete" as const, id: `c${i}`, name: "step", arguments: { i } },
        { type: "done" as const, stopReason: "length" as const },
      ];
      const provider = createScriptedProvider([
        truncatedStep(1),
        truncatedStep(2),
        truncatedStep(3),
        () => [
          { type: "text_delta", delta: "Completed" },
          { type: "done", stopReason: "stop" },
        ],
      ]);
      const loop = new AgentLoop({
        sessionId: `sess_len_${maxConsecutiveLengthResponses}`,
        workspaceId: "ws_1",
        workspaceRoot: dir,
        scratchDir: join(dir, "scratch"),
        maxConsecutiveLengthResponses,
        toolOutputMaxBytes: 4096,
        toolOutputMaxLines: 100,
        eventBus,
        toolRegistry,
        getProvider: () => ({ provider, providerName: "scripted", model: "m1" }),
        buildLLMRequest: async (signal) => ({ model: "m1", messages: history, signal }),
        onPersistMessage: (message) => {
          history.push(message);
        },
      });
      await loop.run("Do truncated steps");
      return { calls: provider.calls.length, events };
    };

    // Limit = 3 stops on the 3rd consecutive length-truncated response
    const limited = await runWithLimit(3);
    expect(limited.calls).toBe(3);
    expect(
      limited.events.some(
        (e) => e.type === "progress_checkpoint" && e.reason === "output-truncated" && e.limit === 3,
      ),
    ).toBe(true);

    // Limit = 0 disables the breaker so all 3 truncated steps + final response finish normally
    const disabled = await runWithLimit(0);
    expect(disabled.calls).toBe(4);
    expect(
      disabled.events.some(
        (e) => e.type === "progress_checkpoint" && e.reason === "output-truncated",
      ),
    ).toBe(false);
  });
});
