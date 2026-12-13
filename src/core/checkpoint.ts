import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export interface FileCheckpointSnapshot {
  filePath: string;
  relativePath: string;
  existedBefore: boolean;
  beforeContent?: string;
}

export interface CheckpointSummary {
  id: string;
  sessionId: string;
  label: string;
  createdAt: string;
  files: string[];
}

export interface UndoResult {
  undoneCheckpoints: CheckpointSummary[];
  restoredFiles: string[];
  deletedFiles: string[];
}

export interface CheckpointManagerOptions {
  /** Optional directory where per-session checkpoint JSON files are persisted across restarts */
  storageDir?: string;
}

interface InternalCheckpoint {
  id: string;
  sessionId: string;
  label: string;
  createdAt: string;
  /** Git HEAD commit hash at the time this checkpoint was created (if inside a git repo) */
  gitHead?: string;
  /** First captured pre-modification state per absolute file path within this checkpoint */
  files: Map<string, FileCheckpointSnapshot>;
}

interface PersistedCheckpointFile {
  version: 1;
  sessionId: string;
  checkpoints: Array<{
    id: string;
    sessionId: string;
    label: string;
    createdAt: string;
    gitHead?: string;
    files: FileCheckpointSnapshot[];
  }>;
}

const MAX_CHECKPOINTS_PER_SESSION = 50;
const GIT_PROBE_TIMEOUT_MS = 2_000;

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function getGitHead(workspaceRoot: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: GIT_PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function getGitDirtyRelativePaths(workspaceRoot: string): Set<string> | null {
  try {
    const out = execFileSync("git", ["status", "--porcelain", "-z", "-uall"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: GIT_PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const dirty = new Set<string>();
    const tokens = out.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token || token.length < 4) continue;
      const status = token.slice(0, 2);
      const pathPart = normalizeRelPath(token.slice(3));
      if (pathPart) dirty.add(pathPart);
      // Rename/copy entries carry an extra NUL-terminated original path token.
      if (status.includes("R") || status.includes("C")) {
        const orig = tokens[++i];
        if (orig) dirty.add(normalizeRelPath(orig));
      }
    }
    return dirty;
  } catch {
    return null;
  }
}

function safeSessionFilename(sessionId: string): string {
  return `${sessionId.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`;
}

/**
 * Tracks pre-modification file snapshots per turn/session so users can cleanly undo
 * agent edits (`/undo`, `/rewind`, `/checkpoints`) without relying on git history.
 * When `storageDir` is provided, checkpoints are persisted per session across restarts.
 */
export class CheckpointManager {
  private readonly storageDir?: string;
  private readonly sessionCheckpoints = new Map<string, InternalCheckpoint[]>();
  private readonly loadedSessions = new Set<string>();
  private readonly activeTurnCheckpoint = new Map<string, InternalCheckpoint>();
  private readonly pendingLabels = new Map<string, string>();

  constructor(options: CheckpointManagerOptions = {}) {
    this.storageDir = options.storageDir;
  }

  private sessionFilePath(sessionId: string): string | null {
    if (!this.storageDir) return null;
    return join(this.storageDir, safeSessionFilename(sessionId));
  }

  private ensureLoaded(sessionId: string): InternalCheckpoint[] {
    const existing = this.sessionCheckpoints.get(sessionId);
    if (existing) return existing;

    const list: InternalCheckpoint[] = [];
    this.sessionCheckpoints.set(sessionId, list);

    if (this.loadedSessions.has(sessionId)) return list;
    this.loadedSessions.add(sessionId);

    const filePath = this.sessionFilePath(sessionId);
    if (!filePath || !existsSync(filePath)) return list;

    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedCheckpointFile>;
      if (Array.isArray(parsed.checkpoints)) {
        for (const entry of parsed.checkpoints.slice(-MAX_CHECKPOINTS_PER_SESSION)) {
          if (!entry || typeof entry.id !== "string" || !Array.isArray(entry.files)) continue;
          const fileMap = new Map<string, FileCheckpointSnapshot>();
          for (const snap of entry.files) {
            if (!snap || typeof snap.filePath !== "string") continue;
            fileMap.set(snap.filePath, {
              filePath: snap.filePath,
              relativePath:
                typeof snap.relativePath === "string" ? snap.relativePath : snap.filePath,
              existedBefore: Boolean(snap.existedBefore),
              beforeContent:
                typeof snap.beforeContent === "string" ? snap.beforeContent : undefined,
            });
          }
          list.push({
            id: entry.id,
            sessionId: typeof entry.sessionId === "string" ? entry.sessionId : sessionId,
            label: typeof entry.label === "string" ? entry.label : entry.id,
            createdAt:
              typeof entry.createdAt === "string" ? entry.createdAt : new Date().toISOString(),
            ...(typeof entry.gitHead === "string" && entry.gitHead
              ? { gitHead: entry.gitHead }
              : {}),
            files: fileMap,
          });
        }
      }
    } catch {
      // Ignore corrupt checkpoint files gracefully
    }
    return list;
  }

  private persist(sessionId: string): void {
    const filePath = this.sessionFilePath(sessionId);
    if (!filePath) return;

    const list = this.sessionCheckpoints.get(sessionId) ?? [];
    try {
      if (list.length === 0) {
        if (existsSync(filePath)) {
          unlinkSync(filePath);
        }
        return;
      }
      mkdirSync(dirname(filePath), { recursive: true });
      const payload: PersistedCheckpointFile = {
        version: 1,
        sessionId,
        checkpoints: list.map((cp) => ({
          id: cp.id,
          sessionId: cp.sessionId,
          label: cp.label,
          createdAt: cp.createdAt,
          ...(cp.gitHead ? { gitHead: cp.gitHead } : {}),
          files: [...cp.files.values()],
        })),
      };
      const tmpPath = `${filePath}.${randomBytes(3).toString("hex")}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(payload), "utf8");
      renameSync(tmpPath, filePath);
    } catch {
      // Best-effort persistence: never break agent file edits on storage errors
    }
  }

  /**
   * Starts a fresh turn grouping so multiple edits within the same turn coalesce
   * into one atomic undoable checkpoint (lazily created on the first file write).
   */
  beginTurn(sessionId: string, label?: string): void {
    this.activeTurnCheckpoint.delete(sessionId);
    if (label) {
      // Stored lazily once a file is actually modified
      this.pendingLabels.set(sessionId, label.trim().slice(0, 80));
    }
  }

  endTurn(sessionId: string): void {
    this.activeTurnCheckpoint.delete(sessionId);
    this.pendingLabels.delete(sessionId);
  }

  /**
   * Captures the current on-disk state of `targetPath` before a mutating file tool (`write`/`edit`) runs.
   * Subsequent edits to the same file within the same turn keep the original pre-turn snapshot.
   */
  captureBeforeWrite(params: {
    sessionId: string;
    workspaceRoot: string;
    targetPath: string;
    toolName: string;
  }): CheckpointSummary | null {
    const rawPath = params.targetPath.trim();
    if (!rawPath) return null;

    const absPath = resolve(params.workspaceRoot, rawPath);
    const rel = relative(params.workspaceRoot, absPath);
    const relativePath = rel && !rel.startsWith("..") ? rel : absPath;

    const list = this.ensureLoaded(params.sessionId);
    let cp = this.activeTurnCheckpoint.get(params.sessionId);
    if (!cp) {
      const label =
        this.pendingLabels.get(params.sessionId) || `${params.toolName} ${relativePath}`;
      const gitHead = getGitHead(params.workspaceRoot);
      cp = {
        id: `cp_${randomBytes(4).toString("hex")}`,
        sessionId: params.sessionId,
        label,
        createdAt: new Date().toISOString(),
        ...(gitHead ? { gitHead } : {}),
        files: new Map(),
      };
      this.activeTurnCheckpoint.set(params.sessionId, cp);

      list.push(cp);
      if (list.length > MAX_CHECKPOINTS_PER_SESSION) {
        list.shift();
      }
    }

    if (!cp.files.has(absPath)) {
      const existedBefore = existsSync(absPath);
      const beforeContent = existedBefore ? readFileSync(absPath, "utf8") : undefined;
      cp.files.set(absPath, {
        filePath: absPath,
        relativePath,
        existedBefore,
        beforeContent,
      });
    }

    this.persist(params.sessionId);
    return this.toSummary(cp);
  }

  list(sessionId: string): CheckpointSummary[] {
    const list = this.ensureLoaded(sessionId);
    return list.map((cp) => this.toSummary(cp));
  }

  /**
   * Undoes the most recent checkpoint, or rolls back `checkpointId` and all subsequent
   * checkpoints in reverse chronological order to preserve consistent file state.
   */
  undo(sessionId: string, checkpointId?: string): UndoResult {
    const list = this.ensureLoaded(sessionId);
    if (list.length === 0) {
      throw new Error("No file checkpoints available to undo in this session.");
    }

    let targetIndex = list.length - 1;
    if (checkpointId) {
      const found = list.findIndex((cp) => cp.id === checkpointId);
      if (found === -1) {
        throw new Error(`Checkpoint "${checkpointId}" not found in this session.`);
      }
      targetIndex = found;
    }

    const toUndo = list.splice(targetIndex);
    this.activeTurnCheckpoint.delete(sessionId);

    const restoredSet = new Set<string>();
    const deletedSet = new Set<string>();
    const undoneCheckpoints: CheckpointSummary[] = [];

    // Apply in reverse order so earlier snapshots take final precedence
    for (let i = toUndo.length - 1; i >= 0; i--) {
      const cp = toUndo[i];
      if (!cp) continue;
      undoneCheckpoints.push(this.toSummary(cp));

      for (const snap of cp.files.values()) {
        if (snap.existedBefore) {
          mkdirSync(dirname(snap.filePath), { recursive: true });
          writeFileSync(snap.filePath, snap.beforeContent ?? "", "utf8");
          restoredSet.add(snap.relativePath);
          deletedSet.delete(snap.relativePath);
        } else {
          if (existsSync(snap.filePath)) {
            unlinkSync(snap.filePath);
          }
          deletedSet.add(snap.relativePath);
          restoredSet.delete(snap.relativePath);
        }
      }
    }

    this.persist(sessionId);
    return {
      undoneCheckpoints,
      restoredFiles: [...restoredSet],
      deletedFiles: [...deletedSet],
    };
  }

  remove(sessionId: string, checkpointId: string): boolean {
    const list = this.ensureLoaded(sessionId);
    const idx = list.findIndex((cp) => cp.id === checkpointId);
    if (idx === -1) return false;
    const [removed] = list.splice(idx, 1);
    if (removed && this.activeTurnCheckpoint.get(sessionId)?.id === removed.id) {
      this.activeTurnCheckpoint.delete(sessionId);
    }
    this.persist(sessionId);
    return true;
  }

  /**
   * Automatically removes files (and empty checkpoints) that have been committed in git.
   *
   * When `forceCheck` is false (default), only checkpoints whose recorded `gitHead` differs
   * from the current `HEAD` are checked — meaning a commit happened after the checkpoint was
   * captured. When `forceCheck` is true (e.g. immediately after `git commit` via bash), legacy
   * checkpoints without `gitHead` are also checked.
   */
  pruneCommitted(
    sessionId: string,
    workspaceRoot: string,
    options?: { forceCheck?: boolean },
  ): number {
    const list = this.ensureLoaded(sessionId);
    if (list.length === 0) return 0;

    const currentHead = getGitHead(workspaceRoot);
    if (!currentHead) return 0;

    const forceCheck = Boolean(options?.forceCheck);
    const hasCandidate = list.some(
      (cp) => forceCheck || (cp.gitHead !== undefined && cp.gitHead !== currentHead),
    );
    if (!hasCandidate) return 0;

    const dirtyPaths = getGitDirtyRelativePaths(workspaceRoot);
    if (!dirtyPaths) return 0;

    let changed = false;
    let removedCheckpoints = 0;

    for (let i = list.length - 1; i >= 0; i--) {
      const cp = list[i];
      if (!cp) continue;
      if (!forceCheck && (!cp.gitHead || cp.gitHead === currentHead)) continue;

      for (const [absPath, snap] of cp.files.entries()) {
        const rel = normalizeRelPath(snap.relativePath);
        if (!dirtyPaths.has(rel)) {
          cp.files.delete(absPath);
          changed = true;
        }
      }

      if (cp.files.size === 0) {
        list.splice(i, 1);
        if (this.activeTurnCheckpoint.get(sessionId)?.id === cp.id) {
          this.activeTurnCheckpoint.delete(sessionId);
        }
        removedCheckpoints++;
        changed = true;
      }
    }

    if (changed) {
      this.persist(sessionId);
    }
    return removedCheckpoints;
  }

  clear(sessionId: string): void {
    this.sessionCheckpoints.delete(sessionId);
    this.loadedSessions.delete(sessionId);
    this.activeTurnCheckpoint.delete(sessionId);
    this.pendingLabels.delete(sessionId);
    const filePath = this.sessionFilePath(sessionId);
    if (filePath && existsSync(filePath)) {
      try {
        unlinkSync(filePath);
      } catch {
        // ignore
      }
    }
  }

  private toSummary(cp: InternalCheckpoint): CheckpointSummary {
    return {
      id: cp.id,
      sessionId: cp.sessionId,
      label: cp.label,
      createdAt: cp.createdAt,
      files: [...cp.files.values()].map((f) => f.relativePath),
    };
  }
}
