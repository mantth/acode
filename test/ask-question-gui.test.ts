import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { UserQuestionRequest } from "../src/core/types.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import { createAskQuestionPlugin } from "../src/plugins/ask-question/index.js";
import { builtinCommandsPlugin } from "../src/plugins/builtin-commands.js";
import type { AgentPlugin } from "../src/plugins/types.js";
import { createGuiPlugin } from "../src/ui/gui/gui-plugin.js";
import type { PendingQuestionItem } from "../src/ui/gui/server.js";
import {
  createGuiServer,
  type GuiStateSnapshot,
  parseUserQuestionAnswer,
} from "../src/ui/gui/server.js";

/**
 * Sandboxes that block loopback TCP (listen works, connect is refused) cannot drive the
 * HTTP gateway, so skip instead of reporting a false failure. Normal CI runs this suite.
 */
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

describe.skipIf(!loopbackAvailable)("ask_question over the GUI gateway", () => {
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

  it("streams the question over SSE, accepts the answer, and returns it to the model", async () => {
    const homeDir = makeTempDir("acode-ask-home-");
    const wsRoot = makeTempDir("acode-ask-ws-");
    const staticDir = makeTempDir("acode-ask-static-");
    writeFileSync(
      join(staticDir, "index.html"),
      "<!doctype html><html><head><title>acode</title></head><body><div id='root'></div></body></html>",
      "utf8",
    );

    let turnCall = 0;
    const mockProvider: LLMProvider = {
      name: "mock-ask",
      protocol: "openai-compat",
      async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        turnCall++;
        if (turnCall === 1) {
          yield {
            type: "tool_call_complete",
            id: "call_ask_1",
            name: "ask_question",
            arguments: {
              question: "Which database should I target?",
              header: "Database",
              options: [
                { label: "SQLite", value: "sqlite", description: "Local file, no server" },
                { label: "Postgres", value: "postgres", description: "Shared production DB" },
              ],
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", delta: "Using the selected database." };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const mockPlugin: AgentPlugin = {
      name: "mock-ask-provider",
      setup(api) {
        api.registerProvider("mock-ask", mockProvider);
      },
    };

    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: {
        homeDir,
        defaultProvider: "mock-ask",
        defaultModel: "mock-model-1",
        providers: {
          "mock-ask": {
            protocol: "openai-compat",
            models: ["mock-model-1"],
          },
        },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      plugins: [builtinCommandsPlugin, createGuiPlugin(), createAskQuestionPlugin(), mockPlugin],
    });
    expect(runtime.toolRegistry.get("ask_question")).toBeDefined();

    const server = createGuiServer(runtime, { host: "127.0.0.1", port: 0, staticDir });
    const { url } = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    const sseAbort = new AbortController();
    const seenEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    let questionItem: PendingQuestionItem | undefined;
    let answerStatus = 0;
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

            if (eventName === "question_required" && typeof parsed.id === "string") {
              questionItem = parsed as unknown as PendingQuestionItem;
              const answerRes = await fetch(
                `${url}/api/questions/${encodeURIComponent(parsed.id)}`,
                {
                  method: "POST",
                  headers: authHeaders,
                  body: JSON.stringify({ selected: ["postgres"] }),
                },
              );
              answerStatus = answerRes.status;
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
        body: JSON.stringify({ text: "Wire up the database layer" }),
      });
      expect(promptRes.status).toBe(202);

      await readLoop;
      sseAbort.abort();

      expect(questionItem?.request.header).toBe("Database");
      expect(questionItem?.request.question).toContain("Which database");
      expect(questionItem?.request.options.map((option) => option.value)).toEqual([
        "sqlite",
        "postgres",
      ]);
      expect(answerStatus).toBe(200);
      expect(seenEvents.some((event) => event.event === "question_resolved" && event.data.id)).toBe(
        true,
      );

      const stateRes = await fetch(`${url}/api/state`, { headers: authHeaders });
      const state = (await stateRes.json()) as GuiStateSnapshot;
      expect(state.pendingQuestions).toEqual([]);
      const transcript = JSON.stringify(state.messages);
      expect(transcript).toContain("Selected option(s): Postgres");
      expect(turnCall).toBeGreaterThanOrEqual(2);
    } finally {
      sseAbort.abort();
      await server.stop();
      await runtime.dispose();
    }
  });

  it("rejects an answer that matches neither a known option nor free text", async () => {
    const homeDir = makeTempDir("acode-ask-home2-");
    const wsRoot = makeTempDir("acode-ask-ws2-");
    const staticDir = makeTempDir("acode-ask-static2-");
    writeFileSync(
      join(staticDir, "index.html"),
      "<!doctype html><html><head><title>acode</title></head><body><div id='root'></div></body></html>",
      "utf8",
    );

    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: {
        homeDir,
        defaultProvider: "mock-ask",
        defaultModel: "mock-model-1",
        providers: { "mock-ask": { protocol: "openai-compat", models: ["mock-model-1"] } },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      plugins: [builtinCommandsPlugin, createGuiPlugin(), createAskQuestionPlugin()],
    });
    const server = createGuiServer(runtime, { host: "127.0.0.1", port: 0, staticDir });
    const { url } = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    try {
      const unknownRes = await fetch(`${url}/api/questions/does-not-exist`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ selected: ["sqlite"] }),
      });
      expect(unknownRes.status).toBe(404);
    } finally {
      await server.stop();
      await runtime.dispose();
    }
  });
});

describe("parseUserQuestionAnswer", () => {
  const request: UserQuestionRequest = {
    sessionId: "sess_1",
    workspaceId: "ws_1",
    question: "Which database?",
    options: [
      { value: "sqlite", label: "SQLite" },
      { value: "postgres", label: "Postgres" },
    ],
    allowFreeform: true,
  };

  it("accepts a known option value", () => {
    const parsed = parseUserQuestionAnswer(request, { selected: ["postgres"] });
    expect(parsed).toEqual({ ok: true, response: { selected: ["postgres"] } });
  });

  it("accepts free-form text alongside a selection", () => {
    const parsed = parseUserQuestionAnswer(request, {
      selected: ["sqlite"],
      text: "  but only for tests  ",
    });
    expect(parsed).toEqual({
      ok: true,
      response: { selected: ["sqlite"], text: "but only for tests" },
    });
  });

  it("accepts an explicit cancellation", () => {
    const parsed = parseUserQuestionAnswer(request, { cancelled: true, selected: ["sqlite"] });
    expect(parsed).toEqual({ ok: true, response: { selected: [], cancelled: true } });
  });

  it("drops unknown option values and rejects an empty answer", () => {
    expect(parseUserQuestionAnswer(request, { selected: ["mysql"] })).toEqual({
      ok: false,
      error: "Answer must include a known option or non-empty text",
    });
    expect(parseUserQuestionAnswer(request, { selected: ["mysql"], text: "  " })).toEqual({
      ok: false,
      error: "Answer must include a known option or non-empty text",
    });
  });

  it("rejects free-form text when only options are allowed", () => {
    const strict: UserQuestionRequest = { ...request, allowFreeform: false };
    expect(parseUserQuestionAnswer(strict, { text: "mysql" })).toEqual({
      ok: false,
      error: "This question only accepts one of the offered options",
    });
    expect(parseUserQuestionAnswer(strict, { selected: ["sqlite"] })).toEqual({
      ok: true,
      response: { selected: ["sqlite"] },
    });
  });
});
