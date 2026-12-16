import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import { createRipgrepPlugin, probeRipgrep } from "../src/plugins/ripgrep/index.js";

describe("ripgrep optional plugin", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips injecting rg tool when ripgrep probe reports unavailable", async () => {
    const homeDir = makeTempDir("acode-rg-unavail-home-");
    const wsRoot = makeTempDir("acode-rg-unavail-ws-");
    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: { homeDir, defaultModel: "gpt-4o-mini" },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      connectMcp: false,
      syncRemoteModels: false,
      plugins: [
        createRipgrepPlugin({
          probeImpl: (binaryPath) => ({
            available: false,
            binaryPath,
            reason: "ENOENT",
          }),
        }),
      ],
    });
    try {
      const names = runtime.listTools().map((t) => t.name);
      expect(names).toContain("grep");
      expect(names).not.toContain("rg");
    } finally {
      await runtime.dispose();
    }
  });

  it("probeRipgrep reports unavailable for a nonexistent binary", () => {
    const res = probeRipgrep("acode-nonexistent-rg-binary-12345");
    expect(res.available).toBe(false);
    expect(res.reason).toBeTruthy();
  });

  it("auto-detects ripgrep via config.plugins: ['ripgrep'] and injects functional rg tool", async () => {
    const probe = probeRipgrep();
    if (!probe.available) {
      // Environment without rg installed: verify graceful no-op when enabled via config
      const homeDir = makeTempDir("acode-rg-no-bin-home-");
      const wsRoot = makeTempDir("acode-rg-no-bin-ws-");
      const config = loadConfig({
        workspaceRoot: wsRoot,
        overrides: { homeDir, defaultModel: "gpt-4o-mini", plugins: ["ripgrep"] },
      });
      const runtime = await SessionRuntime.create({
        workspaceRoot: wsRoot,
        config,
        connectMcp: false,
        syncRemoteModels: false,
      });
      try {
        expect(runtime.listTools().some((t) => t.name === "rg")).toBe(false);
      } finally {
        await runtime.dispose();
      }
      return;
    }

    const homeDir = makeTempDir("acode-rg-home-");
    const wsRoot = makeTempDir("acode-rg-ws-");
    mkdirSync(join(wsRoot, "src"), { recursive: true });
    writeFileSync(
      join(wsRoot, "src", "alpha.ts"),
      "export const greeting = 'Hello Ripgrep';\nexport const count = 42;\n",
      "utf8",
    );
    writeFileSync(join(wsRoot, "src", "beta.md"), "# Notes\nhello ripgrep in markdown\n", "utf8");

    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: {
        homeDir,
        defaultModel: "gpt-4o-mini",
        plugins: ["ripgrep"],
      },
    });
    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      connectMcp: false,
      syncRemoteModels: false,
    });
    try {
      const rgTool = runtime.listTools().find((t) => t.name === "rg");
      expect(rgTool).toBeDefined();
      expect(rgTool?.category).toBe("read");
      expect(rgTool?.group).toBe("filesystem");
      expect(rgTool?.parallelSafe).toBe(true);

      // Verify LLM schema carries [parallel-safe] marker
      const rgSchema = runtime.container.toolRegistry.toLLMSchemas().find((s) => s.name === "rg");
      expect(rgSchema?.description).toContain("[parallel-safe]");

      const execCtx = {
        workspaceRoot: wsRoot,
        scratchDir: join(wsRoot, ".scratch"),
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.getSessionInfo().workspaceId,
        signal: new AbortController().signal,
      };

      // Case-insensitive search across workspace
      const hitRes = await runtime.container.toolRegistry.execute(
        "rg",
        { pattern: "hello ripgrep", ignoreCase: true },
        execCtx,
      );
      expect(hitRes.isError).toBeFalsy();
      expect(hitRes.content).toContain("src/alpha.ts:1:");
      expect(hitRes.content).toContain("src/beta.md:2:");

      // Glob filter restricts to .ts files only
      const globRes = await runtime.container.toolRegistry.execute(
        "rg",
        { pattern: "hello ripgrep", ignoreCase: true, glob: "*.ts" },
        execCtx,
      );
      expect(globRes.isError).toBeFalsy();
      expect(globRes.content).toContain("src/alpha.ts:1:");
      expect(globRes.content).not.toContain("beta.md");

      // filesOnly returns file paths without line content
      const filesRes = await runtime.container.toolRegistry.execute(
        "rg",
        { pattern: "Hello Ripgrep", filesOnly: true },
        execCtx,
      );
      expect(filesRes.isError).toBeFalsy();
      expect(filesRes.content.trim()).toBe("src/alpha.ts");

      // No-match exit code 1 is NOT treated as an error
      const missRes = await runtime.container.toolRegistry.execute(
        "rg",
        { pattern: "NON_EXISTENT_TOKEN_XYZ_999" },
        execCtx,
      );
      expect(missRes.isError).toBeFalsy();
      expect(missRes.content).toContain("No matches found");
    } finally {
      await runtime.dispose();
    }
  });
});
