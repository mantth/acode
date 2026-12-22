import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import { builtinCommandsPlugin } from "../src/plugins/builtin-commands.js";
import { createInteractiveUIPlugin } from "../src/plugins/interactive-ui/index.js";
import type { AgentPlugin } from "../src/plugins/types.js";
import { createGuiPlugin } from "../src/ui/gui/gui-plugin.js";
import {
  createGuiServer,
  type GuiStateSnapshot,
  type PendingInteractiveUIItem,
} from "../src/ui/gui/server.js";

async function canReachLoopback(): Promise<boolean> {
  return await new Promise<boolean>((resolveReady) => {
    const server = createServer();
    server.once("error", () => resolveReady(false));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        resolveReady(false);
        return;
      }
      const socket = connect(address.port, "127.0.0.1");
      socket.once("connect", () => {
        socket.end();
        server.close();
        resolveReady(true);
      });
      socket.once("error", () => {
        socket.destroy();
        server.close();
        resolveReady(false);
      });
    });
  });
}

const loopbackAvailable = await canReachLoopback();

describe.skipIf(!loopbackAvailable)("interactive-ui (render_ui) over the GUI gateway", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("streams blocking render_ui over SSE, accepts submission, and returns payload to the model", async () => {
    const homeDir = makeTempDir("acode-iui-home-");
    const wsRoot = makeTempDir("acode-iui-ws-");
    const staticDir = makeTempDir("acode-iui-static-");
    writeFileSync(
      join(staticDir, "index.html"),
      "<!doctype html><html><head><title>acode</title></head><body><div id='root'></div></body></html>",
      "utf8",
    );

    let turnCall = 0;
    const mockProvider: LLMProvider = {
      name: "mock-iui",
      protocol: "openai-compat",
      async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        turnCall++;
        if (turnCall === 1) {
          yield {
            type: "tool_call_complete",
            id: "call_ui_1",
            name: "render_ui",
            arguments: {
              title: "Release Config",
              description: "Choose release channel",
              html: "<button onclick=\"window.acodeUI.submit({ channel: 'beta' })\">Submit</button>",
              wait_for_response: true,
              submit_hint: "Click Submit to confirm",
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", delta: "Configured beta release channel." };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const mockPlugin: AgentPlugin = {
      name: "mock-iui-provider",
      setup(api) {
        api.registerProvider("mock-iui", mockProvider);
      },
    };

    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: {
        homeDir,
        defaultProvider: "mock-iui",
        defaultModel: "mock-model-1",
        providers: {
          "mock-iui": {
            protocol: "openai-compat",
            models: ["mock-model-1"],
          },
        },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      plugins: [builtinCommandsPlugin, createGuiPlugin(), createInteractiveUIPlugin(), mockPlugin],
    });
    expect(runtime.toolRegistry.get("render_ui")).toBeDefined();

    const server = createGuiServer(runtime, { host: "127.0.0.1", port: 0, staticDir });
    const { url } = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    const sseAbort = new AbortController();
    const seenEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    let uiItem: PendingInteractiveUIItem | undefined;
    let submitStatus = 0;
    let agentEnded = false;

    try {
      const sseRes = await fetch(`${url}/api/events`, {
        headers: authHeaders,
        signal: sseAbort.signal,
      });

      const readLoop = (async () => {
        const reader = sseRes.body?.getReader();
        if (!reader) return;
        const decoder = new TextDecoder();
        let buffer = "";
        while (!agentEnded) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            let eventName = "message";
            let dataRaw = "";
            for (const line of frame.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              if (line.startsWith("data:")) dataRaw += line.slice(5).trim();
            }
            if (!dataRaw) continue;
            const parsed = JSON.parse(dataRaw) as Record<string, unknown>;
            seenEvents.push({ event: eventName, data: parsed });

            if (eventName === "ui_required" && typeof parsed.id === "string") {
              uiItem = parsed as unknown as PendingInteractiveUIItem;
              const submitRes = await fetch(
                `${url}/api/interactive-ui/${encodeURIComponent(parsed.id)}`,
                {
                  method: "POST",
                  headers: authHeaders,
                  body: JSON.stringify({
                    text: "Beta channel selected",
                    data: { channel: "beta", dryRun: false },
                  }),
                },
              );
              submitStatus = submitRes.status;
            }

            if (eventName === "agent_event" && parsed.type === "agent_end") {
              agentEnded = true;
              break;
            }
          }
        }
      })();

      const promptRes = await fetch(`${url}/api/prompt`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "Configure release" }),
      });
      expect(promptRes.status).toBe(202);

      await readLoop;
      sseAbort.abort();

      expect(uiItem?.request.title).toBe("Release Config");
      expect(uiItem?.request.toolCallId).toBe("call_ui_1");
      expect(uiItem?.request.waitForResponse).toBe(true);
      expect(submitStatus).toBe(200);
      expect(seenEvents.some((e) => e.event === "ui_resolved" && e.data.id === uiItem?.id)).toBe(
        true,
      );

      const stateRes = await fetch(`${url}/api/state`, { headers: authHeaders });
      const state = (await stateRes.json()) as GuiStateSnapshot;
      expect(state.pendingInteractiveUIs).toEqual([]);
      const transcript = JSON.stringify(state.messages);
      expect(transcript).toContain("Beta channel selected");
      expect(transcript).toContain("beta");
      expect(turnCall).toBeGreaterThanOrEqual(2);
    } finally {
      sseAbort.abort();
      await server.stop();
      await runtime.dispose();
    }
  });

  it("resolves non-blocking render_ui immediately without queueing pendingInteractiveUIs", async () => {
    const homeDir = makeTempDir("acode-iui-nb-home-");
    const wsRoot = makeTempDir("acode-iui-nb-ws-");
    const staticDir = makeTempDir("acode-iui-nb-static-");
    writeFileSync(
      join(staticDir, "index.html"),
      "<!doctype html><html><head><title>acode</title></head><body><div id='root'></div></body></html>",
      "utf8",
    );

    let turnCall = 0;
    const mockProvider: LLMProvider = {
      name: "mock-iui-nb",
      protocol: "openai-compat",
      async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        turnCall++;
        if (turnCall === 1) {
          yield {
            type: "tool_call_complete",
            id: "call_ui_inline",
            name: "render_ui",
            arguments: {
              title: "Interactive Diagram",
              html: "<svg width='200' height='100'><rect width='200' height='100'/></svg>",
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", delta: "Here is the interactive diagram above." };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const mockPlugin: AgentPlugin = {
      name: "mock-iui-nb-provider",
      setup(api) {
        api.registerProvider("mock-iui-nb", mockProvider);
      },
    };

    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: {
        homeDir,
        defaultProvider: "mock-iui-nb",
        defaultModel: "mock-model-1",
        providers: {
          "mock-iui-nb": {
            protocol: "openai-compat",
            models: ["mock-model-1"],
          },
        },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      plugins: [builtinCommandsPlugin, createGuiPlugin(), createInteractiveUIPlugin(), mockPlugin],
    });

    const server = createGuiServer(runtime, { host: "127.0.0.1", port: 0, staticDir });
    const { url } = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    try {
      await runtime.prompt("Draw a diagram");
      const stateRes = await fetch(`${url}/api/state`, { headers: authHeaders });
      const state = (await stateRes.json()) as GuiStateSnapshot;
      expect(state.pendingInteractiveUIs).toEqual([]);
      const transcript = JSON.stringify(state.messages);
      expect(transcript).toContain('Rendered interactive UI \\"Interactive Diagram\\" (inline).');
      expect(turnCall).toBe(2);
    } finally {
      await server.stop();
      await runtime.dispose();
    }
  });

  it("guides recovery on length-truncated render_ui calls and serves file_path snapshots via GET /api/interactive-ui/content", async () => {
    const homeDir = makeTempDir("acode-iui-file-home-");
    const wsRoot = makeTempDir("acode-iui-file-ws-");
    const staticDir = makeTempDir("acode-iui-file-static-");
    writeFileSync(
      join(staticDir, "index.html"),
      "<!doctype html><html><head><title>acode</title></head><body><div id='root'></div></body></html>",
      "utf8",
    );
    writeFileSync(join(wsRoot, "widget.css"), ".box { padding: 8px; }", "utf8");
    writeFileSync(
      join(wsRoot, "widget.html"),
      '<link rel="stylesheet" href="./widget.css"><div class="box">Recovered Widget</div>',
      "utf8",
    );

    let turnCall = 0;
    const seenToolErrors: string[] = [];
    const mockProvider: LLMProvider = {
      name: "mock-iui-recover",
      protocol: "openai-compat",
      async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        turnCall++;
        if (turnCall === 1) {
          yield {
            type: "tool_call_complete",
            id: "call_ui_trunc",
            name: "render_ui",
            arguments: { _raw: '{"title":"Big App","html":"<div>truncated...' },
          };
          yield { type: "done", stopReason: "length" };
          return;
        }
        if (turnCall === 2) {
          for (const msg of req.messages) {
            if (msg.role === "tool") {
              for (const b of msg.content) {
                if (b.type === "tool_result") {
                  seenToolErrors.push(b.content);
                }
              }
            }
          }
          yield {
            type: "tool_call_complete",
            id: "call_ui_file",
            name: "render_ui",
            arguments: {
              title: "Recovered Widget",
              file_path: "widget.html",
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", delta: "Rendered via file_path." };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const mockPlugin: AgentPlugin = {
      name: "mock-iui-recover-provider",
      setup(api) {
        api.registerProvider("mock-iui-recover", mockProvider);
      },
    };

    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: {
        homeDir,
        defaultProvider: "mock-iui-recover",
        defaultModel: "mock-model-1",
        providers: {
          "mock-iui-recover": {
            protocol: "openai-compat",
            models: ["mock-model-1"],
          },
        },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      plugins: [builtinCommandsPlugin, createGuiPlugin(), createInteractiveUIPlugin(), mockPlugin],
    });

    const server = createGuiServer(runtime, { host: "127.0.0.1", port: 0, staticDir });
    const { url } = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    try {
      await runtime.prompt("Build a complex dashboard");
      expect(turnCall).toBe(3);
      expect(seenToolErrors.some((msg) => msg.includes("stopReason=length"))).toBe(true);
      expect(seenToolErrors.some((msg) => msg.includes("file_path"))).toBe(true);

      const stateRes = await fetch(`${url}/api/state`, { headers: authHeaders });
      const state = (await stateRes.json()) as GuiStateSnapshot;
      const toolResults = state.messages
        .filter((m) => m.role === "tool")
        .flatMap((m) => m.content)
        .filter((b) => b.type === "tool_result");
      const fileUiRes = toolResults.find((b) => b.toolCallId === "call_ui_file");
      expect(fileUiRes?.isError).toBeFalsy();
      expect(fileUiRes?.artifactPath).toBeTruthy();

      // Load snapshot via GET /api/interactive-ui/content
      const contentRes = await fetch(
        `${url}/api/interactive-ui/content?path=${encodeURIComponent(fileUiRes?.artifactPath as string)}`,
        { headers: authHeaders },
      );
      expect(contentRes.status).toBe(200);
      const contentJson = (await contentRes.json()) as { html: string };
      expect(contentJson.html).toContain('<style data-inlined-src="./widget.css">');
      expect(contentJson.html).toContain(".box { padding: 8px; }");
      expect(contentJson.html).toContain("Recovered Widget");

      // Traversal outside workspace/scratch must be rejected with 403
      const deniedRes = await fetch(
        `${url}/api/interactive-ui/content?path=${encodeURIComponent("../../../etc/passwd")}`,
        { headers: authHeaders },
      );
      expect(deniedRes.status).toBe(403);
    } finally {
      await server.stop();
      await runtime.dispose();
    }
  });
});
