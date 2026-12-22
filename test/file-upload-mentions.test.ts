import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import type { AgentPlugin } from "../src/plugins/types.js";
import { GuiServer, type GuiStateSnapshot } from "../src/ui/gui/server.js";
import {
  getAtFileSuggestions,
  invalidateFileHintsCache,
  searchWorkspaceMentions,
} from "../src/ui/tui/file-hints.js";

async function canReachLoopback(): Promise<boolean> {
  return await new Promise<boolean>((resolveReady) => {
    const server = createServer();
    server.once("error", () => resolveReady(false));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        resolveReady(false);
        return;
      }
      const socket = connect(address.port, "127.0.0.1");
      socket.once("connect", () => {
        socket.end();
        server.close();
        resolveReady(true);
      });
      socket.once("error", () => {
        socket.destroy();
        server.close();
        resolveReady(false);
      });
    });
  });
}

const loopbackAvailable = await canReachLoopback();

describe("@ workspace file & folder mentions", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    invalidateFileHintsCache();
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("returns both folders (with trailing /) and files, skipping ignored dirs", () => {
    const root = makeTempDir("acode-mentions-");
    mkdirSync(join(root, "src", "core"), { recursive: true });
    mkdirSync(join(root, "docs"), { recursive: true });
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(root, "src", "core", "agent-loop.ts"), "export {};\n");
    writeFileSync(join(root, "docs", "guide.md"), "# Guide\n");
    writeFileSync(join(root, "README.md"), "# Readme\n");
    writeFileSync(join(root, "node_modules", "pkg", "index.js"), "");

    invalidateFileHintsCache();

    // Empty query lists shallow top-level folders first
    const emptyRes = searchWorkspaceMentions("", root, 10, "zh");
    expect(emptyRes.items.some((i) => i.path === "docs/" && i.kind === "directory")).toBe(true);
    expect(emptyRes.items.some((i) => i.path === "src/" && i.kind === "directory")).toBe(true);
    expect(emptyRes.items.some((i) => i.path === "README.md" && i.kind === "file")).toBe(true);
    expect(emptyRes.items.some((i) => i.path.includes("node_modules"))).toBe(false);
    expect(emptyRes.items.find((i) => i.path === "src/")?.description).toBe("工作区文件夹");

    // Folder query matches directory with trailing slash
    const folderRes = searchWorkspaceMentions("core", root, 10, "en");
    expect(folderRes.items[0]).toMatchObject({
      path: "src/core/",
      kind: "directory",
      label: "@src/core/",
      description: "Workspace folder",
    });

    // TUI helper remains compatible and completes folder mentions too
    const tuiRes = getAtFileSuggestions("inspect @core", 13, root, 10, "en");
    expect(tuiRes?.result.items[0]?.label).toBe("@src/core/");
    expect(tuiRes?.result.items[0]?.completion).toBe("inspect @src/core/ ");
  });
});

describe.skipIf(!loopbackAvailable)(
  "GUI /api/file-hints and local file upload in /api/prompt",
  () => {
    const tempDirs: string[] = [];

    afterEach(() => {
      for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
      invalidateFileHintsCache();
    });

    function makeTempDir(prefix: string): string {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      tempDirs.push(dir);
      return dir;
    }

    it("serves files & folders via GET /api/file-hints and stages uploaded text/binary files in POST /api/prompt", async () => {
      const root = makeTempDir("acode-upload-ws-");
      const homeDir = makeTempDir("acode-upload-home-");
      mkdirSync(join(root, "src", "utils"), { recursive: true });
      writeFileSync(
        join(root, "src", "utils", "math.ts"),
        "export const add = (a: number, b: number) => a + b;\n",
      );

      const receivedUserPrompts: string[] = [];
      const mockProvider: LLMProvider = {
        name: "mock-upload",
        protocol: "openai-compat",
        async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
          const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
          const text =
            lastUser?.content
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("\n") ?? "";
          receivedUserPrompts.push(text);
          yield { type: "text_delta", delta: "Files received and analyzed." };
          yield { type: "done", stopReason: "stop" };
        },
      };

      const mockPlugin: AgentPlugin = {
        name: "mock-upload-provider",
        setup(api) {
          api.registerProvider("mock-upload", mockProvider);
        },
      };

      const runtime = await SessionRuntime.create({
        workspaceRoot: root,
        config: loadConfig({
          workspaceRoot: root,
          overrides: {
            homeDir,
            defaultProvider: "mock-upload",
            defaultModel: "mock-1",
            providers: {
              "mock-upload": { protocol: "openai-compat", models: ["mock-1"] },
            },
          },
        }),
        plugins: [mockPlugin],
      });

      const server = new GuiServer(runtime, { port: 0, requireAuth: false });
      try {
        const { url } = await server.start();

        // 1. Test GET /api/file-hints for both directory and file matches
        const hintsRes = await fetch(`${url}/api/file-hints?q=utils&lang=zh`);
        expect(hintsRes.status).toBe(200);
        const hints = (await hintsRes.json()) as {
          items: Array<{ path: string; kind: string; label: string; description: string }>;
          totalMatched: number;
        };
        expect(hints.items.some((i) => i.path === "src/utils/" && i.kind === "directory")).toBe(
          true,
        );
        expect(hints.items.some((i) => i.path === "src/utils/math.ts" && i.kind === "file")).toBe(
          true,
        );

        // 2. Test POST /api/prompt with a UTF-8 text file and a binary PDF file
        const csvContent = "name,score\nalice,98\nbob,95\n";
        const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x00, 0xff]);
        const promptRes = await fetch(`${url}/api/prompt`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "请分析这两个本地文件",
            files: [
              {
                name: "scores.csv",
                mediaType: "text/csv",
                data: Buffer.from(csvContent, "utf8").toString("base64"),
              },
              {
                name: "report.pdf",
                mediaType: "application/pdf",
                data: pdfBytes.toString("base64"),
              },
            ],
          }),
        });
        expect(promptRes.status).toBe(202);

        // Wait briefly for the mock prompt turn to finish
        for (let i = 0; i < 40; i++) {
          if (!runtime.isRunning() && receivedUserPrompts.length > 0) break;
          await new Promise((r) => setTimeout(r, 25));
        }

        expect(receivedUserPrompts).toHaveLength(1);
        expect(receivedUserPrompts[0]).toContain("请分析这两个本地文件");
        expect(receivedUserPrompts[0]).toContain("<attached-files>");
        expect(receivedUserPrompts[0]).toContain("scores.csv");
        expect(receivedUserPrompts[0]).toContain("alice,98");
        expect(receivedUserPrompts[0]).toContain("report.pdf");
        expect(receivedUserPrompts[0]).toContain("Binary or large file");

        const stateRes = await fetch(`${url}/api/state`);
        const state = (await stateRes.json()) as GuiStateSnapshot;
        const userMsg = state.messages.find((m) => m.role === "user");
        expect(userMsg?.metadata?.displayText).toBe("请分析这两个本地文件");
        const attachments = userMsg?.metadata?.attachments as Array<{
          name: string;
          size: number;
          path: string;
        }>;
        expect(attachments).toHaveLength(2);
        expect(attachments[0]?.name).toBe("scores.csv");
        expect(existsSync(attachments[0]?.path ?? "")).toBe(true);
        expect(readFileSync(attachments[0]?.path ?? "", "utf8")).toBe(csvContent);
        expect(attachments[1]?.name).toBe("report.pdf");
        expect(readFileSync(attachments[1]?.path ?? "")).toEqual(pdfBytes);

        // 3. Invalid files payload returns 400
        const badRes = await fetch(`${url}/api/prompt`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ files: [{ name: "" }] }),
        });
        expect(badRes.status).toBe(400);
      } finally {
        await server.stop();
        await runtime.dispose();
      }
    });
  },
);
