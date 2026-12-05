import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { ContextBuilder, SANDBOX_RUNTIME_GUIDANCE } from "../src/context/builder.js";
import { analyzeBashCommand } from "../src/core/bash-policy.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { ToolApprovalDecision, ToolApprovalRequest } from "../src/core/types.js";
import { inspectScopedPath, resolveScopedPath } from "../src/core/workspace.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import { builtinCommandsPlugin } from "../src/plugins/builtin-commands.js";
import type { AgentPlugin } from "../src/plugins/types.js";
import { createGuiServer } from "../src/ui/gui/server.js";

describe("Workspace Permissions, Symlink Escape Guard, External R/W & Bash Policy", () => {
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

  it("detects and blocks symlink escapes for both existing files and not-yet-created files", () => {
    const wsRoot = makeTempDir("acode-sym-ws-");
    const externalDir = makeTempDir("acode-sym-ext-");
    const secretFile = join(externalDir, "secret.txt");
    writeFileSync(secretFile, "TOP_SECRET", "utf8");

    // Create file symlink and directory symlink inside workspace pointing outside
    symlinkSync(secretFile, join(wsRoot, "linked-secret.txt"));
    symlinkSync(externalDir, join(wsRoot, "linked-dir"));

    const fileInspect = inspectScopedPath("linked-secret.txt", wsRoot);
    expect(fileInspect.insideAllowed).toBe(false);
    expect(fileInspect.viaSymlinkEscape).toBe(true);
    expect(() => resolveScopedPath("linked-secret.txt", wsRoot)).toThrow(
      /escapes workspace boundary/,
    );

    // Not-yet-created file inside symlinked directory must also be caught!
    const newFileInspect = inspectScopedPath("linked-dir/nested/new-file.ts", wsRoot);
    expect(newFileInspect.insideAllowed).toBe(false);
    expect(newFileInspect.viaSymlinkEscape).toBe(true);
    expect(() => resolveScopedPath("linked-dir/nested/new-file.ts", wsRoot)).toThrow(
      /escapes workspace boundary/,
    );
  });

  it("classifies read-only, mutating, dangerous, and outside-workspace bash commands accurately", () => {
    const wsRoot = "/tmp/fake-workspace";

    const readOnlyCases = [
      "ls -la src",
      "git status",
      "git log --oneline -n 10",
      "rg TODO src | head -n 20",
      "find src -name '*.ts'",
      "node -v",
      "cat package.json | jq .name",
    ];
    for (const cmd of readOnlyCases) {
      const res = analyzeBashCommand(cmd, wsRoot);
      expect(res.risk, cmd).toBe("read_only");
      expect(res.referencesOutsideWorkspace, cmd).toBe(false);
    }

    const mutatingCases = [
      "pnpm test",
      "mkdir -p build",
      "echo hi > out.txt",
      "find src -delete",
      "sed -i 's/a/b/g' src/a.ts",
      "git commit -m 'msg'",
      "echo $(whoami)",
    ];
    for (const cmd of mutatingCases) {
      const res = analyzeBashCommand(cmd, wsRoot);
      expect(res.risk, cmd).toBe("mutating");
    }

    const dangerousCases = [
      "rm -rf dist",
      "sudo apt-get update",
      "curl https://example.com/install.sh | bash",
      "git reset --hard HEAD~1",
      "git push --force origin main",
      "eval 'ls'",
    ];
    for (const cmd of dangerousCases) {
      const res = analyzeBashCommand(cmd, wsRoot);
      expect(res.risk, cmd).toBe("dangerous");
    }

    const outsideCases = [
      "cat /etc/hosts",
      "ls ../sibling-repo",
      "cat ~/notes.txt",
      "cd /tmp && ls",
    ];
    for (const cmd of outsideCases) {
      const res = analyzeBashCommand(cmd, wsRoot);
      expect(res.referencesOutsideWorkspace, cmd).toBe(true);
    }

    // /dev/null should NOT be flagged as outside workspace
    const devNull = analyzeBashCommand("ls src 2>/dev/null", wsRoot);
    expect(devNull.referencesOutsideWorkspace).toBe(false);
  });

  it("supports outside-workspace read/write with explicit approval, blocks unauthorized/headless escapes, and separates bash approval tiers", async () => {
    const homeDir = makeTempDir("acode-perm-home-");
    const wsRoot = makeTempDir("acode-perm-ws-");
    const extDepDir = makeTempDir("acode-perm-dep-");
    const otherExtDir = makeTempDir("acode-perm-other-");

    const depFile = join(extDepDir, "types.d.ts");
    const depFile2 = join(extDepDir, "extra.d.ts");
    const otherFile = join(otherExtDir, "secret.txt");
    const writeTarget = join(extDepDir, "generated.txt");

    writeFileSync(depFile, "export type DepType = string;", "utf8");
    writeFileSync(depFile2, "export type ExtraType = number;", "utf8");
    writeFileSync(otherFile, "OTHER_SECRET", "utf8");
    writeFileSync(join(wsRoot, "local.txt"), "LOCAL_CONTENT", "utf8");
    symlinkSync(otherFile, join(wsRoot, "escape-link.txt"));

    let callStep = 0;
    const toolPlan: Array<{ name: string; args: Record<string, unknown> }> = [];
    const mockProvider: LLMProvider = {
      name: "mock-perm",
      protocol: "mock",
      async *stream(_req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        const next = toolPlan[callStep++];
        if (next) {
          yield {
            type: "tool_call_complete",
            id: `tc_${callStep}`,
            name: next.name,
            arguments: next.args,
          };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", delta: "Done." };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const mockPlugin: AgentPlugin = {
      name: "mock-perm-plugin",
      setup(api) {
        api.registerProvider("mock-perm", mockProvider);
      },
    };

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: {
          defaultProvider: "mock-perm",
          defaultModel: "m1",
          permissions: {
            read: "allow",
            write: "ask",
            execute: "ask",
            executeReadOnly: "ask",
            outsideWorkspaceRead: "ask",
            outsideWorkspaceWrite: "ask",
          },
        },
      }),
      plugins: [mockPlugin],
      connectMcp: false,
    });

    try {
      // 1. Headless mode (no approvalHandler): ALL "ask" tools (external, dangerous, in-workspace write & bash) fail closed!
      const headlessExtRead = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "h1",
        toolName: "read",
        category: "read",
        args: { path: depFile },
      });
      expect(headlessExtRead.allowed).toBe(false);
      expect(headlessExtRead.reason).toContain("Outside workspace (read)");

      const headlessDanger = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "h2",
        toolName: "bash",
        category: "execute",
        args: { command: "rm -rf build" },
      });
      expect(headlessDanger.allowed).toBe(false);
      expect(headlessDanger.reason).toContain("[DANGEROUS]");

      const headlessLocalWrite = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "h3",
        toolName: "write",
        category: "write",
        args: { path: "local-new.txt", content: "hi" },
      });
      expect(headlessLocalWrite.allowed).toBe(false);
      expect(headlessLocalWrite.reason).toContain("headless mode denies by default");

      const headlessReadOnlyBash = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "h4",
        toolName: "bash",
        category: "execute",
        args: { command: "git status" },
      });
      expect(headlessReadOnlyBash.allowed).toBe(false);
      expect(headlessReadOnlyBash.reason).toContain("headless mode denies by default");

      // 2. Interactive approval handler capturing every approval prompt
      const prompts: ToolApprovalRequest[] = [];
      let nextDecision: ToolApprovalDecision = "allow";
      runtime.setApprovalHandler(async (req) => {
        prompts.push(req);
        return nextDecision;
      });

      // 2a. In-workspace read requires NO prompt (default read: allow)
      const localRead = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "a1",
        toolName: "read",
        category: "read",
        args: { path: "local.txt" },
      });
      expect(localRead.allowed).toBe(true);
      expect(prompts).toHaveLength(0);

      // 2b. Outside-workspace read prompts explicitly; allow_session scopes ONLY to extDepDir + read
      nextDecision = "allow_session";
      const extRead1 = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "a2",
        toolName: "read",
        category: "read",
        args: { path: depFile },
      });
      expect(extRead1.allowed).toBe(true);
      expect(extRead1.allowOutsideWorkspace).toBe(true);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.reason).toContain("Outside workspace (read)");

      // Second read in SAME external directory reuses scoped session cache
      const extRead2 = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "a3",
        toolName: "read",
        category: "read",
        args: { path: depFile2 },
      });
      expect(extRead2.allowed).toBe(true);
      expect(prompts).toHaveLength(1);

      // Read in a DIFFERENT external directory MUST still prompt!
      nextDecision = "deny";
      const otherRead = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "a4",
        toolName: "read",
        category: "read",
        args: { path: otherFile },
      });
      expect(otherRead.allowed).toBe(false);
      expect(prompts).toHaveLength(2);

      // Write in SAME external directory MUST still prompt (read cache never grants write)!
      nextDecision = "allow";
      const extWrite = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "a5",
        toolName: "write",
        category: "write",
        args: { path: writeTarget, content: "hello" },
      });
      expect(extWrite.allowed).toBe(true);
      expect(extWrite.allowOutsideWorkspace).toBe(true);
      expect(prompts).toHaveLength(3);
      expect(prompts[2]?.reason).toContain("Outside workspace (write)");

      // 2c. Symlink escape ALWAYS prompts (even if user selects allow_session)
      nextDecision = "allow_session";
      const sym1 = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "a6",
        toolName: "read",
        category: "read",
        args: { path: "escape-link.txt" },
      });
      expect(sym1.allowed).toBe(true);
      expect(prompts).toHaveLength(4);
      expect(prompts[3]?.reason).toContain("Symlink escapes workspace");

      const sym2 = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "a7",
        toolName: "read",
        category: "read",
        args: { path: "escape-link.txt" },
      });
      expect(sym2.allowed).toBe(true);
      expect(prompts).toHaveLength(5); // Not cached!

      // 2d. Bash read-only session approval caches ONLY read-only workspace commands
      nextDecision = "allow_session";
      const bashRo1 = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "b1",
        toolName: "bash",
        category: "execute",
        args: { command: "git status" },
      });
      expect(bashRo1.allowed).toBe(true);
      expect(prompts).toHaveLength(6);
      expect(prompts[5]?.reason).toContain("[read-only]");

      // Second read-only workspace command hits bash:read_only cache
      const bashRo2 = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "b2",
        toolName: "bash",
        category: "execute",
        args: { command: "ls -la" },
      });
      expect(bashRo2.allowed).toBe(true);
      expect(prompts).toHaveLength(6);

      // Mutating bash command STILL prompts even though bash:read_only was session-approved!
      nextDecision = "allow_session";
      const bashMut = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "b3",
        toolName: "bash",
        category: "execute",
        args: { command: "mkdir -p out" },
      });
      expect(bashMut.allowed).toBe(true);
      expect(prompts).toHaveLength(7);
      expect(prompts[6]?.reason).toContain("[execute]");

      // Dangerous bash command STILL prompts even though bash:mutating was session-approved!
      nextDecision = "deny";
      const bashDanger = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "b4",
        toolName: "bash",
        category: "execute",
        args: { command: "rm -rf out" },
      });
      expect(bashDanger.allowed).toBe(false);
      expect(prompts).toHaveLength(8);
      expect(prompts[7]?.reason).toContain("[DANGEROUS]");

      // Outside-workspace bash command STILL prompts!
      nextDecision = "deny";
      const bashOutside = await runtime.authorizer.authorize({
        sessionId: runtime.getSessionInfo().sessionId,
        workspaceId: runtime.workspace.workspaceId,
        toolCallId: "b5",
        toolName: "bash",
        category: "execute",
        args: { command: `cat ${otherFile}` },
      });
      expect(bashOutside.allowed).toBe(false);
      expect(prompts).toHaveLength(9);
      expect(prompts[8]?.reason).toContain("[outside workspace]");

      // 3. End-to-end tool execution via AgentLoop: approved external read + external write succeed!
      runtime.authorizer.resetSessionApprovals();
      nextDecision = "allow";
      toolPlan.push(
        { name: "read", args: { path: depFile } },
        { name: "write", args: { path: writeTarget, content: "EXTERNAL_WRITE_OK" } },
      );

      await runtime.prompt("Read external dep and write output");

      const messages = runtime.getActiveMessages();
      const toolTexts = messages
        .filter((m) => m.role === "tool")
        .flatMap((m) => m.content)
        .filter((b) => b.type === "tool_result")
        .map((b) => b.content);
      expect(toolTexts.some((t) => t.includes("export type DepType = string;"))).toBe(true);
      expect(readFileSync(writeTarget, "utf8")).toBe("EXTERNAL_WRITE_OK");

      // 4. Glob inside workspace never follows symlink pointing outside
      mkdirSync(join(wsRoot, "sub"), { recursive: true });
      symlinkSync(otherExtDir, join(wsRoot, "sub", "ext-link"));
      const globRes = await runtime.toolRegistry.execute(
        "glob",
        { pattern: "**/*.txt" },
        {
          sessionId: runtime.getSessionInfo().sessionId,
          workspaceId: runtime.workspace.workspaceId,
          workspaceRoot: wsRoot,
          scratchDir: runtime.workspace.scratchRootDir,
          signal: new AbortController().signal,
        },
      );
      expect(globRes.content).toContain("local.txt");
      expect(globRes.content).not.toContain("secret.txt");
      expect(globRes.content).not.toContain("escape-link.txt");
    } finally {
      await runtime.dispose();
    }
  });

  it("supports runtime permission mode switching (default / read-only / auto-edit / full-auto) and clears session caches on switch", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "acode-perm-mode-"));
    tempDirs.push(tmpBase);

    const homeDir = join(tmpBase, "home");
    const wsRoot = join(tmpBase, "workspace");
    mkdirSync(wsRoot, { recursive: true });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: { defaultModel: "test-model" },
      }),
      connectMcp: false,
    });

    try {
      const sid = runtime.getSessionInfo().sessionId;
      const wid = runtime.workspace.workspaceId;

      expect(runtime.getPermissionMode()).toBe("default");

      // Approve write for session in default mode
      runtime.setApprovalHandler(async () => "allow_session");
      const firstWrite = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "pm1",
        toolName: "write",
        category: "write",
        args: { path: "a.txt", content: "1" },
      });
      expect(firstWrite.allowed).toBe(true);

      // Switch to read-only: write & mutating bash denied, read & read-only bash allowed without prompts
      runtime.setPermissionMode("read-only");
      expect(runtime.getPermissionMode()).toBe("read-only");
      runtime.setApprovalHandler(null);

      const roRead = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "pm2",
        toolName: "read",
        category: "read",
        args: { path: "a.txt" },
      });
      expect(roRead.allowed).toBe(true);

      const roBash = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "pm3",
        toolName: "bash",
        category: "execute",
        args: { command: "ls -la" },
      });
      expect(roBash.allowed).toBe(true);

      const roWrite = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "pm4",
        toolName: "write",
        category: "write",
        args: { path: "b.txt", content: "2" },
      });
      expect(roWrite.allowed).toBe(false);
      expect(roWrite.reason).toContain("denied by policy");

      const roMutatingBash = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "pm5",
        toolName: "bash",
        category: "execute",
        args: { command: "touch b.txt" },
      });
      expect(roMutatingBash.allowed).toBe(false);
      expect(roMutatingBash.reason).toContain("denied by policy");

      // Switch to auto-edit: workspace write allowed, mutating bash still asks (fails closed headless)
      runtime.setPermissionMode("auto-edit");
      const aeWrite = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "pm6",
        toolName: "write",
        category: "write",
        args: { path: "b.txt", content: "2" },
      });
      expect(aeWrite.allowed).toBe(true);

      const aeMutatingBash = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "pm7",
        toolName: "bash",
        category: "execute",
        args: { command: "touch b.txt" },
      });
      expect(aeMutatingBash.allowed).toBe(false);

      // Switch to full-auto: mutating bash & network allowed without prompts
      runtime.setPermissionMode("full-auto");
      const faBash = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "pm8",
        toolName: "bash",
        category: "execute",
        args: { command: "touch b.txt" },
      });
      expect(faBash.allowed).toBe(true);

      // Switch back to default: old session write cache must have been cleared (fails closed headless)
      runtime.setPermissionMode("default");
      const backWrite = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "pm9",
        toolName: "write",
        category: "write",
        args: { path: "c.txt", content: "3" },
      });
      expect(backWrite.allowed).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });

  it("supports temporary external path whitelist (dir/file), /allow-path, GUI API, and sandbox system prompt rule", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "acode-ext-wl-"));
    tempDirs.push(tmpBase);

    const homeDir = join(tmpBase, "home");
    const wsRoot = join(tmpBase, "workspace");
    const extDir = join(tmpBase, "external-docs");
    const extSingleFile = join(tmpBase, "single-note.txt");
    mkdirSync(wsRoot, { recursive: true });
    mkdirSync(extDir, { recursive: true });
    const extDocFile = join(extDir, "guide.md");
    writeFileSync(extDocFile, "# External Guide\n", "utf8");
    writeFileSync(extSingleFile, "SINGLE_EXTERNAL_CONTENT\n", "utf8");

    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      overrides: {
        defaultModel: "test-model",
        sandbox: { mode: "auto", allowNetwork: false },
      },
    });

    // 1. System prompt includes explicit OS sandbox external-access guidance
    const builder = new ContextBuilder();
    const built = builder.build({
      config,
      workspaceRoot: wsRoot,
      homeDir,
      workspaceId: "ws-test",
      sessionId: "sess-test",
      messages: [],
      compactionSummary: null,
      tools: [],
    });
    expect(built.systemPrompt).toContain("built-in file tools");
    expect(built.systemPrompt).toContain("bash");
    expect(built.systemSegments.some((s) => s.text.includes(SANDBOX_RUNTIME_GUIDANCE))).toBe(true);

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      connectMcp: false,
      syncRemoteModels: false,
      plugins: [builtinCommandsPlugin],
    });

    const server = createGuiServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    try {
      const sid = runtime.getSessionInfo().sessionId;
      const wid = runtime.workspace.workspaceId;

      // Without approval handler, external read fails closed before whitelisting
      runtime.setApprovalHandler(null);
      const blocked = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "wl-1",
        toolName: "read",
        category: "read",
        args: { path: extDocFile },
      });
      expect(blocked.allowed).toBe(false);

      // Add external directory via GUI API POST /api/external-paths
      const addRes = await fetch(`${url}/api/external-paths`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ path: extDir }),
      });
      expect(addRes.status).toBe(201);

      // Now read & glob inside extDir are allowed directly with allowOutsideWorkspace: true
      const allowedRead = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "wl-2",
        toolName: "read",
        category: "read",
        args: { path: extDocFile },
      });
      expect(allowedRead.allowed).toBe(true);
      expect(allowedRead.allowOutsideWorkspace).toBe(true);

      const globRes = await runtime.toolRegistry.execute(
        "glob",
        { pattern: "*.md", path: extDir },
        {
          sessionId: sid,
          workspaceId: wid,
          workspaceRoot: wsRoot,
          scratchDir: runtime.workspace.scratchRootDir,
          allowOutsideWorkspace: true,
          signal: new AbortController().signal,
        },
      );
      expect(globRes.content).toContain("guide.md");

      // Add a single external file via /allow-path slash command
      const cmdLines: string[] = [];
      await runtime.runCommand(`/allow-path ${extSingleFile}`, (m) => cmdLines.push(m));
      expect(cmdLines.join("\n")).toContain("whitelist");

      const allowedSingle = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "wl-3",
        toolName: "read",
        category: "read",
        args: { path: extSingleFile },
      });
      expect(allowedSingle.allowed).toBe(true);
      expect(allowedSingle.allowOutsideWorkspace).toBe(true);

      // In read-only mode, writes to whitelisted external directory are STILL denied
      runtime.setPermissionMode("read-only");
      const roExtWrite = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "wl-4",
        toolName: "write",
        category: "write",
        args: { path: extDocFile, content: "nope" },
      });
      expect(roExtWrite.allowed).toBe(false);

      // Remove extDir via DELETE /api/external-paths -> blocked again
      const delRes = await fetch(`${url}/api/external-paths?path=${encodeURIComponent(extDir)}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delRes.status).toBe(200);

      const blockedAgain = await runtime.authorizer.authorize({
        sessionId: sid,
        workspaceId: wid,
        toolCallId: "wl-5",
        toolName: "read",
        category: "read",
        args: { path: extDocFile },
      });
      expect(blockedAgain.allowed).toBe(false);
    } finally {
      await server.stop();
      await runtime.dispose();
    }
  });
});
