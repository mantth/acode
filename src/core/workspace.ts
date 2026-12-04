import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export interface WorkspaceContext {
  workspaceId: string;
  workspaceRoot: string;
  homeDir: string;
  workspaceDataDir: string;
  sessionsDir: string;
  scratchRootDir: string;
  dbPath: string;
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
 * Resolves a target path relative to workspaceRoot and ensures it stays inside workspaceRoot
 * (or an optional list of allowed directories such as the session scratch dir).
 */
export function resolveScopedPath(
  targetPath: string,
  workspaceRoot: string,
  extraAllowedRoots: string[] = [],
): string {
  const resolved = resolve(workspaceRoot, targetPath);
  const allowedRoots = [resolve(workspaceRoot), ...extraAllowedRoots.map((r) => resolve(r))];

  const insideAllowed = allowedRoots.some((root) => {
    const rel = relative(root, resolved);
    return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
  });

  if (!insideAllowed) {
    throw new Error(`Path "${targetPath}" escapes workspace boundary "${workspaceRoot}"`);
  }

  return resolved;
}
