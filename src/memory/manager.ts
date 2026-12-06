import type { MemoryRecord, MemoryScope, SqliteStore } from "../storage/sqlite-store.js";

export interface MemorySessionScope {
  workspaceId: string;
  sessionId: string;
}

export interface SaveMemoryInput {
  scope: MemoryScope;
  content: string;
  category?: string;
  tags?: string[];
  importance?: number;
}

/**
 * Multi-layer Memory Manager (L1 session / L2 workspace / L3 global) backed by SQLite + FTS5.
 * Strictly enforces workspace & session isolation boundaries on every read/write/delete.
 */
export class MemoryManager {
  constructor(private readonly sqlite: SqliteStore) {}

  save(input: SaveMemoryInput, ctx: MemorySessionScope): MemoryRecord {
    const trimmed = input.content.trim();
    if (!trimmed) {
      throw new Error("Memory content cannot be empty");
    }

    return this.sqlite.saveMemory({
      scope: input.scope,
      workspaceId: input.scope === "global" ? null : ctx.workspaceId,
      sessionId: input.scope === "session" ? ctx.sessionId : null,
      category: input.category ?? "general",
      tags: input.tags ?? [],
      content: trimmed,
      importance: input.importance ?? 3,
    });
  }

  search(
    query: string,
    ctx: MemorySessionScope,
    options?: { scopes?: MemoryScope[]; limit?: number },
  ): MemoryRecord[] {
    return this.sqlite.searchMemories({
      query,
      scopes: options?.scopes ?? ["session", "workspace", "global"],
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      limit: options?.limit ?? 8,
    });
  }

  list(
    ctx: MemorySessionScope,
    options?: { scopes?: MemoryScope[]; limit?: number },
  ): MemoryRecord[] {
    return this.sqlite.listMemories({
      scopes: options?.scopes ?? ["session", "workspace", "global"],
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      limit: options?.limit ?? 20,
    });
  }

  update(
    id: string,
    patch: {
      content?: string;
      category?: string;
      tags?: string[];
      importance?: number;
    },
    ctx: MemorySessionScope,
  ): MemoryRecord | null {
    return this.sqlite.updateMemory(id, patch, ctx.workspaceId, ctx.sessionId);
  }

  delete(id: string, ctx: MemorySessionScope): boolean {
    return this.sqlite.deleteMemory(id, ctx.workspaceId, ctx.sessionId);
  }

  getLastReorganizedAt(workspaceId: string): string | null {
    return this.sqlite.getLastMemoryReorganizedAt(workspaceId);
  }

  markReorganized(workspaceId: string, timestamp?: string): void {
    this.sqlite.setLastMemoryReorganizedAt(workspaceId, timestamp);
  }

  /**
   * Automatic lightweight pre-turn recall combining FTS matches for the current prompt
   * with high-importance session/workspace facts, deduplicated and capped.
   */
  recallForTurn(userQuery: string, ctx: MemorySessionScope, limit = 6): MemoryRecord[] {
    if (limit <= 0) return [];
    const results = new Map<string, MemoryRecord>();

    if (userQuery.trim()) {
      const ftsHits = this.search(userQuery, ctx, { limit });
      for (const hit of ftsHits) {
        results.set(hit.id, hit);
      }
    }

    if (results.size < limit) {
      const pinned = this.list(ctx, {
        scopes: ["session", "workspace"],
        limit: limit * 2,
      }).filter((m) => m.importance >= 4);

      for (const item of pinned) {
        if (results.size >= limit) break;
        if (!results.has(item.id)) {
          results.set(item.id, item);
        }
      }
    }

    const selected = [...results.values()].slice(0, limit);
    if (selected.length > 0) {
      this.sqlite.touchMemoriesRecalled(selected.map((m) => m.id));
    }
    return selected;
  }

  formatRecalledMemories(memories: MemoryRecord[]): string | null {
    if (memories.length === 0) return null;
    const lines = memories.map((m) => {
      const tagStr = m.tags.length > 0 ? ` [${m.tags.join(", ")}]` : "";
      return `- (${m.scope}/${m.category}, id=${m.id}${tagStr}) ${m.content}`;
    });
    return `# Recalled Multi-Layer Memories\n\n${lines.join("\n")}`;
  }
}
