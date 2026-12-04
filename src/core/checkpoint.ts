import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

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

interface InternalCheckpoint {
  id: string;
  sessionId: string;
  label: string;
  createdAt: string;
  /** First captured pre-modification state per absolute file path within this checkpoint */
  files: Map<string, FileCheckpointSnapshot>;
}

const MAX_CHECKPOINTS_PER_SESSION = 50;

/**
 * Tracks pre-modification file snapshots per turn/session so users can cleanly undo
 * agent edits (`/undo`, `/rewind`, `/checkpoints`) without relying on git history.
 */
export class CheckpointManager {
  private readonly sessionCheckpoints = new Map<string, InternalCheckpoint[]>();
  private readonly activeTurnCheckpoint = new Map<string, InternalCheckpoint>();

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

  private readonly pendingLabels = new Map<string, string>();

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

    let cp = this.activeTurnCheckpoint.get(params.sessionId);
    if (!cp) {
      const label =
        this.pendingLabels.get(params.sessionId) || `${params.toolName} ${relativePath}`;
      cp = {
        id: `cp_${randomBytes(4).toString("hex")}`,
        sessionId: params.sessionId,
        label,
        createdAt: new Date().toISOString(),
        files: new Map(),
      };
      this.activeTurnCheckpoint.set(params.sessionId, cp);

      let list = this.sessionCheckpoints.get(params.sessionId);
      if (!list) {
        list = [];
        this.sessionCheckpoints.set(params.sessionId, list);
      }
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

    return this.toSummary(cp);
  }

  list(sessionId: string): CheckpointSummary[] {
    const list = this.sessionCheckpoints.get(sessionId) ?? [];
    return list.map((cp) => this.toSummary(cp));
  }

  /**
   * Undoes the most recent checkpoint, or rolls back `checkpointId` and all subsequent
   * checkpoints in reverse chronological order to preserve consistent file state.
   */
  undo(sessionId: string, checkpointId?: string): UndoResult {
    const list = this.sessionCheckpoints.get(sessionId);
    if (!list || list.length === 0) {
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

    return {
      undoneCheckpoints,
      restoredFiles: [...restoredSet],
      deletedFiles: [...deletedSet],
    };
  }

  clear(sessionId: string): void {
    this.sessionCheckpoints.delete(sessionId);
    this.activeTurnCheckpoint.delete(sessionId);
    this.pendingLabels.delete(sessionId);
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
