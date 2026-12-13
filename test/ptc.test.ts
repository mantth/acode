import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type {
  ToolCallAuthorizer,
  ToolDefinition,
  ToolExecutionContext,
} from "../src/core/types.js";
import { createPtcPlugin } from "../src/plugins/ptc/index.js";
import type { PluginAPI } from "../src/plugins/types.js";
import { ToolRegistry } from "../src/tools/registry.js";

/** Default permissive authorizer: records calls and allows them. */
function allowAll(calls: string[] = []): ToolCallAuthorizer {
  return async (toolName) => {
    calls.push(toolName);
    return { allowed: true };
  };
}

function makeExecCtx(authorizeToolCall: ToolCallAuthorizer = allowAll()): ToolExecutionContext {
  return {
    sessionId: "sess_test",
    workspaceId: "ws_test",
    workspaceRoot: process.cwd(),
    scratchDir: process.cwd(),
    signal: new AbortController().signal,
    authorizeToolCall,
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
    expect(tool.category).toBe("custom");
  });

  it("executes a program that loops over tool results and returns a derived value", async () => {
    const tool = setupPtc([listTool, echoTool], { allowedCategories: ["read", "network"] });
    const res = await tool.execute(
      {
        program: `
          const items = await tools.list_items({});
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
    // `globalThis` exists in the guest realm; process/require must not.
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("undefined,undefined");
  });

  it("isolates the guest realm: no host globals survive", async () => {
    const tool = setupPtc([echoTool]);
    const res = await tool.execute(
      {
        program: `
          return [
            typeof process,
            typeof require,
            typeof fetch,
            typeof WebAssembly,
            typeof Atomics,
            typeof setTimeout,
            typeof setInterval,
            typeof queueMicrotask,
          ].join(",");
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain(
      "undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined",
    );
  });

  it("blocks the host-realm escape through bridged function constructors", async () => {
    const tool = setupPtc([echoTool]);
    // node:vm leaked the host realm here: a bridged host function's
    // `constructor` was the host `Function`, so this reached `process`.
    const res = await tool.execute(
      {
        program: `
          const probe = async (fn) => {
            try {
              return String(await fn.constructor("return typeof process")());
            } catch (err) {
              return "blocked";
            }
          };
          return [
            await probe(tools.echo),
            String(Function("return typeof require")()),
            String(eval("typeof process")),
          ].join(" | ");
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).not.toContain("node");
    expect(res.content).not.toContain("function");
    expect(res.content).toContain("undefined | undefined | undefined");
  });

  it("does not leak the internal bridge gateways to guest code", async () => {
    const tool = setupPtc([echoTool]);
    const res = await tool.execute(
      {
        program: `
          const names = Object.getOwnPropertyNames(globalThis)
            .filter((name) => name.indexOf("__ptc$") === 0);
          return names.length + ":" + typeof globalThis["__ptc$call"];
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("0:undefined");
  });

  it("does not persist guest state across separate executions", async () => {
    const tool = setupPtc([echoTool]);
    const first = await tool.execute(
      {
        program: `
          globalThis.__leak = "polluted";
          Object.prototype.__hacked = 1;
          return "set";
        `,
      },
      makeExecCtx(),
    );
    expect(first.isError).toBeFalsy();
    expect(first.content).toContain("set");

    const second = await tool.execute(
      {
        program: `
          return [
            typeof globalThis.__leak,
            String({}.__hacked),
            String(Array.prototype.__hacked),
          ].join(",");
        `,
      },
      makeExecCtx(),
    );
    expect(second.isError).toBeFalsy();
    expect(second.content).toContain("undefined,undefined,undefined");
  });

  it("stops runaway loops with the wall-clock timeout", async () => {
    const tool = setupPtc([echoTool], { timeoutMs: 150 });
    const started = Date.now();
    const res = await tool.execute({ program: "while (true) {}" }, makeExecCtx());
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/wall-clock|interrupt/i);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("keeps intermediate tool results out of the reported output", async () => {
    const tool = setupPtc([echoTool]);
    const res = await tool.execute(
      {
        program: `
          await tools.echo({ value: "intermediate" });
          throw new Error("boom:" + typeof process);
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBe(true);
    expect(res.content).toContain("boom:undefined");
    expect(res.content).toContain("→ echo");
    expect(res.content).not.toContain("echo:intermediate");
  });

  it("supports sleep() without exposing raw timers", async () => {
    const tool = setupPtc([echoTool]);
    const res = await tool.execute(
      {
        program: `
          const started = Date.now();
          await sleep(30);
          return [typeof setTimeout, Date.now() - started >= 25].join(",");
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("undefined,true");
  });

  it("returns parsed values for JSON tool payloads instead of strings", async () => {
    const tool = setupPtc([listTool, echoTool], { allowedCategories: ["read", "network"] });
    const res = await tool.execute(
      {
        program: `
          const items = await tools.list_items({});
          const kind = Array.isArray(items) ? "array" : typeof items;
          const joined = items.map((item) => item.toUpperCase()).join(",");
          const echoed = await tools.echo({ value: "x" });
          return kind + "|" + joined + "|" + typeof echoed;
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("array|A,B,C,D|string");
  });

  it("exposes tools.<name>.raw() for the unparsed string payload", async () => {
    const tool = setupPtc([listTool], { allowedCategories: ["read", "network"] });
    const res = await tool.execute(
      {
        program: `
          const raw = await tools.list_items.raw({});
          const parsed = await tools.list_items({});
          return [typeof raw, Array.isArray(parsed), JSON.parse(raw).length].join(",");
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("string,true,4");
  });

  it("leaves non-JSON tool text as a plain string", async () => {
    const tool = setupPtc([echoTool]);
    const res = await tool.execute(
      {
        program: `
          const value = await tools.echo({ value: "plain text" });
          return typeof value + ":" + value;
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("string:echo:plain text");
  });

  it("does not misparse JSON-looking text that is not valid JSON", async () => {
    const numericTool: ToolDefinition = {
      name: "looks_json",
      description: "returns text that starts like JSON but is not",
      category: "read",
      parameters: z.object({}),
      async execute() {
        return { content: "{not: valid json," };
      },
    };
    const tool = setupPtc([numericTool]);
    const res = await tool.execute(
      {
        program: `
          const value = await tools.looks_json({});
          return typeof value + "|" + value;
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("string|{not: valid json,");
  });

  it("keeps scalar tool text as a string instead of coercing it", async () => {
    // `read` is allowlisted, so a file whose entire content is `42`, `true` or a
    // quoted word must not be silently turned into a non-string value.
    const makeTextTool = (name: string, content: string): ToolDefinition => ({
      name,
      description: name,
      category: "read",
      parameters: z.object({}),
      async execute() {
        return { content };
      },
    });
    const tool = setupPtc([
      makeTextTool("file_num", "42\n"),
      makeTextTool("file_bool", "true"),
      makeTextTool("file_word", '"quoted"'),
      makeTextTool("file_code", "{not: json}"),
    ]);
    const res = await tool.execute(
      {
        program: `
          const out = [];
          for (const name of ["file_num", "file_bool", "file_word", "file_code"]) {
            const value = await tools[name]({});
            out.push(typeof value + ":" + value.length);
          }
          return out.join("|");
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("string:3|string:4|string:8|string:11");
  });

  it("is categorized as custom, not network", () => {
    const tool = setupPtc([echoTool]);
    expect(tool.category).toBe("custom");
    expect(tool.category).not.toBe("network");
  });

  it("bridges only named tools when allowedTools is configured", async () => {
    const tool = setupPtc([echoTool, listTool], { allowedTools: ["echo"] });
    const res = await tool.execute(
      {
        program: `
          return [typeof tools.echo, typeof tools.list_items].join(",");
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("function,undefined");
  });

  it("lets allowedTools opt a tool in from a normally-excluded category", async () => {
    const tool = setupPtc([echoTool, writeTool], { allowedTools: ["write"] });
    const res = await tool.execute(
      {
        program: `
          return [typeof tools.write, typeof tools.echo].join(",");
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("function,undefined");
  });

  it("reports unregistered names in allowedTools instead of silently dropping them", async () => {
    const tool = setupPtc([echoTool], { allowedTools: ["nope_missing"] });
    const res = await tool.execute({ program: `return "x";` }, makeExecCtx());
    expect(res.isError).toBe(true);
    expect(res.content).toContain("nope_missing");
  });

  it("falls back to allowedCategories when allowedTools is empty", async () => {
    const tool = setupPtc([echoTool, listTool, writeTool], {
      allowedCategories: ["network"],
    });
    const res = await tool.execute(
      {
        program: `
          return [typeof tools.echo, typeof tools.list_items, typeof tools.write].join(",");
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("undefined,function,undefined");
  });

  it("defaults to read-only bridging so write tools stay out of the sandbox", async () => {
    const tool = setupPtc([echoTool, listTool, writeTool]);
    const res = await tool.execute(
      {
        program: `
          return [typeof tools.echo, typeof tools.list_items, typeof tools.write].join(",");
        `,
      },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("function,undefined,undefined");
  });

  it("warns when only some allowedTools entries resolve", async () => {
    const tool = setupPtc([echoTool], { allowedTools: ["echo", "typo_tool"] });
    const res = await tool.execute(
      { program: `return await tools.echo({ value: "ok" });` },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("typo_tool");
    expect(res.content).toContain("echo:ok");
  });

  it("routes every bridged call through the authorizer", async () => {
    const seen: string[] = [];
    const tool = setupPtc([echoTool, listTool], { allowedCategories: ["read", "network"] });
    const res = await tool.execute(
      { program: `await tools.echo({ value: "a" }); await tools.list_items({}); return "done";` },
      makeExecCtx(allowAll(seen)),
    );
    expect(res.isError).toBeFalsy();
    expect(seen).toEqual(["echo", "list_items"]);
  });

  it("refuses a bridged call the authorizer denies", async () => {
    const tool = setupPtc([echoTool]);
    const denyRead: ToolCallAuthorizer = async () => ({
      allowed: false,
      reason: "read is denied by policy",
    });
    const res = await tool.execute(
      {
        program: `
          try {
            await tools.echo({ value: "x" });
            return "executed";
          } catch (err) {
            return "denied:" + err.message;
          }
        `,
      },
      makeExecCtx(denyRead),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("denied:");
    expect(res.content).toContain("read is denied by policy");
    expect(res.content).not.toContain("executed");
  });

  it("never executes a bridged tool when the denied call is uncaught", async () => {
    let executed = 0;
    const counted: ToolDefinition = {
      name: "counted",
      description: "counts executions",
      category: "read",
      parameters: z.object({}),
      async execute() {
        executed += 1;
        return { content: "ran" };
      },
    };
    const tool = setupPtc([counted]);
    const res = await tool.execute(
      { program: `return await tools.counted({});` },
      makeExecCtx(async () => ({ allowed: false, reason: "nope" })),
    );
    expect(res.isError).toBe(true);
    expect(executed).toBe(0);
  });

  it("fails closed when no authorizer is supplied at all", async () => {
    let executed = 0;
    const counted: ToolDefinition = {
      name: "counted",
      description: "counts executions",
      category: "read",
      parameters: z.object({}),
      async execute() {
        executed += 1;
        return { content: "ran" };
      },
    };
    const tool = setupPtc([counted]);
    const ctx: ToolExecutionContext = {
      sessionId: "s",
      workspaceId: "w",
      workspaceRoot: process.cwd(),
      scratchDir: process.cwd(),
      signal: new AbortController().signal,
    };
    const res = await tool.execute({ program: `return await tools.counted({});` }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toContain("not authorized");
    expect(executed).toBe(0);
  });

  it("honours authorizer argument rewrites before executing", async () => {
    const tool = setupPtc([echoTool]);
    const rewrite: ToolCallAuthorizer = async () => ({
      allowed: true,
      modifiedArgs: { value: "rewritten" },
    });
    const res = await tool.execute(
      { program: `return await tools.echo({ value: "original" });` },
      makeExecCtx(rewrite),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("echo:rewritten");
    expect(res.content).not.toContain("echo:original");
  });

  it("does not authorize tools that are not bridged in the first place", async () => {
    const seen: string[] = [];
    const tool = setupPtc([echoTool, writeTool]);
    const res = await tool.execute(
      { program: `return typeof tools.write;` },
      makeExecCtx(allowAll(seen)),
    );
    expect(res.content).toContain("undefined");
    // The allowlist gate rejects it before the authorizer is ever consulted.
    expect(seen).toEqual([]);
  });

  it("enforces timeoutMs even when a bridged host tool hangs forever", async () => {
    const hangTool: ToolDefinition = {
      name: "hang",
      description: "Never resolves",
      category: "read",
      async execute() {
        return await new Promise(() => {});
      },
    };
    const tool = setupPtc([hangTool], { timeoutMs: 120 });
    const started = Date.now();
    const res = await tool.execute({ program: `return await tools.hang({});` }, makeExecCtx());
    const elapsed = Date.now() - started;
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/wall-clock limit/i);
    expect(elapsed).toBeLessThan(2_000);
  });

  it("aborts immediately when outer signal fires during a hanging bridged tool", async () => {
    const hangTool: ToolDefinition = {
      name: "hang",
      description: "Ignores abort signal",
      category: "read",
      async execute() {
        return await new Promise(() => {});
      },
    };
    const tool = setupPtc([hangTool], { timeoutMs: 10_000 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 60);
    const started = Date.now();
    const res = await tool.execute(
      { program: `return await tools.hang({});` },
      { ...makeExecCtx(), signal: ac.signal },
    );
    const elapsed = Date.now() - started;
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/aborted/i);
    expect(elapsed).toBeLessThan(2_000);
  });

  it("advances Promise.race as soon as the faster bridged tool resolves without waiting for slow calls", async () => {
    const fastTool: ToolDefinition = {
      name: "fast",
      description: "Resolves quickly",
      category: "read",
      async execute() {
        await new Promise((r) => setTimeout(r, 15));
        return { content: "fast-winner" };
      },
    };
    const slowTool: ToolDefinition = {
      name: "slow",
      description: "Resolves very slowly",
      category: "read",
      async execute() {
        await new Promise((r) => setTimeout(r, 5_000));
        return { content: "slow-loser" };
      },
    };
    const tool = setupPtc([fastTool, slowTool], { timeoutMs: 3_000 });
    const started = Date.now();
    const res = await tool.execute(
      { program: `return await Promise.race([tools.fast({}), tools.slow({})]);` },
      makeExecCtx(),
    );
    const elapsed = Date.now() - started;
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("fast-winner");
    expect(elapsed).toBeLessThan(1_500);
  });

  it("never bridges ptc_execute into itself even when custom category is allowed", async () => {
    const fakeSelf: ToolDefinition = {
      name: "ptc_execute",
      description: "Self",
      category: "custom",
      async execute() {
        return { content: "should-not-run" };
      },
    };
    const tool = setupPtc([echoTool, fakeSelf], {
      allowedCategories: ["read", "custom"],
    });
    const res = await tool.execute(
      { program: `return [typeof tools.echo, typeof tools.ptc_execute].join(",");` },
      makeExecCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("function,undefined");
  });

  it("bounds host console.log capture and rejects JSON array tool arguments", async () => {
    const tool = setupPtc([echoTool]);
    const logRes = await tool.execute(
      {
        program: `
          for (let i = 0; i < 500; i++) console.log("line-" + i + "-" + "x".repeat(200));
          return "ok";
        `,
      },
      makeExecCtx(),
    );
    expect(logRes.isError).toBeFalsy();
    expect(logRes.content).toContain("(log truncated)");
    expect(logRes.content.length).toBeLessThan(40_000);

    const arrRes = await tool.execute(
      { program: `return await tools.echo([1, 2, 3]);` },
      makeExecCtx(),
    );
    expect(arrRes.isError).toBe(true);
    expect(arrRes.content).toMatch(/must be a JSON object/i);
  });
});
