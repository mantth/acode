import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import { createAskQuestionPlugin } from "../src/plugins/ask-question/index.js";
import { builtinCommandsPlugin } from "../src/plugins/builtin-commands.js";
import type { AgentPlugin } from "../src/plugins/types.js";
import { stripAnsi } from "../src/ui/tui/ansi.js";
import { TuiFrontendAdapter } from "../src/ui/tui/tui-plugin.js";

describe("ask_question in the TUI frontend", () => {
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

  async function waitFor(check: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!check()) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("renders numbered options and returns the chosen one to the model", async () => {
    const homeDir = makeTempDir("acode-ask-tui-home-");
    const wsRoot = makeTempDir("acode-ask-tui-ws-");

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
              question: "Which package manager should I use?",
              header: "Toolchain",
              options: [
                { label: "pnpm", value: "pnpm", description: "Fast, disk-efficient" },
                { label: "npm", value: "npm", description: "Bundled with Node" },
              ],
            },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", delta: "Using the selected package manager." };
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
      plugins: [builtinCommandsPlugin, createAskQuestionPlugin(), mockPlugin],
      connectMcp: false,
    });

    const input = new PassThrough() as PassThrough & { isTTY?: boolean };
    input.isTTY = true;
    const output = new PassThrough();
    let rendered = "";
    output.on("data", (chunk) => {
      rendered += chunk.toString("utf8");
    });

    const tui = new TuiFrontendAdapter({ input, output });
    const runPromise = tui.start(runtime);

    try {
      const promptPromise = runtime.prompt("Set up the project toolchain");

      await waitFor(
        () => stripAnsi(rendered).includes("Which package manager should I use?"),
        "the question prompt",
      );
      const plain = stripAnsi(rendered);
      expect(plain).toContain("Toolchain");
      expect(plain).toContain("1) pnpm");
      expect(plain).toContain("Fast, disk-efficient");
      expect(plain).toContain("2) npm");

      input.write("2\n");
      await promptPromise;

      const window = runtime.repo.getActiveWindow(runtime.getSessionInfo().sessionId);
      const toolMsg = window.messages.find((m) => m.role === "tool");
      expect(JSON.stringify(toolMsg?.content ?? [])).toContain("Selected option(s): npm");
    } finally {
      input.write("/exit\n");
      input.end();
      await runPromise.catch(() => {});
      await runtime.dispose();
    }
  });
});
