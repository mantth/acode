import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { EvalsConfigSchema } from "../src/config/types.js";
import {
  type EvalSuiteInput,
  formatEvalGateResult,
  resolveEvalSuitePaths,
  runEvalGate,
} from "../src/core/eval.js";
import { createGitWorktree, inspectGitRepo, mergeGitWorktree } from "../src/core/worktree.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may hold handles briefly.
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@acode.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "acode-test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# Demo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

/** A model that always writes the file the suite asks for (passes) or never does (fails). */
function provider(behavior: "writes" | "idle"): LLMProvider {
  let step = 0;
  return {
    name: "mock-gate",
    protocol: "openai-compat",
    async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
      step += 1;
      if (behavior === "writes" && step === 1) {
        yield {
          type: "tool_call_complete",
          id: "c1",
          name: "write",
          arguments: { path: "out.txt", content: "done" },
        };
        yield {
          type: "done",
          stopReason: "tool_use",
          usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
        };
        return;
      }
      yield { type: "text_delta", delta: behavior === "writes" ? "ok" : "no changes needed" };
      yield {
        type: "done",
        stopReason: "stop",
        usage: { inputTokens: 40, outputTokens: 8, totalTokens: 48 },
      };
    },
  };
}

const PASSING_SUITE: EvalSuiteInput = {
  name: "gate-pass",
  tasks: [
    {
      id: "writes-out",
      prompt: "write out.txt",
      checks: [{ type: "file_exists", path: "out.txt" }],
    },
  ],
};

function writeSuite(root: string, name: string, suite: EvalSuiteInput): string {
  const file = join(root, name);
  writeFileSync(file, JSON.stringify(suite), "utf8");
  return file;
}

describe("Eval merge gate", () => {
  describe("suite path resolution", () => {
    it("separates existing suites from missing ones instead of silently skipping", () => {
      const root = makeTempDir("acode-gate-paths-");
      writeSuite(root, "a.json", PASSING_SUITE);
      const { found, missing } = resolveEvalSuitePaths(root, ["a.json", "nope.json"]);
      expect(found).toHaveLength(1);
      expect(missing).toEqual(["nope.json"]);
    });
  });

  describe("gate verdict", () => {
    it("passes when the suite reaches the required pass rate", async () => {
      const root = makeTempDir("acode-gate-pass-");
      const homeDir = makeTempDir("acode-gate-pass-home-");
      writeSuite(root, "suite.json", PASSING_SUITE);

      const result = await runEvalGate({
        root,
        suites: ["suite.json"],
        provider: provider("writes"),
        model: "mock-m1",
        config: loadConfig({
          workspaceRoot: root,
          homeDir,
          overrides: { defaultProvider: "mock-gate", defaultModel: "mock-m1" },
        }),
        minPassRate: 1,
      });

      expect(result.ok).toBe(true);
      expect(result.passRate).toBe(1);
      expect(result.suites[0]?.failedTaskIds).toEqual([]);
      expect(result.summary).toContain("PASSED");
    }, 60_000);

    it("fails when tasks do not pass, and names them", async () => {
      const root = makeTempDir("acode-gate-fail-");
      const homeDir = makeTempDir("acode-gate-fail-home-");
      writeSuite(root, "suite.json", PASSING_SUITE);

      const result = await runEvalGate({
        root,
        suites: ["suite.json"],
        provider: provider("idle"),
        model: "mock-m1",
        config: loadConfig({
          workspaceRoot: root,
          homeDir,
          overrides: { defaultProvider: "mock-gate", defaultModel: "mock-m1" },
        }),
        minPassRate: 1,
      });

      expect(result.ok).toBe(false);
      expect(result.passRate).toBe(0);
      expect(result.suites[0]?.failedTaskIds).toEqual(["writes-out"]);
      expect(result.summary).toContain("FAILED");
      expect(result.summary).toContain("writes-out");
    }, 60_000);

    it("honors a relaxed minPassRate", async () => {
      const root = makeTempDir("acode-gate-relaxed-");
      const homeDir = makeTempDir("acode-gate-relaxed-home-");
      writeSuite(root, "suite.json", {
        name: "two-tasks",
        tasks: [
          { id: "t1", prompt: "write out.txt", checks: [{ type: "file_exists", path: "out.txt" }] },
          {
            id: "t2",
            prompt: "write missing.txt",
            checks: [{ type: "file_exists", path: "missing.txt" }],
          },
        ],
      });

      const config = loadConfig({
        workspaceRoot: root,
        homeDir,
        overrides: { defaultProvider: "mock-gate", defaultModel: "mock-m1" },
      });

      const strict = await runEvalGate({
        root,
        suites: ["suite.json"],
        provider: provider("writes"),
        model: "mock-m1",
        config,
        minPassRate: 1,
      });
      expect(strict.ok).toBe(false);
      expect(strict.passRate).toBe(0.5);

      const relaxed = await runEvalGate({
        root,
        suites: ["suite.json"],
        provider: provider("writes"),
        model: "mock-m1",
        config,
        minPassRate: 0.5,
      });
      expect(relaxed.ok).toBe(true);
    }, 90_000);

    it("blocks the merge when a configured suite file is missing", async () => {
      const root = makeTempDir("acode-gate-missing-");
      const homeDir = makeTempDir("acode-gate-missing-home-");

      const result = await runEvalGate({
        root,
        suites: ["deleted-suite.json"],
        provider: provider("writes"),
        model: "mock-m1",
        config: loadConfig({ workspaceRoot: root, homeDir }),
      });

      // A gate whose suite vanished is not a passing gate.
      expect(result.ok).toBe(false);
      expect(result.suites[0]?.error).toContain("not found");
      expect(formatEvalGateResult(result)).toContain("ERROR");
    });

    it("blocks the merge when a suite file is invalid", async () => {
      const root = makeTempDir("acode-gate-invalid-");
      const homeDir = makeTempDir("acode-gate-invalid-home-");
      writeFileSync(join(root, "bad.json"), "{not json", "utf8");

      const result = await runEvalGate({
        root,
        suites: ["bad.json"],
        provider: provider("writes"),
        model: "mock-m1",
        config: loadConfig({ workspaceRoot: root, homeDir }),
      });
      expect(result.ok).toBe(false);
      expect(result.suites[0]?.error).toBeTruthy();
    });
  });

  describe("worktree merge integration", () => {
    it("refuses to merge when the eval gate fails, leaving the main branch untouched", async () => {
      const repoRoot = makeTempDir("acode-gate-repo-");
      const worktreesBaseDir = makeTempDir("acode-gate-wt-");
      const homeDir = makeTempDir("acode-gate-wt-home-");
      initGitRepo(repoRoot);

      const wt = createGitWorktree({ repoRoot, worktreesBaseDir, label: "gated" });
      writeSuite(wt.path, "suite.json", PASSING_SUITE);
      execFileSync("git", ["add", "."], { cwd: wt.path, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "add suite"], { cwd: wt.path, stdio: "ignore" });

      const before = inspectGitRepo(repoRoot).headCommit;
      const config = loadConfig({
        workspaceRoot: repoRoot,
        homeDir,
        overrides: { defaultProvider: "mock-gate", defaultModel: "mock-m1" },
      });

      await expect(
        mergeGitWorktree(repoRoot, wt.branch, {
          verify: async (ctx) => {
            const gate = await runEvalGate({
              root: ctx.worktreePath ?? repoRoot,
              suites: ["suite.json"],
              provider: provider("idle"), // never writes -> suite fails
              model: "mock-m1",
              config,
            });
            return { ok: gate.ok, summary: gate.summary };
          },
        }),
      ).rejects.toThrow(/Merge gate refused/);

      expect(inspectGitRepo(repoRoot).headCommit).toBe(before);
    }, 90_000);

    it("merges when the eval gate passes", async () => {
      const repoRoot = makeTempDir("acode-gate-repo-ok-");
      const worktreesBaseDir = makeTempDir("acode-gate-wt-ok-");
      const homeDir = makeTempDir("acode-gate-wt-ok-home-");
      initGitRepo(repoRoot);

      const wt = createGitWorktree({ repoRoot, worktreesBaseDir, label: "gated-ok" });
      writeSuite(wt.path, "suite.json", PASSING_SUITE);
      execFileSync("git", ["add", "."], { cwd: wt.path, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "add suite"], { cwd: wt.path, stdio: "ignore" });

      const config = loadConfig({
        workspaceRoot: repoRoot,
        homeDir,
        overrides: { defaultProvider: "mock-gate", defaultModel: "mock-m1" },
      });

      const result = await mergeGitWorktree(repoRoot, wt.branch, {
        verify: async (ctx) => {
          const gate = await runEvalGate({
            root: ctx.worktreePath ?? repoRoot,
            suites: ["suite.json"],
            provider: provider("writes"),
            model: "mock-m1",
            config,
          });
          return { ok: gate.ok, summary: gate.summary };
        },
      });

      expect(result.merged).toBe(true);
    }, 90_000);
  });

  describe("config gating", () => {
    it("is off by default so a merge never silently spends tokens", () => {
      const config = EvalsConfigSchema.parse({});
      expect(config.enabled).toBe(false);
      expect(config.requireForMerge).toBe(false);
      expect(config.minPassRate).toBe(1);
    });

    it("accepts an explicit merge-gate configuration", () => {
      const config = EvalsConfigSchema.parse({
        enabled: true,
        suites: ["evals/smoke.json"],
        requireForMerge: true,
        minPassRate: 0.9,
      });
      expect(config.requireForMerge).toBe(true);
      expect(config.minPassRate).toBe(0.9);
      expect(() => EvalsConfigSchema.parse({ minPassRate: 1.5 })).toThrow();
    });
  });
});
