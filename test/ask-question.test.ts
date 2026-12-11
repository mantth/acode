import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import type { AgentConfig } from "../src/config/types.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type {
  ToolDefinition,
  ToolExecutionContext,
  UserQuestionRequest,
  UserQuestionResponse,
} from "../src/core/types.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import {
  ASK_QUESTION_UNAVAILABLE_MESSAGE,
  createAskQuestionPlugin,
  createAskQuestionTool,
} from "../src/plugins/ask-question/index.js";
import type { AgentPlugin, PluginAPI } from "../src/plugins/types.js";

function makeCtx(
  handler?: (req: UserQuestionRequest) => Promise<UserQuestionResponse | null>,
  signal?: AbortSignal,
): ToolExecutionContext {
  return {
    sessionId: "sess_test",
    workspaceId: "ws_test",
    workspaceRoot: process.cwd(),
    scratchDir: process.cwd(),
    signal: signal ?? new AbortController().signal,
    ...(handler ? { requestUserQuestion: handler } : {}),
  };
}

function execute(tool: ToolDefinition, args: Record<string, unknown>, ctx: ToolExecutionContext) {
  return tool.execute(args, ctx);
}

describe("ask_question plugin", () => {
  it("registers a read-category tool so it never triggers a duplicate approval prompt", () => {
    const registered: ToolDefinition[] = [];
    const api = {
      registerTool: (tool: ToolDefinition) => registered.push(tool),
    } as unknown as PluginAPI;

    createAskQuestionPlugin().setup(api, {} as AgentConfig);

    expect(registered).toHaveLength(1);
    expect(registered[0]?.name).toBe("ask_question");
    expect(registered[0]?.category).toBe("read");
    expect(registered[0]?.parameters).toBeDefined();
  });

  it("returns the selected recommended option as a labelled answer", async () => {
    let captured: UserQuestionRequest | undefined;
    const tool = createAskQuestionTool();
    const ctx = makeCtx(async (req) => {
      captured = req;
      return { selected: ["staging"] };
    });

    const result = await execute(
      tool,
      {
        question: "Which environment should I deploy to?",
        header: "Deployment target",
        options: [
          { label: "Staging", value: "staging", description: "Safe rehearsal" },
          { label: "Production", value: "production" },
        ],
      },
      ctx,
    );

    expect(captured?.header).toBe("Deployment target");
    expect(captured?.options).toEqual([
      { value: "staging", label: "Staging", description: "Safe rehearsal" },
      { value: "production", label: "Production" },
    ]);
    expect(captured?.allowFreeform).toBe(true);
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("Staging");
    expect(result.details).toMatchObject({ cancelled: false, selected: ["staging"] });
  });

  it("returns a free-form answer typed by the user", async () => {
    const tool = createAskQuestionTool();
    const result = await execute(
      tool,
      {
        question: "What should the new module be called?",
        options: [{ label: "billing" }, { label: "checkout" }],
        allow_freeform: true,
      },
      makeCtx(async () => ({ selected: [], text: "  payments-core  " })),
    );

    expect(result.content).toContain("payments-core");
    expect(result.details).toMatchObject({ cancelled: false, text: "payments-core" });
  });

  it("reports dismissal without asking the model to retry the same question", async () => {
    const tool = createAskQuestionTool();
    const result = await execute(
      tool,
      { question: "Proceed?", options: [{ label: "Yes" }] },
      makeCtx(async () => ({ selected: [], cancelled: true })),
    );

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("dismissed");
    expect(result.details).toMatchObject({ cancelled: true });
  });

  it("degrades instead of blocking when no interactive frontend is attached", async () => {
    const tool = createAskQuestionTool();
    const result = await execute(tool, { question: "Which file?" }, makeCtx());

    expect(result.isError).toBe(true);
    expect(result.content).toBe(ASK_QUESTION_UNAVAILABLE_MESSAGE);
    expect(result.details).toMatchObject({ unavailable: true });
  });

  it("treats a null handler result as unavailable", async () => {
    const tool = createAskQuestionTool();
    const result = await execute(
      tool,
      { question: "Which file?" },
      makeCtx(async () => null),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toBe(ASK_QUESTION_UNAVAILABLE_MESSAGE);
  });

  it("normalizes options: default value, dedupe, cap to maxOptions", async () => {
    let captured: UserQuestionRequest | undefined;
    const tool = createAskQuestionTool({ maxOptions: 2 });
    await execute(
      tool,
      {
        question: "Pick one",
        options: [
          { label: "Alpha" },
          { label: "Alpha", value: "alpha-dup" },
          { label: "Beta", value: "beta" },
          { label: "Gamma", value: "gamma" },
        ],
      },
      makeCtx(async (req) => {
        captured = req;
        return { selected: ["Alpha"] };
      }),
    );

    expect(captured?.options).toEqual([
      { value: "Alpha", label: "Alpha" },
      { value: "beta", label: "Beta" },
    ]);
  });

  it("forces free-form input when no options are offered", async () => {
    let captured: UserQuestionRequest | undefined;
    const tool = createAskQuestionTool();
    await execute(
      tool,
      { question: "Describe the goal", allow_freeform: false, placeholder: "one sentence" },
      makeCtx(async (req) => {
        captured = req;
        return { selected: [], text: "ship it" };
      }),
    );

    expect(captured?.options).toEqual([]);
    expect(captured?.allowFreeform).toBe(true);
    expect(captured?.placeholder).toBe("one sentence");
  });

  it("resolves as cancelled when the tool call is aborted while waiting", async () => {
    const controller = new AbortController();
    const tool = createAskQuestionTool();
    const pending = execute(
      tool,
      { question: "Still there?", options: [{ label: "Yes" }] },
      makeCtx(() => new Promise<UserQuestionResponse | null>(() => {}), controller.signal),
    );

    controller.abort();
    const result = await pending;

    expect(result.details).toMatchObject({ cancelled: true });
  });

  it("rejects invalid arguments through the zod schema", async () => {
    const tool = createAskQuestionTool();
    await expect(execute(tool, { question: "   " }, makeCtx())).rejects.toThrow();
  });
});

describe("ask_question through a SessionRuntime", () => {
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

  it("blocks the tool call until the frontend answers, then feeds the answer back", async () => {
    const homeDir = makeTempDir("acode-ask-home-");
    const wsRoot = makeTempDir("acode-ask-ws-");

    let turnCall = 0;
    const mockProvider: LLMProvider = {
      name: "mock-ask",
      protocol: "openai-compat",
      async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        turnCall++;
        if (turnCall === 1) {
          yield {
            type: "tool_call_complete",
            id: "call_ask",
            name: "ask_question",
            arguments: {
              question: "Which package manager?",
              options: [
                { label: "pnpm", value: "pnpm" },
                { label: "npm", value: "npm" },
              ],
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", delta: "Using pnpm." };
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
      homeDir,
      overrides: {
        defaultProvider: "mock-ask",
        defaultModel: "mock-model",
        providers: { "mock-ask": { protocol: "openai-compat", models: ["mock-model"] } },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config,
      plugins: [createAskQuestionPlugin(), mockPlugin],
      connectMcp: false,
    });

    const seen: UserQuestionRequest[] = [];
    runtime.setUserQuestionHandler(async (req) => {
      seen.push(req);
      return { selected: ["pnpm"] };
    });

    try {
      await runtime.prompt("Set up the project");

      expect(seen).toHaveLength(1);
      expect(seen[0]?.sessionId).toBe(runtime.getSessionInfo().sessionId);
      expect(seen[0]?.toolCallId).toBeTruthy();
      expect(seen[0]?.options.map((option) => option.value)).toEqual(["pnpm", "npm"]);

      const window = runtime.repo.getActiveWindow(runtime.getSessionInfo().sessionId);
      const toolMsg = window.messages.find((m) => m.role === "tool");
      const content = JSON.stringify(toolMsg?.content ?? []);
      expect(content).toContain("Selected option(s): pnpm");
    } finally {
      await runtime.dispose();
    }
  });

  it("degrades to a text answer when no question handler is registered", async () => {
    const homeDir = makeTempDir("acode-ask-home2-");
    const wsRoot = makeTempDir("acode-ask-ws2-");

    let turnCall = 0;
    const mockProvider: LLMProvider = {
      name: "mock-ask",
      protocol: "openai-compat",
      async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        turnCall++;
        if (turnCall === 1) {
          yield {
            type: "tool_call_complete",
            id: "call_ask",
            name: "ask_question",
            arguments: { question: "Which package manager?" },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", delta: "I will ask in prose instead." };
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
      homeDir,
      overrides: {
        defaultProvider: "mock-ask",
        defaultModel: "mock-model",
        providers: { "mock-ask": { protocol: "openai-compat", models: ["mock-model"] } },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config,
      plugins: [createAskQuestionPlugin(), mockPlugin],
      connectMcp: false,
    });

    try {
      await runtime.prompt("Set up the project");
      const window = runtime.repo.getActiveWindow(runtime.getSessionInfo().sessionId);
      const toolMsg = window.messages.find((m) => m.role === "tool");
      expect(JSON.stringify(toolMsg?.content ?? [])).toContain(
        "No interactive question UI is available",
      );
    } finally {
      await runtime.dispose();
    }
  });
});
