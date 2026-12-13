import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { ToolApprovalDecision } from "../src/core/types.js";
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

  function collectSse(
    response: Response,
    onEvent?: (event: string, data: Record<string, unknown>) => void,
  ): { events: Array<{ event: string; data: Record<string, unknown> }>; closed: Promise<void> } {
    const events: Array<{ event: string; data: Record<string, unknown> }> = [];
    const closed = (async () => {
      const reader = response.body?.getReader();
      if (!reader) return;
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const lines = frame.split("\n");
          const event =
            lines
              .find((line) => line.startsWith("event:"))
              ?.slice(6)
              .trim() ?? "message";
          const dataRaw = lines
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("");
          if (!dataRaw) continue;
          const data = JSON.parse(dataRaw) as Record<string, unknown>;
          events.push({ event, data });
          onEvent?.(event, data);
        }
      }
    })();
    return { events, closed };
  }

  async function waitForCondition<T>(read: () => T | undefined): Promise<T> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const result = read();
      if (result !== undefined) return result;
      if (Date.now() >= deadline) throw new Error("Timed out waiting for GUI event");
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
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

  it("denies every pending approval for an aborted session, emits updates, and preserves other sessions", async () => {
    const homeDir = makeTempDir("acode-gui-abort-home-");
    const wsRoot = makeTempDir("acode-gui-abort-ws-");
    const provider: LLMProvider = {
      name: "mock-gui-abort",
      protocol: "openai-compat",
      async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        yield {
          type: "tool_call_complete",
          id: "call_abort_approval",
          name: "gui_abort_guarded_tool",
          arguments: {},
        };
        yield { type: "done", stopReason: "tool_use" };
      },
    };
    const plugin: AgentPlugin = {
      name: "mock-gui-abort-plugin",
      setup(api) {
        api.registerProvider("mock-gui-abort", provider);
        api.registerTool({
          name: "gui_abort_guarded_tool",
          description: "Guarded tool used to test aborting approvals",
          category: "write",
          parameters: z.object({}),
          async execute() {
            return { content: "SHOULD_NOT_EXECUTE" };
          },
        });
      },
    };
    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: {
        homeDir,
        defaultProvider: "mock-gui-abort",
        defaultModel: "mock-model",
        providers: {
          "mock-gui-abort": { protocol: "openai-compat", models: ["mock-model"] },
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
      connectMcp: false,
      syncRemoteModels: false,
      plugins: [plugin],
    });
    const sessionId = runtime.getSessionInfo().sessionId;
    const workspaceId = runtime.getSessionInfo().workspaceId;
    const server = createGuiServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };
    const sseAbort = new AbortController();
    let otherApproval: Promise<ToolApprovalDecision> | undefined;

    try {
      const sseRes = await fetch(`${url}/api/events?token=${encodeURIComponent(server.token)}`, {
        signal: sseAbort.signal,
      });
      expect(sseRes.status).toBe(200);
      const { events, closed } = collectSse(sseRes);
      const approvalRequest = (toolCallId: string) => ({
        sessionId,
        workspaceId,
        toolCallId,
        toolName: "gui_abort_guarded_tool",
        category: "write" as const,
        args: {},
      });
      const authorizeDecision = async (
        request: ReturnType<typeof approvalRequest>,
      ): Promise<ToolApprovalDecision> => {
        const result = await runtime.authorizer.authorize(request);
        return result.allowed ? "allow" : "deny";
      };
      const firstDirectApproval = authorizeDecision(approvalRequest("direct_abort_1"));
      const secondDirectApproval = authorizeDecision(approvalRequest("direct_abort_2"));
      otherApproval = authorizeDecision({
        ...approvalRequest("direct_other"),
        sessionId: `other-${sessionId}`,
      });
      const directIds = await Promise.all(
        ["direct_abort_1", "direct_abort_2", "direct_other"].map((toolCallId) =>
          waitForCondition(() => {
            const item = events.find(
              (event) =>
                event.event === "approval_required" &&
                event.data.request &&
                (event.data.request as Record<string, unknown>).toolCallId === toolCallId,
            );
            return typeof item?.data.id === "string" ? item.data.id : undefined;
          }),
        ),
      );
      const directApprovalSettled = await Promise.race([
        Promise.all([firstDirectApproval, secondDirectApproval, otherApproval]).then(() => true),
        new Promise<false>((resolve) => queueMicrotask(() => resolve(false))),
      ]);
      expect(directApprovalSettled).toBe(false);

      const promptRes = await fetch(`${url}/api/prompt`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "Request a guarded tool" }),
      });
      expect(promptRes.status).toBe(202);
      const toolApprovalId = await waitForCondition(() => {
        const item = events.find(
          (event) =>
            event.event === "approval_required" &&
            (event.data.request as Record<string, unknown> | undefined)?.toolCallId ===
              "call_abort_approval",
        );
        return typeof item?.data.id === "string" ? item.data.id : undefined;
      });

      const abortRes = await fetch(`${url}/api/abort`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ sessionId }),
      });
      expect(abortRes.status).toBe(200);
      await expect(firstDirectApproval).resolves.toBe("deny");
      await expect(secondDirectApproval).resolves.toBe("deny");
      await waitForCondition(() =>
        events.find(
          (event) =>
            event.event === "agent_event" &&
            event.data.type === "agent_end" &&
            event.data.sessionId === sessionId,
        ),
      );

      const abortedIds = new Set([...directIds.slice(0, 2), toolApprovalId]);
      expect(
        events.filter(
          (event) =>
            event.event === "approval_resolved" &&
            event.data.decision === "deny" &&
            typeof event.data.id === "string" &&
            abortedIds.has(event.data.id),
        ),
      ).toHaveLength(3);
      expect(
        events.some(
          (event) => event.event === "approval_resolved" && event.data.id === directIds[2],
        ),
      ).toBe(false);

      const pendingOther = await Promise.race([
        otherApproval.then(() => "settled"),
        new Promise<"pending">((resolve) => queueMicrotask(() => resolve("pending"))),
      ]);
      expect(pendingOther).toBe("pending");
      const otherRes = await fetch(
        `${url}/api/approvals/${encodeURIComponent(directIds[2] ?? "")}`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ decision: "allow" }),
        },
      );
      expect(otherRes.status).toBe(200);
      await expect(otherApproval).resolves.toBe("allow");
      await waitForCondition(
        () =>
          events.find(
            (event) => event.event === "state_changed" && event.data.reason === "prompt_finished",
          ) ?? undefined,
      );
      const stateRes = await fetch(`${url}/api/state`, { headers: authHeaders });
      const state = (await stateRes.json()) as GuiStateSnapshot;
      expect(state.pendingApprovals).toEqual([]);
      expect(state.isRunning).toBe(false);
      expect(
        state.messages.some((message) => JSON.stringify(message).includes("SHOULD_NOT_EXECUTE")),
      ).toBe(false);

      sseAbort.abort();
      await closed;
    } finally {
      runtime.setApprovalHandler(null);
      sseAbort.abort();
      // stop() denies unresolved approvals, so it must run before awaiting them.
      await server.stop();
      await otherApproval;
      await runtime.dispose();
    }
  });

  it("denies a pending approval when disposing its initial session slot", async () => {
    const homeDir = makeTempDir("acode-gui-dispose-home-");
    const wsRoot = makeTempDir("acode-gui-dispose-ws-");
    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: { homeDir, defaultModel: "test-model" },
    });
    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      connectMcp: false,
      syncRemoteModels: false,
    });
    const session = runtime.getSessionInfo();
    const server = createGuiServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();
    const sseAbort = new AbortController();
    let pendingApproval: Promise<ToolApprovalDecision> | undefined;

    try {
      const sseRes = await fetch(`${url}/api/events?token=${encodeURIComponent(server.token)}`, {
        signal: sseAbort.signal,
      });
      const { events, closed } = collectSse(sseRes);
      pendingApproval = runtime.authorizer
        .authorize({
          sessionId: session.sessionId,
          workspaceId: session.workspaceId,
          toolCallId: "dispose_approval",
          toolName: "write",
          category: "write",
          args: {},
        })
        .then((result) => (result.allowed ? "allow" : "deny"));
      const approvalId = await waitForCondition(() => {
        const event = events.find((item) => item.event === "approval_required");
        return typeof event?.data.id === "string" ? event.data.id : undefined;
      });

      runtime.setApprovalHandler(null);
      await server.stop();
      await expect(pendingApproval).resolves.toBe("deny");
      expect(
        events.some(
          (event) =>
            event.event === "approval_resolved" &&
            event.data.id === approvalId &&
            event.data.decision === "deny",
        ),
      ).toBe(true);
      sseAbort.abort();
      await closed;
    } finally {
      runtime.setApprovalHandler(null);
      sseAbort.abort();
      // stop() denies unresolved approvals, so it must run before awaiting them.
      await server.stop();
      await pendingApproval;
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

  it("persists session trash state across restarts, supports restore/restore-all, and permanently deletes all trashed sessions via DELETE /api/sessions/trash", async () => {
    const homeDir = makeTempDir("acode-trash-home-");
    const wsRoot = makeTempDir("acode-trash-ws-");
    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      overrides: { defaultModel: "test-model" },
    });

    const runtime1 = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      connectMcp: false,
      syncRemoteModels: false,
      reuseLatestSession: true,
    });
    const keepSession = runtime1.getSessionInfo();
    const trashSessionA = runtime1.createNewSession("Trash A");
    const trashSessionB = runtime1.createNewSession("Trash B");

    const server1 = createGuiServer(runtime1, { host: "127.0.0.1", port: 0 });
    const { url: url1 } = await server1.start();
    const authHeaders1 = { Authorization: `Bearer ${server1.token}` };

    try {
      // Move Trash A and Trash B to trash
      const trashARes = await fetch(
        `${url1}/api/sessions/${encodeURIComponent(trashSessionA.sessionId)}/trash`,
        { method: "POST", headers: authHeaders1 },
      );
      expect(trashARes.status).toBe(200);

      const trashBRes = await fetch(
        `${url1}/api/sessions/${encodeURIComponent(trashSessionB.sessionId)}/trash`,
        { method: "POST", headers: authHeaders1 },
      );
      expect(trashBRes.status).toBe(200);

      // Restore Trash A, then re-trash it
      const restoreARes = await fetch(
        `${url1}/api/sessions/${encodeURIComponent(trashSessionA.sessionId)}/restore`,
        { method: "POST", headers: authHeaders1 },
      );
      expect(restoreARes.status).toBe(200);
      expect(
        runtime1.listSessions(20).find((s) => s.sessionId === trashSessionA.sessionId)?.trashedAt,
      ).toBeNull();

      const reTrashARes = await fetch(
        `${url1}/api/sessions/${encodeURIComponent(trashSessionA.sessionId)}/trash`,
        { method: "POST", headers: authHeaders1 },
      );
      expect(reTrashARes.status).toBe(200);
    } finally {
      await server1.stop();
      await runtime1.dispose();
    }

    // Reopen GUI on a brand-new server/port: trashed sessions MUST remain trashed
    // and reuseLatestSession MUST NOT re-open a trashed session.
    const runtime2 = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      connectMcp: false,
      syncRemoteModels: false,
      reuseLatestSession: true,
    });
    expect(runtime2.getSessionInfo().sessionId).toBe(keepSession.sessionId);

    const server2 = createGuiServer(runtime2, { host: "127.0.0.1", port: 0 });
    const { url: url2 } = await server2.start();
    const authHeaders2 = { Authorization: `Bearer ${server2.token}` };

    try {
      const stateRes = await fetch(`${url2}/api/state`, { headers: authHeaders2 });
      expect(stateRes.status).toBe(200);
      const state = (await stateRes.json()) as GuiStateSnapshot;
      const byId = new Map(state.sessions.map((s) => [s.sessionId, s]));
      expect(byId.get(keepSession.sessionId)?.trashedAt).toBeNull();
      expect(typeof byId.get(trashSessionA.sessionId)?.trashedAt).toBe("string");
      expect(typeof byId.get(trashSessionB.sessionId)?.trashedAt).toBe("string");

      // Empty trash permanently deletes both trashed sessions and leaves keepSession intact
      expect(existsSync(trashSessionA.jsonlPath)).toBe(true);
      expect(existsSync(trashSessionB.jsonlPath)).toBe(true);

      const emptyRes = await fetch(`${url2}/api/sessions/trash`, {
        method: "DELETE",
        headers: authHeaders2,
      });
      expect(emptyRes.status).toBe(200);
      const emptyJson = (await emptyRes.json()) as {
        deletedSessionIds: string[];
        skippedSessionIds: string[];
      };
      expect(emptyJson.deletedSessionIds).toEqual(
        expect.arrayContaining([trashSessionA.sessionId, trashSessionB.sessionId]),
      );
      expect(emptyJson.skippedSessionIds).toEqual([]);
      expect(existsSync(trashSessionA.jsonlPath)).toBe(false);
      expect(existsSync(trashSessionB.jsonlPath)).toBe(false);
      expect(existsSync(keepSession.jsonlPath)).toBe(true);

      const remainingIds = runtime2.listSessions(20).map((s) => s.sessionId);
      expect(remainingIds).toEqual([keepSession.sessionId]);
    } finally {
      await server2.stop();
      await runtime2.dispose();
    }
  });

  it("expands untracked directories into individual files in GET /api/git/diff and excludes folders", async () => {
    const homeDir = makeTempDir("acode-diff-home-");
    const wsRoot = makeTempDir("acode-diff-ws-");
    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd: wsRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });

    git(["init"]);
    writeFileSync(join(wsRoot, "README.md"), "hello\n", "utf8");
    git(["add", "."]);
    git(["commit", "--no-gpg-sign", "-m", "init"]);

    // Create an untracked directory with two nested files and an empty directory
    mkdirSync(join(wsRoot, "newdir", "nested"), { recursive: true });
    mkdirSync(join(wsRoot, "emptydir"), { recursive: true });
    writeFileSync(join(wsRoot, "newdir", "a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(wsRoot, "newdir", "nested", "b.ts"), "export const b = 2;\n", "utf8");

    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      overrides: { defaultModel: "test-model" },
    });
    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      connectMcp: false,
      syncRemoteModels: false,
    });
    const server = createGuiServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();
    const authHeaders = { Authorization: `Bearer ${server.token}` };

    try {
      const res = await fetch(`${url}/api/git/diff`, { headers: authHeaders });
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        files: Array<{ path: string; status: string }>;
        selectedPath: string | null;
        diff: string;
      };
      const paths = data.files.map((f) => f.path).sort();
      expect(paths).toEqual(["newdir/a.ts", "newdir/nested/b.ts"]);
      expect(paths.some((p) => p.endsWith("/"))).toBe(false);
      expect(data.diff).toContain("+export const a = 1;");
    } finally {
      await server.stop();
      await runtime.dispose();
    }
  });
});
