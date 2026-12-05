import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SelfCheckConfigSchema } from "../src/config/types.js";
import {
  createSelfCheckTools,
  detectPackageManager,
  detectSelfCheckCommands,
  formatSelfCheckReport,
  runSelfCheck,
} from "../src/core/selfcheck.js";
import type { ToolExecutionContext } from "../src/core/types.js";
import { createGitWorktree, inspectGitRepo, mergeGitWorktree } from "../src/core/worktree.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may still hold a handle briefly after a killed child process.
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePackageJson(dir: string, pkg: Record<string, unknown>): void {
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
}

function makeToolContext(workspaceRoot: string): ToolExecutionContext {
  return {
    sessionId: "sess_test",
    workspaceId: "ws_test",
    workspaceRoot,
    scratchDir: workspaceRoot,
    signal: new AbortController().signal,
  };
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@acode.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "acode-test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# Demo Repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

describe("Self-check runner (verification half of the self-iteration loop)", () => {
  describe("detection", () => {
    it("detects the package manager from lockfiles and packageManager field", () => {
      const pnpmDir = makeTempDir("acode-sc-pnpm-");
      writePackageJson(pnpmDir, { name: "a" });
      writeFileSync(join(pnpmDir, "pnpm-lock.yaml"), "", "utf8");
      expect(detectPackageManager(pnpmDir)).toBe("pnpm");

      const yarnDir = makeTempDir("acode-sc-yarn-");
      writePackageJson(yarnDir, { name: "b" });
      writeFileSync(join(yarnDir, "yarn.lock"), "", "utf8");
      expect(detectPackageManager(yarnDir)).toBe("yarn");

      // An explicit packageManager field wins over the lockfile.
      const declaredDir = makeTempDir("acode-sc-declared-");
      writePackageJson(declaredDir, { name: "c", packageManager: "pnpm@9.1.0" });
      writeFileSync(join(declaredDir, "package-lock.json"), "{}", "utf8");
      expect(detectPackageManager(declaredDir)).toBe("pnpm");

      // package.json without any lockfile falls back to npm; no package.json means null.
      const bareDir = makeTempDir("acode-sc-bare-");
      writePackageJson(bareDir, { name: "d" });
      expect(detectPackageManager(bareDir)).toBe("npm");
      expect(detectPackageManager(makeTempDir("acode-sc-none-"))).toBeNull();
    });

    it("auto-detects typecheck / lint / test scripts in a stable order", () => {
      const dir = makeTempDir("acode-sc-scripts-");
      writePackageJson(dir, {
        name: "e",
        scripts: { test: "vitest run", typecheck: "tsc --noEmit", build: "vite build" },
      });
      writeFileSync(join(dir, "pnpm-lock.yaml"), "", "utf8");

      const detected = detectSelfCheckCommands(dir);
      expect(detected.map((c) => c.id)).toEqual(["typecheck", "test"]);
      expect(detected[0]?.command).toBe("pnpm run typecheck");

      const noScripts = makeTempDir("acode-sc-noscripts-");
      writePackageJson(noScripts, { name: "f" });
      expect(detectSelfCheckCommands(noScripts)).toEqual([]);
    });

    it("returns no-checks-detected (non-blocking by default) for repos without scripts", async () => {
      const dir = makeTempDir("acode-sc-empty-");
      const report = await runSelfCheck({ workspaceRoot: dir, autoInstall: false });
      expect(report.reason).toBe("no-checks-detected");
      expect(report.passed).toBe(true);
      expect(report.steps).toEqual([]);

      const strict = await runSelfCheck({
        workspaceRoot: dir,
        autoInstall: false,
        failOnMissingChecks: true,
      });
      expect(strict.passed).toBe(false);
    });
  });

  describe("execution & verdict", () => {
    it("passes when every required command exits 0", async () => {
      const dir = makeTempDir("acode-sc-pass-");
      const report = await runSelfCheck({
        workspaceRoot: dir,
        autoInstall: false,
        commands: [
          { id: "ok1", command: 'node -e "process.exit(0)"' },
          { id: "ok2", command: 'node -e "console.log(42)"' },
        ],
      });

      expect(report.passed).toBe(true);
      expect(report.reason).toBe("checks-passed");
      expect(report.failedStepIds).toEqual([]);
      expect(report.steps).toHaveLength(2);
      expect(report.steps[1]?.output).toContain("42");
    });

    it("fails and reports the failing step ids and captured output", async () => {
      const dir = makeTempDir("acode-sc-fail-");
      const report = await runSelfCheck({
        workspaceRoot: dir,
        autoInstall: false,
        commands: [
          { id: "ok", command: 'node -e "process.exit(0)"' },
          { id: "broken", command: "node -e \"console.error('boom');process.exit(3)\"" },
        ],
      });

      expect(report.passed).toBe(false);
      expect(report.reason).toBe("checks-failed");
      expect(report.failedStepIds).toEqual(["broken"]);
      expect(report.steps[1]?.exitCode).toBe(3);
      expect(report.steps[1]?.output).toContain("boom");

      const rendered = formatSelfCheckReport(report);
      expect(rendered).toContain("FAILED");
      expect(rendered).toContain("FAIL broken");
      expect(rendered).toContain("boom");
    });

    it("treats optional failures as non-blocking but still reports them", async () => {
      const dir = makeTempDir("acode-sc-optional-");
      const report = await runSelfCheck({
        workspaceRoot: dir,
        autoInstall: false,
        commands: [
          { id: "required", command: 'node -e "process.exit(0)"' },
          { id: "flaky", command: 'node -e "process.exit(1)"', optional: true },
        ],
      });

      expect(report.passed).toBe(true);
      expect(report.failedStepIds).toEqual([]);
      expect(report.steps[1]?.passed).toBe(false);
      expect(formatSelfCheckReport(report)).toContain("[optional]");
    });

    it("stops early and marks remaining checks as skipped", async () => {
      const dir = makeTempDir("acode-sc-early-");
      const report = await runSelfCheck({
        workspaceRoot: dir,
        autoInstall: false,
        stopOnFirstFailure: true,
        commands: [
          { id: "first", command: 'node -e "process.exit(2)"' },
          { id: "second", command: 'node -e "process.exit(0)"' },
        ],
      });

      expect(report.passed).toBe(false);
      expect(report.steps[1]?.skipped).toBe(true);
      expect(report.steps[1]?.skipReason).toContain("earlier failure");
    });

    it("honors `only` filtering and per-command timeouts", async () => {
      const dir = makeTempDir("acode-sc-only-");
      const filtered = await runSelfCheck({
        workspaceRoot: dir,
        autoInstall: false,
        only: ["k2"],
        commands: [
          { id: "k1", command: 'node -e "process.exit(0)"' },
          { id: "k2", command: 'node -e "process.exit(0)"' },
        ],
      });
      expect(filtered.steps.map((s) => s.id)).toEqual(["k2"]);

      const timed = await runSelfCheck({
        workspaceRoot: dir,
        autoInstall: false,
        commands: [
          { id: "slow", command: 'node -e "setTimeout(() => {}, 30000)"', timeoutMs: 800 },
        ],
      });
      expect(timed.passed).toBe(false);
      expect(timed.steps[0]?.timedOut).toBe(true);
    }, 30_000);
  });

  describe("selfcheck tool", () => {
    it("is registered with the expected contract and honors selfCheck.enabled", async () => {
      const config = SelfCheckConfigSchema.parse({ autoInstall: false });
      const [tool] = createSelfCheckTools(config);
      expect(tool?.name).toBe("selfcheck");
      expect(tool?.category).toBe("execute");

      const dir = makeTempDir("acode-sc-tool-");
      const okResult = await tool?.execute({}, makeToolContext(dir));
      expect(okResult?.isError).toBeFalsy();
      expect(okResult?.details?.reason).toBe("no-checks-detected");

      const [disabledTool] = createSelfCheckTools(SelfCheckConfigSchema.parse({ enabled: false }));
      const disabledResult = await disabledTool?.execute({}, makeToolContext(dir));
      expect(disabledResult?.isError).toBe(true);
      expect(disabledResult?.content).toContain("disabled");
    });

    it("reports a failing verdict as a tool error with structured details", async () => {
      const [tool] = createSelfCheckTools(
        SelfCheckConfigSchema.parse({
          autoInstall: false,
          commands: [{ id: "broken", command: 'node -e "process.exit(5)"' }],
        }),
      );
      const dir = makeTempDir("acode-sc-tool-fail-");
      const result = await tool?.execute({}, makeToolContext(dir));
      expect(result?.isError).toBe(true);
      expect(result?.details?.passed).toBe(false);
      expect(result?.details?.failedStepIds).toEqual(["broken"]);
    });
  });

  describe("worktree merge gate", () => {
    it("refuses to merge when the verify gate fails and leaves the main branch untouched", async () => {
      const repoRoot = makeTempDir("acode-sc-repo-");
      const worktreesBaseDir = makeTempDir("acode-sc-wt-");
      initGitRepo(repoRoot);
      const before = inspectGitRepo(repoRoot).headCommit;

      const wt = createGitWorktree({ repoRoot, worktreesBaseDir, label: "gate" });

      await expect(
        mergeGitWorktree(repoRoot, wt.branch, {
          verify: () => ({ ok: false, summary: "typecheck failed" }),
        }),
      ).rejects.toThrow(/Merge gate refused/);

      expect(inspectGitRepo(repoRoot).headCommit).toBe(before);
    });

    it("merges once the gate passes", async () => {
      const repoRoot = makeTempDir("acode-sc-repo-ok-");
      const worktreesBaseDir = makeTempDir("acode-sc-wt-ok-");
      initGitRepo(repoRoot);

      const wt = createGitWorktree({ repoRoot, worktreesBaseDir, label: "gate-ok" });
      writeFileSync(join(wt.path, "extra.txt"), "hello\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: wt.path, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "add extra"], { cwd: wt.path, stdio: "ignore" });

      let gateSawWorktree: string | null = null;
      const result = await mergeGitWorktree(repoRoot, wt.branch, {
        verify: (ctx) => {
          gateSawWorktree = ctx.worktreePath;
          return { ok: true, summary: "self-check passed" };
        },
      });

      expect(result.merged).toBe(true);
      expect(gateSawWorktree).toBe(wt.path);
    });

    it("refuses to merge a worktree with uncommitted changes", async () => {
      const repoRoot = makeTempDir("acode-sc-repo-dirty-");
      const worktreesBaseDir = makeTempDir("acode-sc-wt-dirty-");
      initGitRepo(repoRoot);

      const wt = createGitWorktree({ repoRoot, worktreesBaseDir, label: "dirty" });
      writeFileSync(join(wt.path, "uncommitted.txt"), "draft\n", "utf8");

      await expect(mergeGitWorktree(repoRoot, wt.branch)).rejects.toThrow(/uncommitted changes/);

      // Opting out keeps the old permissive behaviour available.
      const forced = await mergeGitWorktree(repoRoot, wt.branch, {
        requireCleanWorktree: false,
      });
      expect(forced.merged).toBe(true);
    });
  });
});
