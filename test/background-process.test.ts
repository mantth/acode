import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import { BackgroundProcessManager } from "../src/tools/background-process.js";
import { GuiServer } from "../src/ui/gui/server.js";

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

  it("notifies the agent automatically via callback on background task completion and failure, and skips duplicates/manual stops", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "acode-bg-callback-"));
    tempDirs.push(tmpBase);

    const wsRoot = join(tmpBase, "workspace");
    mkdirSync(wsRoot, { recursive: true });
    const homeDir = join(tmpBase, "home");

    const receivedUserPrompts: string[] = [];
    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: {
          defaultProvider: "mock-bg",
          defaultModel: "mock-model",
          permissionMode: "full-auto",
        },
      }),
      plugins: [
        {
          name: "mock-bg-provider",
          setup(api) {
            api.registerProvider("mock-bg", {
              name: "mock-bg",
              protocol: "openai-compatible",
              async *stream(req) {
                const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
                const text =
                  lastUser?.content
                    .filter((b): b is { type: "text"; text: string } => b.type === "text")
                    .map((b) => b.text)
                    .join("\n") ?? "";
                receivedUserPrompts.push(text);
                yield { type: "text_delta", delta: "ACK" };
                yield { type: "done", stopReason: "stop" };
              },
            });
          },
        },
      ],
      connectMcp: false,
    });

    const bgEvents: Array<{ count: number; statuses: string[] }> = [];
    runtime.eventBus.subscribe((ev) => {
      if (ev.type === "background_processes_updated") {
        bgEvents.push({
          count: ev.processes.length,
          statuses: ev.processes.map((p) => p.status),
        });
      }
    });

    try {
      const sid = runtime.getSessionInfo().sessionId;
      const wid = runtime.workspace.workspaceId;
      const toolCtx = {
        sessionId: sid,
        workspaceId: wid,
        workspaceRoot: runtime.workspace.workspaceRoot,
        scratchDir: runtime.workspace.scratchRootDir,
        signal: new AbortController().signal,
      };

      // 1. Task that finishes AFTER start() returns -> should notify agent with [Background Task Completed]
      const okStart = await runtime.toolRegistry.execute(
        "bash_bg_start",
        {
          command: `node -e "setTimeout(() => { console.log('BG_OK_DONE'); process.exit(0); }, 250)"`,
          waitMs: 50,
        },
        toolCtx,
      );
      expect(okStart.content).toContain("you will be automatically notified");

      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(
          () => reject(new Error("Timed out waiting for ok callback")),
          4_000,
        );
        const timer = setInterval(() => {
          if (receivedUserPrompts.some((p) => p.includes("[Background Task Completed]"))) {
            clearInterval(timer);
            clearTimeout(deadline);
            resolve();
          }
        }, 40);
      });

      const okNotif = receivedUserPrompts.find((p) => p.includes("[Background Task Completed]"));
      expect(okNotif).toContain("BG_OK_DONE");
      expect(okNotif).toContain("exitCode=0");

      const okMsg = runtime
        .getActiveMessages()
        .find((m) => m.role === "user" && m.metadata?.kind === "background_task_callback");
      expect(okMsg?.metadata?.succeeded).toBe(true);
      expect(okMsg?.metadata?.exitCode).toBe(0);
      expect(typeof okMsg?.metadata?.taskId).toBe("string");

      // 2. Task that fails AFTER start() returns -> should notify agent with [Background Task Failed]
      await runtime.toolRegistry.execute(
        "bash_bg_start",
        {
          command: `node -e "setTimeout(() => { console.error('BG_FAIL_BOOM'); process.exit(2); }, 250)"`,
          waitMs: 50,
        },
        toolCtx,
      );

      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(
          () => reject(new Error("Timed out waiting for fail callback")),
          4_000,
        );
        const timer = setInterval(() => {
          if (receivedUserPrompts.some((p) => p.includes("[Background Task Failed]"))) {
            clearInterval(timer);
            clearTimeout(deadline);
            resolve();
          }
        }, 40);
      });

      const failNotif = receivedUserPrompts.find((p) => p.includes("[Background Task Failed]"));
      expect(failNotif).toContain("BG_FAIL_BOOM");
      expect(failNotif).toContain("exitCode=2");

      // 3. Task that exits DURING start() waitMs -> must NOT fire duplicate callback
      const countBeforeFast = receivedUserPrompts.length;
      await runtime.toolRegistry.execute(
        "bash_bg_start",
        {
          command: `node -e "console.log('FAST_EXIT')"`,
          waitMs: 1_500,
        },
        toolCtx,
      );

      // 4. Task with notifyOnExit=false -> must NOT fire callback
      await runtime.toolRegistry.execute(
        "bash_bg_start",
        {
          command: `node -e "setTimeout(() => process.exit(0), 150)"`,
          waitMs: 20,
          notifyOnExit: false,
        },
        toolCtx,
      );

      // 5. Manually stopped task -> must NOT fire callback
      const manualStart = await runtime.toolRegistry.execute(
        "bash_bg_start",
        {
          command: `node -e "setInterval(() => {}, 1000)"`,
          waitMs: 50,
        },
        toolCtx,
      );
      const idMatch = manualStart.content.match(/\[(bg_[0-9a-f]+)\]/);
      expect(idMatch?.[1]).toBeTruthy();
      await runtime.stopBackgroundProcess(idMatch![1]!);

      await new Promise((r) => setTimeout(r, 350));
      expect(receivedUserPrompts.length).toBe(countBeforeFast);

      // EventBus emitted background_processes_updated snapshots throughout lifecycle
      expect(bgEvents.length).toBeGreaterThanOrEqual(4);
      expect(bgEvents.some((e) => e.statuses.includes("running"))).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });

  it("exposes running background tasks in GUI state and supports inspecting logs and stopping via API", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "acode-bg-gui-"));
    tempDirs.push(tmpBase);

    const wsRoot = join(tmpBase, "workspace");
    mkdirSync(wsRoot, { recursive: true });
    const homeDir = join(tmpBase, "home");

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: { defaultModel: "test-model", permissionMode: "full-auto" },
      }),
      connectMcp: false,
    });

    const server = new GuiServer(runtime, { host: "127.0.0.1", port: 0, authToken: "bg-token" });
    const { url } = await server.start();
    const headers = {
      Authorization: "Bearer bg-token",
      "Content-Type": "application/json",
    };

    try {
      const sid = runtime.getSessionInfo().sessionId;
      const wid = runtime.workspace.workspaceId;
      const startRes = await runtime.toolRegistry.execute(
        "bash_bg_start",
        {
          command: `node -e "console.log('GUI_BG_LIVE'); setInterval(() => {}, 1000);"`,
          waitMs: 400,
        },
        {
          sessionId: sid,
          workspaceId: wid,
          workspaceRoot: runtime.workspace.workspaceRoot,
          scratchDir: runtime.workspace.scratchRootDir,
          signal: new AbortController().signal,
        },
      );
      const id = startRes.content.match(/\[(bg_[0-9a-f]+)\]/)?.[1];
      expect(id).toBeTruthy();

      // /api/state includes the running background process
      const stateRes = await fetch(`${url}/api/state`, { headers });
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as {
        backgroundProcesses: Array<{ id: string; status: string }>;
      };
      expect(stateJson.backgroundProcesses.some((p) => p.id === id && p.status === "running")).toBe(
        true,
      );

      // /api/background-processes/output returns buffered output
      const outRes = await fetch(
        `${url}/api/background-processes/output?id=${encodeURIComponent(id!)}`,
        { headers },
      );
      expect(outRes.status).toBe(200);
      const outJson = (await outRes.json()) as { output: string; snapshot: { status: string } };
      expect(outJson.output).toContain("GUI_BG_LIVE");
      expect(outJson.snapshot.status).toBe("running");

      // /api/background-processes/stop stops the process cleanly
      const stopRes = await fetch(`${url}/api/background-processes/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id }),
      });
      expect(stopRes.status).toBe(200);
      const stopJson = (await stopRes.json()) as {
        ok: boolean;
        snapshot: { status: string };
        backgroundProcesses: Array<{ id: string; status: string }>;
      };
      expect(stopJson.ok).toBe(true);
      expect(stopJson.snapshot.status).toBe("exited");
      expect(stopJson.backgroundProcesses.some((p) => p.id === id && p.status === "exited")).toBe(
        true,
      );
    } finally {
      await server.stop();
      await runtime.dispose();
    }
  });
});
