import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import { BackgroundProcessManager } from "../src/tools/background-process.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Background Process Management", () => {
  it("starts a background process, reads incremental output, sends stdin, lists, and stops cleanly", async () => {
    const wsRoot = mkdtempSync(join(tmpdir(), "acode-bg-proc-"));
    tempDirs.push(wsRoot);

    const manager = new BackgroundProcessManager();

    try {
      const { snapshot, initialOutput } = await manager.start({
        command: `node -e "console.log('READY'); process.stdin.on('data', (d) => console.log('ECHO:' + d.toString().trim()));"`,
        cwd: wsRoot,
        waitMs: 500,
      });

      expect(snapshot.id).toMatch(/^bg_/);
      expect(snapshot.status).toBe("running");
      expect(snapshot.pid).toBeGreaterThan(0);
      expect(initialOutput).toContain("READY");

      // Second read with no new output returns empty
      const emptyRead = await manager.readOutput(snapshot.id);
      expect(emptyRead.output).toBe("");

      // Send stdin and wait for echoed output
      manager.sendInput(snapshot.id, "hello-bg\n");
      const echoRead = await manager.readOutput(snapshot.id, { waitMs: 2_000 });
      expect(echoRead.output).toContain("ECHO:hello-bg");

      // Full buffer read includes both READY and ECHO
      const fullRead = await manager.readOutput(snapshot.id, { fromStart: true });
      expect(fullRead.output).toContain("READY");
      expect(fullRead.output).toContain("ECHO:hello-bg");

      // List shows running process
      const listed = manager.list();
      expect(listed).toHaveLength(1);
      expect(listed[0]?.status).toBe("running");

      // Stop terminates cleanly
      const stopped = await manager.stop(snapshot.id);
      expect(stopped.status).toBe("exited");
    } finally {
      await manager.stopAll();
    }
  });

  it("enforces bash permission policies on bash_bg_start and cleans up processes on runtime.dispose()", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "acode-bg-runtime-"));
    tempDirs.push(tmpBase);

    const wsRoot = join(tmpBase, "workspace");
    mkdirSync(wsRoot, { recursive: true });
    const homeDir = join(tmpBase, "home");

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: { defaultModel: "test-model", permissionMode: "read-only" },
      }),
      connectMcp: false,
    });

    try {
      const sid = runtime.getSessionInfo().sessionId;
      const wid = runtime.workspace.workspaceId;

      // In read-only mode, mutating bash_bg_start is denied by policy
      const denied = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "bg1",
        toolName: "bash_bg_start",
        category: "execute",
        args: { command: "node -e 'setInterval(() => {}, 1000)'" },
      });
      expect(denied.allowed).toBe(false);
      expect(denied.reason).toContain("denied by policy");

      // In full-auto mode, bash_bg_start is allowed and tool executes
      runtime.setPermissionMode("full-auto");
      const allowed = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "bg2",
        toolName: "bash_bg_start",
        category: "execute",
        args: { command: "node -e 'setInterval(() => {}, 1000)'" },
      });
      expect(allowed.allowed).toBe(true);

      const startRes = await runtime.toolRegistry.execute(
        "bash_bg_start",
        { command: "node -e 'setInterval(() => {}, 1000)'", waitMs: 100 },
        {
          sessionId: sid,
          workspaceId: wid,
          workspaceRoot: runtime.workspace.workspaceRoot,
          scratchDir: runtime.workspace.scratchRootDir,
          signal: new AbortController().signal,
        },
      );
      expect(startRes.isError).toBeFalsy();
      expect(runtime.container.backgroundProcesses.list()[0]?.status).toBe("running");

      // Disposing runtime stops all running background processes automatically
      await runtime.dispose();
      expect(runtime.container.backgroundProcesses.list()[0]?.status).toBe("exited");
    } finally {
      await runtime.dispose();
    }
  });
});
