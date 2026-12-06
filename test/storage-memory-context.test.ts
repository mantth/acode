import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { ContextBuilder } from "../src/context/builder.js";
import { ContextCompactor } from "../src/context/compactor.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import { createUserMessage } from "../src/core/types.js";
import { createWorkspaceContext, resolveScopedPath } from "../src/core/workspace.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import {
  isDuplicateMemory,
  parseConsolidatedMemoriesResponse,
} from "../src/memory/consolidator.js";
import { MemoryManager } from "../src/memory/manager.js";
import type { AgentPlugin } from "../src/plugins/types.js";
import { SessionRepository } from "../src/storage/session-repo.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";

describe("Storage (JSONL + SQLite), Session Isolation, Multi-Layer Memory & Context Management", () => {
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

  it("isolates sessions across workspaces, supports fork and JSONL->SQLite index rebuild", () => {
    const homeDir = makeTempDir("acode-home-");
    const wsRootA = makeTempDir("acode-ws-a-");
    const wsRootB = makeTempDir("acode-ws-b-");

    const wsA = createWorkspaceContext(wsRootA, homeDir);
    const wsB = createWorkspaceContext(wsRootB, homeDir);
    const sqlite = new SqliteStore(wsA.dbPath);

    try {
      const repoA = new SessionRepository(wsA, sqlite);
      const repoB = new SessionRepository(wsB, sqlite);

      const sessA = repoA.createSession({ provider: "openai", model: "gpt-4o" });
      const sessB = repoB.createSession({ provider: "openai", model: "gpt-4o" });

      const e1 = repoA.appendMessage(
        sessA.sessionId,
        sessA.activeLeafId,
        createUserMessage("u1", "Build TypeScript agent with SQLite FTS5"),
      );
      repoA.appendMessage(sessA.sessionId, e1.id, {
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "Initialized SQLite FTS5 schema." }],
        createdAt: new Date().toISOString(),
      });

      // Workspace B cannot see Workspace A's session or search hits
      expect(repoB.getSession(sessA.sessionId)).toBeNull();
      expect(repoB.listSessions()).toHaveLength(1);
      expect(repoB.searchMessages("FTS5")).toHaveLength(0);

      // Workspace A FTS5 search finds the message
      expect(repoA.searchMessages("FTS5")).toHaveLength(2);

      // Fork session in Workspace A preserves branch entries in a new isolated session
      const forked = repoA.forkSession({
        sourceSessionId: sessA.sessionId,
        title: "Forked branch",
        provider: "openai",
        model: "gpt-4o",
      });
      expect(forked.sessionId).not.toBe(sessA.sessionId);
      expect(repoA.getActiveWindow(forked.sessionId).messages).toHaveLength(2);

      // Index rebuild from JSONL restores SQLite FTS cleanly
      sqlite.deleteIndexedMessagesForSession(sessA.sessionId);
      expect(repoA.searchMessages("FTS5", sessA.sessionId)).toHaveLength(0);
      const rebuiltCount = repoA.rebuildSessionIndex(sessA.sessionId);
      expect(rebuiltCount).toBe(2);
      expect(repoA.searchMessages("FTS5", sessA.sessionId)).toHaveLength(2);
      expect(sessB.sessionId).toBeTruthy();
    } finally {
      sqlite.close();
    }
  });

  it("enforces L1/L2/L3 multi-layer memory isolation and workspace path boundaries", () => {
    const homeDir = makeTempDir("acode-mem-home-");
    const wsRootA = makeTempDir("acode-mem-ws-a-");
    const wsRootB = makeTempDir("acode-mem-ws-b-");
    const wsA = createWorkspaceContext(wsRootA, homeDir);
    const wsB = createWorkspaceContext(wsRootB, homeDir);
    const sqlite = new SqliteStore(wsA.dbPath);

    try {
      const mem = new MemoryManager(sqlite);
      const scopeA1 = { workspaceId: wsA.workspaceId, sessionId: "s1" };
      const scopeA2 = { workspaceId: wsA.workspaceId, sessionId: "s2" };
      const scopeB1 = { workspaceId: wsB.workspaceId, sessionId: "s1" };

      mem.save(
        { scope: "global", content: "User prefers concise Chinese explanations", importance: 4 },
        scopeA1,
      );
      mem.save(
        { scope: "workspace", content: "Project A uses pnpm and Biome", importance: 5 },
        scopeA1,
      );
      mem.save(
        {
          scope: "session",
          content: "Current session A1 is refactoring compaction",
          importance: 4,
        },
        scopeA1,
      );

      // Session A1 sees global + workspace A + session A1
      expect(mem.list(scopeA1)).toHaveLength(3);

      // Session A2 (same workspace, different session) sees global + workspace A, NOT session A1
      const a2Visible = mem.list(scopeA2);
      expect(a2Visible).toHaveLength(2);
      expect(a2Visible.some((m) => m.scope === "session")).toBe(false);

      // Workspace B sees ONLY global memory, NOT workspace A or session A1
      const b1Visible = mem.list(scopeB1);
      expect(b1Visible).toHaveLength(1);
      expect(b1Visible[0]?.scope).toBe("global");

      // Path boundary check blocks escaping workspace root
      expect(() => resolveScopedPath("../../etc/passwd", wsRootA)).toThrow(
        /escapes workspace boundary/,
      );
    } finally {
      sqlite.close();
    }
  });

  it("builds cache-friendly context with AGENTS.md + recalled memory and performs non-destructive compaction", async () => {
    const homeDir = makeTempDir("acode-ctx-home-");
    const wsRoot = makeTempDir("acode-ctx-ws-");
    mkdirSync(join(wsRoot, ".acode"), { recursive: true });
    writeFileSync(join(wsRoot, "AGENTS.md"), "Always use strict TypeScript and ESM.", "utf8");

    const ws = createWorkspaceContext(wsRoot, homeDir);
    const sqlite = new SqliteStore(ws.dbPath);

    try {
      const repo = new SessionRepository(ws, sqlite);
      const memory = new MemoryManager(sqlite);
      const config = loadConfig({ workspaceRoot: wsRoot, homeDir });

      const sess = repo.createSession({ provider: "openai", model: "gpt-4o" });
      memory.save(
        {
          scope: "workspace",
          content: "Architecture decision: single-package with pi-style dual loop",
          importance: 5,
        },
        { workspaceId: ws.workspaceId, sessionId: sess.sessionId },
      );

      let parentId = sess.activeLeafId;
      for (let i = 1; i <= 10; i++) {
        const entry = repo.appendMessage(
          sess.sessionId,
          parentId,
          createUserMessage(`u_${i}`, `Turn message number ${i} about dual loop architecture`),
        );
        parentId = entry.id;
      }

      // Mock summarizer LLM for compaction
      const summarizerProvider: LLMProvider = {
        name: "mock",
        protocol: "mock",
        async *stream(): AsyncIterable<LLMStreamEvent> {
          yield {
            type: "text_delta",
            delta: "Summary: Discussed dual loop architecture in turns 1-6.",
          };
          yield { type: "done", stopReason: "stop" };
        },
      };

      const compactor = new ContextCompactor(repo);
      const compactRes = await compactor.compact({
        sessionId: sess.sessionId,
        provider: summarizerProvider,
        model: "mock",
        keepRecentEntries: 4,
      });

      expect(compactRes.compacted).toBe(true);
      expect(compactRes.compactedEntryCount).toBe(6);

      // Raw JSONL still has all original entries + meta + compaction entry (non-destructive!)
      const allRawEntries = repo.getJsonlStore(sess.sessionId).readAll();
      expect(allRawEntries.length).toBe(1 + 10 + 1);

      // Active window now exposes summary + 4 kept recent messages
      const activeWindow = repo.getActiveWindow(sess.sessionId);
      expect(activeWindow.compactionSummary).toContain("dual loop architecture");
      expect(activeWindow.messages).toHaveLength(4);

      // ContextBuilder includes AGENTS.md (cacheable), recalled memory, and compaction summary
      const builder = new ContextBuilder();
      const built = builder.build({
        config,
        workspaceRoot: wsRoot,
        homeDir,
        workspaceId: ws.workspaceId,
        sessionId: sess.sessionId,
        messages: activeWindow.messages,
        compactionSummary: activeWindow.compactionSummary,
        tools: [],
        memoryManager: memory,
      });

      expect(
        built.systemSegments.some((s) => s.cacheable && s.text.includes("strict TypeScript")),
      ).toBe(true);
      expect(
        built.systemSegments.some((s) => s.text.includes("single-package with pi-style dual loop")),
      ).toBe(true);
      expect(
        built.systemSegments.some((s) => s.text.includes("Compacted Session History Summary")),
      ).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it("parses consolidated memory JSON safely and deduplicates English and CJK memories", () => {
    const fenced = [
      "Here are the extracted memories:",
      "```json",
      JSON.stringify({
        memories: [
          {
            scope: "workspace",
            category: "convention",
            content: "Always run pnpm lint and pnpm test before pushing.",
            tags: ["ci", "pnpm"],
            importance: 4,
          },
          {
            scope: "global",
            category: "preference",
            content: "用户偏好使用简洁的中文回复并附上可点击的文件链接。",
            importance: 5,
          },
          {
            // Invalid too-short content should be skipped safely
            scope: "workspace",
            content: "no",
          },
        ],
      }),
      "```",
    ].join("\n");

    const parsed = parseConsolidatedMemoriesResponse(fenced, 5);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.scope).toBe("workspace");
    expect(parsed[1]?.scope).toBe("global");

    expect(parseConsolidatedMemoriesResponse("not json at all")).toEqual([]);

    expect(
      isDuplicateMemory("Always run pnpm lint and pnpm test before pushing!", [
        "Always run pnpm lint and pnpm test before pushing.",
      ]),
    ).toBe(true);
    expect(
      isDuplicateMemory("用户偏好使用简洁的中文回复并附带可点击文件链接", [
        "用户偏好使用简洁的中文回复并附上可点击的文件链接。",
      ]),
    ).toBe(true);
    expect(
      isDuplicateMemory("SQLite uses WAL mode and FTS5 full-text indexes.", [
        "Always run pnpm lint and pnpm test before pushing.",
      ]),
    ).toBe(false);
  });

  it("automatically consolidates durable memories during SessionRuntime.compact() and skips duplicates", async () => {
    const homeDir = makeTempDir("acode-cons-home-");
    const wsRoot = makeTempDir("acode-cons-ws-");

    const mockProvider: LLMProvider = {
      name: "mock-cons",
      protocol: "openai-compat",
      async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        if (req.systemPrompt?.includes("memory consolidation assistant")) {
          yield {
            type: "text_delta",
            delta: JSON.stringify({
              memories: [
                {
                  scope: "workspace",
                  category: "architecture",
                  content: "GUI static assets are built with Vite into dist/ui/gui.",
                  tags: ["gui", "vite"],
                  importance: 4,
                },
                {
                  scope: "global",
                  category: "preference",
                  content: "User prefers Vanilla CSS instead of TailwindCSS for UI components.",
                  tags: ["css", "ui"],
                  importance: 4,
                },
              ],
            }),
          };
          yield { type: "done", stopReason: "stop" };
          return;
        }

        if (req.systemPrompt?.includes("context compaction assistant")) {
          yield {
            type: "text_delta",
            delta: "Compacted summary covering GUI build and CSS conventions.",
          };
          yield { type: "done", stopReason: "stop" };
          return;
        }

        yield { type: "text_delta", delta: "Acknowledged." };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const mockPlugin: AgentPlugin = {
      name: "mock-cons-plugin",
      setup(api) {
        api.registerProvider("mock-cons", mockProvider);
      },
    };

    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: {
        homeDir,
        defaultProvider: "mock-cons",
        defaultModel: "mock-m1",
        providers: {
          "mock-cons": {
            protocol: "openai-compat",
            models: ["mock-m1"],
          },
        },
        context: {
          contextWindow: 128_000,
          maxOutputTokens: 4_096,
          compactionThresholdRatio: 0.78,
          keepRecentEntries: 2,
          toolOutputMaxBytes: 8_192,
          toolOutputMaxLines: 200,
          progressCheckpoint: true,
        },
        memory: {
          enabled: true,
          autoRecall: true,
          maxRecallItems: 6,
          loadWorkspaceInstructions: true,
          autoConsolidate: true,
          maxConsolidateItems: 5,
          autoReorganize: false,
          reorganizeMinMemories: 20,
          reorganizeCooldownHours: 24,
        },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      plugins: [mockPlugin],
    });

    try {
      const compactionEndCounts: number[] = [];
      runtime.eventBus.subscribe((ev) => {
        if (ev.type === "compaction_end") {
          compactionEndCounts.push(ev.consolidatedMemoryCount ?? 0);
        }
      });

      // Seed 3 turns (6 messages) so keepRecentEntries=2 compacts 4 messages
      await runtime.prompt("We build GUI static assets with Vite into dist/ui/gui.");
      await runtime.prompt("Also remember I prefer Vanilla CSS instead of TailwindCSS.");
      await runtime.prompt("Let's proceed with testing.");

      const firstCompact = await runtime.compact();
      expect(firstCompact.compacted).toBe(true);
      expect(firstCompact.consolidatedMemoryCount).toBe(2);
      expect(compactionEndCounts).toEqual([2]);

      const session = runtime.getSessionInfo();
      const stored = runtime.memory.list({
        workspaceId: session.workspaceId,
        sessionId: session.sessionId,
      });
      expect(stored).toHaveLength(2);
      expect(stored.some((m) => m.scope === "workspace" && m.content.includes("dist/ui/gui"))).toBe(
        true,
      );
      expect(stored.some((m) => m.scope === "global" && m.content.includes("Vanilla CSS"))).toBe(
        true,
      );

      // Add more turns and compact again with identical candidate output -> duplicates skipped!
      await runtime.prompt("Another turn discussing dist/ui/gui.");
      await runtime.prompt("Final turn.");

      const secondCompact = await runtime.compact();
      expect(secondCompact.compacted).toBe(true);
      expect(secondCompact.consolidatedMemoryCount).toBe(0);

      const storedAfterSecond = runtime.memory.list({
        workspaceId: session.workspaceId,
        sessionId: session.sessionId,
      });
      expect(storedAfterSecond).toHaveLength(2);
    } finally {
      await runtime.dispose();
    }
  });
});
