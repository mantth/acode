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

    // bwrap masks $HOME, clears secrets from env, disables nested userns, and blocks network
    const bwrapSpec = wrapCommandWithSandbox(
      "echo hi",
      "/home/alice/ws",
      { ...baseCfg, mode: "bwrap", allowNetwork: false },
      {
        platform: "linux",
        hasBinary: () => true,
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
    expect(bwrapSpec.args).toContain("/home/alice");
    expect(bwrapSpec.args.indexOf("--tmpfs")).toBeLessThan(bwrapSpec.args.indexOf("--bind"));
    expect(bwrapSpec.args.join(" ")).not.toContain("sk-secret-value");
    expect(bwrapSpec.args.join(" ")).not.toContain("OPENAI_API_KEY");
    expect(bwrapSpec.env?.OPENAI_API_KEY).toBeUndefined();
    expect(bwrapSpec.env?.PATH).toBe("/usr/bin");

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
    expect(dockerSpec.args).toContain("node:22-alpine");
  });
});
