import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { createRuntimeContainer } from "../src/core/runtime-container.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import { inspectGitRepo } from "../src/core/worktree.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import type { AgentPlugin } from "../src/plugins/types.js";
import { createGuiServer, type GuiStateSnapshot } from "../src/ui/gui/server.js";

function initGitRepo(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@acode.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "acode-test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# Demo Repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

describe("Multi-Workspace, Multi-Session Concurrency & Git Worktree Collaboration", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("runs multiple sessions concurrently across projects without blocking workspace/session switching", async () => {
    const homeDir = makeTempDir("acode-multi-home-");
    const wsA = makeTempDir("acode-multi-wsa-");
    const wsB = makeTempDir("acode-multi-wsb-");
    initGitRepo(wsA);
    initGitRepo(wsB);

    // Deferred gate so we can prove session A is actively running while session B & wsB run in parallel
    let releaseA: () => void = () => {};
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let sessionAStarted: () => void = () => {};
    const waitForAStart = new Promise<void>((resolve) => {
      sessionAStarted = resolve;
    });

    const mockProvider: LLMProvider = {
      name: "mock-parallel",
      protocol: "openai-compat",
      async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        const lastUser = req.messages.filter((m) => m.role === "user").pop();
        const text = JSON.stringify(lastUser?.content ?? "");
        if (text.includes("SLOW_TASK_A")) {
          sessionAStarted();
          yield { type: "text_delta", delta: "Working on A..." };
          await gateA;
          yield { type: "text_delta", delta: " Done A!" };
        } else {
          yield { type: "text_delta", delta: "Fast reply B!" };
        }
        yield {
          type: "done",
          stopReason: "stop",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const mockPlugin: AgentPlugin = {
      name: "mock-parallel-plugin",
      setup(api) {
        api.registerProvider("mock-parallel", mockProvider);
      },
    };

    const makeConfig = (root: string) =>
      loadConfig({
        workspaceRoot: root,
        homeDir,
        overrides: {
          defaultProvider: "mock-parallel",
          defaultModel: "mock-m1",
          providers: {
            "mock-parallel": {
              protocol: "openai-compat",
              models: ["mock-m1"],
            },
          },
        },
      });

    const initialRuntime = await SessionRuntime.create({
      workspaceRoot: wsA,
      config: makeConfig(wsA),
      connectMcp: false,
      syncRemoteModels: false,
      plugins: [mockPlugin],
    });

    const server = createGuiServer(initialRuntime, {
      host: "127.0.0.1",
      port: 0,
      createWorkspaceContainer: async (nextRoot) =>
        await createRuntimeContainer({
          workspaceRoot: nextRoot,
          config: makeConfig(nextRoot),
          connectMcp: false,
          syncRemoteModels: false,
          plugins: [mockPlugin],
        }),
    });

    const { url } = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    try {
      const sessionAId = initialRuntime.getSessionInfo().sessionId;

      // 1. Start slow prompt on Session A
      const promptARes = await fetch(`${url}/api/prompt`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "SLOW_TASK_A", sessionId: sessionAId }),
      });
      expect(promptARes.status).toBe(202);
      await waitForAStart;

      // 2. While Session A is still running, create Session B in the SAME workspace and run a prompt!
      const createBRes = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ title: "Parallel Session B" }),
      });
      expect(createBRes.status).toBe(201);
      const { session: sessionB } = (await createBRes.json()) as {
        session: { sessionId: string };
      };
      expect(sessionB.sessionId).not.toBe(sessionAId);

      // Verify state shows Session A is still running while viewing Session B
      const midStateRes = await fetch(`${url}/api/state`, { headers: authHeaders });
      expect(midStateRes.status).toBe(200);
      const midState = (await midStateRes.json()) as GuiStateSnapshot;
      expect(midState.session?.sessionId).toBe(sessionB.sessionId);
      expect(midState.isRunning).toBe(false);
      expect(midState.runningSessionIds).toContain(sessionAId);

      // 3. While Session A is STILL running, open Workspace B without tearing down Workspace A!
      const openWsBRes = await fetch(`${url}/api/workspace`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ workspaceRoot: wsB }),
      });
      expect(openWsBRes.status).toBe(200);

      // Run a fast prompt on Workspace B while Session A is still running in Workspace A
      const promptBRes = await fetch(`${url}/api/prompt`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "FAST_TASK_B" }),
      });
      expect(promptBRes.status).toBe(202);

      // Release Session A and wait briefly for both to settle
      releaseA();
      await new Promise((r) => setTimeout(r, 150));

      // Verify projects tree lists both workspaces and their sessions
      const finalStateRes = await fetch(`${url}/api/state`, { headers: authHeaders });
      const finalState = (await finalStateRes.json()) as GuiStateSnapshot;
      expect(finalState.projects.length).toBeGreaterThanOrEqual(2);
      const projA = finalState.projects.find((p) => p.workspaceRoot === wsA);
      const projB = finalState.projects.find((p) => p.workspaceRoot === wsB);
      expect(projA?.isGitRepo).toBe(true);
      expect(projA?.sessions.length).toBeGreaterThanOrEqual(2);
      expect(projB?.isGitRepo).toBe(true);
      expect(projB?.sessions.length).toBeGreaterThanOrEqual(1);

      // Switch back to Session A and confirm it completed cleanly in the background
      const switchARes = await fetch(`${url}/api/sessions/switch`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ sessionId: sessionAId }),
      });
      expect(switchARes.status).toBe(200);
      const switchAPayload = (await switchARes.json()) as {
        session: { sessionId: string };
        state?: GuiStateSnapshot;
      };
      expect(switchAPayload.session.sessionId).toBe(sessionAId);
      expect(switchAPayload.state?.session?.sessionId).toBe(sessionAId);
      expect(JSON.stringify(switchAPayload.state?.messages)).toContain("Done A!");
      const stateARes = await fetch(`${url}/api/state`, { headers: authHeaders });
      const stateA = (await stateARes.json()) as GuiStateSnapshot;
      expect(JSON.stringify(stateA.messages)).toContain("Done A!");
    } finally {
      releaseA();
      await server.stop();
      await initialRuntime.dispose();
    }
  });

  it("creates, isolates, merges, and cleans up git worktree sessions via GUI API", async () => {
    const homeDir = makeTempDir("acode-wt-home-");
    const wsRoot = makeTempDir("acode-wt-repo-");
    initGitRepo(wsRoot);

    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      overrides: {
        defaultModel: "test-model",
        permissionMode: "full-auto",
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      connectMcp: false,
      syncRemoteModels: false,
    });

    const server = createGuiServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    try {
      // 1. Create a worktree-isolated session
      const createRes = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          title: "Feature X Agent",
          useWorktree: true,
        }),
      });
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as {
        session: { sessionId: string; worktreePath: string; worktreeBranch: string };
      };
      expect(session.worktreePath).toBeTruthy();
      expect(session.worktreeBranch).toMatch(/^acode\//);
      expect(existsSync(session.worktreePath)).toBe(true);

      // 2. Make a commit inside the isolated worktree; main workspace must remain untouched
      writeFileSync(join(session.worktreePath, "feature-x.txt"), "hello from worktree\n", "utf8");
      execFileSync("git", ["add", "feature-x.txt"], { cwd: session.worktreePath, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "feat: add feature-x"], {
        cwd: session.worktreePath,
        stdio: "ignore",
      });
      expect(existsSync(join(wsRoot, "feature-x.txt"))).toBe(false);

      // 3. /api/state reports activeWorktree with 1 commit ahead
      const stateRes = await fetch(`${url}/api/state`, { headers: authHeaders });
      const state = (await stateRes.json()) as GuiStateSnapshot;
      expect(state.activeWorktree?.exists).toBe(true);
      expect(state.activeWorktree?.aheadCount).toBe(1);
      expect(state.activeWorktree?.branch).toBe(session.worktreeBranch);

      // 4. Merge worktree branch into main workspace and remove worktree
      const mergeRes = await fetch(`${url}/api/worktrees/merge`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          sessionId: session.sessionId,
          removeAfterMerge: true,
          deleteBranch: true,
        }),
      });
      expect(mergeRes.status).toBe(200);
      const mergeJson = (await mergeRes.json()) as { merged: boolean; removed: boolean };
      expect(mergeJson.merged).toBe(true);
      expect(mergeJson.removed).toBe(true);

      // Verify main workspace now has feature-x.txt and worktree directory is cleaned up
      expect(existsSync(join(wsRoot, "feature-x.txt"))).toBe(true);
      expect(readFileSync(join(wsRoot, "feature-x.txt"), "utf8")).toBe("hello from worktree\n");
      expect(existsSync(session.worktreePath)).toBe(false);

      // 5. Inspector APIs: /api/files/tree, /api/files/content, /api/git/diff, /api/terminal/exec
      const treeRes = await fetch(`${url}/api/files/tree`, { headers: authHeaders });
      expect(treeRes.status).toBe(200);
      const treeJson = (await treeRes.json()) as {
        entries: Array<{ name: string; kind: string }>;
      };
      expect(treeJson.entries.some((e) => e.name === "feature-x.txt" && e.kind === "file")).toBe(
        true,
      );

      const contentRes = await fetch(
        `${url}/api/files/content?path=${encodeURIComponent("feature-x.txt")}`,
        { headers: authHeaders },
      );
      expect(contentRes.status).toBe(200);
      const contentJson = (await contentRes.json()) as { content: string; isBinary: boolean };
      expect(contentJson.isBinary).toBe(false);
      expect(contentJson.content).toBe("hello from worktree\n");

      // Modify README.md and check /api/git/diff
      writeFileSync(join(wsRoot, "README.md"), "# Demo Repo\nUpdated line\n", "utf8");
      const diffRes = await fetch(`${url}/api/git/diff`, { headers: authHeaders });
      expect(diffRes.status).toBe(200);
      const diffJson = (await diffRes.json()) as {
        isGitRepo: boolean;
        files: Array<{ path: string; status: string }>;
        diff: string;
      };
      expect(diffJson.isGitRepo).toBe(true);
      expect(diffJson.files.some((f) => f.path === "README.md")).toBe(true);
      expect(diffJson.diff).toContain("+Updated line");

      // Run a command via /api/terminal/exec
      const termRes = await fetch(`${url}/api/terminal/exec`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ command: "echo TERMINAL_PANEL_OK" }),
      });
      expect(termRes.status).toBe(200);
      const termJson = (await termRes.json()) as { output: string; exitCode: number };
      expect(termJson.exitCode).toBe(0);
      expect(termJson.output).toContain("TERMINAL_PANEL_OK");
    } finally {
      await server.stop();
      await runtime.dispose();
    }
  });

  it("isolates parallel write-capable sub-agents in separate git worktrees", async () => {
    const homeDir = makeTempDir("acode-subwt-home-");
    const wsRoot = makeTempDir("acode-subwt-repo-");
    initGitRepo(wsRoot);
    expect(inspectGitRepo(wsRoot).isGitRepo).toBe(true);

    const callCountByPrompt = new Map<string, number>();
    const mockProvider: LLMProvider = {
      name: "mock-subwt",
      protocol: "openai-compat",
      async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        const serialized = JSON.stringify(req.messages);
        const key = serialized.includes("AGENT_ALPHA") ? "alpha" : "beta";
        const count = (callCountByPrompt.get(key) ?? 0) + 1;
        callCountByPrompt.set(key, count);

        if (count === 1) {
          yield {
            type: "tool_call_complete",
            id: `call_${key}_1`,
            name: "write",
            arguments: {
              path: `${key}.txt`,
              content: `written by ${key}\n`,
            },
          };
          yield {
            type: "done",
            stopReason: "tool_use",
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
          return;
        }

        yield { type: "text_delta", delta: `Completed ${key}` };
        yield {
          type: "done",
          stopReason: "stop",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: {
          defaultProvider: "mock-subwt",
          defaultModel: "mock-m1",
          permissionMode: "full-auto",
          providers: {
            "mock-subwt": {
              protocol: "openai-compat",
              models: ["mock-m1"],
            },
          },
        },
      }),
      connectMcp: false,
      syncRemoteModels: false,
      plugins: [
        {
          name: "mock-subwt-plugin",
          setup(api) {
            api.registerProvider("mock-subwt", mockProvider);
          },
        },
      ],
    });

    try {
      const results = await runtime.spawnSubAgentsParallel([
        { task: "AGENT_ALPHA write alpha.txt", role: "alpha", useWorktree: true },
        { task: "AGENT_BETA write beta.txt", role: "beta", useWorktree: true },
      ]);

      expect(results).toHaveLength(2);
      const [resA, resB] = results;
      const wtPathA = resA?.worktreePath ?? "";
      const wtPathB = resB?.worktreePath ?? "";
      expect(wtPathA).toBeTruthy();
      expect(wtPathB).toBeTruthy();
      expect(wtPathA).not.toBe(wtPathB);
      expect(resA?.worktreeBranch).not.toBe(resB?.worktreeBranch);

      // Each sub-agent wrote ONLY in its own isolated worktree; main workspace is clean!
      expect(existsSync(join(wtPathA, "alpha.txt"))).toBe(true);
      expect(existsSync(join(wtPathA, "beta.txt"))).toBe(false);
      expect(existsSync(join(wtPathB, "beta.txt"))).toBe(true);
      expect(existsSync(join(wtPathB, "alpha.txt"))).toBe(false);
      expect(existsSync(join(wsRoot, "alpha.txt"))).toBe(false);
      expect(existsSync(join(wsRoot, "beta.txt"))).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });
});
