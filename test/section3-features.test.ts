import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import {
  type AgentEvent,
  createUserMessage,
  type ImageContentBlock,
  type TodoItem,
} from "../src/core/types.js";
import { AnthropicProvider } from "../src/llm/providers/anthropic.js";
import { GeminiProvider } from "../src/llm/providers/gemini.js";
import { OpenAICompatProvider } from "../src/llm/providers/openai-compat.js";
import { OpenAIResponsesProvider } from "../src/llm/providers/openai-responses.js";
import { builtinCommandsPlugin } from "../src/plugins/builtin-commands.js";
import { createTodoTools, formatTodoSummary, TodoManager } from "../src/tools/todo.js";
import { GuiServer } from "../src/ui/gui/server.js";
import {
  extractActiveAtMention,
  getAtFileSuggestions,
  invalidateFileHintsCache,
} from "../src/ui/tui/file-hints.js";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("TodoManager, todo tools, and /todos command", () => {
  it("writes, reads, validates, and emits updates for todo items", async () => {
    const manager = new TodoManager();
    const observed: Array<{ sessionId: string; items: TodoItem[] }> = [];
    const unsubscribe = manager.subscribe((sessionId, items) => {
      observed.push({ sessionId, items });
    });

    const tools = createTodoTools(manager);
    const writeTool = tools.find((t) => t.name === "todo_write");
    const readTool = tools.find((t) => t.name === "todo_read");
    expect(writeTool).toBeDefined();
    expect(readTool).toBeDefined();

    const scratchDir = createTempDir("acode-todo-scratch-");
    const ctx = {
      sessionId: "s1",
      workspaceId: "w1",
      workspaceRoot: process.cwd(),
      scratchDir,
      signal: new AbortController().signal,
    };

    const writeRes = await writeTool?.execute(
      {
        items: [
          { id: "1", content: "Inspect codebase", status: "completed", priority: "high" },
          { id: "2", content: "Implement feature", status: "in_progress", priority: "medium" },
          { id: "3", content: "Add tests", status: "pending" },
        ],
      },
      ctx,
    );
    expect(writeRes?.isError).toBeUndefined();
    expect(writeRes?.content).toContain("1/3 completed");
    expect(observed).toHaveLength(1);
    expect(observed[0]?.sessionId).toBe("s1");
    expect(observed[0]?.items).toHaveLength(3);

    const readRes = await readTool?.execute({}, ctx);
    expect(readRes?.content).toContain("[x] 1: Inspect codebase");
    expect(readRes?.content).toContain("[~] 2: Implement feature");
    expect(readRes?.content).toContain("[ ] 3: Add tests");

    const summary = formatTodoSummary(manager.get("s1"));
    expect(summary).toContain("1/3 completed");

    unsubscribe();
  });

  it("wires /todos command and emits todo_updated events on SessionRuntime", async () => {
    const root = createTempDir("acode-todo-rt-");
    const runtime = await SessionRuntime.create({
      workspaceRoot: root,
      plugins: [builtinCommandsPlugin],
      config: loadConfig({
        workspaceRoot: root,
        overrides: {
          homeDir: join(root, ".acode-home"),
        },
      }),
    });

    try {
      const events: AgentEvent[] = [];
      runtime.eventBus.subscribe((ev) => {
        events.push(ev);
      });

      const todoWrite = runtime.listTools().find((t) => t.name === "todo_write");
      expect(todoWrite).toBeDefined();
      await todoWrite?.execute(
        {
          items: [{ id: "t1", content: "Ship section 3", status: "in_progress" }],
        },
        {
          sessionId: runtime.getSessionInfo().sessionId,
          workspaceId: runtime.getSessionInfo().workspaceId,
          workspaceRoot: root,
          scratchDir: join(root, "scratch"),
          signal: new AbortController().signal,
        },
      );

      expect(runtime.getTodos()).toHaveLength(1);
      expect(events.some((e) => e.type === "todo_updated" && e.items.length === 1)).toBe(true);

      const lines: string[] = [];
      const handled = await runtime.runCommand("/todos", (line) => lines.push(line));
      expect(handled).toBe(true);
      expect(lines.join("\n")).toContain("Ship section 3");
    } finally {
      await runtime.dispose();
    }
  });
});

describe("Multimodal image serialization across LLM providers", () => {
  const sampleImage: ImageContentBlock = {
    type: "image",
    mediaType: "image/png",
    data: TINY_PNG_B64,
    filename: "pixel.png",
  };
  const userMsg = createUserMessage("u1", "Describe this image", undefined, [sampleImage]);

  function mockSseFetch(ssePayload: string) {
    const captured: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        captured.push({ url: String(input), body });
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(ssePayload));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }),
    );
    return captured;
  }

  it("serializes image_url data URI in OpenAI-compat provider", async () => {
    const captured = mockSseFetch(
      `data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
    );
    const provider = new OpenAICompatProvider({
      name: "openai",
      apiKey: "test-key",
      baseUrl: "https://api.example.com/v1",
    });
    for await (const _chunk of provider.stream({
      model: "gpt-4o",
      messages: [userMsg],
    })) {
      // drain
    }
    expect(captured).toHaveLength(1);
    const messages = captured[0]?.body.messages as Array<{ role: string; content: unknown }>;
    const sentUser = messages.find((m) => m.role === "user");
    expect(Array.isArray(sentUser?.content)).toBe(true);
    expect(sentUser?.content).toEqual([
      { type: "text", text: "Describe this image" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } },
    ]);
  });

  it("serializes input_image in OpenAI Responses provider", async () => {
    const captured = mockSseFetch(
      `event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n`,
    );
    const provider = new OpenAIResponsesProvider({
      name: "openai-responses",
      apiKey: "test-key",
      baseUrl: "https://api.example.com/v1",
    });
    for await (const _chunk of provider.stream({
      model: "gpt-5",
      messages: [userMsg],
    })) {
      // drain
    }
    expect(captured).toHaveLength(1);
    const input = captured[0]?.body.input as Array<{ role: string; content: unknown }>;
    expect(input[0]?.content).toEqual([
      { type: "input_text", text: "Describe this image" },
      { type: "input_image", image_url: `data:image/png;base64,${TINY_PNG_B64}` },
    ]);
  });

  it("serializes base64 image block in Anthropic provider", async () => {
    const captured = mockSseFetch(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
    const provider = new AnthropicProvider({
      apiKey: "test-key",
      baseUrl: "https://api.anthropic.com",
    });
    for await (const _chunk of provider.stream({
      model: "claude-sonnet-4-20250514",
      messages: [userMsg],
    })) {
      // drain
    }
    expect(captured).toHaveLength(1);
    const messages = captured[0]?.body.messages as Array<{ role: string; content: unknown }>;
    expect(messages[0]?.content).toEqual([
      { type: "text", text: "Describe this image" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: TINY_PNG_B64 },
      },
    ]);
  });

  it("serializes inlineData part in Gemini provider", async () => {
    const captured = mockSseFetch(
      `data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n`,
    );
    const provider = new GeminiProvider({
      apiKey: "test-key",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    });
    for await (const _chunk of provider.stream({
      model: "gemini-2.5-flash",
      messages: [userMsg],
    })) {
      // drain
    }
    expect(captured).toHaveLength(1);
    const contents = captured[0]?.body.contents as Array<{ role: string; parts: unknown }>;
    expect(contents[0]?.parts).toEqual([
      { text: "Describe this image" },
      { inlineData: { mimeType: "image/png", data: TINY_PNG_B64 } },
    ]);
  });
});

describe("TUI @file fuzzy autocomplete hints", () => {
  it("extracts active @mention and fuzzy-matches workspace files while skipping ignored dirs", () => {
    const root = createTempDir("acode-hints-");
    mkdirSync(join(root, "src", "core"), { recursive: true });
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(root, "src", "core", "agent-loop.ts"), "");
    writeFileSync(join(root, "src", "core", "types.ts"), "");
    writeFileSync(join(root, "README.md"), "");
    writeFileSync(join(root, "node_modules", "pkg", "index.js"), "");

    invalidateFileHintsCache();

    const mention = extractActiveAtMention("inspect @aglp please", 13);
    expect(mention).toEqual({
      query: "aglp",
      start: 8,
      end: 13,
    });

    // Email address should NOT trigger @mention
    expect(extractActiveAtMention("contact foo@bar.com", 19)).toBeNull();

    const matched = getAtFileSuggestions("inspect @aglp", 13, root, 10, "en");
    expect(matched).not.toBeNull();
    expect(matched?.result.items[0]?.label).toBe("@src/core/agent-loop.ts");
    expect(matched?.result.items[0]?.completion).toBe("inspect @src/core/agent-loop.ts ");
    expect(matched?.result.items.some((i) => i.label.includes("node_modules"))).toBe(false);
  });
});

describe("GUI server todos snapshot and multimodal /api/prompt", () => {
  it("returns todos in /api/state and validates images in POST /api/prompt", async () => {
    const root = createTempDir("acode-gui-s3-");
    const runtime = await SessionRuntime.create({
      workspaceRoot: root,
      config: loadConfig({
        workspaceRoot: root,
        overrides: {
          homeDir: join(root, ".acode-home"),
        },
      }),
    });

    const server = new GuiServer(runtime, { port: 0, requireAuth: false });
    try {
      const { url } = await server.start();

      const todoWrite = runtime.listTools().find((t) => t.name === "todo_write");
      await todoWrite?.execute(
        { items: [{ id: "a", content: "Check GUI todos", status: "pending" }] },
        {
          sessionId: runtime.getSessionInfo().sessionId,
          workspaceId: runtime.getSessionInfo().workspaceId,
          workspaceRoot: root,
          scratchDir: join(root, "scratch"),
          signal: new AbortController().signal,
        },
      );

      const stateRes = await fetch(`${url}/api/state`);
      expect(stateRes.status).toBe(200);
      const state = (await stateRes.json()) as { todos: TodoItem[] };
      expect(state.todos).toHaveLength(1);
      expect(state.todos[0]?.content).toBe("Check GUI todos");

      // Invalid image mediaType should return 400
      const badRes = await fetch(`${url}/api/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "hi",
          images: [{ type: "image", mediaType: "text/plain", data: "abc" }],
        }),
      });
      expect(badRes.status).toBe(400);

      // Valid image-only prompt should be accepted (202) and forward images to controller.prompt
      const promptSpy = vi.spyOn(runtime, "prompt").mockResolvedValue(undefined);

      const okRes = await fetch(`${url}/api/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "",
          images: [
            { type: "image", mediaType: "image/png", data: TINY_PNG_B64, filename: "p.png" },
          ],
        }),
      });
      expect(okRes.status).toBe(202);
      expect(promptSpy).toHaveBeenCalledTimes(1);
      expect(promptSpy.mock.calls[0]?.[1]).toEqual([
        { type: "image", mediaType: "image/png", data: TINY_PNG_B64, filename: "p.png" },
      ]);
    } finally {
      await server.stop();
      await runtime.dispose();
    }
  });
});
