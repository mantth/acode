import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ACP_PROTOCOL_VERSION, AcpServer } from "../src/acp/server.js";
import { parseCliArgs } from "../src/cli.js";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import type { AgentPlugin } from "../src/plugins/types.js";

interface RpcMessage {
  jsonrpc: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class TestAcpClient {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly notifications: RpcMessage[] = [];
  readonly incomingRequests: RpcMessage[] = [];
  private readonly pendingResponses = new Map<number, (msg: RpcMessage) => void>();
  private nextId = 1;
  private buffer = "";
  onIncomingRequest?: (req: RpcMessage) => void;

  constructor() {
    this.output.on("data", (chunk: Buffer | string) => {
      this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      while (true) {
        const nl = this.buffer.indexOf("\n");
        if (nl === -1) break;
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as RpcMessage;
        if (msg.method && msg.id !== undefined) {
          this.incomingRequests.push(msg);
          this.onIncomingRequest?.(msg);
        } else if (msg.method) {
          this.notifications.push(msg);
        } else if (typeof msg.id === "number") {
          const resolver = this.pendingResponses.get(msg.id);
          if (resolver) {
            this.pendingResponses.delete(msg.id);
            resolver(msg);
          }
        }
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<RpcMessage> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pendingResponses.set(id, resolve);
      this.input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.input.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  respond(id: number | string | null, result: Record<string, unknown>): void {
    this.input.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  close(): void {
    this.input.end();
  }
}

describe("ACP (Agent Client Protocol) stdio JSON-RPC 2.0 server", () => {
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

  it("parses acode acp and acode --acp CLI invocations", () => {
    expect(parseCliArgs(["acp"]).command).toBe("acp");
    expect(parseCliArgs(["--acp", "-C", "/tmp/proj"]).command).toBe("acp");
    expect(parseCliArgs(["--acp", "-C", "/tmp/proj"]).cwd).toBe("/tmp/proj");
  });

  it("handles initialize, session/new, streaming session/prompt with interactive permission approval, session/set_mode, session/load, and session/cancel", async () => {
    const homeDir = makeTempDir("acode-acp-home-");
    const wsRoot = makeTempDir("acode-acp-ws-");

    let scenario: "tool_approval" | "slow_cancel" = "tool_approval";
    let llmCall = 0;

    const mockProvider: LLMProvider = {
      name: "mock-acp",
      protocol: "openai-compat",
      async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        llmCall++;
        if (scenario === "slow_cancel") {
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
        if (llmCall === 1) {
          yield { type: "thinking_delta", delta: "Need to run guarded tool." };
          yield {
            type: "tool_call_complete",
            id: "acp_tc_1",
            name: "acp_guarded_write",
            arguments: { note: "hello" },
          };
          yield {
            type: "done",
            stopReason: "tool_use",
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
          return;
        }
        yield { type: "text_delta", delta: "Tool approved " };
        yield { type: "text_delta", delta: "and finished!" };
        yield {
          type: "done",
          stopReason: "stop",
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        };
      },
    };

    const mockPlugin: AgentPlugin = {
      name: "mock-acp-plugin",
      setup(api) {
        api.registerProvider("mock-acp", mockProvider);
        api.registerTool({
          name: "acp_guarded_write",
          description: "Guarded write tool for ACP permission test",
          category: "write",
          parameters: z.object({ note: z.string() }),
          async execute(args) {
            return { content: `Wrote: ${String(args.note)}` };
          },
        });
      },
    };

    const client = new TestAcpClient();
    const server = new AcpServer({
      input: client.input,
      output: client.output,
      defaultCwd: wsRoot,
      createRuntime: async ({ cwd, sessionId }) => {
        const config = loadConfig({
          workspaceRoot: cwd,
          overrides: {
            homeDir,
            defaultProvider: "mock-acp",
            defaultModel: "mock-model",
            permissionMode: "default",
            llmRetry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
          },
        });
        return await SessionRuntime.create({
          workspaceRoot: cwd,
          config,
          sessionId,
          plugins: [mockPlugin],
        });
      },
    });

    const serverRun = server.start();

    try {
      // 1. initialize
      const initRes = await client.request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientInfo: { name: "test-ide", version: "1.0.0" },
      });
      expect(initRes.error).toBeUndefined();
      expect(initRes.result?.protocolVersion).toBe(ACP_PROTOCOL_VERSION);
      expect((initRes.result?.agentCapabilities as { loadSession?: boolean })?.loadSession).toBe(
        true,
      );

      // 2. session/new
      const newRes = await client.request("session/new", { cwd: wsRoot });
      expect(newRes.error).toBeUndefined();
      const sessionId = newRes.result?.sessionId as string;
      expect(typeof sessionId).toBe("string");
      expect(sessionId.length).toBeGreaterThan(0);

      // 3. Auto-approve incoming session/request_permission from agent
      let permissionRequested = false;
      client.onIncomingRequest = (req) => {
        if (req.method === "session/request_permission") {
          permissionRequested = true;
          client.respond(req.id ?? null, {
            outcome: { outcome: "selected", optionId: "allow_once" },
          });
        }
      };

      const promptRes = await client.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Run the guarded write tool" }],
      });
      expect(promptRes.error).toBeUndefined();
      expect(promptRes.result?.stopReason).toBe("end_turn");
      expect(permissionRequested).toBe(true);

      const updateTypes = client.notifications
        .filter((n) => n.method === "session/update")
        .map((n) => (n.params?.update as { sessionUpdate?: string })?.sessionUpdate);
      expect(updateTypes).toContain("agent_thought_chunk");
      expect(updateTypes).toContain("tool_call");
      expect(updateTypes).toContain("tool_call_update");
      expect(updateTypes).toContain("agent_message_chunk");

      // 4. session/set_mode
      const modeRes = await client.request("session/set_mode", {
        sessionId,
        modeId: "auto-edit",
      });
      expect(modeRes.error).toBeUndefined();
      expect(
        client.notifications.some(
          (n) =>
            (n.params?.update as { sessionUpdate?: string; currentModeId?: string })
              ?.sessionUpdate === "current_mode_update" &&
            (n.params?.update as { currentModeId?: string })?.currentModeId === "auto-edit",
        ),
      ).toBe(true);

      // 5. session/load replays history
      const beforeLoadCount = client.notifications.length;
      const loadRes = await client.request("session/load", { sessionId, cwd: wsRoot });
      expect(loadRes.error).toBeUndefined();
      const replayedTypes = client.notifications
        .slice(beforeLoadCount)
        .map((n) => (n.params?.update as { sessionUpdate?: string })?.sessionUpdate);
      expect(replayedTypes).toContain("user_message_chunk");
      expect(replayedTypes).toContain("agent_message_chunk");

      // 6. session/cancel aborts in-flight prompt
      scenario = "slow_cancel";
      const slowPromise = client.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Take a long time" }],
      });
      await new Promise((r) => setTimeout(r, 40));
      client.notify("session/cancel", { sessionId });
      const cancelRes = await slowPromise;
      expect(cancelRes.error).toBeUndefined();
      expect(cancelRes.result?.stopReason).toBe("cancelled");
    } finally {
      client.close();
      await serverRun;
    }
  });
});
