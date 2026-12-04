import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import { builtinCommandsPlugin } from "../src/plugins/builtin-commands.js";
import type { AgentPlugin } from "../src/plugins/types.js";
import { displayWidth, stripAnsi } from "../src/ui/tui/ansi.js";
import { StreamingMarkdownRenderer } from "../src/ui/tui/markdown.js";
import {
  createSlashCompleter,
  formatSlashHintLines,
  getSlashSuggestions,
  resolveSlashEnterAction,
} from "../src/ui/tui/slash-hints.js";
import { defaultTuiPlugin, TuiFrontendAdapter } from "../src/ui/tui/tui-plugin.js";

describe("Plugin System, Slash Commands & Frontend Adapter Decoupling", () => {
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

  it("supports custom tools, hooks, commands, and pluggable frontend adapters (e.g. Web alongside TUI)", async () => {
    const homeDir = makeTempDir("acode-plug-home-");
    const wsRoot = makeTempDir("acode-plug-ws-");

    let capturedContextSystem = "";
    let customWebStarted = false;

    const mockProvider: LLMProvider = {
      name: "mock",
      protocol: "mock",
      async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        capturedContextSystem = (req.systemSegments ?? []).map((s) => s.text).join("\n");
        const hasToolMsg = req.messages.some((m) => m.role === "tool");
        if (!hasToolMsg) {
          yield {
            type: "tool_call_complete",
            id: "tc_echo",
            name: "plugin_echo",
            arguments: { text: "hello" },
          };
          yield { type: "done", stopReason: "tool_use" };
        } else {
          yield { type: "text_delta", delta: "Plugin flow succeeded." };
          yield { type: "done", stopReason: "stop" };
        }
      },
    };

    const customPlugin: AgentPlugin = {
      name: "custom-ext",
      setup(api) {
        api.registerProvider("mock", mockProvider);
        api.registerTool({
          name: "plugin_echo",
          description: "Echo text with plugin tag",
          category: "custom",
          parameters: z.object({ text: z.string() }),
          async execute(args) {
            return { content: `echo:${String(args.text)}` };
          },
        });
        api.registerHooks({
          onContextBuild() {
            return [{ text: "PLUGIN_INJECTED_CONTEXT_MARKER" }];
          },
          beforeToolCall(req) {
            if (req.toolName === "plugin_echo") {
              return {
                action: "allow",
                modifiedArgs: { text: `${String(req.args.text)}_modified` },
              };
            }
            return undefined;
          },
          afterToolCall(_req, result) {
            return { ...result, content: `${result.content}|after_hook` };
          },
        });
        api.registerFrontend({
          name: "web",
          description: "Mock Web UI frontend adapter",
          async start() {
            customWebStarted = true;
          },
        });
      },
    };

    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      overrides: {
        defaultProvider: "mock",
        defaultModel: "mock-model",
        providers: {
          deepseek: {
            protocol: "openai-compat",
            models: ["deepseek-chat", "deepseek-reasoner"],
          },
        },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config,
      plugins: [builtinCommandsPlugin, defaultTuiPlugin, customPlugin],
      connectMcp: false,
    });

    try {
      expect(runtime.getFrontend("tui")).toBeDefined();
      const webFrontend = runtime.getFrontend("web");
      expect(webFrontend).toBeDefined();
      await webFrontend?.start(runtime);
      expect(customWebStarted).toBe(true);

      await runtime.prompt("Call plugin_echo");
      expect(capturedContextSystem).toContain("PLUGIN_INJECTED_CONTEXT_MARKER");

      const window = runtime.repo.getActiveWindow(runtime.getSessionInfo().sessionId);
      const toolMsg = window.messages.find((m) => m.role === "tool");
      const firstBlock = toolMsg?.content[0];
      expect(firstBlock?.type === "tool_result" && firstBlock.content).toBe(
        "echo:hello_modified|after_hook",
      );

      // Verify built-in slash commands work via AgentController
      const cmdOutputs: string[] = [];
      await runtime.runCommand("/status", (m) => cmdOutputs.push(m));
      await runtime.runCommand("/memory save workspace Remember Biome formatting", (m) =>
        cmdOutputs.push(m),
      );
      await runtime.runCommand("/memory search Biome", (m) => cmdOutputs.push(m));

      expect(cmdOutputs.join("\n")).toContain("Provider:    mock");
      expect(cmdOutputs.join("\n")).toContain("Model:       mock-model");
      expect(cmdOutputs.join("\n")).toContain("Remember Biome formatting");

      // Verify /models lists configured models and /model <number> switches cleanly
      const modelOut: string[] = [];
      await runtime.runCommand("/models deepseek", (m) => modelOut.push(m));
      expect(modelOut.join("\n")).toContain('Models for "DeepSeek"');
      expect(modelOut.join("\n")).toContain("deepseek-chat");
      expect(modelOut.join("\n")).toContain("deepseek-reasoner");

      await runtime.runCommand("/model 2", (m) => modelOut.push(m));
      expect(runtime.getSessionInfo().provider).toBe("deepseek");
      expect(runtime.getSessionInfo().model).toBe("deepseek-reasoner");

      // Switching to org/model on openrouter preserves provider instead of misparsing org as provider
      await runtime.runCommand("/model openrouter/openai/gpt-4o", (m) => modelOut.push(m));
      await runtime.runCommand("/model meta-llama/llama-3.3-70b", (m) => modelOut.push(m));
      expect(runtime.getSessionInfo().provider).toBe("openrouter");
      expect(runtime.getSessionInfo().model).toBe("meta-llama/llama-3.3-70b");

      // Verify /thinking level switching and cycling
      const thinkOut: string[] = [];
      expect(runtime.getThinkingLevel()).toBe("off");
      await runtime.runCommand("/thinking high", (m) => thinkOut.push(m));
      expect(runtime.getThinkingLevel()).toBe("high");
      await runtime.runCommand("/thinking next", (m) => thinkOut.push(m));
      expect(runtime.getThinkingLevel()).toBe("xhigh");
      await runtime.runCommand("/think next", (m) => thinkOut.push(m));
      expect(runtime.getThinkingLevel()).toBe("off");
      await runtime.runCommand("/thinking", (m) => thinkOut.push(m));
      expect(thinkOut.join("\n")).toContain("Current thinking level: off");

      // Verify slash command suggestions & Tab completion
      const allSlash = getSlashSuggestions(
        "/",
        runtime.listCommands(),
        runtime.listProviders(),
        20,
      );
      expect(allSlash.items.some((i) => i.label === "/models")).toBe(true);
      expect(allSlash.items.some((i) => i.label === "/thinking")).toBe(true);
      expect(allSlash.items.some((i) => i.label === "/exit")).toBe(true);

      const filtered = getSlashSuggestions("/mod", runtime.listCommands(), runtime.listProviders());
      expect(filtered.items.map((i) => i.label)).toEqual(["/mode", "/model", "/models"]);

      const subThinking = getSlashSuggestions(
        "/thinking h",
        runtime.listCommands(),
        runtime.listProviders(),
      );
      expect(subThinking.items.map((i) => i.label)).toEqual(["/thinking high"]);

      const completer = createSlashCompleter(runtime);
      const [moHits] = completer("/mo");
      expect(moHits).toEqual(["/mode ", "/model ", "/models "]);
      const [hits] = completer("/models d");
      expect(hits).toContain("/models deepseek");

      // Verify TuiFrontendAdapter handles bare "/" and live TTY slash hints
      const input = new PassThrough() as PassThrough & { isTTY?: boolean };
      input.isTTY = true;
      const output = new PassThrough();
      let rendered = "";
      output.on("data", (chunk) => {
        rendered += chunk.toString("utf8");
      });

      const tui = new TuiFrontendAdapter({ input, output });
      const runPromise = tui.start(runtime);
      // Typing "/" in TTY triggers live hint dropdown below prompt
      input.write("/");
      await new Promise((r) => setTimeout(r, 20));
      expect(rendered).toContain("/models");
      expect(rendered).toContain("Tab/Enter apply");

      // Submitting bare "/" prints suggestions cleanly, then /help and /exit
      input.write("\n");
      input.write("/help\n");
      input.write("/exit\n");
      input.end();
      await runPromise;

      expect(rendered).toContain("acode");
      expect(rendered).toContain("Available commands:");
    } finally {
      await runtime.dispose();
    }
  });

  it("renders streaming rich Markdown (headings, code blocks, tables, lists, inline styles) cleanly", () => {
    const renderer = new StreamingMarkdownRenderer({
      color: true,
      getWidth: () => 72,
    });

    const md = [
      "# 标题 Title",
      "",
      "支持 **加粗**、*斜体*、`inline_code` 与 [链接](https://example.com)。",
      "",
      "> 引用段落内容",
      "",
      "- [x] 已完成任务",
      "- [ ] 待办事项",
      "- 普通列表",
      "",
      "| 层级 | 说明 |",
      "| --- | --- |",
      "| L1 | 会话记忆 |",
      "| L2 | 工作区记忆 |",
      "",
      "```ts",
      'const greeting = "hello";',
      "// comment line",
      "```",
    ].join("\n");

    // Feed in small irregular streaming chunks to verify mid-token buffering
    let output = "";
    for (let i = 0; i < md.length; i += 7) {
      output += renderer.push(md.slice(i, i + 7));
    }
    output += renderer.flush();

    const plain = stripAnsi(output);
    expect(output).toContain("\x1b[1m"); // bold ANSI
    expect(output).toContain("\x1b[35mconst\x1b[39m"); // syntax-highlighted keyword
    expect(plain).toContain("▌ 标题 Title");
    expect(plain).toContain("┃ 引用段落内容");
    expect(plain).toContain("☑ 已完成任务");
    expect(plain).toContain("☐ 待办事项");
    expect(plain).toContain("• 普通列表");
    expect(plain).toContain("┌");
    expect(plain).toContain("工作区记忆");
    expect(plain).toContain("╭─ ts");
    expect(plain).toContain("╰──");
  });

  it("strictly clamps slash hint lines to terminal width and reflows cleanly on resize", async () => {
    const suggestions = {
      items: [
        {
          label: "/memory save workspace",
          usage: "<text>",
          description: "保存一条较长的 L2 工作区持久化记忆内容用于后续跨会话自动召回",
          completion: "/memory save workspace ",
        },
        {
          label: "/models",
          usage: "[provider | --all | --remote]",
          description: "List available models from config or fetch remotely from provider API",
          completion: "/models ",
        },
      ],
      totalMatched: 14,
    };

    for (const width of [36, 48, 64, 88]) {
      const lines = formatSlashHintLines(suggestions, width);
      expect(lines.length).toBe(3);
      for (const line of lines) {
        expect(displayWidth(line)).toBeLessThanOrEqual(width);
      }
    }

    // Verify TTY resize event clears and cleanly re-renders hints at the narrower width
    const homeDir = makeTempDir("acode-resize-home-");
    const wsRoot = makeTempDir("acode-resize-ws-");
    const mockProvider: LLMProvider = {
      name: "mock",
      protocol: "mock",
      async *stream(): AsyncIterable<LLMStreamEvent> {
        yield { type: "text_delta", delta: "ok" };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: { defaultProvider: "mock", defaultModel: "m1" },
      }),
      plugins: [
        builtinCommandsPlugin,
        {
          name: "mock-p",
          setup(api) {
            api.registerProvider("mock", mockProvider);
          },
        },
      ],
      connectMcp: false,
    });

    try {
      const input = new PassThrough() as PassThrough & { isTTY?: boolean };
      input.isTTY = true;
      const output = new PassThrough() as PassThrough & { columns?: number; rows?: number };
      output.columns = 96;
      output.rows = 24;

      const chunks: string[] = [];
      output.on("data", (chunk) => {
        chunks.push(chunk.toString("utf8"));
      });

      const tui = new TuiFrontendAdapter({ input, output });
      const runPromise = tui.start(runtime);

      input.write("/");
      await new Promise((r) => setTimeout(r, 20));
      const beforeResizeCount = chunks.length;

      // Shrink window dramatically and emit resize
      output.columns = 42;
      output.rows = 10;
      output.emit("resize");
      await new Promise((r) => setTimeout(r, 80));

      const afterResizeOutput = chunks.slice(beforeResizeCount).join("");
      expect(afterResizeOutput).toContain("\x1b[J");
      // Every newly rendered hint line must fit strictly inside cols - 1 (41)
      const hintLinesAfterResize = afterResizeOutput
        .split("\r\n")
        .slice(1)
        .map((l) => stripAnsi(l));
      expect(hintLinesAfterResize.length).toBeGreaterThan(0);
      for (const h of hintLinesAfterResize) {
        expect(displayWidth(h)).toBeLessThanOrEqual(41);
      }

      input.write("\n/exit\n");
      input.end();
      await runPromise;
    } finally {
      await runtime.dispose();
    }
  });

  it("auto-collapses thinking into a single summary line and expands on Ctrl+O or /thinking show", async () => {
    const homeDir = makeTempDir("acode-think-home-");
    const wsRoot = makeTempDir("acode-think-ws-");

    const mockProvider: LLMProvider = {
      name: "mock-think",
      protocol: "mock",
      async *stream(): AsyncIterable<LLMStreamEvent> {
        yield { type: "thinking_delta", delta: "Step 1: inspect files.\n" };
        yield { type: "thinking_delta", delta: "Step 2: verify SECRET_THOUGHT_DETAIL." };
        yield { type: "text_delta", delta: "Final **clean** answer." };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: { defaultProvider: "mock-think", defaultModel: "m1" },
      }),
      plugins: [
        builtinCommandsPlugin,
        {
          name: "mock-think-plugin",
          setup(api) {
            api.registerProvider("mock-think", mockProvider);
          },
        },
      ],
      connectMcp: false,
    });

    try {
      const input = new PassThrough() as PassThrough & { isTTY?: boolean };
      input.isTTY = true;
      const output = new PassThrough() as PassThrough & { columns?: number; rows?: number };
      output.columns = 90;
      output.rows = 24;

      let rendered = "";
      output.on("data", (chunk) => {
        rendered += chunk.toString("utf8");
      });

      const tui = new TuiFrontendAdapter({ input, output });
      const runPromise = tui.start(runtime);

      input.write("Explain the architecture\n");
      await new Promise((r) => setTimeout(r, 80));

      const afterTurn = stripAnsi(rendered);
      expect(afterTurn).toContain("▸ Thought for");
      expect(afterTurn).toContain("[Ctrl+O to expand]");
      expect(afterTurn).toContain("Final clean answer.");

      // Press Ctrl+O (\x0f) to expand the collapsed thinking block
      const beforeExpandLen = rendered.length;
      input.write("\x0f");
      await new Promise((r) => setTimeout(r, 40));

      const expandedChunk = stripAnsi(rendered.slice(beforeExpandLen));
      expect(expandedChunk).toContain("╭─ Thought (");
      expect(expandedChunk).toContain("Step 1: inspect files.");
      expect(expandedChunk).toContain("Step 2: verify SECRET_THOUGHT_DETAIL.");

      // Also verify /thinking show works
      const beforeCmdLen = rendered.length;
      input.write("/thinking show\n");
      await new Promise((r) => setTimeout(r, 40));
      expect(stripAnsi(rendered.slice(beforeCmdLen))).toContain("SECRET_THOUGHT_DETAIL");

      input.write("/exit\n");
      input.end();
      await runPromise;
    } finally {
      await runtime.dispose();
    }
  });

  it("resolves incomplete slash commands on Enter using top match or Up/Down selection", async () => {
    const homeDir = makeTempDir("acode-slash-enter-home-");
    const wsRoot = makeTempDir("acode-slash-enter-ws-");

    const mockProvider: LLMProvider = {
      name: "mock-se",
      protocol: "mock",
      async *stream(): AsyncIterable<LLMStreamEvent> {
        yield { type: "text_delta", delta: "ok" };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: { defaultProvider: "mock-se", defaultModel: "m1" },
      }),
      plugins: [
        builtinCommandsPlugin,
        {
          name: "mock-se-plugin",
          setup(api) {
            api.registerProvider("mock-se", mockProvider);
          },
        },
      ],
      connectMcp: false,
    });

    try {
      const cmds = runtime.listCommands();
      const providers = runtime.listProviders();

      // Unit checks on resolveSlashEnterAction
      expect(resolveSlashEnterAction("/st", cmds, providers)).toEqual({
        action: "execute",
        line: "/status",
      });
      expect(resolveSlashEnterAction("/mod", cmds, providers)).toEqual({
        action: "execute",
        line: "/mode",
      });
      expect(
        resolveSlashEnterAction("/mod", cmds, providers, {
          selectedIndex: 1,
          selectionMoved: true,
        }),
      ).toEqual({
        action: "execute",
        line: "/model",
      });
      expect(resolveSlashEnterAction("/sw", cmds, providers)).toEqual({
        action: "complete",
        text: "/switch ",
      });
      expect(resolveSlashEnterAction("/thinking h", cmds, providers)).toEqual({
        action: "execute",
        line: "/thinking high",
      });
      expect(resolveSlashEnterAction("/memory s", cmds, providers)).toEqual({
        action: "complete",
        text: "/memory search ",
      });
      expect(
        resolveSlashEnterAction("/memory save workspace Keep strict TS", cmds, providers),
      ).toEqual({
        action: "execute",
        line: "/memory save workspace Keep strict TS",
      });

      // End-to-end TTY interaction:
      const input = new PassThrough() as PassThrough & { isTTY?: boolean };
      input.isTTY = true;
      const output = new PassThrough() as PassThrough & { columns?: number; rows?: number };
      output.columns = 90;
      output.rows = 24;

      let rendered = "";
      output.on("data", (chunk) => {
        rendered += chunk.toString("utf8");
      });

      const tui = new TuiFrontendAdapter({ input, output });
      const runPromise = tui.start(runtime);

      // 1. Incomplete "/st" + Enter -> executes top match "/status"
      input.write("/st");
      await new Promise((r) => setTimeout(r, 25));
      input.write("\r");
      await new Promise((r) => setTimeout(r, 40));
      expect(stripAnsi(rendered)).toContain("→ /status");
      expect(stripAnsi(rendered)).toContain("Provider:    mock-se");
      expect(stripAnsi(rendered)).toContain("Model:       m1");

      // 2. Incomplete "/mod" + Down arrow (\x1b[B) + Enter -> executes 2nd match "/models"
      const beforeModels = rendered.length;
      input.write("/mod");
      await new Promise((r) => setTimeout(r, 25));
      input.write("\x1b[B");
      await new Promise((r) => setTimeout(r, 25));
      input.write("\r");
      await new Promise((r) => setTimeout(r, 40));
      const modelsOut = stripAnsi(rendered.slice(beforeModels));
      expect(modelsOut).toContain("→ /model");

      // 3. Incomplete sub-arg "/thinking h" + Enter -> switches thinking level to "high"
      input.write("/thinking h");
      await new Promise((r) => setTimeout(r, 25));
      input.write("\r");
      await new Promise((r) => setTimeout(r, 40));
      expect(runtime.getThinkingLevel()).toBe("high");

      // 4. Required-arg incomplete "/sw" + Enter -> completes "/switch " into prompt without erroring
      const beforeSw = rendered.length;
      input.write("/sw");
      await new Promise((r) => setTimeout(r, 25));
      input.write("\r");
      await new Promise((r) => setTimeout(r, 25));
      expect(stripAnsi(rendered.slice(beforeSw))).not.toContain("Usage: /switch");

      // Clear prompt & exit with incomplete "/ex" + Enter
      input.write("\x15/ex");
      await new Promise((r) => setTimeout(r, 25));
      input.write("\r");
      input.end();
      await runPromise;
    } finally {
      await runtime.dispose();
    }
  });

  it("switches UI language between en and zh via /lang while keeping slash command names intact", async () => {
    const homeDir = makeTempDir("acode-i18n-home-");
    const wsRoot = makeTempDir("acode-i18n-ws-");

    const mockProvider: LLMProvider = {
      name: "mock-i18n",
      protocol: "mock",
      async *stream(): AsyncIterable<LLMStreamEvent> {
        yield { type: "thinking_delta", delta: "先分析问题。" };
        yield { type: "text_delta", delta: "中文回复正常。" };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: { defaultProvider: "mock-i18n", defaultModel: "m1" },
      }),
      plugins: [
        builtinCommandsPlugin,
        {
          name: "mock-i18n-plugin",
          setup(api) {
            api.registerProvider("mock-i18n", mockProvider);
          },
        },
      ],
      connectMcp: false,
    });

    try {
      expect(runtime.getLocale()).toBe("en");

      // Switch to Chinese via /lang zh
      const out: string[] = [];
      await runtime.runCommand("/lang zh", (m) => out.push(m));
      expect(runtime.getLocale()).toBe("zh");
      expect(out.join("\n")).toContain("已切换界面语言为 中文 (zh)");

      // Slash command labels & subcommands remain unchanged English, only descriptions translate
      const zhRoot = getSlashSuggestions(
        "/",
        runtime.listCommands(),
        runtime.listProviders(),
        30,
        "zh",
      );
      const modelsItem = zhRoot.items.find((i) => i.label === "/models");
      expect(modelsItem).toBeDefined();
      expect(modelsItem?.completion).toBe("/models ");
      expect(modelsItem?.description).toContain("模型");

      const zhThinking = getSlashSuggestions(
        "/thinking ",
        runtime.listCommands(),
        runtime.listProviders(),
        10,
        "zh",
      );
      expect(zhThinking.items.map((i) => i.label)).toContain("/thinking high");
      expect(zhThinking.items.find((i) => i.label === "/thinking off")?.description).toBe(
        "关闭深度思考",
      );

      // Formatted Chinese hint lines strictly fit narrow terminal widths
      const hintLines = formatSlashHintLines(zhRoot, 56, 0, "zh");
      expect(hintLines[hintLines.length - 1]).toContain("Tab/Enter 应用");
      for (const line of hintLines) {
        expect(displayWidth(line)).toBeLessThanOrEqual(56);
      }

      // End-to-end TUI in zh renders Chinese banner, /help, and collapsed thinking summary
      const input = new PassThrough() as PassThrough & { isTTY?: boolean };
      input.isTTY = true;
      const output = new PassThrough() as PassThrough & { columns?: number; rows?: number };
      output.columns = 90;
      output.rows = 24;

      let rendered = "";
      output.on("data", (chunk) => {
        rendered += chunk.toString("utf8");
      });

      const tui = new TuiFrontendAdapter({ input, output });
      const runPromise = tui.start(runtime);

      input.write("/help\n");
      await new Promise((r) => setTimeout(r, 30));
      input.write("你好\n");
      await new Promise((r) => setTimeout(r, 80));

      const plain = stripAnsi(rendered);
      expect(plain).toContain("轻量通用智能体");
      expect(plain).toContain("可用命令：");
      expect(plain).toContain("/models");
      expect(plain).toContain("▸ 已思考");
      expect(plain).toContain("[Ctrl+O 展开]");
      expect(plain).toContain("中文回复正常。");

      // Toggle back to English via /lang toggle
      input.write("/lang toggle\n");
      await new Promise((r) => setTimeout(r, 30));
      expect(runtime.getLocale()).toBe("en");

      input.write("/exit\n");
      input.end();
      await runPromise;
    } finally {
      await runtime.dispose();
    }
  });

  it("switches permission modes via /mode command and Shift+Tab shortcut in TUI", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "acode-perm-tui-"));
    tempDirs.push(tmpBase);

    const runtime = await SessionRuntime.create({
      workspaceRoot: tmpBase,
      config: loadConfig({
        workspaceRoot: tmpBase,
        homeDir: join(tmpBase, "home"),
        overrides: { defaultModel: "test-model" },
      }),
      plugins: [builtinCommandsPlugin],
      connectMcp: false,
    });

    try {
      expect(runtime.getPermissionMode()).toBe("default");

      // Autocomplete hints for /mode
      const modeHints = getSlashSuggestions(
        "/mode ",
        runtime.listCommands(),
        runtime.listProviders(),
      );
      expect(modeHints.items.map((i) => i.label)).toEqual([
        "/mode default",
        "/mode read-only",
        "/mode auto-edit",
        "/mode full-auto",
        "/mode next",
      ]);

      const out: string[] = [];
      await runtime.runCommand("/mode read-only", (m) => out.push(m));
      expect(runtime.getPermissionMode()).toBe("read-only");
      expect(out.at(-1)).toContain("read-only");

      await runtime.runCommand("/mode next", (m) => out.push(m));
      expect(runtime.getPermissionMode()).toBe("auto-edit");

      await runtime.runCommand("/permissions yolo", (m) => out.push(m));
      expect(runtime.getPermissionMode()).toBe("full-auto");

      await runtime.runCommand("/mode default", (m) => out.push(m));
      expect(runtime.getPermissionMode()).toBe("default");

      // TUI Shift+Tab cycles permission mode: default -> read-only -> auto-edit
      const input = new PassThrough() as PassThrough & { isTTY?: boolean };
      input.isTTY = true;
      const output = new PassThrough() as PassThrough & { columns?: number; rows?: number };
      output.columns = 110;
      output.rows = 24;

      let rendered = "";
      output.on("data", (chunk) => {
        rendered += chunk.toString("utf8");
      });

      const tui = new TuiFrontendAdapter({ input, output });
      const runPromise = tui.start(runtime);

      // Initial banner omits provider name (shows only model ID)
      const initialInfo = runtime.getSessionInfo();
      const initialPlain = stripAnsi(rendered);
      expect(initialPlain).toContain(`Model: ${initialInfo.model}`);
      expect(initialPlain).not.toContain(`${initialInfo.provider}/${initialInfo.model}`);

      // ESC [ Z is standard Shift+Tab sequence in terminals
      input.write("\x1b[Z");
      await new Promise((r) => setTimeout(r, 30));
      expect(runtime.getPermissionMode()).toBe("read-only");

      input.write("\x1b[Z");
      await new Promise((r) => setTimeout(r, 30));
      expect(runtime.getPermissionMode()).toBe("auto-edit");

      // Switch model -> no provider prefix in message, and banner updates to new model
      input.write("/model gpt-4.1\n");
      await new Promise((r) => setTimeout(r, 30));

      // Switch thinking, language, and session -> banner updates accordingly
      input.write("/thinking high\n");
      await new Promise((r) => setTimeout(r, 30));
      input.write("/lang zh\n");
      await new Promise((r) => setTimeout(r, 30));
      input.write("/new\n");
      await new Promise((r) => setTimeout(r, 30));

      const plain = stripAnsi(rendered);
      expect(plain).toContain("Mode: default");
      expect(plain).toContain("default -> read-only");
      expect(plain).toContain("read-only -> auto-edit");
      expect(plain).toContain("Switched model to gpt-4.1");
      expect(plain).not.toContain("Switched model to openai/gpt-4.1");
      expect(plain).toContain("Model: gpt-4.1");
      expect(plain).toContain("Thinking: high");
      expect(plain).toContain("模型: gpt-4.1");
      expect(plain).toContain(`会话: ${runtime.getSessionInfo().sessionId}`);

      input.write("/exit\n");
      input.end();
      await runPromise;
    } finally {
      await runtime.dispose();
    }
  });
});
