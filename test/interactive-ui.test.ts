import { describe, expect, it } from "vitest";
import type { AgentConfig } from "../src/config/types.js";
import type {
  InteractiveUIRequest,
  InteractiveUIResponse,
  ToolDefinition,
  ToolExecutionContext,
} from "../src/core/types.js";
import {
  createInteractiveUIPlugin,
  createInteractiveUITool,
  INTERACTIVE_UI_TOOL_NAME,
  INTERACTIVE_UI_UNAVAILABLE_MESSAGE,
} from "../src/plugins/interactive-ui/index.js";
import type { PluginAPI } from "../src/plugins/types.js";
import { parseInteractiveUIResponse } from "../src/ui/gui/server.js";

function makeCtx(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    workspaceId: "ws-ui-test",
    workspaceRoot: "/tmp/ws-ui-test",
    sessionId: "sess-ui-test",
    scratchDir: "/tmp/ws-ui-test/.scratch",
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("interactive-ui plugin (render_ui)", () => {
  it("registers the render_ui tool via plugin setup", () => {
    const tools: ToolDefinition[] = [];
    const api = {
      registerTool: (tool: ToolDefinition) => tools.push(tool),
    } as unknown as PluginAPI;

    createInteractiveUIPlugin().setup(api, {} as AgentConfig);

    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe(INTERACTIVE_UI_TOOL_NAME);
    expect(tools[0]?.category).toBe("read");
    expect(tools[0]?.group).toBe("interaction");
    expect(tools[0]?.parallelSafe).toBe(false);
  });

  it("degrades gracefully when no interactive GUI handler is attached", async () => {
    const tool = createInteractiveUITool();
    const res = await tool.execute(
      {
        title: "Architecture",
        html: "<svg><circle r='10'/></svg>",
      },
      makeCtx({ requestInteractiveUI: undefined }),
    );

    expect(res.isError).toBe(true);
    expect(res.content).toBe(INTERACTIVE_UI_UNAVAILABLE_MESSAGE);
    expect(res.details?.unavailable).toBe(true);
  });

  it("renders non-blocking widgets and passes normalized request options", async () => {
    let captured: InteractiveUIRequest | undefined;
    const tool = createInteractiveUITool();
    const res = await tool.execute(
      {
        title: "  Latency Chart  ",
        description: "  P50/P99 latency comparison  ",
        html: "<div id='chart'>OK</div>",
        placement: "panel",
        height: 360,
      },
      makeCtx({
        requestInteractiveUI: async (req) => {
          captured = req;
          return { data: { rendered: true } };
        },
      }),
    );

    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('Rendered interactive UI "Latency Chart" (panel).');
    expect(captured).toMatchObject({
      sessionId: "sess-ui-test",
      workspaceId: "ws-ui-test",
      title: "Latency Chart",
      description: "P50/P99 latency comparison",
      html: "<div id='chart'>OK</div>",
      placement: "panel",
      height: 360,
      waitForResponse: false,
    });
  });

  it("returns structured data and summary text when wait_for_response succeeds", async () => {
    const tool = createInteractiveUITool();
    const res = await tool.execute(
      {
        title: "Deploy Options",
        html: "<button onclick='window.acodeUI.submit({ env: \"prod\" })'>Go</button>",
        wait_for_response: true,
        submit_hint: "Pick a target environment",
      },
      makeCtx({
        requestInteractiveUI: async (req): Promise<InteractiveUIResponse> => {
          expect(req.waitForResponse).toBe(true);
          expect(req.submitHint).toBe("Pick a target environment");
          return {
            text: "Selected production with canary rollout",
            data: { env: "prod", canary: true },
          };
        },
      }),
    );

    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('User submitted interactive UI "Deploy Options".');
    expect(res.content).toContain("Summary: Selected production with canary rollout");
    expect(res.content).toContain('"env": "prod"');
    expect(res.details).toMatchObject({
      cancelled: false,
      waitForResponse: true,
      data: { env: "prod", canary: true },
    });
  });

  it("handles user cancellation and tool abort cleanly", async () => {
    const tool = createInteractiveUITool();
    const cancelledRes = await tool.execute(
      {
        title: "Form",
        html: "<div>Form</div>",
        wait_for_response: true,
      },
      makeCtx({
        requestInteractiveUI: async () => ({ cancelled: true }),
      }),
    );
    expect(cancelledRes.isError).toBeFalsy();
    expect(cancelledRes.content).toContain("dismissed the interactive UI");

    const controller = new AbortController();
    const pendingPromise = tool.execute(
      {
        title: "Long Form",
        html: "<div>Waiting</div>",
        wait_for_response: true,
      },
      makeCtx({
        signal: controller.signal,
        requestInteractiveUI: () => new Promise(() => {}),
      }),
    );
    controller.abort();
    const abortedRes = await pendingPromise;
    expect(abortedRes.content).toContain("dismissed the interactive UI");
  });

  it("enforces maxHtmlChars limit", async () => {
    const tool = createInteractiveUITool({ maxHtmlChars: 1_000 });
    const res = await tool.execute(
      {
        title: "Huge",
        html: `<div>${"a".repeat(1_500)}</div>`,
      },
      makeCtx({
        requestInteractiveUI: async () => ({ data: { rendered: true } }),
      }),
    );

    expect(res.isError).toBe(true);
    expect(res.content).toContain("exceeds the maximum allowed size");
  });

  it("validates POST /api/interactive-ui/:id payloads", () => {
    expect(parseInteractiveUIResponse({ cancelled: true })).toEqual({
      ok: true,
      response: { cancelled: true },
    });
    expect(parseInteractiveUIResponse({ data: { count: 3 }, text: "  3 items  " })).toEqual({
      ok: true,
      response: { data: { count: 3 }, text: "3 items" },
    });
    expect(parseInteractiveUIResponse({ text: "   " })).toEqual({
      ok: false,
      error: "Submission must include non-empty 'text', a 'data' payload, or cancelled: true",
    });
  });
});
