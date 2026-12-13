import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { CheckpointManager } from "../src/core/checkpoint.js";
import { buildToolApprovalDiff, generateUnifiedDiff } from "../src/core/diff.js";
import {
  buildSeatbeltProfile,
  resolveSandboxBackend,
  wrapCommandWithSandbox,
} from "../src/core/sandbox.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { ToolApprovalRequest } from "../src/core/types.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import { builtinCommandsPlugin } from "../src/plugins/builtin-commands.js";
import type { AgentPlugin } from "../src/plugins/types.js";
import { GuiServer } from "../src/ui/gui/server.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Checkpoints (/undo), Diff Approval Preview & OS Sandbox", () => {
  it("captures pre-write checkpoints per turn and reverts edits + removes newly created files via /undo", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "acode-checkpoint-"));
    tempDirs.push(tmpBase);

    const wsRoot = join(tmpBase, "workspace");
    mkdirSync(wsRoot, { recursive: true });
    const existingFile = join(wsRoot, "app.ts");
    writeFileSync(existingFile, "export const v = 1;\n", "utf8");

    // Unit test on CheckpointManager directly
    const mgr = new CheckpointManager();
    mgr.beginTurn("s1", "First edit");
    mgr.captureBeforeWrite({
      sessionId: "s1",
      workspaceRoot: wsRoot,
      targetPath: "app.ts",
      toolName: "edit",
    });
    writeFileSync(existingFile, "export const v = 2;\n", "utf8");
    // Second edit to same file in same turn keeps original v=1 snapshot
    mgr.captureBeforeWrite({
      sessionId: "s1",
      workspaceRoot: wsRoot,
      targetPath: "app.ts",
      toolName: "edit",
    });
    writeFileSync(existingFile, "export const v = 3;\n", "utf8");
    mgr.endTurn("s1");

    const undo1 = mgr.undo("s1");
    expect(undo1.restoredFiles).toEqual(["app.ts"]);
    expect(readFileSync(existingFile, "utf8")).toBe("export const v = 1;\n");

    // End-to-end with SessionRuntime + /undo command
    let turn = 0;
    const mockProvider: LLMProvider = {
      name: "mock-cp",
      protocol: "mock",
      async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        turn++;
        if (turn === 1) {
          yield {
            type: "tool_call_complete",
            id: "tc1",
            name: "edit",
            arguments: { path: "app.ts", oldText: "v = 1", newText: "v = 42" },
          };
          yield {
            type: "tool_call_complete",
            id: "tc2",
            name: "write",
            arguments: { path: "created.txt", content: "brand new\n" },
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", delta: "Updated files." };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const mockPlugin: AgentPlugin = {
      name: "mock-cp-plugin",
      setup(api) {
        api.registerProvider("mock-cp", mockProvider);
      },
    };

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir: join(tmpBase, "home"),
        overrides: {
          defaultProvider: "mock-cp",
          defaultModel: "m1",
          permissionMode: "auto-edit",
        },
      }),
      plugins: [builtinCommandsPlugin, mockPlugin],
      connectMcp: false,
    });

    try {
      await runtime.prompt("Edit app.ts and create created.txt");
      expect(readFileSync(existingFile, "utf8")).toBe("export const v = 42;\n");
      expect(existsSync(join(wsRoot, "created.txt"))).toBe(true);

      const listOut: string[] = [];
      await runtime.runCommand("/undo list", (m) => listOut.push(m));
      expect(listOut.join("\n")).toContain("app.ts");
      expect(listOut.join("\n")).toContain("created.txt");

      const undoOut: string[] = [];
      await runtime.runCommand("/undo", (m) => undoOut.push(m));
      expect(undoOut.join("\n")).toContain("Reverted 1 checkpoint(s)");
      expect(readFileSync(existingFile, "utf8")).toBe("export const v = 1;\n");
      expect(existsSync(join(wsRoot, "created.txt"))).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });

  it("generates unified diff previews and attaches previewDiff to write/edit approval requests", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "acode-diff-"));
    tempDirs.push(tmpBase);
    const wsRoot = join(tmpBase, "workspace");
    mkdirSync(wsRoot, { recursive: true });
    writeFileSync(join(wsRoot, "hello.ts"), "const a = 1;\nconst b = 2;\n", "utf8");

    const diff = generateUnifiedDiff("line1\nline2\n", "line1\nline2-edited\nline3\n", "demo.ts");
    expect(diff).toContain("--- a/demo.ts");
    expect(diff).toContain("+++ b/demo.ts");
    expect(diff).toContain("-line2");
    expect(diff).toContain("+line2-edited");
    expect(diff).toContain("+line3");

    const editDiff = buildToolApprovalDiff(
      "edit",
      { path: "hello.ts", oldText: "const b = 2;", newText: "const b = 99;" },
      wsRoot,
    );
    expect(editDiff).toContain("-const b = 2;");
    expect(editDiff).toContain("+const b = 99;");

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir: join(tmpBase, "home"),
        overrides: { defaultModel: "test-model" },
      }),
      connectMcp: false,
    });

    try {
      const seenReqs: ToolApprovalRequest[] = [];
      runtime.setApprovalHandler(async (req) => {
        seenReqs.push(req);
        return "deny";
      });

      await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "d1",
        toolName: "edit",
        category: "write",
        args: { path: "hello.ts", oldText: "const a = 1;", newText: "const a = 100;" },
      });

      expect(seenReqs).toHaveLength(1);
      expect(seenReqs[0]?.previewDiff).toContain("-const a = 1;");
      expect(seenReqs[0]?.previewDiff).toContain("+const a = 100;");
    } finally {
      await runtime.dispose();
    }
  });

  it("resolves OS sandbox backends (off, auto, bwrap, seatbelt, docker) and builds proper spawn specs", () => {
    const baseCfg = loadConfig().sandbox;

    expect(resolveSandboxBackend({ ...baseCfg, mode: "off" })).toBe("none");

    // auto picks bwrap on Linux, seatbelt on macOS, docker as fallback
    expect(
      resolveSandboxBackend(
        { ...baseCfg, mode: "auto" },
        { platform: "linux", hasBinary: (b) => b === "bwrap" },
      ),
    ).toBe("bwrap");
    expect(
      resolveSandboxBackend(
        { ...baseCfg, mode: "auto" },
        { platform: "darwin", hasBinary: (b) => b === "sandbox-exec" },
      ),
    ).toBe("seatbelt");
    expect(
      resolveSandboxBackend(
        { ...baseCfg, mode: "auto" },
        { platform: "win32", hasBinary: (b) => b === "docker" },
      ),
    ).toBe("docker");

    // failClosed throws when requested backend is unavailable
    expect(() =>
      resolveSandboxBackend(
        { ...baseCfg, mode: "bwrap", failClosed: true },
        { platform: "linux", hasBinary: () => false },
      ),
    ).toThrow(/bubblewrap/);

    // bwrap masks $HOME, isolates /dev/shm, applies seccomp cBPF, clears secrets, and disables nested userns
    const bwrapSpec = wrapCommandWithSandbox(
      "echo hi",
      "/home/alice/ws",
      { ...baseCfg, mode: "bwrap", allowNetwork: false },
      {
        platform: "linux",
        arch: "x64",
        hasBinary: () => true,
        hasSystemdUserScope: () => false,
        homeDir: "/home/alice",
        env: { PATH: "/usr/bin", HOME: "/home/alice", OPENAI_API_KEY: "sk-secret-value" },
      },
    );
    expect(bwrapSpec.file).toBe("bwrap");
    expect(bwrapSpec.args).toContain("--unshare-net");
    expect(bwrapSpec.args).toContain("--unshare-user");
    expect(bwrapSpec.args).toContain("--disable-userns");
    expect(bwrapSpec.args).toContain("--cap-drop");
    expect(bwrapSpec.args).toContain("ALL");
    expect(bwrapSpec.args).toContain("--new-session");
    expect(bwrapSpec.args).toContain("--clearenv");
    expect(bwrapSpec.args).toContain("/dev/shm");
    expect(bwrapSpec.args).toContain("--seccomp");
    expect(bwrapSpec.seccompBpf).toBeInstanceOf(Buffer);
    expect((bwrapSpec.seccompBpf?.length ?? 0) % 8).toBe(0);
    expect(bwrapSpec.args).toContain("/home/alice");
    expect(bwrapSpec.args.indexOf("--tmpfs")).toBeLessThan(bwrapSpec.args.indexOf("--bind"));
    expect(bwrapSpec.args.join(" ")).not.toContain("sk-secret-value");
    expect(bwrapSpec.args.join(" ")).not.toContain("OPENAI_API_KEY");
    expect(bwrapSpec.env?.OPENAI_API_KEY).toBeUndefined();
    expect(bwrapSpec.env?.PATH).toBe("/usr/bin");
    expect(bwrapSpec.args).toContain("--size");
    expect(bwrapSpec.args).toContain(String(256 * 1024 * 1024));
    const bwrapCmd = bwrapSpec.args[bwrapSpec.args.length - 1] ?? "";
    expect(bwrapCmd).toContain("ulimit -SHt 120");
    expect(bwrapCmd).toContain("ulimit -SHv 2097152");
    expect(bwrapCmd).toContain("ulimit -SHu 256");
    expect(bwrapCmd).toContain("ulimit -SHf 131072");
    expect(bwrapCmd).toContain("ulimit -SHn 1024");

    // When systemd-run --user --scope is available, wraps bwrap with cgroup v2 aggregate limits
    const systemdBwrapSpec = wrapCommandWithSandbox(
      "echo hi",
      "/home/alice/ws",
      { ...baseCfg, mode: "bwrap", allowNetwork: false },
      {
        platform: "linux",
        arch: "x64",
        hasBinary: () => true,
        hasSystemdUserScope: () => true,
        homeDir: "/home/alice",
        env: { PATH: "/usr/bin", HOME: "/home/alice", XDG_RUNTIME_DIR: "/run/user/1000" },
      },
    );
    expect(systemdBwrapSpec.file).toBe("systemd-run");
    expect(systemdBwrapSpec.args).toContain("--scope");
    expect(systemdBwrapSpec.args).toContain("MemoryMax=2048M");
    expect(systemdBwrapSpec.args).toContain("MemorySwapMax=0");
    expect(systemdBwrapSpec.args).toContain("TasksMax=256");
    expect(systemdBwrapSpec.args).toContain("CPUQuota=200%");
    expect(systemdBwrapSpec.args).toContain("bwrap");
    expect(systemdBwrapSpec.seccompBpf).toBeInstanceOf(Buffer);

    // seatbelt profile restricts file-write* and network-outbound
    const sbpl = buildSeatbeltProfile("/tmp/ws", {
      ...baseCfg,
      mode: "seatbelt",
      allowNetwork: false,
    });
    expect(sbpl).toContain("(deny file-write*)");
    expect(sbpl).toContain('(subpath "/tmp/ws")');
    expect(sbpl).toContain("(deny network-outbound)");

    // docker wraps with --network none and image
    const dockerSpec = wrapCommandWithSandbox(
      "ls",
      "/tmp/ws",
      { ...baseCfg, mode: "docker", allowNetwork: false, dockerImage: "node:22-alpine" },
      { platform: "linux", hasBinary: () => true },
    );
    expect(dockerSpec.file).toBe("docker");
    expect(dockerSpec.args).toContain("--network");
    expect(dockerSpec.args).toContain("none");
    expect(dockerSpec.args).toContain("--memory=2048m");
    expect(dockerSpec.args).toContain("--memory-swap=2048m");
    expect(dockerSpec.args).toContain("--cpus=2");
    expect(dockerSpec.args).toContain("--pids-limit=256");
    expect(dockerSpec.args).toContain("node:22-alpine");
  });

  it("persists file checkpoints across restarts and exposes them via GUI /api/state & /api/checkpoints/undo", async () => {
    const wsRoot = mkdtempSync(join(tmpdir(), "acode-cp-persist-ws-"));
    const homeDir = mkdtempSync(join(tmpdir(), "acode-cp-persist-home-"));
    tempDirs.push(wsRoot, homeDir);
    const storageDir = join(homeDir, "checkpoints");
    const filePath = join(wsRoot, "app.txt");
    writeFileSync(filePath, "initial\n", "utf8");

    // 1. Capture checkpoint in manager A, then reload from disk in manager B
    const mgrA = new CheckpointManager({ storageDir });
    mgrA.beginTurn("sess_p1", "edit app.txt");
    mgrA.captureBeforeWrite({
      sessionId: "sess_p1",
      workspaceRoot: wsRoot,
      targetPath: "app.txt",
      toolName: "edit",
    });
    writeFileSync(filePath, "changed\n", "utf8");
    mgrA.endTurn("sess_p1");

    const mgrB = new CheckpointManager({ storageDir });
    const loaded = mgrB.list("sess_p1");
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.files).toEqual(["app.txt"]);

    const undoRes = mgrB.undo("sess_p1");
    expect(undoRes.restoredFiles).toEqual(["app.txt"]);
    expect(readFileSync(filePath, "utf8")).toBe("initial\n");
    expect(new CheckpointManager({ storageDir }).list("sess_p1")).toHaveLength(0);

    // 2. Verify GUI /api/state & POST /api/checkpoints/undo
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
    const server = new GuiServer(runtime, { port: 0, requireAuth: false });
    try {
      const { url } = await server.start();
      const sid = runtime.getSessionInfo().sessionId;
      runtime.checkpoints.beginTurn(sid, "update app.txt");
      runtime.checkpoints.captureBeforeWrite({
        sessionId: sid,
        workspaceRoot: wsRoot,
        targetPath: "app.txt",
        toolName: "write",
      });
      writeFileSync(filePath, "gui-changed\n", "utf8");
      runtime.checkpoints.endTurn(sid);

      const stateRes = await fetch(`${url}/api/state`);
      expect(stateRes.status).toBe(200);
      const state = (await stateRes.json()) as {
        checkpoints: Array<{ id: string; label: string }>;
      };
      expect(state.checkpoints).toHaveLength(1);
      expect(state.checkpoints[0]?.label).toBe("update app.txt");

      const postRes = await fetch(`${url}/api/checkpoints/undo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkpointId: state.checkpoints[0]?.id }),
      });
      expect(postRes.status).toBe(200);
      const postJson = (await postRes.json()) as {
        ok: boolean;
        checkpoints: unknown[];
        result: { restoredFiles: string[] };
      };
      expect(postJson.ok).toBe(true);
      expect(postJson.result.restoredFiles).toEqual(["app.txt"]);
      expect(postJson.checkpoints).toHaveLength(0);
      expect(readFileSync(filePath, "utf8")).toBe("initial\n");
    } finally {
      await server.stop();
      await runtime.dispose();
    }
  });

  it("supports manual checkpoint clearing (single & all) and auto-prunes checkpoints once files are committed in git", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "acode-cp-commit-"));
    tempDirs.push(tmpBase);

    const repoDir = join(tmpBase, "repo");
    const storageDir = join(tmpBase, "checkpoints");
    mkdirSync(repoDir, { recursive: true });

    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd: repoDir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });

    git(["init"]);
    writeFileSync(join(repoDir, "a.txt"), "a1\n", "utf8");
    writeFileSync(join(repoDir, "b.txt"), "b1\n", "utf8");
    git(["add", "."]);
    git(["commit", "--no-gpg-sign", "-m", "initial"]);

    const mgr = new CheckpointManager({ storageDir });
    mgr.beginTurn("s1", "edit a");
    const cpA = mgr.captureBeforeWrite({
      sessionId: "s1",
      workspaceRoot: repoDir,
      targetPath: "a.txt",
      toolName: "edit",
    });
    writeFileSync(join(repoDir, "a.txt"), "a2\n", "utf8");
    mgr.endTurn("s1");

    mgr.beginTurn("s1", "edit b");
    const cpB = mgr.captureBeforeWrite({
      sessionId: "s1",
      workspaceRoot: repoDir,
      targetPath: "b.txt",
      toolName: "edit",
    });
    writeFileSync(join(repoDir, "b.txt"), "b2\n", "utf8");
    mgr.endTurn("s1");

    mgr.beginTurn("s1", "manual clear target");
    const cpC = mgr.captureBeforeWrite({
      sessionId: "s1",
      workspaceRoot: repoDir,
      targetPath: "c.txt",
      toolName: "write",
    });
    writeFileSync(join(repoDir, "c.txt"), "c1\n", "utf8");
    mgr.endTurn("s1");

    expect(mgr.list("s1")).toHaveLength(3);

    // 1. Manual single remove deletes checkpoint record without touching disk file
    expect(mgr.remove("s1", cpC?.id ?? "")).toBe(true);
    expect(mgr.list("s1").map((c) => c.id)).toEqual([cpA?.id, cpB?.id]);
    expect(existsSync(join(repoDir, "c.txt"))).toBe(true);

    // 2. Before any git commit, pruneCommitted keeps both checkpoints
    expect(mgr.pruneCommitted("s1", repoDir)).toBe(0);
    expect(mgr.list("s1")).toHaveLength(2);

    // 3. Partial git commit (only a.txt): cpA is auto-pruned, cpB remains
    git(["add", "a.txt"]);
    git(["commit", "--no-gpg-sign", "-m", "commit a"]);
    expect(mgr.pruneCommitted("s1", repoDir)).toBe(1);
    expect(mgr.list("s1").map((c) => c.id)).toEqual([cpB?.id]);

    // 4. Commit b.txt: cpB is also auto-pruned and persisted storage is cleaned up
    git(["add", "b.txt"]);
    git(["commit", "--no-gpg-sign", "-m", "commit b"]);
    expect(mgr.pruneCommitted("s1", repoDir)).toBe(1);
    expect(mgr.list("s1")).toHaveLength(0);

    // Reloading from disk confirms auto-pruned state persisted
    const reloaded = new CheckpointManager({ storageDir });
    expect(reloaded.list("s1")).toHaveLength(0);
  });
});
