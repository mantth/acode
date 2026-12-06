import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { createWorkspaceContext } from "../src/core/workspace.js";
import type { LLMProvider, LLMStreamEvent } from "../src/llm/types.js";
import { MemoryManager } from "../src/memory/manager.js";
import { MemoryReorganizer, shouldAutoReorganize } from "../src/memory/reorganizer.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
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

function createMockProvider(responseJson: string): LLMProvider {
  return {
    name: "mock",
    protocol: "mock",
    async *stream(): AsyncGenerator<LLMStreamEvent> {
      yield { type: "text_delta", delta: responseJson };
      yield { type: "done", stopReason: "stop" };
    },
  };
}

describe("Memory Reorganization & Lifecycle Maintenance", () => {
  it("tracks recall counts, supports scoped in-place updateMemory, and applies merge/update/delete reorganization", async () => {
    const homeDir = createTempDir("acode-reorg-home-");
    const wsRoot = createTempDir("acode-reorg-ws-");
    const ws = createWorkspaceContext(wsRoot, homeDir);
    const sqlite = new SqliteStore(ws.dbPath);

    try {
      const memory = new MemoryManager(sqlite);
      const ctx = { workspaceId: ws.workspaceId, sessionId: "sess-1" };

      const m1 = memory.save(
        { scope: "workspace", category: "architecture", content: "Project uses Vite 8 for GUI." },
        ctx,
      );
      const m2 = memory.save(
        {
          scope: "workspace",
          category: "architecture",
          content: "GUI lives in ui/gui and builds with Vite.",
        },
        ctx,
      );
      const m3 = memory.save(
        { scope: "workspace", category: "decision", content: "Old decision: use Jest for tests." },
        ctx,
      );
      const m4 = memory.save(
        {
          scope: "workspace",
          category: "todo",
          content: "Temporary debug todo: remove console.log",
        },
        ctx,
      );

      // Recall increments recallCount and sets lastRecalledAt
      const recalled = memory.recallForTurn("Vite GUI", ctx, 5);
      expect(recalled.length).toBeGreaterThan(0);
      const refreshedList = memory.list(ctx, { limit: 10 });
      const refreshedM1 = refreshedList.find((m) => m.id === m1.id);
      expect(refreshedM1?.recallCount).toBeGreaterThanOrEqual(1);
      expect(refreshedM1?.lastRecalledAt).toBeTruthy();

      // Scoped in-place update works and updates FTS5
      const updatedDirect = memory.update(
        m3.id,
        { content: "Test runner is Vitest (migrated from Jest).", importance: 4 },
        ctx,
      );
      expect(updatedDirect?.importance).toBe(4);
      expect(memory.search("Vitest", ctx).some((r) => r.id === m3.id)).toBe(true);

      // Reorganizer merges m1+m2, updates m3, deletes m4, and ignores hallucinated IDs
      const llmJson = JSON.stringify({
        merges: [
          {
            sourceIds: [m1.id, m2.id],
            scope: "workspace",
            category: "architecture",
            content: "GUI lives in ui/gui and is bundled with Vite 8.",
            tags: ["gui", "vite"],
            importance: 4,
          },
        ],
        updates: [
          {
            id: m3.id,
            content: "Project uses Vitest for all unit and integration tests.",
            importance: 4,
          },
          { id: "mem_hallucinated", content: "Should be ignored" },
        ],
        deletes: [
          { id: m4.id, reason: "Ephemeral completed debug todo" },
          { id: "mem_nonexistent", reason: "Ignored" },
        ],
      });

      const reorganizer = new MemoryReorganizer();
      const result = await reorganizer.reorganize({
        provider: createMockProvider(llmJson),
        model: "mock-model",
        memoryManager: memory,
        scopeCtx: ctx,
      });

      expect(result.inspectedCount).toBe(4);
      expect(result.mergedCount).toBe(1);
      expect(result.updatedCount).toBe(1);
      expect(result.deletedCount).toBe(3); // m1, m2 (merged sources) + m4 (deleted)
      expect(result.createdIds).toHaveLength(1);

      const finalMemories = memory.list(ctx, { limit: 20 });
      expect(finalMemories).toHaveLength(2);
      expect(
        finalMemories.some((m) => m.content.includes("ui/gui and is bundled with Vite 8")),
      ).toBe(true);
      expect(finalMemories.some((m) => m.content.includes("Vitest for all unit"))).toBe(true);
      expect(memory.getLastReorganizedAt(ws.workspaceId)).toBeTruthy();
    } finally {
      sqlite.close();
    }
  });

  it("enables autoReorganize by default and enforces threshold & cooldown", () => {
    const homeDir = createTempDir("acode-reorg-cfg-home-");
    const wsRoot = createTempDir("acode-reorg-cfg-ws-");
    const ws = createWorkspaceContext(wsRoot, homeDir);
    const config = loadConfig({ workspaceRoot: wsRoot, homeDir });

    expect(config.memory.autoReorganize).toBe(true);
    expect(config.memory.reorganizeMinMemories).toBe(20);
    expect(config.memory.reorganizeCooldownHours).toBe(24);

    const sqlite = new SqliteStore(ws.dbPath);
    try {
      const memory = new MemoryManager(sqlite);
      const ctx = { workspaceId: ws.workspaceId, sessionId: "sess-1" };
      const customCfg = {
        ...config.memory,
        reorganizeMinMemories: 3,
        reorganizeCooldownHours: 24,
      };

      // Below threshold (2 < 3)
      memory.save({ scope: "workspace", content: "Fact one about architecture." }, ctx);
      memory.save({ scope: "workspace", content: "Fact two about testing." }, ctx);
      expect(
        shouldAutoReorganize({ memoryConfig: customCfg, memoryManager: memory, scopeCtx: ctx }),
      ).toBe(false);

      // Reaches threshold (3 >= 3) and never reorganized yet -> true
      memory.save({ scope: "workspace", content: "Fact three about deployment." }, ctx);
      const now = Date.now();
      expect(
        shouldAutoReorganize({
          memoryConfig: customCfg,
          memoryManager: memory,
          scopeCtx: ctx,
          nowMs: now,
        }),
      ).toBe(true);

      // Within cooldown -> false
      memory.markReorganized(ws.workspaceId, new Date(now).toISOString());
      expect(
        shouldAutoReorganize({
          memoryConfig: customCfg,
          memoryManager: memory,
          scopeCtx: ctx,
          nowMs: now + 2 * 3_600_000,
        }),
      ).toBe(false);

      // After cooldown (25h > 24h) -> true
      expect(
        shouldAutoReorganize({
          memoryConfig: customCfg,
          memoryManager: memory,
          scopeCtx: ctx,
          nowMs: now + 25 * 3_600_000,
        }),
      ).toBe(true);
    } finally {
      sqlite.close();
    }
  });
});
