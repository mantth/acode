import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import type { AgentConfig } from "../src/config/types.js";
import { ContextBuilder } from "../src/context/builder.js";
import type {
  AgentMessage,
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

  it("validates mutual exclusivity of html and file_path", async () => {
    const tool = createInteractiveUITool();
    const missing = await tool.execute(
      { title: "Empty" },
      makeCtx({ requestInteractiveUI: async () => ({ data: { rendered: true } }) }),
    );
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain("Missing UI content");

    const both = await tool.execute(
      { title: "Both", html: "<div>hi</div>", file_path: "ui.html" },
      makeCtx({ requestInteractiveUI: async () => ({ data: { rendered: true } }) }),
    );
    expect(both.isError).toBe(true);
    expect(both.content).toContain("not both");
  });

  it("loads file_path, inlines local CSS/JS assets, persists a snapshot, and blocks path traversal", async () => {
    const wsRoot = makeTempDir("acode-iui-file-ws-");
    const scratchDir = makeTempDir("acode-iui-file-scratch-");
    const uiDir = join(wsRoot, ".acode", "ui");
    mkdirSync(uiDir, { recursive: true });
    writeFileSync(join(uiDir, "style.css"), "body { color: var(--accent); }", "utf8");
    writeFileSync(join(uiDir, "app.js"), "console.log('ready </script>');", "utf8");
    writeFileSync(
      join(uiDir, "dashboard.html"),
      [
        "<!doctype html><html><head>",
        '<link rel="stylesheet" href="./style.css">',
        '<link rel="stylesheet" href="https://cdn.example.com/ext.css">',
        "</head><body>",
        '<div id="app">Dashboard</div>',
        '<script type="module" src="./app.js"></script>',
        '<script src="../../outside.js"></script>',
        "</body></html>",
      ].join("\n"),
      "utf8",
    );

    let captured: InteractiveUIRequest | undefined;
    const tool = createInteractiveUITool();
    const res = await tool.execute(
      {
        title: "Complex Dashboard",
        file_path: ".acode/ui/dashboard.html",
      },
      makeCtx({
        workspaceRoot: wsRoot,
        scratchDir,
        requestInteractiveUI: async (req) => {
          captured = req;
          return { data: { rendered: true } };
        },
      }),
    );

    expect(res.isError).toBeFalsy();
    expect(res.artifactPath).toBeTruthy();
    expect(captured?.html).toContain('<style data-inlined-src="./style.css">');
    expect(captured?.html).toContain("body { color: var(--accent); }");
    expect(captured?.html).toContain('<script type="module" data-inlined-src="./app.js">');
    expect(captured?.html).toContain("<\\/script>");
    expect(captured?.html).toContain('href="https://cdn.example.com/ext.css"');
    expect(res.content).toContain("Inlined local assets: ./style.css, ./app.js");
    expect(res.content).toContain("skipped missing/out-of-scope local asset(s): ../../outside.js");
    expect(readFileSync(res.artifactPath as string, "utf8")).toBe(captured?.html);

    // Reject path traversal outside workspace/scratch
    const escaped = await tool.execute(
      {
        title: "Escaped",
        file_path: "../../../etc/passwd",
      },
      makeCtx({
        workspaceRoot: wsRoot,
        scratchDir,
        requestInteractiveUI: async () => ({ data: { rendered: true } }),
      }),
    );
    expect(escaped.isError).toBe(true);
    expect(escaped.content).toContain("Failed to load interactive UI from file_path");
  });

  it("folds oversized historical render_ui inline html and truncated _raw args in ContextBuilder without mutating source messages", () => {
    const bigHtml = `<div>${"x".repeat(3_000)}</div>`;
    const smallHtml = "<div>Small widget</div>";
    const bigRaw = `{"title":"Trunc","html":"<div>${"y".repeat(2_000)}`;
    const messages: AgentMessage[] = [
      {
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "Build a chart" }],
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "a1",
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "c_big_old",
            name: "render_ui",
            arguments: { title: "Old Big Chart", placement: "panel", html: bigHtml },
          },
          {
            type: "tool_call",
            id: "c_small_old",
            name: "render_ui",
            arguments: { title: "Old Small Badge", html: smallHtml },
          },
        ],
        createdAt: "2026-01-01T00:00:01.000Z",
      },
      {
        id: "u2",
        role: "user",
        content: [{ type: "text", text: "Now build a dashboard" }],
        createdAt: "2026-01-01T00:01:00.000Z",
      },
      {
        id: "a2",
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "c_trunc_now",
            name: "render_ui",
            arguments: { _raw: bigRaw },
          },
          {
            type: "tool_call",
            id: "c_big_now",
            name: "render_ui",
            arguments: { title: "Current Turn Chart", html: bigHtml },
          },
        ],
        createdAt: "2026-01-01T00:01:01.000Z",
      },
    ];

    const config = loadConfig({ workspaceRoot: "/tmp/ws-ui-test" });
    const built = new ContextBuilder().build({
      config,
      workspaceId: "ws-ui-test",
      workspaceRoot: "/tmp/ws-ui-test",
      homeDir: "/tmp/acode-home-test",
      sessionId: "sess-ui-test",
      compactionSummary: null,
      messages,
      tools: [],
    });

    const a1Calls = built.messages[1]?.content.filter((b) => b.type === "tool_call") ?? [];
    const oldBig = a1Calls.find((b) => b.id === "c_big_old");
    const oldSmall = a1Calls.find((b) => b.id === "c_small_old");
    expect(oldBig?.arguments.title).toBe("Old Big Chart");
    expect(oldBig?.arguments.placement).toBe("panel");
    expect(String(oldBig?.arguments.html)).toContain("Earlier render_ui inline HTML omitted");
    expect(String(oldBig?.arguments.html)).toContain(`${bigHtml.length} chars`);
    expect(oldSmall?.arguments.html).toBe(smallHtml);

    const a2Calls = built.messages[3]?.content.filter((b) => b.type === "tool_call") ?? [];
    const curTrunc = a2Calls.find((b) => b.id === "c_trunc_now");
    const curBig = a2Calls.find((b) => b.id === "c_big_now");
    expect(String(curTrunc?.arguments._raw)).toContain("truncated raw tool arguments omitted");
    expect(String(curTrunc?.arguments._raw).length).toBeLessThan(bigRaw.length);
    // Current-turn inline html stays intact for in-turn reasoning
    expect(curBig?.arguments.html).toBe(bigHtml);

    // Original persisted messages must never be mutated
    const origA1Call = messages[1]?.content[0];
    expect(origA1Call?.type === "tool_call" ? origA1Call.arguments.html : "").toBe(bigHtml);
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
