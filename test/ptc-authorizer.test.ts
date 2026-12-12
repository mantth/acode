import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ToolAuthorizer } from "../src/core/tool-authorizer.js";
import type { ToolDefinition } from "../src/core/types.js";
import { createPtcPlugin } from "../src/plugins/ptc/index.js";
import type { PluginAPI } from "../src/plugins/types.js";
import { ToolRegistry } from "../src/tools/registry.js";

// Minimal tool registry + PluginAPI, mirroring how the host exposes `executeTool`.
function makeApi(tools: ToolDefinition[]): { api: PluginAPI; registry: ToolRegistry } {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  const api = {
    registerTool: () => {},
    listTools: () => registry.list(),
    executeTool: async (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
      registry.execute(name, args, {
        sessionId: "plugin:ptc",
        workspaceId: "ws",
        workspaceRoot: process.cwd(),
        scratchDir: process.cwd(),
        signal: signal ?? new AbortController().signal,
      }),
  } as unknown as PluginAPI;
  return { api, registry };
}

function makePtcTool(tools: ToolDefinition[], allowedCategories: ["read" | "write" | "network"]) {
  const { api } = makeApi(tools);
  const plugin = createPtcPlugin({ allowedCategories });
  let registered: ToolDefinition | undefined;
  plugin.setup(
    {
      ...api,
      registerTool: (t: ToolDefinition) => {
        registered = t;
      },
    } as unknown as PluginAPI,
    {} as never,
  );
  return registered as ToolDefinition;
}

// A read tool that records whether it actually ran.
function makeReadTool(executions: { count: number }): ToolDefinition {
  return {
    name: "read_probe",
    description: "reads something",
    category: "read",
    parameters: z.object({ path: z.string() }),
    async execute(args) {
      executions.count += 1;
      return { content: `contents of ${String(args.path)}` };
    },
  };
}

/** Builds a real ToolAuthorizer with the given permissions and no interactive handler. */
function makeRealAuthorizer(permissions: Record<string, string>) {
  const config = {
    permissions,
    permissionMode: "default",
  } as never;
  const pluginHost = {
    runBeforeToolCall: async () => ({}),
  } as never;
  return new ToolAuthorizer(config, pluginHost, {
    workspaceRoot: process.cwd(),
    homeDir: process.cwd(),
    workspaceId: "ws",
    workspaceDataDir: process.cwd(),
    scratchRootDir: process.cwd(),
    dbPath: "",
  } as never);
}

describe("PTC → ToolAuthorizer integration", () => {
  it("executes a bridged call that the authorizer allows", async () => {
    const executions = { count: 0 };
    const tool = makePtcTool([makeReadTool(executions)], ["read"]);
    const authorizer = makeRealAuthorizer({ read: "allow" });

    const res = await tool.execute(
      { program: `return await tools.read_probe({ path: "a.txt" });` },
      {
        sessionId: "s",
        workspaceId: "ws",
        workspaceRoot: process.cwd(),
        scratchDir: process.cwd(),
        signal: new AbortController().signal,
        authorizeToolCall: (name, args) =>
          authorizer.authorize({
            sessionId: "s",
            workspaceId: "ws",
            toolCallId: "t1",
            toolName: name,
            category: "read",
            args,
          }),
      },
    );

    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("contents of a.txt");
    expect(executions.count).toBe(1);
  });

  it("blocks a bridged call denied by a real category policy", async () => {
    const executions = { count: 0 };
    const tool = makePtcTool([makeReadTool(executions)], ["read"]);
    // permissions.read = "deny" -> the authorizer must reject regardless of the allowlist.
    const authorizer = makeRealAuthorizer({ read: "deny" });

    const res = await tool.execute(
      { program: `return await tools.read_probe({ path: "a.txt" });` },
      {
        sessionId: "s",
        workspaceId: "ws",
        workspaceRoot: process.cwd(),
        scratchDir: process.cwd(),
        signal: new AbortController().signal,
        authorizeToolCall: (name, args) =>
          authorizer.authorize({
            sessionId: "s",
            workspaceId: "ws",
            toolCallId: "t1",
            toolName: name,
            category: "read",
            args,
          }),
      },
    );

    // Program fails because the tool call was denied, and the tool never ran.
    expect(res.isError).toBe(true);
    expect(executions.count).toBe(0);
    expect(res.content).toMatch(/denied/i);
  });

  it("blocks in headless mode when the policy is ask and no approval handler exists", async () => {
    const executions = { count: 0 };
    const tool = makePtcTool([makeReadTool(executions)], ["read"]);
    // "ask" + no interactive handler => ToolAuthorizer fails closed.
    const authorizer = makeRealAuthorizer({ read: "ask" });

    const res = await tool.execute(
      { program: `return await tools.read_probe({ path: "a.txt" });` },
      {
        sessionId: "s",
        workspaceId: "ws",
        workspaceRoot: process.cwd(),
        scratchDir: process.cwd(),
        signal: new AbortController().signal,
        authorizeToolCall: (name, args) =>
          authorizer.authorize({
            sessionId: "s",
            workspaceId: "ws",
            toolCallId: "t1",
            toolName: name,
            category: "read",
            args,
          }),
      },
    );

    expect(res.isError).toBe(true);
    expect(executions.count).toBe(0);
    expect(res.content).toMatch(/headless|denied/i);
  });
});
