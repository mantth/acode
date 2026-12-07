import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyToolFilters, executeHeadlessPrompt, parseCliArgs, runCli } from "../src/cli.js";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import type { AgentPlugin } from "../src/plugins/types.js";

describe("CLI headless & agent orchestration (P0 + P1)", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses P0/P1 flags including --resume, --continue, --output-format, stdin, guardrails, and sessions subcommand", () => {
    const a = parseCliArgs([
      "-r",
      "sess_123",
      "--output-format",
      "stream-json",
      "--max-turns",
      "5",
      "--timeout",
      "30",
      "--system-prompt",
      "Base prompt",
      "--append-system-prompt",
      "Extra A",
      "--append-system-prompt",
      "Extra B",
      "--allowed-tools",
      "read,grep",
      "--allowed-tools",
      "glob",
      "--disallowed-tools",
      "bash,write",
      "-q",
      "-p",
      "-",
    ]);
    expect(a.sessionId).toBe("sess_123");
    expect(a.outputFormat).toBe("stream-json");
    expect(a.maxTurns).toBe(5);
    expect(a.timeoutSeconds).toBe(30);
    expect(a.systemPrompt).toBe("Base prompt");
    expect(a.appendSystemPrompts).toEqual(["Extra A", "Extra B"]);
    expect(a.allowedTools).toEqual(["read", "grep", "glob"]);
    expect(a.disallowedTools).toEqual(["bash", "write"]);
    expect(a.quiet).toBe(true);
    expect(a.printFromStdin).toBe(true);

    // Single-dash -resume alias and bare --resume -> continueSession
    expect(parseCliArgs(["-resume", "sess_456"]).sessionId).toBe("sess_456");
    expect(parseCliArgs(["--resume"]).continueSession).toBe(true);
    expect(parseCliArgs(["--continue"]).continueSession).toBe(true);

    // sessions list subcommand
    const s = parseCliArgs(["sessions", "list", "--limit", "10", "--json", "-C", "/tmp/ws"]);
    expect(s.command).toBe("sessions");
    expect(s.subcommand).toBe("list");
    expect(s.limit).toBe(10);
    expect(s.json).toBe(true);
    expect(s.cwd).toBe("/tmp/ws");

    // Validation errors
    expect(() => parseCliArgs(["--output-format", "xml"])).toThrow(/Invalid --output-format/);
    expect(() => parseCliArgs(["--max-turns", "0"])).toThrow(/Invalid --max-turns/);
    expect(() => parseCliArgs(["--timeout", "-1"])).toThrow(/Invalid --timeout/);
  });

  it("supports json, stream-json, appendSystemPrompt, tool filtering, error exit code, and timeout", async () => {
    const homeDir = makeTempDir("acode-cli-home-");
    const wsRoot = makeTempDir("acode-cli-ws-");

    const capturedSystemPrompts: string[] = [];
    let mode: "ok" | "error" | "slow" = "ok";

    const mockProvider: LLMProvider = {
      name: "mock-cli",
      protocol: "openai-compat",
      async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        capturedSystemPrompts.push(req.systemPrompt ?? "");
        if (mode === "error") {
          throw new Error("synthetic provider failure");
        }
        if (mode === "slow") {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 5_000);
            req.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new Error("aborted"));
              },
              { once: true },
            );
          });
          return;
        }
        yield { type: "text_delta", delta: "Hello " };
        yield { type: "text_delta", delta: "orchestrator!" };
        yield {
          type: "done",
          stopReason: "stop",
          usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
        };
      },
    };

    const mockPlugin: AgentPlugin = {
      name: "mock-cli-plugin",
      setup(api) {
        api.registerProvider("mock-cli", mockProvider);
      },
    };

    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: {
        homeDir,
        defaultProvider: "mock-cli",
        defaultModel: "mock-model",
        appendSystemPrompt: "ORCHESTRATOR_RULE: Always answer concisely.",
        llmRetry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      plugins: [mockPlugin],
    });

    try {
      // 1. Tool filtering (allowedTools + disallowedTools)
      applyToolFilters(runtime.toolRegistry, {
        allowedTools: ["read", "grep", "glob"],
        disallowedTools: ["glob"],
      });
      expect(
        runtime.toolRegistry
          .list()
          .map((t) => t.name)
          .sort(),
      ).toEqual(["grep", "read"]);

      // 2. JSON output mode
      let jsonOut = "";
      const jsonRes = await executeHeadlessPrompt(runtime, "Say hi", {
        outputFormat: "json",
        stdout: { write: (c) => (jsonOut += c) },
        stderr: { write: () => {} },
      });
      expect(jsonRes.exitCode).toBe(0);
      expect(capturedSystemPrompts[0]).toContain("ORCHESTRATOR_RULE: Always answer concisely.");
      const parsedJson = JSON.parse(jsonOut);
      expect(parsedJson.type).toBe("result");
      expect(parsedJson.session_id).toBe(runtime.getSessionInfo().sessionId);
      expect(parsedJson.result).toBe("Hello orchestrator!");
      expect(parsedJson.is_error).toBe(false);
      expect(parsedJson.turns).toBe(1);
      expect(parsedJson.usage.totalTokens).toBe(20);

      // 3. Stream-JSON (NDJSON) output mode
      let streamOut = "";
      const streamRes = await executeHeadlessPrompt(runtime, "Stream hi", {
        outputFormat: "stream-json",
        stdout: { write: (c) => (streamOut += c) },
        stderr: { write: () => {} },
      });
      expect(streamRes.exitCode).toBe(0);
      const events = streamOut
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; session_id?: string; result?: string });
      expect(events[0]?.type).toBe("init");
      expect(events[0]?.session_id).toBe(runtime.getSessionInfo().sessionId);
      expect(events.some((e) => e.type === "message_delta")).toBe(true);
      expect(events.some((e) => e.type === "turn_end")).toBe(true);
      expect(events[events.length - 1]?.type).toBe("result");
      expect(events[events.length - 1]?.result).toBe("Hello orchestrator!");

      // 4. Error exit code
      mode = "error";
      let errJsonOut = "";
      const errRes = await executeHeadlessPrompt(runtime, "Trigger error", {
        outputFormat: "json",
        stdout: { write: (c) => (errJsonOut += c) },
        stderr: { write: () => {} },
      });
      expect(errRes.exitCode).toBe(1);
      const parsedErr = JSON.parse(errJsonOut);
      expect(parsedErr.is_error).toBe(true);
      expect(parsedErr.error).toContain("synthetic provider failure");

      // 5. Timeout exit code (124)
      mode = "slow";
      let timeoutOut = "";
      const timeoutRes = await executeHeadlessPrompt(runtime, "Trigger timeout", {
        outputFormat: "json",
        timeoutSeconds: 0.05,
        stdout: { write: (c) => (timeoutOut += c) },
        stderr: { write: () => {} },
      });
      expect(timeoutRes.exitCode).toBe(124);
      const parsedTimeout = JSON.parse(timeoutOut);
      expect(parsedTimeout.is_error).toBe(true);
      expect(parsedTimeout.stop_reason).toBe("aborted");
      expect(parsedTimeout.error).toContain("timed out");
    } finally {
      await runtime.dispose();
    }

    // 6. `acode sessions list --json` returns the persisted session
    const cfgPath = join(wsRoot, "test-config.json");
    writeFileSync(cfgPath, JSON.stringify({ homeDir }), "utf8");
    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    try {
      await runCli(["sessions", "list", "--json", "-C", wsRoot, "-c", cfgPath]);
    } finally {
      process.stdout.write = origWrite;
    }
    const listed = JSON.parse(chunks.join("")) as Array<{ id: string }>;
    expect(listed.length).toBeGreaterThanOrEqual(1);
  });
});
