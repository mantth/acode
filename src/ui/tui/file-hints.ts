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

const MAX_SCAN_FILES = 2_000;
const CACHE_TTL_MS = 3_000;

interface FileIndexCache {
  workspaceRoot: string;
  files: string[];
  scannedAt: number;
}

let cachedIndex: FileIndexCache | null = null;

function scanWorkspaceFiles(workspaceRoot: string): string[] {
  const now = Date.now();
  if (
    cachedIndex &&
    cachedIndex.workspaceRoot === workspaceRoot &&
    now - cachedIndex.scannedAt < CACHE_TTL_MS
  ) {
    return cachedIndex.files;
  }

  const out: string[] = [];
  const walk = (absDir: string, relDir: string) => {
    if (out.length >= MAX_SCAN_FILES) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= MAX_SCAN_FILES) return;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(join(absDir, entry.name), relDir ? `${relDir}/${entry.name}` : entry.name);
      } else if (entry.isFile()) {
        out.push(relDir ? `${relDir}/${entry.name}` : entry.name);
      }
    }
  };

  walk(workspaceRoot, "");
  out.sort((a, b) => a.localeCompare(b));
  cachedIndex = { workspaceRoot, files: out, scannedAt: now };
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

function scoreFileMatch(filePath: string, query: string): number {
  if (!query) return 1;
  const lowerPath = filePath.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const basename = lowerPath.slice(lowerPath.lastIndexOf("/") + 1);

  if (basename === lowerQuery) return 100;
  if (basename.startsWith(lowerQuery)) return 80;
  if (lowerPath.startsWith(lowerQuery)) return 70;
  if (basename.includes(lowerQuery)) return 55;
  if (lowerPath.includes(lowerQuery)) return 40;

  // Subsequence fuzzy match
  let qi = 0;
  for (let i = 0; i < lowerPath.length && qi < lowerQuery.length; i++) {
    if (lowerPath[i] === lowerQuery[qi]) qi++;
  }
  return qi === lowerQuery.length ? 20 : 0;
}

/**
 * Returns workspace file suggestions for an active `@mention` at the cursor.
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

  const files = scanWorkspaceFiles(workspaceRoot);
  const scored: Array<{ path: string; score: number }> = [];
  for (const f of files) {
    const score = scoreFileMatch(f, mention.query);
    if (score > 0) {
      scored.push({ path: f, score });
    }
  }

  scored.sort(
    (a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path),
  );

  const prefix = line.slice(0, mention.start);
  const suffix = line.slice(mention.end);
  const fileDesc = pickText(locale, "Workspace file", "工作区文件");

  const items: SlashSuggestion[] = scored.slice(0, maxItems).map((entry) => ({
    label: `@${entry.path}`,
    description: fileDesc,
    completion: `${prefix}@${entry.path} ${suffix.replace(/^\s+/, "")}`,
    requiresArg: false,
  }));

  return {
    mention,
    result: {
      items,
      totalMatched: scored.length,
    },
  };
}
