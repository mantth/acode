import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";
import { type Locale, pickText } from "../../i18n/index.js";
import type { SlashSuggestion, SlashSuggestionResult } from "./slash-hints.js";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".acode",
  ".next",
  ".cache",
  "coverage",
  "__pycache__",
  "target",
]);

const MAX_SCAN_ENTRIES = 3_000;
const CACHE_TTL_MS = 3_000;

export interface WorkspacePathEntry {
  /** Workspace-relative POSIX path (directories end with `/`). */
  path: string;
  kind: "file" | "directory";
}

export interface FileMentionItem {
  /** Workspace-relative POSIX path (directories end with `/`). */
  path: string;
  kind: "file" | "directory";
  /** Display label prefixed with `@`. */
  label: string;
  description: string;
}

export interface FileMentionResult {
  items: FileMentionItem[];
  totalMatched: number;
}

interface FileIndexCache {
  workspaceRoot: string;
  entries: WorkspacePathEntry[];
  scannedAt: number;
}

let cachedIndex: FileIndexCache | null = null;

function scanWorkspaceEntries(workspaceRoot: string): WorkspacePathEntry[] {
  const now = Date.now();
  if (
    cachedIndex &&
    cachedIndex.workspaceRoot === workspaceRoot &&
    now - cachedIndex.scannedAt < CACHE_TTL_MS
  ) {
    return cachedIndex.entries;
  }

  const out: WorkspacePathEntry[] = [];
  const walk = (absDir: string, relDir: string) => {
    if (out.length >= MAX_SCAN_ENTRIES) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= MAX_SCAN_ENTRIES) return;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        out.push({ path: `${nextRel}/`, kind: "directory" });
        walk(join(absDir, entry.name), nextRel);
      } else if (entry.isFile()) {
        out.push({
          path: relDir ? `${relDir}/${entry.name}` : entry.name,
          kind: "file",
        });
      }
    }
  };

  walk(workspaceRoot, "");
  out.sort((a, b) => a.path.localeCompare(b.path));
  cachedIndex = { workspaceRoot, entries: out, scannedAt: now };
  return out;
}

export function invalidateFileHintsCache(): void {
  cachedIndex = null;
}

export interface ActiveAtMention {
  /** Start index of `@` in the input line */
  start: number;
  /** End index (cursor position) in the input line */
  end: number;
  /** Text typed after `@` */
  query: string;
}

/**
 * Extracts an active `@path` mention immediately preceding the cursor, if any.
 */
export function extractActiveAtMention(line: string, cursor: number): ActiveAtMention | null {
  const safeCursor = Math.max(0, Math.min(cursor, line.length));
  const before = line.slice(0, safeCursor);
  const atIdx = before.lastIndexOf("@");
  if (atIdx === -1) return null;

  // Must be at start of line or preceded by whitespace (avoid matching email addresses)
  if (atIdx > 0 && !/\s/.test(before[atIdx - 1] ?? "")) {
    return null;
  }

  const query = before.slice(atIdx + 1);
  if (/\s/.test(query)) return null;

  return { start: atIdx, end: safeCursor, query };
}

function pathDepth(entryPath: string): number {
  const trimmed = entryPath.endsWith("/") ? entryPath.slice(0, -1) : entryPath;
  if (!trimmed) return 0;
  return trimmed.split("/").length - 1;
}

function scoreEntryMatch(entry: WorkspacePathEntry, query: string): number {
  const normalizedPath = entry.path.endsWith("/") ? entry.path.slice(0, -1) : entry.path;
  if (!query) {
    // Prefer shallower top-level folders/files when the user just typed `@`
    const depthPenalty = Math.min(pathDepth(entry.path) * 10, 60);
    const kindBonus = entry.kind === "directory" ? 5 : 0;
    return Math.max(1, 100 - depthPenalty + kindBonus);
  }

  const lowerPath = entry.path.toLowerCase();
  const lowerTrimmed = normalizedPath.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const trimmedQuery = lowerQuery.endsWith("/") ? lowerQuery.slice(0, -1) : lowerQuery;
  const basename = lowerTrimmed.slice(lowerTrimmed.lastIndexOf("/") + 1);

  if (lowerPath === lowerQuery || lowerTrimmed === lowerQuery || basename === trimmedQuery) {
    return 100;
  }
  if (trimmedQuery && basename.startsWith(trimmedQuery)) return 80;
  if (lowerPath.startsWith(lowerQuery)) return 70;
  if (trimmedQuery && basename.includes(trimmedQuery)) return 55;
  if (lowerPath.includes(lowerQuery)) return 40;

  // Subsequence fuzzy match
  let qi = 0;
  for (let i = 0; i < lowerPath.length && qi < lowerQuery.length; i++) {
    if (lowerPath[i] === lowerQuery[qi]) qi++;
  }
  return qi === lowerQuery.length ? 20 : 0;
}

/**
 * Searches workspace files and folders matching a `@` mention query.
 */
export function searchWorkspaceMentions(
  query: string,
  workspaceRoot: string,
  maxItems = 12,
  locale: Locale = "en",
): FileMentionResult {
  const entries = scanWorkspaceEntries(workspaceRoot);
  const scored: Array<{ entry: WorkspacePathEntry; score: number }> = [];
  for (const entry of entries) {
    const score = scoreEntryMatch(entry, query);
    if (score > 0) {
      scored.push({ entry, score });
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.entry.path.length - b.entry.path.length ||
      a.entry.path.localeCompare(b.entry.path),
  );

  const fileDesc = pickText(locale, "Workspace file", "工作区文件");
  const folderDesc = pickText(locale, "Workspace folder", "工作区文件夹");

  const items: FileMentionItem[] = scored.slice(0, maxItems).map(({ entry }) => ({
    path: entry.path,
    kind: entry.kind,
    label: `@${entry.path}`,
    description: entry.kind === "directory" ? folderDesc : fileDesc,
  }));

  return {
    items,
    totalMatched: scored.length,
  };
}

/**
 * Returns workspace file and folder suggestions for an active `@mention` at the cursor.
 */
export function getAtFileSuggestions(
  line: string,
  cursor: number,
  workspaceRoot: string,
  maxItems = 8,
  locale: Locale = "en",
): { mention: ActiveAtMention; result: SlashSuggestionResult } | null {
  const mention = extractActiveAtMention(line, cursor);
  if (!mention) return null;

  const { items: rawItems, totalMatched } = searchWorkspaceMentions(
    mention.query,
    workspaceRoot,
    maxItems,
    locale,
  );

  const prefix = line.slice(0, mention.start);
  const suffix = line.slice(mention.end);

  const items: SlashSuggestion[] = rawItems.map((entry) => ({
    label: entry.label,
    description: entry.description,
    completion: `${prefix}@${entry.path} ${suffix.replace(/^\s+/, "")}`,
    requiresArg: false,
  }));

  return {
    mention,
    result: {
      items,
      totalMatched,
    },
  };
}
