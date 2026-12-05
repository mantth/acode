import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import { builtinCommandsPlugin } from "../src/plugins/builtin-commands.js";
import type { AgentPlugin } from "../src/plugins/types.js";
import { createGuiPlugin } from "../src/ui/gui/gui-plugin.js";
import { createGuiServer, type GuiStateSnapshot } from "../src/ui/gui/server.js";

describe("GUI Gateway Server (HTTP + SSE + Interactive Approval)", () => {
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

  it("enforces bearer auth, injects token into index.html, serves state/hints/mutations, and streams SSE with interactive approval", async () => {
    const homeDir = makeTempDir("acode-gui-home-");
    const wsRoot = makeTempDir("acode-gui-ws-");
    const staticDir = makeTempDir("acode-gui-static-");

    writeFileSync(
      join(staticDir, "index.html"),
      "<!doctype html><html><head><title>acode</title></head><body><div id='root'></div></body></html>",
      "utf8",
    );

    const skillDir = join(wsRoot, ".acode", "skills", "demo-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo skill for GUI testing\n---\nDemo instructions\n",
      "utf8",
    );

    let turnCall = 0;
    const mockProvider: LLMProvider = {
      name: "mock-gui",
      protocol: "openai-compat",
      async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        turnCall++;
        if (turnCall === 1) {
          yield { type: "thinking_delta", delta: "Planning tool invocation." };
          yield { type: "text_delta", delta: "Checking action..." };
          yield {
            type: "tool_call_complete",
            id: "call_gui_1",
            name: "gui_guarded_tool",
            arguments: { value: "hello" },
          };
          yield {
            type: "done",
            stopReason: "tool_use",
            usage: { inputTokens: 15, outputTokens: 10, totalTokens: 25 },
          };
          return;
        }
        yield { type: "text_delta", delta: "Approved and completed!" };
        yield {
          type: "done",
          stopReason: "stop",
          usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
        };
      },
    };

    const mockPlugin: AgentPlugin = {
      name: "mock-gui-plugin",
      setup(api) {
        api.registerProvider("mock-gui", mockProvider);
        api.registerTool({
          name: "gui_guarded_tool",
          description: "A write-category tool requiring interactive approval",
          category: "write",
          parameters: z.object({ value: z.string() }),
          async execute(args) {
            return { content: `EXECUTED:${String(args.value)}` };
          },
        });
      },
    };

    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: {
        homeDir,
        defaultProvider: "mock-gui",
        defaultModel: "mock-model-1",
        providers: {
          "mock-gui": {
            protocol: "openai-compat",
            models: ["mock-model-1", "mock-model-2"],
          },
        },
        permissions: {
          read: "allow",
          memory: "allow",
          write: "ask",
          execute: "ask",
          network: "ask",
          mcp: "ask",
          custom: "ask",
        },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      plugins: [builtinCommandsPlugin, createGuiPlugin(), mockPlugin],
    });

    expect(runtime.getFrontend("gui")).toBeDefined();

    const server = createGuiServer(runtime, {
      host: "127.0.0.1",
      port: 0,
      staticDir,
    });

    const { url } = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    try {
      // 1. Static index.html injects per-launch auth token
      const htmlRes = await fetch(`${url}/`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain(`<meta name="acode-token" content="${server.token}" />`);

      // 2. Unauthorized API request returns 401
      const unauth = await fetch(`${url}/api/state`);
      expect(unauth.status).toBe(401);

      // 3. Authenticated /api/state returns full snapshot
      const stateRes = await fetch(`${url}/api/state`, { headers: authHeaders });
      expect(stateRes.status).toBe(200);
      const state = (await stateRes.json()) as GuiStateSnapshot;
      expect(state.workspaceRoot).toBe(wsRoot);
      expect(state.locale).toBe("en");
      expect(state.session?.model).toBe("mock-model-1");
      expect(state.skills.some((s) => s.name === "demo-skill")).toBe(true);

      // 4. Slash command hints endpoint & locale switching
      const hintsRes = await fetch(`${url}/api/slash-hints?q=${encodeURIComponent("/thinking ")}`, {
        headers: authHeaders,
      });
      expect(hintsRes.status).toBe(200);
      const hints = (await hintsRes.json()) as {
        items: Array<{ label: string; description: string }>;
      };
      expect(hints.items.some((i) => i.label === "/thinking high")).toBe(true);

      // Switch locale to zh via POST /api/locale -> slash command labels stay English, descriptions translate
      const badLocaleRes = await fetch(`${url}/api/locale`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ locale: "invalid" }),
      });
      expect(badLocaleRes.status).toBe(400);

      const zhLocaleRes = await fetch(`${url}/api/locale`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ locale: "zh" }),
      });
      expect(zhLocaleRes.status).toBe(200);
      expect(runtime.getLocale()).toBe("zh");

      const zhHintsRes = await fetch(`${url}/api/slash-hints?q=${encodeURIComponent("/models")}`, {
        headers: authHeaders,
      });
      expect(zhHintsRes.status).toBe(200);
      const zhHints = (await zhHintsRes.json()) as {
        items: Array<{ label: string; description: string }>;
      };
      const zhModels = zhHints.items.find((i) => i.label === "/models");
      expect(zhModels?.description).toContain("模型");

      // Switch back to en via /lang en command
      const langCmdRes = await fetch(`${url}/api/command`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ line: "/lang en" }),
      });
      expect(langCmdRes.status).toBe(200);
      expect(runtime.getLocale()).toBe("en");

      // 5. Runtime mutations: thinking, permission mode, model, skill pin, memory create/delete
      const thinkRes = await fetch(`${url}/api/thinking`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ level: "high" }),
      });
      expect(thinkRes.status).toBe(200);
      expect(runtime.getThinkingLevel()).toBe("high");

      const badPermRes = await fetch(`${url}/api/permission-mode`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ mode: "invalid" }),
      });
      expect(badPermRes.status).toBe(400);

      const permRes = await fetch(`${url}/api/permission-mode`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ mode: "auto-edit" }),
      });
      expect(permRes.status).toBe(200);
      expect(runtime.getPermissionMode()).toBe("auto-edit");
      const permJson = (await permRes.json()) as { mode: string; permissions: { write: string } };
      expect(permJson.mode).toBe("auto-edit");
      expect(permJson.permissions.write).toBe("allow");

      // Restore default mode so subsequent write tool call triggers interactive approval
      const resetPermRes = await fetch(`${url}/api/permission-mode`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ mode: "default" }),
      });
      expect(resetPermRes.status).toBe(200);
      expect(runtime.getPermissionMode()).toBe("default");

      const modelRes = await fetch(`${url}/api/model`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "mock-gui", model: "mock-model-2" }),
      });
      expect(modelRes.status).toBe(200);
      expect(runtime.getSessionInfo().model).toBe("mock-model-2");

      const skillRes = await fetch(`${url}/api/skills/toggle`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ name: "demo-skill", active: true }),
      });
      expect(skillRes.status).toBe(200);
      expect(runtime.skills.listActiveForSession(runtime.getSessionInfo().sessionId)).toContain(
        "demo-skill",
      );

      const memCreate = await fetch(`${url}/api/memories`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ scope: "workspace", content: "GUI memory test note" }),
      });
      expect(memCreate.status).toBe(201);
      const createdMem = (await memCreate.json()) as { memory: { id: string } };
      const memDel = await fetch(
        `${url}/api/memories/${encodeURIComponent(createdMem.memory.id)}`,
        {
          method: "DELETE",
          headers: authHeaders,
        },
      );
      expect(memDel.status).toBe(200);

      // 6. Connect SSE stream, trigger /api/prompt, approve tool interactively, verify completion
      const sseAbort = new AbortController();
      const sseRes = await fetch(`${url}/api/events?token=${encodeURIComponent(server.token)}`, {
        signal: sseAbort.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.body).toBeTruthy();

      const seenEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
      let approvedId: string | null = null;
      let agentEnded = false;

      const reader = sseRes.body?.getReader();
      const decoder = new TextDecoder();

      const readLoop = (async () => {
        if (!reader) return;
        let buffer = "";
        while (!agentEnded) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";

          for (const frame of frames) {
            const lines = frame.split("\n");
            let eventName = "message";
            let dataRaw = "";
            for (const line of lines) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              if (line.startsWith("data:")) dataRaw += line.slice(5).trim();
            }
            if (!dataRaw) continue;
            const parsed = JSON.parse(dataRaw) as Record<string, unknown>;
            seenEvents.push({ event: eventName, data: parsed });

            if (eventName === "approval_required" && typeof parsed.id === "string") {
              approvedId = parsed.id;
              await fetch(`${url}/api/approvals/${encodeURIComponent(parsed.id)}`, {
                method: "POST",
                headers: authHeaders,
                body: JSON.stringify({ decision: "allow" }),
              });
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
        body: JSON.stringify({ text: "Run the guarded tool please" }),
      });
      expect(promptRes.status).toBe(202);

      await readLoop;
      sseAbort.abort();

      expect(approvedId).toBeTruthy();
      expect(
        seenEvents.some((e) => e.event === "agent_event" && e.data.type === "thinking_delta"),
      ).toBe(true);
      expect(seenEvents.some((e) => e.event === "agent_event" && e.data.type === "tool_end")).toBe(
        true,
      );

      const finalStateRes = await fetch(`${url}/api/state`, { headers: authHeaders });
      const finalState = (await finalStateRes.json()) as GuiStateSnapshot;
      const lastMsg = finalState.messages[finalState.messages.length - 1];
      expect(lastMsg?.role).toBe("assistant");
      expect(JSON.stringify(lastMsg?.content)).toContain("Approved and completed!");

      // Verify /api/models only returns user-configured models and omits unconfigured built-in defaults
      const modelsRes = await fetch(`${url}/api/models`, { headers: authHeaders });
      expect(modelsRes.status).toBe(200);
      const modelsPayload = (await modelsRes.json()) as {
        models: Array<{ provider: string; id: string; source: string }>;
      };
      expect(modelsPayload.models.map((m) => `${m.provider}/${m.id}`)).toEqual([
        "mock-gui/mock-model-1",
        "mock-gui/mock-model-2",
      ]);
    } finally {
      await server.stop();
      await runtime.dispose();
    }
  });

  it("shows only remote /models in GUI when active built-in provider has no explicit config models", async () => {
    const homeDir = makeTempDir("acode-gui-remote-home-");
    const wsRoot = makeTempDir("acode-gui-remote-ws-");

    const remoteMockProvider: LLMProvider = {
      name: "openai",
      protocol: "openai-compat",
      async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        yield { type: "done", stopReason: "stop" };
      },
      async listModels() {
        return [{ id: "remote-only-a" }, { id: "remote-only-b" }];
      },
    };

    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      env: {},
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      plugins: [
        createGuiPlugin(),
        {
          name: "override-openai-for-test",
          setup(api) {
            api.registerProvider("openai", remoteMockProvider);
          },
        },
      ],
    });

    const server = createGuiServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();
    const authHeaders = { Authorization: `Bearer ${server.token}` };

    try {
      const stateRes = await fetch(`${url}/api/state`, { headers: authHeaders });
      expect(stateRes.status).toBe(200);
      const state = (await stateRes.json()) as GuiStateSnapshot;
      expect(state.session?.model).toBe("remote-only-a");
      expect(state.models.map((m) => m.id)).toEqual(["remote-only-a", "remote-only-b"]);
      expect(state.models.every((m) => m.source === "remote")).toBe(true);
    } finally {
      await server.stop();
      await runtime.dispose();
    }
  });

  it("rejects startup when no model is configured and remote /models cannot be fetched", async () => {
    const homeDir = makeTempDir("acode-nomodel-home-");
    const wsRoot = makeTempDir("acode-nomodel-ws-");

    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      env: {},
    });

    await expect(
      SessionRuntime.create({
        workspaceRoot: wsRoot,
        config,
        connectMcp: false,
        fetchImpl: async () => {
          throw new Error("ECONNREFUSED");
        },
      }),
    ).rejects.toThrow(/No model is configured/);
  });

  it("reuses the latest session when reuseLatestSession is true and supports physical DELETE /api/sessions/:id", async () => {
    const homeDir = makeTempDir("acode-reuse-home-");
    const wsRoot = makeTempDir("acode-reuse-ws-");
    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      overrides: { defaultModel: "test-model" },
    });

    // First startup creates a session
    const runtime1 = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      connectMcp: false,
      syncRemoteModels: false,
      reuseLatestSession: true,
    });
    const firstSession = runtime1.getSessionInfo();
    const secondSession = runtime1.createNewSession("Second Session");
    await runtime1.dispose();

    // Restart with reuseLatestSession: true (GUI mode) reuses the latest session
    const runtime2 = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      connectMcp: false,
      syncRemoteModels: false,
      reuseLatestSession: true,
    });
    expect(runtime2.getSessionInfo().sessionId).toBe(secondSession.sessionId);

    // Physical deletion via DELETE /api/sessions/:id removes DB row & JSONL file
    const server = createGuiServer(runtime2, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();
    const authHeaders = { Authorization: `Bearer ${server.token}` };
    try {
      expect(existsSync(firstSession.jsonlPath)).toBe(true);
      const delRes = await fetch(
        `${url}/api/sessions/${encodeURIComponent(firstSession.sessionId)}`,
        {
          method: "DELETE",
          headers: authHeaders,
        },
      );
      expect(delRes.status).toBe(200);
      expect(existsSync(firstSession.jsonlPath)).toBe(false);
      expect(runtime2.listSessions(20).some((s) => s.sessionId === firstSession.sessionId)).toBe(
        false,
      );
    } finally {
      await server.stop();
      await runtime2.dispose();
    }

    // Startup without reuseLatestSession (TUI mode) creates a brand new session
    const runtime3 = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      connectMcp: false,
      syncRemoteModels: false,
    });
    try {
      expect(runtime3.getSessionInfo().sessionId).not.toBe(secondSession.sessionId);
    } finally {
      await runtime3.dispose();
    }
  });

  it("supports listing workspaces, browsing directories, and switching projects via POST /api/workspace", async () => {
    const homeDir = makeTempDir("acode-ws-switch-home-");
    const wsA = makeTempDir("acode-ws-a-");
    const wsB = makeTempDir("acode-ws-b-");
    mkdirSync(join(wsA, "sub-alpha"), { recursive: true });

    const makeRuntime = async (root: string) =>
      await SessionRuntime.create({
        workspaceRoot: root,
        config: loadConfig({
          workspaceRoot: root,
          homeDir,
          overrides: { defaultModel: "test-model" },
        }),
        connectMcp: false,
        syncRemoteModels: false,
        reuseLatestSession: true,
      });

    const initialRuntime = await makeRuntime(wsA);
    const server = createGuiServer(initialRuntime, {
      host: "127.0.0.1",
      port: 0,
      onSwitchWorkspace: async (nextRoot) => await makeRuntime(nextRoot),
    });

    const { url } = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    try {
      // Directory browser lists subdirectories
      const dirsRes = await fetch(`${url}/api/fs/dirs?path=${encodeURIComponent(wsA)}`, {
        headers: authHeaders,
      });
      expect(dirsRes.status).toBe(200);
      const dirsJson = (await dirsRes.json()) as {
        currentPath: string;
        dirs: Array<{ name: string; path: string }>;
      };
      expect(dirsJson.currentPath).toBe(wsA);
      expect(dirsJson.dirs.some((d) => d.name === "sub-alpha")).toBe(true);

      // Switch to workspace B
      const switchRes = await fetch(`${url}/api/workspace`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ workspaceRoot: wsB }),
      });
      expect(switchRes.status).toBe(200);
      const switchJson = (await switchRes.json()) as {
        workspaceRoot: string;
        switched: boolean;
      };
      expect(switchJson.workspaceRoot).toBe(wsB);
      expect(switchJson.switched).toBe(true);

      // Snapshot now reflects workspace B and lists both workspaces
      const stateRes = await fetch(`${url}/api/state`, { headers: authHeaders });
      expect(stateRes.status).toBe(200);
      const state = (await stateRes.json()) as GuiStateSnapshot;
      expect(state.workspaceRoot).toBe(wsB);
      expect(state.canSwitchWorkspace).toBe(true);
      expect(state.workspaces.map((w) => w.workspaceRoot)).toEqual(
        expect.arrayContaining([wsA, wsB]),
      );
    } finally {
      await server.stop();
      await initialRuntime.dispose();
    }
  });
});
