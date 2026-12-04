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
import { createSlashCompleter, getSlashSuggestions } from "../src/ui/tui/slash-hints.js";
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
    const homeDir = makeTempDir("ateam-plug-home-");
    const wsRoot = makeTempDir("ateam-plug-ws-");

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

      expect(cmdOutputs.join("\n")).toContain("mock / mock-model");
      expect(cmdOutputs.join("\n")).toContain("Remember Biome formatting");

      // Verify /models lists configured models and /model <number> switches cleanly
      const modelOut: string[] = [];
      await runtime.runCommand("/models deepseek", (m) => modelOut.push(m));
      expect(modelOut.join("\n")).toContain("deepseek/deepseek-chat");
      expect(modelOut.join("\n")).toContain("deepseek/deepseek-reasoner");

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
      expect(filtered.items.map((i) => i.label)).toEqual(["/model", "/models"]);

      const subThinking = getSlashSuggestions(
        "/thinking h",
        runtime.listCommands(),
        runtime.listProviders(),
      );
      expect(subThinking.items.map((i) => i.label)).toEqual(["/thinking high"]);

      const completer = createSlashCompleter(runtime);
      const [moHits] = completer("/mo");
      expect(moHits).toEqual(["/model ", "/models "]);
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
      expect(rendered).toContain("Tab to complete");

      // Submitting bare "/" prints suggestions cleanly, then /help and /exit
      input.write("\n");
      input.write("/help\n");
      input.write("/exit\n");
      input.end();
      await runPromise;

      expect(rendered).toContain("ateam");
      expect(rendered).toContain("Available commands:");
    } finally {
      await runtime.dispose();
    }
  });
});
