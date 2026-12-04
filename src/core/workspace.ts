import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface WorkspaceContext {
  workspaceId: string;
  workspaceRoot: string;
  homeDir: string;
  workspaceDataDir: string;
  sessionsDir: string;
  scratchRootDir: string;
  dbPath: string;
}

export interface ScopedPathInspection {
  /** Lexically resolved path (before following symlinks) */
  resolvedPath: string;
  /** Canonical real filesystem path (following symlinks, including nearest existing ancestor for new files) */
  realPath: string;
  /** True only if `realPath` is strictly inside `workspaceRoot` or one of `extraAllowedRoots` */
  insideAllowed: boolean;
  /** True if the path looks inside lexically, but a symlink redirects it outside allowed roots */
  viaSymlinkEscape: boolean;
}

export function computeWorkspaceId(workspaceRoot: string): string {
  const normalized = resolve(workspaceRoot);
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export function createWorkspaceContext(workspaceRoot: string, homeDir: string): WorkspaceContext {
  const normalizedRoot = resolve(workspaceRoot);
  const normalizedHome = resolve(homeDir);
  const workspaceId = computeWorkspaceId(normalizedRoot);
  const workspaceDataDir = join(normalizedHome, "workspaces", workspaceId);
  const sessionsDir = join(workspaceDataDir, "sessions");
  const scratchRootDir = join(workspaceDataDir, "scratch");
  const dbPath = join(normalizedHome, "ateam.db");

  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(scratchRootDir, { recursive: true });

  return {
    workspaceId,
    workspaceRoot: normalizedRoot,
    homeDir: normalizedHome,
    workspaceDataDir,
    sessionsDir,
    scratchRootDir,
    dbPath,
  };
}

export function getSessionScratchDir(workspace: WorkspaceContext, sessionId: string): string {
  const dir = join(workspace.scratchRootDir, sessionId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Resolves the canonical real path even when the leaf file/directory does not yet exist
 * by walking up to the nearest existing ancestor and calling `realpathSync`.
 */
export function resolveRealPathWithFallback(targetPath: string): string {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }

  const trailing: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    trailing.unshift(cursor.slice(parent.length).replace(/^[\\/]+/, ""));
    cursor = parent;
  }

  let realAncestor = cursor;
  if (existsSync(cursor)) {
    try {
      realAncestor = realpathSync(cursor);
    } catch {
      realAncestor = cursor;
    }
  }
  return trailing.length > 0 ? join(realAncestor, ...trailing) : realAncestor;
}

function isInsideAnyRoot(candidatePath: string, roots: string[]): boolean {
  return roots.some((root) => {
    const rel = relative(root, candidatePath);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

/**
 * Inspects a target path relative to `workspaceRoot` using both lexical and `realpathSync`
 * resolution to detect both direct outside-workspace access and symlink escapes.
 */
export function inspectScopedPath(
  targetPath: string,
  workspaceRoot: string,
  extraAllowedRoots: string[] = [],
): ScopedPathInspection {
  const lexicalRoots = [resolve(workspaceRoot), ...extraAllowedRoots.map((r) => resolve(r))];
  const realRoots = lexicalRoots.map((r) => resolveRealPathWithFallback(r));

  const resolvedPath = resolve(workspaceRoot, targetPath);
  const realPath = resolveRealPathWithFallback(resolvedPath);

  const lexicalInside = isInsideAnyRoot(resolvedPath, lexicalRoots);
  const realInside = isInsideAnyRoot(realPath, realRoots);

  return {
    resolvedPath,
    realPath,
    insideAllowed: realInside,
    viaSymlinkEscape: lexicalInside && !realInside,
  };
}

/**
 * Resolves a target path relative to workspaceRoot and ensures its canonical real path stays
 * inside workspaceRoot (or an optional list of allowed directories such as the session scratch dir).
 * Blocks both direct path traversal and symlink escapes.
 */
export function resolveScopedPath(
  targetPath: string,
  workspaceRoot: string,
  extraAllowedRoots: string[] = [],
): string {
  const inspection = inspectScopedPath(targetPath, workspaceRoot, extraAllowedRoots);

  if (!inspection.insideAllowed) {
    if (inspection.viaSymlinkEscape) {
      throw new Error(
        `Symlink "${targetPath}" -> "${inspection.realPath}" escapes workspace boundary "${workspaceRoot}"`,
      );
    }
    throw new Error(`Path "${targetPath}" escapes workspace boundary "${workspaceRoot}"`);
  }

  return inspection.realPath;
}
