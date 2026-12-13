import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TokenUsage } from "../core/types.js";

export type MemoryScope = "global" | "workspace" | "session";

export interface WorkspaceRecord {
  workspaceId: string;
  workspaceRoot: string;
  createdAt: string;
  lastAccessedAt: string;
}

export interface SessionRecord {
  sessionId: string;
  workspaceId: string;
  title: string;
  jsonlPath: string;
  activeLeafId: string | null;
  provider: string;
  model: string;
  parentSessionId: string | null;
  depth: number;
  role: string;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  trashedAt?: string | null;
  messageCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryRecord {
  id: string;
  scope: MemoryScope;
  workspaceId: string | null;
  sessionId: string | null;
  category: string;
  tags: string[];
  content: string;
  importance: number;
  recallCount?: number;
  lastRecalledAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MessageSearchHit {
  entryId: string;
  sessionId: string;
  workspaceId: string;
  role: string;
  content: string;
  createdAt: string;
}

export interface SessionMessageRecord {
  id: string;
  workspaceId: string;
  fromSessionId: string;
  fromSessionTitle?: string;
  fromSessionRole?: string;
  /** Target session ID, or null when broadcast to all sessions in the workspace */
  toSessionId: string | null;
  topic: string | null;
  content: string;
  createdAt: string;
  /** Timestamp when the querying session read this message, or null if unread */
  readAt: string | null;
}

/**
 * Escapes arbitrary user input into a safe SQLite FTS5 MATCH query.
 */
export function buildSafeFtsQuery(raw: string): string | null {
  const tokens = raw
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, 12);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

/**
 * Node 22 built-in node:sqlite store (WAL + FTS5) for session metadata,
 * full-text message index, multi-layer memories, and usage ledger.
 */
export class SqliteStore {
  private readonly db: DatabaseSync;

  constructor(readonly dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      -- Several sessions (and worktrees sharing one index) may write concurrently; wait
      -- instead of failing fast with SQLITE_BUSY.
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS workspaces (
        workspace_id TEXT PRIMARY KEY,
        workspace_root TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_accessed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        jsonl_path TEXT NOT NULL,
        active_leaf_id TEXT,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        parent_session_id TEXT,
        depth INTEGER NOT NULL DEFAULT 0,
        role TEXT NOT NULL DEFAULT 'main',
        worktree_path TEXT,
        worktree_branch TEXT,
        trashed_at TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id)
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_workspace_updated
        ON sessions(workspace_id, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_sessions_parent
        ON sessions(workspace_id, parent_session_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS messages_index (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session
        ON messages_index(workspace_id, session_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        content='messages_index',
        content_rowid='id',
        tokenize='unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages_index BEGIN
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages_index BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES('delete', old.id, old.content);
      END;

      CREATE TABLE IF NOT EXISTS memories (
        rowid_pk INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL CHECK(scope IN ('global', 'workspace', 'session')),
        workspace_id TEXT,
        session_id TEXT,
        category TEXT NOT NULL DEFAULT 'general',
        tags TEXT NOT NULL DEFAULT '[]',
        content TEXT NOT NULL,
        importance INTEGER NOT NULL DEFAULT 3,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memories_scope
        ON memories(scope, workspace_id, session_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        content,
        category,
        tags,
        content='memories',
        content_rowid='rowid_pk',
        tokenize='unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, content, category, tags)
        VALUES (new.rowid_pk, new.content, new.category, new.tags);
      END;

      CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, category, tags)
        VALUES('delete', old.rowid_pk, old.content, old.category, old.tags);
      END;

      CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, category, tags)
        VALUES('delete', old.rowid_pk, old.content, old.category, old.tags);
        INSERT INTO memories_fts(rowid, content, category, tags)
        VALUES (new.rowid_pk, new.content, new.category, new.tags);
      END;

      CREATE TABLE IF NOT EXISTS usage_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_messages (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        from_session_id TEXT NOT NULL,
        to_session_id TEXT,
        topic TEXT,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id)
      );

      CREATE INDEX IF NOT EXISTS idx_session_messages_workspace_target
        ON session_messages(workspace_id, to_session_id, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_session_messages_workspace_created
        ON session_messages(workspace_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS session_message_reads (
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        read_at TEXT NOT NULL,
        PRIMARY KEY (message_id, session_id),
        FOREIGN KEY (message_id) REFERENCES session_messages(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS memory_maintenance (
        workspace_id TEXT PRIMARY KEY,
        last_reorganized_at TEXT NOT NULL
      );
    `);

    this.ensureSessionLineageColumns();
    this.ensureMemoryLifecycleColumns();
  }

  private ensureMemoryLifecycleColumns(): void {
    const cols = this.db.prepare(`PRAGMA table_info(memories)`).all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("recall_count")) {
      this.db.exec(`ALTER TABLE memories ADD COLUMN recall_count INTEGER NOT NULL DEFAULT 0`);
    }
    if (!existing.has("last_recalled_at")) {
      this.db.exec(`ALTER TABLE memories ADD COLUMN last_recalled_at TEXT`);
    }
  }

  private ensureSessionLineageColumns(): void {
    const cols = this.db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("parent_session_id")) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN parent_session_id TEXT`);
    }
    if (!existing.has("depth")) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN depth INTEGER NOT NULL DEFAULT 0`);
    }
    if (!existing.has("role")) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'main'`);
    }
    if (!existing.has("worktree_path")) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN worktree_path TEXT`);
    }
    if (!existing.has("worktree_branch")) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN worktree_branch TEXT`);
    }
    if (!existing.has("trashed_at")) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN trashed_at TEXT`);
    }
  }

  upsertWorkspace(workspaceId: string, workspaceRoot: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workspaces (workspace_id, workspace_root, created_at, last_accessed_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           workspace_root = excluded.workspace_root,
           last_accessed_at = excluded.last_accessed_at`,
      )
      .run(workspaceId, workspaceRoot, now, now);
  }

  listWorkspaces(limit = 30): WorkspaceRecord[] {
    const rows = this.db
      .prepare(
        `SELECT workspace_id, workspace_root, created_at, last_accessed_at
         FROM workspaces
         ORDER BY last_accessed_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      workspaceId: String(row.workspace_id),
      workspaceRoot: String(row.workspace_root),
      createdAt: String(row.created_at),
      lastAccessedAt: String(row.last_accessed_at),
    }));
  }

  deleteWorkspace(workspaceId: string): { deleted: boolean; deletedSessions: SessionRecord[] } {
    const exists = this.db
      .prepare(`SELECT workspace_id FROM workspaces WHERE workspace_id = ?`)
      .get(workspaceId) as Record<string, unknown> | undefined;
    const deletedSessions = this.listSessions(workspaceId, 10_000);
    if (!exists && deletedSessions.length === 0) {
      return { deleted: false, deletedSessions: [] };
    }

    this.db.exec("BEGIN");
    try {
      this.db.prepare(`DELETE FROM messages_index WHERE workspace_id = ?`).run(workspaceId);
      this.db.prepare(`DELETE FROM memories WHERE workspace_id = ?`).run(workspaceId);
      this.db.prepare(`DELETE FROM memory_maintenance WHERE workspace_id = ?`).run(workspaceId);
      this.db.prepare(`DELETE FROM usage_ledger WHERE workspace_id = ?`).run(workspaceId);
      this.db.prepare(`DELETE FROM session_messages WHERE workspace_id = ?`).run(workspaceId);
      this.db.prepare(`DELETE FROM sessions WHERE workspace_id = ?`).run(workspaceId);
      this.db.prepare(`DELETE FROM workspaces WHERE workspace_id = ?`).run(workspaceId);
      this.db.exec("COMMIT");
      return { deleted: true, deletedSessions };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  createSession(
    record: Omit<SessionRecord, "messageCount" | "totalInputTokens" | "totalOutputTokens">,
  ): void {
    this.db
      .prepare(
        `INSERT INTO sessions (
          session_id, workspace_id, title, jsonl_path, active_leaf_id,
          provider, model, parent_session_id, depth, role,
          worktree_path, worktree_branch,
          message_count, total_input_tokens, total_output_tokens,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`,
      )
      .run(
        record.sessionId,
        record.workspaceId,
        record.title,
        record.jsonlPath,
        record.activeLeafId,
        record.provider,
        record.model,
        record.parentSessionId,
        record.depth,
        record.role,
        record.worktreePath ?? null,
        record.worktreeBranch ?? null,
        record.createdAt,
        record.updatedAt,
      );
  }

  getSession(sessionId: string, workspaceId?: string): SessionRecord | null {
    const row = workspaceId
      ? (this.db
          .prepare(`SELECT * FROM sessions WHERE session_id = ? AND workspace_id = ?`)
          .get(sessionId, workspaceId) as Record<string, unknown> | undefined)
      : (this.db.prepare(`SELECT * FROM sessions WHERE session_id = ?`).get(sessionId) as
          | Record<string, unknown>
          | undefined);

    return row ? this.mapSessionRow(row) : null;
  }

  listSessions(workspaceId: string, limit = 30): SessionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE workspace_id = ?
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(workspaceId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapSessionRow(r));
  }

  listChildSessions(workspaceId: string, parentSessionId: string, limit = 50): SessionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE workspace_id = ? AND parent_session_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(workspaceId, parentSessionId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapSessionRow(r));
  }

  listTrashedSessions(workspaceId?: string, limit = 500): SessionRecord[] {
    const rows = workspaceId
      ? (this.db
          .prepare(
            `SELECT * FROM sessions
             WHERE workspace_id = ? AND trashed_at IS NOT NULL
             ORDER BY trashed_at DESC
             LIMIT ?`,
          )
          .all(workspaceId, limit) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM sessions
             WHERE trashed_at IS NOT NULL
             ORDER BY trashed_at DESC
             LIMIT ?`,
          )
          .all(limit) as Record<string, unknown>[]);
    return rows.map((r) => this.mapSessionRow(r));
  }

  setSessionTrashed(sessionId: string, trashed: boolean, workspaceId?: string): boolean {
    const trashedAt = trashed ? new Date().toISOString() : null;
    const result = workspaceId
      ? this.db
          .prepare(`UPDATE sessions SET trashed_at = ? WHERE session_id = ? AND workspace_id = ?`)
          .run(trashedAt, sessionId, workspaceId)
      : this.db
          .prepare(`UPDATE sessions SET trashed_at = ? WHERE session_id = ?`)
          .run(trashedAt, sessionId);
    return Number(result.changes ?? 0) > 0;
  }

  restoreAllTrashedSessions(workspaceId?: string): number {
    const result = workspaceId
      ? this.db
          .prepare(
            `UPDATE sessions SET trashed_at = NULL WHERE workspace_id = ? AND trashed_at IS NOT NULL`,
          )
          .run(workspaceId)
      : this.db.prepare(`UPDATE sessions SET trashed_at = NULL WHERE trashed_at IS NOT NULL`).run();
    return Number(result.changes ?? 0);
  }

  deleteSession(sessionId: string, workspaceId: string): boolean {
    const existing = this.getSession(sessionId, workspaceId);
    if (!existing) return false;

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(`DELETE FROM messages_index WHERE session_id = ? AND workspace_id = ?`)
        .run(sessionId, workspaceId);
      this.db
        .prepare(
          `DELETE FROM memories WHERE scope = 'session' AND session_id = ? AND workspace_id = ?`,
        )
        .run(sessionId, workspaceId);
      this.db
        .prepare(`DELETE FROM usage_ledger WHERE session_id = ? AND workspace_id = ?`)
        .run(sessionId, workspaceId);
      this.db
        .prepare(`DELETE FROM sessions WHERE session_id = ? AND workspace_id = ?`)
        .run(sessionId, workspaceId);
      this.db.exec("COMMIT");
      return true;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  updateSessionState(
    sessionId: string,
    updates: {
      activeLeafId?: string | null;
      title?: string;
      provider?: string;
      model?: string;
      worktreePath?: string | null;
      worktreeBranch?: string | null;
      incrementMessages?: number;
      addInputTokens?: number;
      addOutputTokens?: number;
    },
  ): void {
    const now = new Date().toISOString();
    const current = this.getSession(sessionId);
    if (!current) return;

    this.db
      .prepare(
        `UPDATE sessions SET
          active_leaf_id = ?,
          title = ?,
          provider = ?,
          model = ?,
          worktree_path = ?,
          worktree_branch = ?,
          message_count = message_count + ?,
          total_input_tokens = total_input_tokens + ?,
          total_output_tokens = total_output_tokens + ?,
          updated_at = ?
         WHERE session_id = ?`,
      )
      .run(
        updates.activeLeafId !== undefined ? updates.activeLeafId : current.activeLeafId,
        updates.title ?? current.title,
        updates.provider ?? current.provider,
        updates.model ?? current.model,
        updates.worktreePath !== undefined ? updates.worktreePath : (current.worktreePath ?? null),
        updates.worktreeBranch !== undefined
          ? updates.worktreeBranch
          : (current.worktreeBranch ?? null),
        updates.incrementMessages ?? 0,
        updates.addInputTokens ?? 0,
        updates.addOutputTokens ?? 0,
        now,
        sessionId,
      );
  }

  indexMessage(params: {
    entryId: string;
    sessionId: string;
    workspaceId: string;
    role: string;
    content: string;
    createdAt: string;
  }): void {
    if (!params.content.trim()) return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO messages_index (entry_id, session_id, workspace_id, role, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.entryId,
        params.sessionId,
        params.workspaceId,
        params.role,
        params.content,
        params.createdAt,
      );
  }

  deleteIndexedMessagesForSession(sessionId: string): void {
    this.db.prepare(`DELETE FROM messages_index WHERE session_id = ?`).run(sessionId);
  }

  searchMessages(params: {
    query: string;
    workspaceId: string;
    sessionId?: string;
    limit?: number;
  }): MessageSearchHit[] {
    const ftsQuery = buildSafeFtsQuery(params.query);
    if (!ftsQuery) return [];
    const limit = params.limit ?? 10;

    const sql = params.sessionId
      ? `SELECT m.entry_id, m.session_id, m.workspace_id, m.role, m.content, m.created_at
         FROM messages_fts f
         JOIN messages_index m ON m.id = f.rowid
         WHERE messages_fts MATCH ? AND m.workspace_id = ? AND m.session_id = ?
         ORDER BY bm25(messages_fts)
         LIMIT ?`
      : `SELECT m.entry_id, m.session_id, m.workspace_id, m.role, m.content, m.created_at
         FROM messages_fts f
         JOIN messages_index m ON m.id = f.rowid
         WHERE messages_fts MATCH ? AND m.workspace_id = ?
         ORDER BY bm25(messages_fts)
         LIMIT ?`;

    const rows = (
      params.sessionId
        ? this.db.prepare(sql).all(ftsQuery, params.workspaceId, params.sessionId, limit)
        : this.db.prepare(sql).all(ftsQuery, params.workspaceId, limit)
    ) as Record<string, unknown>[];

    return rows.map((r) => ({
      entryId: String(r.entry_id),
      sessionId: String(r.session_id),
      workspaceId: String(r.workspace_id),
      role: String(r.role),
      content: String(r.content),
      createdAt: String(r.created_at),
    }));
  }

  recordUsage(params: {
    sessionId: string;
    workspaceId: string;
    provider: string;
    model: string;
    usage: TokenUsage;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO usage_ledger (
          session_id, workspace_id, provider, model,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.sessionId,
        params.workspaceId,
        params.provider,
        params.model,
        params.usage.inputTokens,
        params.usage.outputTokens,
        params.usage.cacheReadTokens ?? 0,
        params.usage.cacheWriteTokens ?? 0,
        now,
      );
  }

  // --- Multi-layer Memory Store ---

  saveMemory(params: {
    scope: MemoryScope;
    workspaceId?: string | null;
    sessionId?: string | null;
    category?: string;
    tags?: string[];
    content: string;
    importance?: number;
  }): MemoryRecord {
    const id = `mem_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const scopeWorkspaceId = params.scope === "global" ? null : (params.workspaceId ?? null);
    const scopeSessionId = params.scope === "session" ? (params.sessionId ?? null) : null;
    const category = params.category ?? "general";
    const tags = params.tags ?? [];
    const importance = Math.max(1, Math.min(5, Math.round(params.importance ?? 3)));

    this.db
      .prepare(
        `INSERT INTO memories (
          id, scope, workspace_id, session_id, category, tags, content, importance, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.scope,
        scopeWorkspaceId,
        scopeSessionId,
        category,
        JSON.stringify(tags),
        params.content,
        importance,
        now,
        now,
      );

    return {
      id,
      scope: params.scope,
      workspaceId: scopeWorkspaceId,
      sessionId: scopeSessionId,
      category,
      tags,
      content: params.content,
      importance,
      createdAt: now,
      updatedAt: now,
    };
  }

  updateMemory(
    id: string,
    patch: {
      content?: string;
      category?: string;
      tags?: string[];
      importance?: number;
    },
    workspaceId: string,
    sessionId: string,
  ): MemoryRecord | null {
    const existingRow = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE id = ?
           AND (
             scope = 'global'
             OR (scope = 'workspace' AND workspace_id = ?)
             OR (scope = 'session' AND workspace_id = ? AND session_id = ?)
           )`,
      )
      .get(id, workspaceId, workspaceId, sessionId) as Record<string, unknown> | undefined;

    if (!existingRow) return null;
    const current = this.mapMemoryRow(existingRow);
    const nextContent =
      patch.content !== undefined && patch.content.trim().length > 0
        ? patch.content.trim()
        : current.content;
    const nextCategory =
      patch.category !== undefined && patch.category.trim().length > 0
        ? patch.category.trim()
        : current.category;
    const nextTags = patch.tags !== undefined ? patch.tags : current.tags;
    const nextImportance =
      patch.importance !== undefined
        ? Math.min(5, Math.max(1, Math.round(patch.importance)))
        : current.importance;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `UPDATE memories
         SET content = ?, category = ?, tags = ?, importance = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextContent, nextCategory, JSON.stringify(nextTags), nextImportance, now, id);

    return {
      ...current,
      content: nextContent,
      category: nextCategory,
      tags: nextTags,
      importance: nextImportance,
      updatedAt: now,
    };
  }

  touchMemoriesRecalled(ids: string[]): void {
    if (ids.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `UPDATE memories
       SET recall_count = COALESCE(recall_count, 0) + 1,
           last_recalled_at = ?
       WHERE id = ?`,
    );
    for (const id of ids) {
      if (id) stmt.run(now, id);
    }
  }

  getLastMemoryReorganizedAt(workspaceId: string): string | null {
    const row = this.db
      .prepare(`SELECT last_reorganized_at FROM memory_maintenance WHERE workspace_id = ?`)
      .get(workspaceId) as { last_reorganized_at?: string } | undefined;
    return row?.last_reorganized_at ? String(row.last_reorganized_at) : null;
  }

  setLastMemoryReorganizedAt(workspaceId: string, timestamp = new Date().toISOString()): void {
    this.db
      .prepare(
        `INSERT INTO memory_maintenance (workspace_id, last_reorganized_at)
         VALUES (?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET last_reorganized_at = excluded.last_reorganized_at`,
      )
      .run(workspaceId, timestamp);
  }

  deleteMemory(id: string, workspaceId: string, sessionId: string): boolean {
    // Only allow deleting memories visible to this session (global, own workspace, or own session)
    const result = this.db
      .prepare(
        `DELETE FROM memories
         WHERE id = ?
           AND (
             scope = 'global'
             OR (scope = 'workspace' AND workspace_id = ?)
             OR (scope = 'session' AND workspace_id = ? AND session_id = ?)
           )`,
      )
      .run(id, workspaceId, workspaceId, sessionId);
    return Number(result.changes) > 0;
  }

  listMemories(params: {
    scopes?: MemoryScope[];
    workspaceId: string;
    sessionId: string;
    limit?: number;
  }): MemoryRecord[] {
    const scopes = params.scopes ?? ["global", "workspace", "session"];
    const limit = params.limit ?? 30;
    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (scopes.includes("global")) {
      conditions.push(`scope = 'global'`);
    }
    if (scopes.includes("workspace")) {
      conditions.push(`(scope = 'workspace' AND workspace_id = ?)`);
      args.push(params.workspaceId);
    }
    if (scopes.includes("session")) {
      conditions.push(`(scope = 'session' AND workspace_id = ? AND session_id = ?)`);
      args.push(params.workspaceId, params.sessionId);
    }

    if (conditions.length === 0) return [];
    args.push(limit);

    const rows = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE ${conditions.join(" OR ")}
         ORDER BY importance DESC, updated_at DESC
         LIMIT ?`,
      )
      .all(...args) as Record<string, unknown>[];

    return rows.map((r) => this.mapMemoryRow(r));
  }

  searchMemories(params: {
    query: string;
    scopes?: MemoryScope[];
    workspaceId: string;
    sessionId: string;
    limit?: number;
  }): MemoryRecord[] {
    const ftsQuery = buildSafeFtsQuery(params.query);
    if (!ftsQuery) {
      return this.listMemories({
        scopes: params.scopes,
        workspaceId: params.workspaceId,
        sessionId: params.sessionId,
        limit: params.limit ?? 10,
      });
    }

    const scopes = params.scopes ?? ["global", "workspace", "session"];
    const limit = params.limit ?? 10;
    const conditions: string[] = [];
    const args: Array<string | number> = [ftsQuery];

    if (scopes.includes("global")) {
      conditions.push(`m.scope = 'global'`);
    }
    if (scopes.includes("workspace")) {
      conditions.push(`(m.scope = 'workspace' AND m.workspace_id = ?)`);
      args.push(params.workspaceId);
    }
    if (scopes.includes("session")) {
      conditions.push(`(m.scope = 'session' AND m.workspace_id = ? AND m.session_id = ?)`);
      args.push(params.workspaceId, params.sessionId);
    }

    if (conditions.length === 0) return [];
    args.push(limit);

    const rows = this.db
      .prepare(
        `SELECT m.*
         FROM memories_fts f
         JOIN memories m ON m.rowid_pk = f.rowid
         WHERE memories_fts MATCH ? AND (${conditions.join(" OR ")})
         ORDER BY bm25(memories_fts) - (m.importance * 0.15)
         LIMIT ?`,
      )
      .all(...args) as Record<string, unknown>[];

    return rows.map((r) => this.mapMemoryRow(r));
  }

  sendSessionMessage(input: {
    workspaceId: string;
    fromSessionId: string;
    toSessionId?: string | null;
    topic?: string | null;
    content: string;
  }): SessionMessageRecord {
    const id = `smsg_${randomUUID().slice(0, 12)}`;
    const createdAt = new Date().toISOString();
    const toSessionId = input.toSessionId?.trim() || null;
    const topic = input.topic?.trim() || null;

    this.db
      .prepare(
        `INSERT INTO session_messages (
          id, workspace_id, from_session_id, to_session_id, topic, content, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.fromSessionId,
        toSessionId,
        topic,
        input.content,
        createdAt,
      );

    const sender = this.getSession(input.fromSessionId);
    return {
      id,
      workspaceId: input.workspaceId,
      fromSessionId: input.fromSessionId,
      ...(sender ? { fromSessionTitle: sender.title, fromSessionRole: sender.role } : {}),
      toSessionId,
      topic,
      content: input.content,
      createdAt,
      readAt: null,
    };
  }

  listSessionInbox(params: {
    workspaceId: string;
    sessionId: string;
    unreadOnly?: boolean;
    fromSessionId?: string;
    topic?: string;
    limit?: number;
  }): SessionMessageRecord[] {
    const limit = Math.max(1, Math.min(200, params.limit ?? 30));
    const where: string[] = [
      "m.workspace_id = ?",
      "(m.to_session_id = ? OR (m.to_session_id IS NULL AND m.from_session_id != ?))",
    ];
    const args: Array<string | number> = [params.workspaceId, params.sessionId, params.sessionId];

    if (params.unreadOnly) {
      where.push("r.read_at IS NULL");
    }
    if (params.fromSessionId?.trim()) {
      where.push("m.from_session_id = ?");
      args.push(params.fromSessionId.trim());
    }
    if (params.topic?.trim()) {
      where.push("m.topic = ?");
      args.push(params.topic.trim());
    }
    args.push(limit);

    const rows = this.db
      .prepare(
        `SELECT
          m.id, m.workspace_id, m.from_session_id, m.to_session_id,
          m.topic, m.content, m.created_at,
          r.read_at,
          s.title AS from_session_title,
          s.role AS from_session_role
        FROM session_messages m
        LEFT JOIN session_message_reads r
          ON r.message_id = m.id AND r.session_id = ?
        LEFT JOIN sessions s
          ON s.session_id = m.from_session_id
        WHERE ${where.join(" AND ")}
        ORDER BY m.created_at DESC
        LIMIT ?`,
      )
      .all(params.sessionId, ...args) as Array<Record<string, unknown>>;

    return rows.reverse().map((row) => ({
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      fromSessionId: String(row.from_session_id),
      ...(row.from_session_title ? { fromSessionTitle: String(row.from_session_title) } : {}),
      ...(row.from_session_role ? { fromSessionRole: String(row.from_session_role) } : {}),
      toSessionId: row.to_session_id ? String(row.to_session_id) : null,
      topic: row.topic ? String(row.topic) : null,
      content: String(row.content),
      createdAt: String(row.created_at),
      readAt: row.read_at ? String(row.read_at) : null,
    }));
  }

  markSessionMessagesRead(sessionId: string, messageIds: string[]): number {
    if (messageIds.length === 0) return 0;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO session_message_reads (message_id, session_id, read_at)
       VALUES (?, ?, ?)`,
    );
    let marked = 0;
    for (const id of messageIds) {
      if (!id) continue;
      const res = stmt.run(id, sessionId, now);
      if (Number(res.changes ?? 0) > 0) marked++;
    }
    return marked;
  }

  close(): void {
    this.db.close();
  }

  private mapSessionRow(row: Record<string, unknown>): SessionRecord {
    return {
      sessionId: String(row.session_id),
      workspaceId: String(row.workspace_id),
      title: String(row.title),
      jsonlPath: String(row.jsonl_path),
      activeLeafId: row.active_leaf_id ? String(row.active_leaf_id) : null,
      provider: String(row.provider),
      model: String(row.model),
      parentSessionId: row.parent_session_id ? String(row.parent_session_id) : null,
      depth: Number(row.depth ?? 0),
      role: String(row.role ?? "main"),
      worktreePath: row.worktree_path ? String(row.worktree_path) : null,
      worktreeBranch: row.worktree_branch ? String(row.worktree_branch) : null,
      trashedAt: row.trashed_at ? String(row.trashed_at) : null,
      messageCount: Number(row.message_count ?? 0),
      totalInputTokens: Number(row.total_input_tokens ?? 0),
      totalOutputTokens: Number(row.total_output_tokens ?? 0),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapMemoryRow(row: Record<string, unknown>): MemoryRecord {
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(String(row.tags ?? "[]")) as unknown;
      if (Array.isArray(parsed)) tags = parsed.map(String);
    } catch {
      tags = [];
    }
    return {
      id: String(row.id),
      scope: String(row.scope) as MemoryScope,
      workspaceId: row.workspace_id ? String(row.workspace_id) : null,
      sessionId: row.session_id ? String(row.session_id) : null,
      category: String(row.category ?? "general"),
      tags,
      content: String(row.content),
      importance: Number(row.importance ?? 3),
      recallCount: Number(row.recall_count ?? 0),
      lastRecalledAt: row.last_recalled_at ? String(row.last_recalled_at) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}
