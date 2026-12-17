import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { deleteTraceFiles } from "../core/trace.js";
import { type AgentMessage, extractTextFromBlocks, type TokenUsage } from "../core/types.js";
import { getSessionScratchDir, type WorkspaceContext } from "../core/workspace.js";
import {
  type ActiveBranchWindow,
  type CompactionEntry,
  JsonlSessionStore,
  type MessageEntry,
  type SessionEntry,
} from "./jsonl-store.js";
import type { MessageSearchHit, SessionRecord, SqliteStore } from "./sqlite-store.js";

/**
 * Coordinates append-only JSONL (source of truth) with SQLite (index, metadata, FTS5).
 * Enforces workspace-level session isolation.
 */
export class SessionRepository {
  private readonly stores = new Map<string, JsonlSessionStore>();

  constructor(
    readonly workspace: WorkspaceContext,
    readonly sqlite: SqliteStore,
  ) {
    this.sqlite.upsertWorkspace(workspace.workspaceId, workspace.workspaceRoot);
  }

  getJsonlStore(sessionId: string): JsonlSessionStore {
    let store = this.stores.get(sessionId);
    if (!store) {
      const jsonlPath = join(this.workspace.sessionsDir, `${sessionId}.jsonl`);
      store = new JsonlSessionStore(jsonlPath);
      this.stores.set(sessionId, store);
    }
    return store;
  }

  createSession(params: {
    sessionId?: string;
    title?: string;
    provider: string;
    model: string;
    parentSessionId?: string | null;
    depth?: number;
    role?: string;
    worktreePath?: string | null;
    worktreeBranch?: string | null;
  }): SessionRecord {
    const isSub = Boolean(params.parentSessionId);
    const sessionId = params.sessionId ?? `${isSub ? "sub" : "sess"}_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const store = this.getJsonlStore(sessionId);
    const metaId = store.createEntryId();
    const parentSessionId = params.parentSessionId ?? null;
    const depth = params.depth ?? 0;
    const role = params.role ?? "main";
    const worktreePath = params.worktreePath ?? null;
    const worktreeBranch = params.worktreeBranch ?? null;

    store.append({
      id: metaId,
      parentId: null,
      timestamp: now,
      type: "session_meta",
      sessionId,
      workspaceId: this.workspace.workspaceId,
      workspaceRoot: this.workspace.workspaceRoot,
      title: params.title ?? "New Session",
      provider: params.provider,
      model: params.model,
      parentSessionId,
      depth,
      role,
      worktreePath,
      worktreeBranch,
    });

    const record: SessionRecord = {
      sessionId,
      workspaceId: this.workspace.workspaceId,
      title: params.title ?? "New Session",
      jsonlPath: store.filePath,
      activeLeafId: metaId,
      provider: params.provider,
      model: params.model,
      parentSessionId,
      depth,
      role,
      worktreePath,
      worktreeBranch,
      messageCount: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      createdAt: now,
      updatedAt: now,
    };

    this.sqlite.createSession(record);
    return record;
  }

  updateSessionWorktree(
    sessionId: string,
    worktreePath: string | null,
    worktreeBranch: string | null,
  ): void {
    this.sqlite.updateSessionState(sessionId, {
      worktreePath,
      worktreeBranch,
    });
  }

  getSession(sessionId: string): SessionRecord | null {
    return this.sqlite.getSession(sessionId, this.workspace.workspaceId);
  }

  listSessions(limit = 30): SessionRecord[] {
    return this.sqlite.listSessions(this.workspace.workspaceId, limit);
  }

  listChildSessions(parentSessionId: string, limit = 50): SessionRecord[] {
    return this.sqlite.listChildSessions(this.workspace.workspaceId, parentSessionId, limit);
  }

  deleteSession(sessionId: string): boolean {
    const existing = this.getSession(sessionId);
    if (!existing) return false;

    this.stores.delete(sessionId);
    const deleted = this.sqlite.deleteSession(sessionId, this.workspace.workspaceId);
    if (!deleted) return false;

    rmSync(existing.jsonlPath, { force: true });
    rmSync(getSessionScratchDir(this.workspace, sessionId), { recursive: true, force: true });
    deleteTraceFiles(join(this.workspace.workspaceDataDir, "traces"), sessionId);
    return true;
  }

  appendMessage(sessionId: string, parentId: string | null, message: AgentMessage): MessageEntry {
    const store = this.getJsonlStore(sessionId);
    const entry: MessageEntry = store.append({
      id: store.createEntryId(),
      parentId,
      timestamp: message.createdAt,
      type: "message",
      message,
    });

    const searchableText = this.extractSearchableContent(message);
    this.sqlite.indexMessage({
      entryId: entry.id,
      sessionId,
      workspaceId: this.workspace.workspaceId,
      role: message.role,
      content: searchableText,
      createdAt: message.createdAt,
    });

    // Auto-title session from first user prompt if still default
    const existing = this.getSession(sessionId);
    let updatedTitle: string | undefined;
    if (existing && existing.title === "New Session" && message.role === "user") {
      const text = extractTextFromBlocks(message.content).trim().replace(/\s+/g, " ");
      if (text) {
        updatedTitle = text.slice(0, 64);
      }
    }

    const usage = message.usage;
    this.sqlite.updateSessionState(sessionId, {
      activeLeafId: entry.id,
      title: updatedTitle,
      incrementMessages: 1,
      addInputTokens: usage?.inputTokens ?? 0,
      addOutputTokens: usage?.outputTokens ?? 0,
    });

    if (usage && message.provider && message.model) {
      this.sqlite.recordUsage({
        sessionId,
        workspaceId: this.workspace.workspaceId,
        provider: message.provider,
        model: message.model,
        usage,
      });
    }

    return entry;
  }

  appendCompaction(params: {
    sessionId: string;
    parentId: string | null;
    summary: string;
    firstKeptEntryId: string | null;
    compactedCount: number;
    tokensBefore?: number;
  }): CompactionEntry {
    const store = this.getJsonlStore(params.sessionId);
    const entry: CompactionEntry = store.append({
      id: store.createEntryId(),
      parentId: params.parentId,
      timestamp: new Date().toISOString(),
      type: "compaction",
      summary: params.summary,
      firstKeptEntryId: params.firstKeptEntryId,
      compactedCount: params.compactedCount,
      tokensBefore: params.tokensBefore,
    });

    this.sqlite.updateSessionState(params.sessionId, {
      activeLeafId: entry.id,
    });

    return entry;
  }

  getActiveWindow(sessionId: string, leafId?: string | null): ActiveBranchWindow {
    const session = this.getSession(sessionId);
    const targetLeaf = leafId !== undefined ? leafId : (session?.activeLeafId ?? null);
    return this.getJsonlStore(sessionId).getActiveWindow(targetLeaf);
  }

  getBranchEntries(sessionId: string, leafId?: string | null): SessionEntry[] {
    const session = this.getSession(sessionId);
    const targetLeaf = leafId !== undefined ? leafId : (session?.activeLeafId ?? null);
    return this.getJsonlStore(sessionId).getBranch(targetLeaf);
  }

  getBranchMessages(sessionId: string, leafId?: string | null): AgentMessage[] {
    return this.getBranchEntries(sessionId, leafId)
      .filter((e): e is MessageEntry => e.type === "message")
      .map((e) => e.message);
  }

  setActiveLeaf(sessionId: string, leafId: string): void {
    const entries = this.getJsonlStore(sessionId).readAll();
    if (!entries.some((e) => e.id === leafId)) {
      throw new Error(`Entry "${leafId}" does not exist in session "${sessionId}"`);
    }
    this.sqlite.updateSessionState(sessionId, { activeLeafId: leafId });
  }

  /**
   * Creates a new isolated session forked from the active branch (or given leaf) of sourceSessionId.
   */
  forkSession(params: {
    sourceSessionId: string;
    fromLeafId?: string | null;
    title?: string;
    provider: string;
    model: string;
  }): SessionRecord {
    const sourceEntries = this.getBranchEntries(params.sourceSessionId, params.fromLeafId);
    const forked = this.createSession({
      title: params.title ?? `Fork of ${params.sourceSessionId}`,
      provider: params.provider,
      model: params.model,
    });

    let parentId = forked.activeLeafId;
    for (const entry of sourceEntries) {
      if (entry.type === "message") {
        const appended = this.appendMessage(forked.sessionId, parentId, entry.message);
        parentId = appended.id;
      } else if (entry.type === "compaction") {
        const appended = this.appendCompaction({
          sessionId: forked.sessionId,
          parentId,
          summary: entry.summary,
          firstKeptEntryId: null,
          compactedCount: entry.compactedCount,
          tokensBefore: entry.tokensBefore,
        });
        parentId = appended.id;
      }
    }

    return this.getSession(forked.sessionId) ?? forked;
  }

  /**
   * Rebuilds SQLite FTS message index and session counters from JSONL source of truth.
   */
  rebuildSessionIndex(sessionId: string): number {
    const store = this.getJsonlStore(sessionId);
    const entries = store.readAll();
    this.sqlite.deleteIndexedMessagesForSession(sessionId);

    let messageCount = 0;
    let totalIn = 0;
    let totalOut = 0;
    let latestId: string | null = null;

    for (const entry of entries) {
      latestId = entry.id;
      if (entry.type === "message") {
        messageCount++;
        const usage: TokenUsage | undefined = entry.message.usage;
        if (usage) {
          totalIn += usage.inputTokens;
          totalOut += usage.outputTokens;
        }
        this.sqlite.indexMessage({
          entryId: entry.id,
          sessionId,
          workspaceId: this.workspace.workspaceId,
          role: entry.message.role,
          content: this.extractSearchableContent(entry.message),
          createdAt: entry.message.createdAt,
        });
      }
    }

    const existing = this.getSession(sessionId);
    if (existing) {
      this.sqlite.updateSessionState(sessionId, {
        activeLeafId: latestId,
        incrementMessages: messageCount - existing.messageCount,
        addInputTokens: totalIn - existing.totalInputTokens,
        addOutputTokens: totalOut - existing.totalOutputTokens,
      });
    }

    return messageCount;
  }

  searchMessages(query: string, sessionId?: string, limit = 10): MessageSearchHit[] {
    return this.sqlite.searchMessages({
      query,
      workspaceId: this.workspace.workspaceId,
      sessionId,
      limit,
    });
  }

  private extractSearchableContent(message: AgentMessage): string {
    const parts: string[] = [];
    for (const block of message.content) {
      if (block.type === "text") {
        parts.push(block.text);
      } else if (block.type === "tool_result") {
        parts.push(`[tool:${block.toolName}] ${block.content.slice(0, 1000)}`);
      }
    }
    return parts.join("\n");
  }
}
