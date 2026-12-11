import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ToolDefinition, ToolExecutionContext } from "../src/core/types.js";
import { createPtcPlugin } from "../src/plugins/ptc/index.js";
import type { PluginAPI } from "../src/plugins/types.js";
import { ToolRegistry } from "../src/tools/registry.js";

function makeExecCtx(): ToolExecutionContext {
  return {
    sessionId: "sess_test",
    workspaceId: "ws_test",
    workspaceRoot: process.cwd(),
    scratchDir: process.cwd(),
    signal: new AbortController().signal,
  };
}

function makeMockApi(tools: ToolDefinition[]): PluginAPI {
  const registry = new ToolRegistry();
  for (const tool of tools) {
    registry.register(tool);
  }
  return {
    registerTool: () => {},
    registerCommand: () => {},
    registerHooks: () => {},
    registerAutoPromptResolver: () => {},
    registerFrontend: () => {},
    registerProvider: () => {},
    notify: () => {
      throw new Error("unused");
    },
    dismissNotification: () => false,
    setStatusItem: () => {
      throw new Error("unused");
    },
    removeStatusItem: () => false,
    registerPanel: () => {
      throw new Error("unused");
    },
    removePanel: () => false,
    listTools: () => registry.list(),
    executeTool: async (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
      registry.execute(name, args, {
        sessionId: "plugin:ptc-test",
        workspaceId: "ws_test",
        workspaceRoot: process.cwd(),
        scratchDir: process.cwd(),
        signal: signal ?? new AbortController().signal,
      }),
    listMcpStatus: () => [],
    checkMcpConnection: async () => [],
    onMcpStatusChange: () => () => {},
    onMcpNotification: () => () => {},
    listMcpResources: async () => [],
    readMcpResource: async () => [],
    subscribeMcpResource: async () => () => {},
  } as unknown as PluginAPI;
}

// A deterministic "read" tool that returns a prefixed echo.
const echoTool: ToolDefinition = {
  name: "echo",
  description: "echoes the input value",
  category: "read",
  parameters: z.object({ value: z.string() }),
  async execute(args) {
    return { content: `echo:${(args as { value?: string }).value ?? ""}` };
  },
};

// A "network" tool that returns a JSON list.
const listTool: ToolDefinition = {
  name: "list_items",
  description: "lists items",
  category: "network",
  parameters: z.object({}),
  async execute() {
    return { content: JSON.stringify(["a", "b", "c", "d"]) };
  },
};

// A mutating tool that must NOT be reachable from the sandbox.
const writeTool: ToolDefinition = {
  name: "write",
  description: "writes a file",
  category: "write",
  parameters: z.object({ path: z.string(), content: z.string() }),
  async execute() {
    return { content: "written" };
  },
};

function setupPtc(tools: ToolDefinition[], options?: Parameters<typeof createPtcPlugin>[0]) {
  const api = makeMockApi(tools);
  const plugin = createPtcPlugin(options);
  let registered: ToolDefinition[] = [];
  const registerApi: PluginAPI = {
    ...api,
    registerTool: (t: ToolDefinition) => {
      registered = [...registered, t];
    },
  } as unknown as PluginAPI;
  plugin.setup(registerApi, {} as never);
  return registered[0] as ToolDefinition;
}

describe("PTC plugin (programmatic tool calling)", () => {
  afterEach(() => {
    // no temp state
  });

  it("registers a single ptc_execute tool", () => {
    const tool = setupPtc([echoTool, writeTool]);
    expect(tool.name).toBe("ptc_execute");
    expect(tool.category).toBe("network");
  });

  it("executes a program that loops over tool results and returns a derived value", async () => {
    const tool = setupPtc([listTool, echoTool]);
    const res = await tool.execute(
      {
        program: `
          const items = JSON.parse(await tools.list_items({}));
          const out = [];
          for (const item of items) {
            const echoed = await tools.echo({ value: item });
            out.push(echoed.toUpperCase());
          }
          return out.join(",");
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("ECHO:A,ECHO:B");
  });

  it("program errors include recent tool calls for debugging", async () => {
    const tool = setupPtc([echoTool]);
    const res = await tool.execute(
      {
        program: `
          await tools.echo({ value: "one" });
          throw new Error("boom");
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBe(true);
    expect(res.content).toContain("boom");
    expect(res.content).toContain("→ echo");
  });

  it("cannot call tools outside the allowed categories (write is not bridged)", async () => {
    const tool = setupPtc([echoTool, writeTool]);
    const res = await tool.execute(
      {
        program: `
          return typeof tools.write;
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("undefined");
  });

  it("enforces the tool call budget", async () => {
    const tool = setupPtc([echoTool], { maxToolCalls: 2 });
    const res = await tool.execute(
      {
        program: `
          const out = [];
          for (let i = 0; i < 5; i++) {
            try {
              out.push(await tools.echo({ value: String(i) }));
            } catch (e) {
              out.push("budget");
            }
          }
          return out.join(",");
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    // first two succeed, remaining three hit the budget guard
    expect(res.content).toContain("echo:0");
    expect(res.content).toContain("echo:1");
    expect(res.content).toContain("budget,budget,budget");
  });

  it("rejects programs with syntax errors without running anything", async () => {
    const tool = setupPtc([echoTool]);
    const res = await tool.execute({ program: "this is not (( valid js" }, makeExecCtx());
    expect(res.isError).toBe(true);
    expect(res.content).toContain("Syntax error");
  });

  it("sandbox has no access to Node globals like process or require", async () => {
    const tool = setupPtc([echoTool]);
    const res = await tool.execute(
      {
        program: `
          const parts = [];
          parts.push(typeof process);
          parts.push(typeof require);
          parts.push(typeof globalThis);
          return parts.join(",");
        `,
      },
      makeExecCtx(),
    );
    // `globalThis` exists in vm contexts; process/require must not.
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("undefined,undefined");
  });
});
