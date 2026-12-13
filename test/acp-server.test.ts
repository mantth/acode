import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import {
  client as createAcpClient,
  ndJsonStream,
  PROTOCOL_VERSION,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AcpServer, normalizeAcpMcpServers } from "../src/acp/server.js";
import { parseCliArgs } from "../src/cli.js";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import type { AgentPlugin } from "../src/plugins/types.js";

describe("ACP (Agent Client Protocol) server via official @agentclientprotocol/sdk", () => {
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

  it("passes official SDK client roundtrip: initialize, session/new, streaming session/prompt with permission approval, session/set_mode, session/load, session/resume, session/cancel, and session/close", async () => {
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

    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();

    const server = new AcpServer({
      input: clientToServer,
      output: serverToClient,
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

    const updates: SessionNotification[] = [];
    let permissionRequested = false;

    const clientApp = createAcpClient()
      .onNotification("session/update", ({ params }) => {
        updates.push(params);
      })
      .onRequest("session/request_permission", () => {
        permissionRequested = true;
        return {
          outcome: { outcome: "selected", optionId: "allow_once" },
        };
      });

    const serverRun = server.start();
    const clientStream = ndJsonStream(
      Writable.toWeb(clientToServer) as WritableStream<Uint8Array>,
      Readable.toWeb(serverToClient) as ReadableStream<Uint8Array>,
    );
    const conn = clientApp.connect(clientStream);

    try {
      // 1. initialize
      const initRes = await conn.agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "official-sdk-test-client", version: "1.0.0" },
      });
      expect(initRes.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(initRes.agentCapabilities?.loadSession).toBe(true);
      expect(initRes.agentCapabilities?.mcpCapabilities).toEqual(
        expect.objectContaining({ http: true, sse: true }),
      );
      expect(initRes.agentInfo?.name).toBe("acode");

      // 2. session/new
      const newRes = await conn.agent.request("session/new", {
        cwd: wsRoot,
        mcpServers: [],
      });
      const sessionId = newRes.sessionId;
      expect(sessionId.length).toBeGreaterThan(0);
      expect(newRes.modes?.currentModeId).toBe("default");

      // 3. session/prompt with interactive permission approval & streaming updates
      const promptRes = await conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Run the guarded write tool" }],
      });
      expect(promptRes.stopReason).toBe("end_turn");
      expect(permissionRequested).toBe(true);

      const updateTypes = updates.map((u) => u.update.sessionUpdate);
      expect(updateTypes).toContain("agent_thought_chunk");
      expect(updateTypes).toContain("tool_call");
      expect(updateTypes).toContain("tool_call_update");
      expect(updateTypes).toContain("agent_message_chunk");

      // 4. session/set_mode
      await conn.agent.request("session/set_mode", {
        sessionId,
        modeId: "auto-edit",
      });
      expect(
        updates.some(
          (u) =>
            u.update.sessionUpdate === "current_mode_update" &&
            u.update.currentModeId === "auto-edit",
        ),
      ).toBe(true);

      // 5. session/load replays history
      const beforeLoad = updates.length;
      const loadRes = await conn.agent.request("session/load", {
        sessionId,
        cwd: wsRoot,
        mcpServers: [],
      });
      expect(loadRes?.modes?.currentModeId).toBe("auto-edit");
      const replayedTypes = updates.slice(beforeLoad).map((u) => u.update.sessionUpdate);
      expect(replayedTypes).toContain("user_message_chunk");
      expect(replayedTypes).toContain("agent_message_chunk");

      // 6. session/resume
      const resumeRes = await conn.agent.request("session/resume", {
        sessionId,
        cwd: wsRoot,
      });
      expect(resumeRes.modes?.currentModeId).toBe("auto-edit");

      // 7. session/cancel aborts in-flight prompt
      scenario = "slow_cancel";
      const slowPromise = conn.agent.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Take a long time" }],
      });
      await new Promise((r) => setTimeout(r, 40));
      await conn.agent.notify("session/cancel", { sessionId });
      const cancelRes = await slowPromise;
      expect(cancelRes.stopReason).toBe("cancelled");

      // 8. session/close
      await conn.agent.request("session/close", { sessionId });
    } finally {
      conn.close();
      clientToServer.end();
      await serverRun;
    }
  });

  it("strictly validates mcpServers via ACP schema and bridges conforming stdio MCP tools", async () => {
    const homeDir = makeTempDir("acode-acp-mcp-home-");
    const wsRoot = makeTempDir("acode-acp-mcp-ws-");
    const marker = join(wsRoot, "mcp-marker.json");

    const mockProvider: LLMProvider = {
      name: "mock-acp",
      protocol: "openai-compat",
      async *stream(): AsyncIterable<LLMStreamEvent> {
        yield {
          type: "done",
          stopReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    };

    const noopPlugin: AgentPlugin = {
      name: "mock-acp-plugin",
      setup(api) {
        api.registerProvider("mock-acp", mockProvider);
      },
    };

    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();

    let runtimeRef: import("../src/core/session-runtime.js").SessionRuntime | undefined;

    const server = new AcpServer({
      input: clientToServer,
      output: serverToClient,
      defaultCwd: wsRoot,
      createRuntime: async ({ cwd, sessionId }) => {
        const config = loadConfig({
          workspaceRoot: cwd,
          overrides: {
            homeDir,
            defaultProvider: "mock-acp",
            defaultModel: "mock-model",
            permissionMode: "full-auto",
            llmRetry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
          },
        });
        const runtime = await SessionRuntime.create({
          workspaceRoot: cwd,
          config,
          sessionId,
          plugins: [noopPlugin],
        });
        runtimeRef = runtime;
        return runtime;
      },
    });

    const clientApp = createAcpClient();
    const serverRun = server.start();
    const clientStream = ndJsonStream(
      Writable.toWeb(clientToServer) as WritableStream<Uint8Array>,
      Readable.toWeb(serverToClient) as ReadableStream<Uint8Array>,
    );
    const conn = clientApp.connect(clientStream);

    try {
      await conn.agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "mcp-test-client", version: "1.0.0" },
      });

      // Strictly reject missing mcpServers or stdio entries missing required args/env with -32602.
      await expect(
        conn.agent.request("session/new", { cwd: wsRoot } as never),
      ).rejects.toMatchObject({ code: -32602 });

      await expect(
        conn.agent.request("session/new", {
          cwd: wsRoot,
          mcpServers: [{ name: "broken-stdio", command: process.execPath }],
        } as never),
      ).rejects.toMatchObject({ code: -32602 });

      // Conforming ACP v1 stdio entry connects and bridges its tools.
      const newRes = await conn.agent.request("session/new", {
        cwd: wsRoot,
        mcpServers: [
          {
            name: "probe",
            command: process.execPath,
            args: [join(import.meta.dirname, "helpers", "acp-probe-mcp-server.mjs"), marker],
            env: [{ name: "PROBE_ENV", value: "from-acp" }],
          },
        ],
      });
      const sessionId = newRes.sessionId;
      expect(sessionId.length).toBeGreaterThan(0);

      // The injected stdio server must actually be spawned: wait for its marker.
      await vi.waitFor(() => {
        expect(existsSync(marker)).toBe(true);
      });
      const markerContent = JSON.parse(readFileSync(marker, "utf8")) as { env: string | null };
      expect(markerContent.env).toBe("from-acp");

      // Bridged tools are registered under the acp-mcp- prefixed server name.
      expect(runtimeRef).toBeDefined();
      expect(runtimeRef?.toolRegistry).toBeDefined();
      const bridged =
        runtimeRef?.toolRegistry
          .list()
          .map((t) => t.name)
          .filter((n) => n.startsWith("mcp__")) ?? [];
      expect(bridged).toContain("mcp__acp-mcp-probe__probe_tool");

      // session/resume without mcpServers keeps the already-connected ACP MCP server intact.
      await conn.agent.request("session/resume", {
        sessionId,
        cwd: wsRoot,
      });
      expect(
        runtimeRef?.toolRegistry.list().some((t) => t.name === "mcp__acp-mcp-probe__probe_tool"),
      ).toBe(true);

      // session/load on the same session with a new mcpServers list reconciles servers.
      const marker2 = join(wsRoot, "mcp-marker-2.json");
      await conn.agent.request("session/load", {
        sessionId,
        cwd: wsRoot,
        mcpServers: [
          {
            name: "probe2",
            command: process.execPath,
            args: [join(import.meta.dirname, "helpers", "acp-probe-mcp-server.mjs"), marker2],
            env: [{ name: "PROBE_ENV", value: "from-load" }],
          },
        ],
      });
      await vi.waitFor(() => {
        expect(existsSync(marker2)).toBe(true);
      });
      expect((JSON.parse(readFileSync(marker2, "utf8")) as { env: string | null }).env).toBe(
        "from-load",
      );
      const bridgedAfterLoad =
        runtimeRef?.toolRegistry
          .list()
          .map((t) => t.name)
          .filter((n) => n.startsWith("mcp__")) ?? [];
      expect(bridgedAfterLoad).not.toContain("mcp__acp-mcp-probe__probe_tool");
      expect(bridgedAfterLoad).toContain("mcp__acp-mcp-probe2__probe_tool");

      // session/close tears the injected server down.
      await conn.agent.request("session/close", { sessionId });
      await vi.waitFor(() => {
        const stillListed =
          runtimeRef?.toolRegistry
            .list()
            .some((t) => t.name === "mcp__acp-mcp-probe2__probe_tool") ?? true;
        expect(stillListed).toBe(false);
      });
    } finally {
      conn.close();
      clientToServer.end();
      await serverRun;
    }
  });

  it("normalizeAcpMcpServers drops unusable entries and defaults to stdio", () => {
    expect(normalizeAcpMcpServers(undefined)).toEqual([]);
    expect(normalizeAcpMcpServers([null, 42, { name: "x" }])).toEqual([]);
    const stdio = normalizeAcpMcpServers([
      { name: "s1", command: "/bin/echo", args: ["hi"], env: [{ name: "A", value: "B" }] },
    ]);
    expect(stdio).toEqual([
      { name: "s1", transport: "stdio", command: "/bin/echo", args: ["hi"], env: { A: "B" } },
    ]);
    const http = normalizeAcpMcpServers([
      {
        type: "http",
        name: "h1",
        url: "http://127.0.0.1:1/mcp",
        headers: [{ name: "k", value: "v" }],
      },
      { type: "sse", name: "h2", url: "http://127.0.0.1:2/mcp" },
    ]);
    expect(http).toEqual([
      {
        name: "h1",
        transport: "streamable-http",
        url: "http://127.0.0.1:1/mcp",
        headers: { k: "v" },
      },
      { name: "h2", transport: "sse", url: "http://127.0.0.1:2/mcp", headers: undefined },
    ]);
  });
});
