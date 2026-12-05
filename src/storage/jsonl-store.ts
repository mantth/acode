import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentMessage } from "../core/types.js";

export interface BaseSessionEntry {
  id: string;
  parentId: string | null;
  timestamp: string;
}

export interface SessionMetaEntry extends BaseSessionEntry {
  type: "session_meta";
  sessionId: string;
  workspaceId: string;
  workspaceRoot: string;
  title?: string;
  provider?: string;
  model?: string;
  parentSessionId?: string | null;
  depth?: number;
  role?: string;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
}

export interface MessageEntry extends BaseSessionEntry {
  type: "message";
  message: AgentMessage;
}

export interface CompactionEntry extends BaseSessionEntry {
  type: "compaction";
  summary: string;
  /** First entry ID that remains verbatim after this compaction */
  firstKeptEntryId: string | null;
  compactedCount: number;
  tokensBefore?: number;
}

export interface BranchSummaryEntry extends BaseSessionEntry {
  type: "branch_summary";
  fromEntryId: string;
  summary: string;
}

export interface CustomEntry extends BaseSessionEntry {
  type: "custom";
  kind: string;
  payload: Record<string, unknown>;
}

export type SessionEntry =
  | SessionMetaEntry
  | MessageEntry
  | CompactionEntry
  | BranchSummaryEntry
  | CustomEntry;

export interface ActiveBranchWindow {
  compactionSummary: string | null;
  compactionEntryId: string | null;
  entries: SessionEntry[];
  messages: AgentMessage[];
  leafId: string | null;
}

/**
 * Append-only, tree-structured JSONL store (inspired by pi agent).
 * Never mutates historical lines; branching and compaction are pure append operations.
 */
export class JsonlSessionStore {
  constructor(readonly filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
  }

  exists(): boolean {
    return existsSync(this.filePath);
  }

  append<T extends SessionEntry>(entry: T): T {
    const line = `${JSON.stringify(entry)}\n`;
    appendFileSync(this.filePath, line, "utf8");
    return entry;
  }

  createEntryId(): string {
    return randomUUID().slice(0, 12);
  }

  readAll(): SessionEntry[] {
    if (!existsSync(this.filePath)) return [];
    const raw = readFileSync(this.filePath, "utf8");
    const entries: SessionEntry[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as SessionEntry;
        if (parsed && typeof parsed.id === "string" && typeof parsed.type === "string") {
          entries.push(parsed);
        }
      } catch {
        // Ignore truncated trailing line from a hard crash
      }
    }
    return entries;
  }

  /**
   * Walks from the specified leafId (or latest entry if omitted) back to root,
   * returning entries in root -> leaf order.
   */
  getBranch(leafId?: string | null): SessionEntry[] {
    const all = this.readAll();
    if (all.length === 0) return [];

    const byId = new Map<string, SessionEntry>();
    for (const entry of all) {
      byId.set(entry.id, entry);
    }

    const startId = leafId ?? all[all.length - 1]?.id ?? null;
    if (!startId || !byId.has(startId)) {
      return [];
    }

    const chain: SessionEntry[] = [];
    const visited = new Set<string>();
    let current: SessionEntry | undefined = byId.get(startId);

    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      chain.push(current);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }

    chain.reverse();
    return chain;
  }

  /**
   * Returns all leaf node IDs (entries that no other entry points to as parentId).
   */
  listLeaves(): SessionEntry[] {
    const all = this.readAll();
    if (all.length === 0) return [];

    const parentIds = new Set<string>();
    for (const entry of all) {
      if (entry.parentId) parentIds.add(entry.parentId);
    }

    return all.filter((entry) => !parentIds.has(entry.id));
  }

  /**
   * Computes the active context window for a branch:
   * locates the latest CompactionEntry on the branch (if any), returns its summary,
   * plus all messages kept verbatim from `firstKeptEntryId` (or after compaction) to leaf.
   */
  getActiveWindow(leafId?: string | null): ActiveBranchWindow {
    const branch = this.getBranch(leafId);
    if (branch.length === 0) {
      return {
        compactionSummary: null,
        compactionEntryId: null,
        entries: [],
        messages: [],
        leafId: null,
      };
    }

    let lastCompactionIdx = -1;
    for (let i = branch.length - 1; i >= 0; i--) {
      if (branch[i]?.type === "compaction") {
        lastCompactionIdx = i;
        break;
      }
    }

    const actualLeafId = branch[branch.length - 1]?.id ?? null;

    if (lastCompactionIdx === -1) {
      const messages = branch
        .filter((e): e is MessageEntry => e.type === "message")
        .map((e) => e.message);
      return {
        compactionSummary: null,
        compactionEntryId: null,
        entries: branch,
        messages,
        leafId: actualLeafId,
      };
    }

    const compaction = branch[lastCompactionIdx] as CompactionEntry;

    // Collect entries kept verbatim before compaction (if firstKeptEntryId is specified)
    // plus all entries appended after the compaction entry.
    const keptEntries: SessionEntry[] = [];
    if (compaction.firstKeptEntryId) {
      const keptIdx = branch.findIndex((e) => e.id === compaction.firstKeptEntryId);
      if (keptIdx !== -1 && keptIdx < lastCompactionIdx) {
        keptEntries.push(...branch.slice(keptIdx, lastCompactionIdx));
      }
    }
    keptEntries.push(...branch.slice(lastCompactionIdx + 1));

    const messages = keptEntries
      .filter((e): e is MessageEntry => e.type === "message")
      .map((e) => e.message);

    return {
      compactionSummary: compaction.summary,
      compactionEntryId: compaction.id,
      entries: keptEntries,
      messages,
      leafId: actualLeafId,
    };
  }
}
