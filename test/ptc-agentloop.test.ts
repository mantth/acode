import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentLoop } from "../src/core/agent-loop.js";
import { AgentEventBus } from "../src/core/event-bus.js";
import type {
  AgentMessage,
  ToolApprovalRequest,
  ToolResultContentBlock,
} from "../src/core/types.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import { createPtcPlugin } from "../src/plugins/ptc/index.js";
import type { PluginAPI } from "../src/plugins/types.js";
import { ToolRegistry } from "../src/tools/registry.js";

function scriptedProvider(scripts: Array<(req: LLMRequest) => LLMStreamEvent[]>): LLMProvider {
  let idx = 0;
  return {
    name: "scripted",
    protocol: "mock",
    async *stream(): AsyncIterable<LLMStreamEvent> {
      const script = scripts[idx++];
      if (!script) {
        yield { type: "text_delta", delta: "done" };
        yield { type: "done", stopReason: "stop" };
        return;
      }
      for (const ev of script({} as LLMRequest)) yield ev;
    },
  };
}

/**
 * Drives a real AgentLoop turn in which the model calls `ptc_execute`, whose program
 * calls a bridged tool. Asserts the nested call passes through `onBeforeToolCall` —
 * i.e. the agent loop actually wires `authorizeToolCall` into the tool context.
 */
describe("PTC inside AgentLoop", () => {
  it("routes the nested bridged call through onBeforeToolCall", async () => {
    const eventBus = new AgentEventBus();
    const toolRegistry = new ToolRegistry();

    let probeExecutions = 0;
    toolRegistry.register({
      name: "probe",
      description: "records execution",
      category: "read",
      parameters: z.object({}),
      async execute() {
        probeExecutions += 1;
        return { content: "probe-ran" };
      },
    });

    // Wire the PTC plugin the way the runtime container does.
    const api = {
      registerTool: (t: never) => toolRegistry.register(t),
      listTools: () => toolRegistry.list(),
      executeTool: async (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
        toolRegistry.execute(name, args, {
          sessionId: "plugin:ptc",
          workspaceId: "ws",
          workspaceRoot: process.cwd(),
          scratchDir: process.cwd(),
          signal: signal ?? new AbortController().signal,
        }),
    } as unknown as PluginAPI;
    createPtcPlugin({ allowedCategories: ["read"] }).setup(api, {} as never);

    const authorizerCalls: ToolApprovalRequest[] = [];
    const history: AgentMessage[] = [];
    const provider = scriptedProvider([
      // Step 1: the model invokes ptc_execute.
      () => [
        {
          type: "tool_call_complete",
          id: "tc_ptc",
          name: "ptc_execute",
          arguments: { program: "return await tools.probe({});" },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      // Step 2: finish.
      () => [
        { type: "text_delta", delta: "finished" },
        { type: "done", stopReason: "stop" },
      ],
    ]);

    const loop = new AgentLoop({
      sessionId: "sess_ptc",
      workspaceId: "ws",
      workspaceRoot: process.cwd(),
      scratchDir: process.cwd(),
      maxInnerSteps: 5,
      toolOutputMaxBytes: 8192,
      toolOutputMaxLines: 200,
      eventBus,
      toolRegistry,
      getProvider: () => ({ provider, providerName: "scripted", model: "mock" }),
      buildLLMRequest: async (signal) => ({
        model: "mock",
        messages: [...history],
        tools: toolRegistry.toLLMSchemas(),
        signal,
      }),
      onPersistMessage: (m: AgentMessage) => {
        history.push(m);
      },
      onBeforeToolCall: async (req: ToolApprovalRequest) => {
        authorizerCalls.push(req);
        // Deny only the nested bridged call, allow the outer ptc_execute.
        if (req.toolName === "probe") {
          return { allowed: false, reason: "probe denied by test authorizer" };
        }
        return { allowed: true };
      },
      onAfterToolCall: async (_req, result) => result,
    });

    await loop.run("please run ptc");

    const names = authorizerCalls.map((c) => c.toolName);
    // The outer call AND the nested bridged call both went through the authorizer.
    expect(names).toContain("ptc_execute");
    expect(names).toContain("probe");

    // The nested denial was enforced: the tool body never ran.
    expect(probeExecutions).toBe(0);

    // And the denial is visible to the model in the tool result.
    const ptcResult = history
      .filter((m) => m.role === "tool")
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .find(
        (c): c is ToolResultContentBlock =>
          c.type === "tool_result" && c.toolName === "ptc_execute",
      );
    expect(ptcResult).toBeDefined();
    expect(ptcResult?.content ?? "").toMatch(/denied/i);
  });
});
