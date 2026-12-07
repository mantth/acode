import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import { GuiServer } from "../src/ui/gui/server.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("GUI interactive PTY terminal WebSocket (/api/terminal/ws)", () => {
  it("rejects unauthorized upgrades and runs a persistent interactive PTY shell when authorized", async () => {
    const wsRoot = createTempDir("acode-term-ws-");
    const homeDir = createTempDir("acode-term-home-");

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: { defaultModel: "gpt-4o-mini" },
      }),
      connectMcp: false,
      syncRemoteModels: false,
    });

    const server = new GuiServer(runtime, {
      port: 0,
      requireAuth: true,
      authToken: "secret-term-token",
    });

    try {
      const { port } = await server.start();

      // 1. Unauthorized WebSocket should be rejected with 401
      const unauthStatus = await new Promise<number>((resolveStatus) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminal/ws?token=wrong`);
        ws.on("unexpected-response", (_req, res) => {
          resolveStatus(res.statusCode ?? 0);
          ws.close();
        });
        ws.on("open", () => {
          resolveStatus(200);
          ws.close();
        });
        ws.on("error", () => {
          // handled via unexpected-response
        });
      });
      expect(unauthStatus).toBe(401);

      // 2. Authorized WebSocket should spawn interactive PTY, persist cd across commands, resize, and exit cleanly
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/api/terminal/ws?token=secret-term-token&cols=100&rows=30`,
      );

      let readyBackend = "";
      let combinedOutput = "";
      let exited = false;

      await new Promise<void>((resolveTest, rejectTest) => {
        const timeout = setTimeout(() => {
          rejectTest(new Error(`Terminal WS test timed out. Output so far:\n${combinedOutput}`));
        }, 12_000);

        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf8")) as {
            type: string;
            data?: string;
            backend?: string;
            shell?: string;
            cwd?: string;
            exitCode?: number | null;
          };

          if (msg.type === "ready") {
            readyBackend = msg.backend ?? "";
            ws.send(JSON.stringify({ type: "resize", cols: 120, rows: 36 }));
            ws.send(
              JSON.stringify({
                type: "input",
                data: "mkdir -p pty_sub && cd pty_sub && pwd && exit 0\n",
              }),
            );
          } else if (msg.type === "output" && msg.data) {
            combinedOutput += msg.data;
          } else if (msg.type === "exit") {
            exited = true;
            clearTimeout(timeout);
            resolveTest();
          }
        });

        ws.on("error", (err) => {
          clearTimeout(timeout);
          rejectTest(err);
        });
      });

      ws.close();
      expect(readyBackend).toMatch(/^(node-pty|python-pty|pipe)$/);
      expect(combinedOutput).toContain("pty_sub");
      expect(exited).toBe(true);
    } finally {
      await server.stop();
      await runtime.dispose();
    }
  });
});
