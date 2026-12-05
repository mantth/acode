import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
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

/** Where the SQLite index for a workspace lives. */
export type DbScope = "shared" | "workspace";

/** Small manifest written into each workspace data dir so workspaces stay discoverable. */
export const WORKSPACE_MANIFEST_FILE = "workspace.json";

export interface WorkspaceManifest {
  workspaceId: string;
  workspaceRoot: string;
  createdAt: string;
}

/**
 * Resolves the SQLite path for a workspace.
 *
 * `shared` keeps one index for every workspace (rows are partitioned by `workspace_id`), which
 * is what a single project needs and keeps the cross-workspace views working. `workspace` gives
 * each workspace its own file so an experimental checkout — or an agent iterating on its own
 * harness — cannot migrate or pollute another workspace's schema and global memories.
 */
export function resolveWorkspaceDbPath(params: {
  workspaceDataDir: string;
  homeDir: string;
  dbScope?: DbScope;
}): string {
  return params.dbScope === "workspace"
    ? join(params.workspaceDataDir, "acode.db")
    : join(params.homeDir, "acode.db");
}

/**
 * Copies the legacy shared index into a newly separated per-workspace location, once.
 *
 * The copy is a whole-file copy: every row is already partitioned by `workspace_id`, so this is
 * lossless and keeps historical sessions queryable from the new file.
 */
export function migrateLegacyDb(params: { legacyPath: string; targetPath: string }): {
  migrated: boolean;
} {
  const { legacyPath, targetPath } = params;
  if (resolve(legacyPath) === resolve(targetPath)) return { migrated: false };
  if (existsSync(targetPath)) return { migrated: false };
  if (!existsSync(legacyPath)) return { migrated: false };
  try {
    mkdirSync(dirname(targetPath), { recursive: true });
    copyFileSync(legacyPath, targetPath);
    return { migrated: true };
  } catch {
    // A failed migration must not stop the agent from starting; it will begin with an empty index.
    return { migrated: false };
  }
}

function writeWorkspaceManifest(dataDir: string, manifest: WorkspaceManifest): void {
  const file = join(dataDir, WORKSPACE_MANIFEST_FILE);
  try {
    if (existsSync(file)) {
      const existing = JSON.parse(readFileSync(file, "utf8")) as WorkspaceManifest;
      // Keep the original createdAt so the manifest reflects first use, not latest open.
      if (existing.workspaceId === manifest.workspaceId) return;
    }
    writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  } catch {
    // Manifest is a discovery convenience only.
  }
}

/**
 * Lists workspace manifests under a home dir. Lets the GUI enumerate workspaces even when each
 * workspace keeps its own database (and is therefore not visible in the shared index).
 */
export function discoverWorkspaceManifests(homeDir: string): WorkspaceManifest[] {
  const root = join(resolve(homeDir), "workspaces");
  if (!existsSync(root)) return [];
  let entries: string[];
  try {
    entries = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const found: WorkspaceManifest[] = [];
  for (const name of entries) {
    const file = join(root, name, WORKSPACE_MANIFEST_FILE);
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as WorkspaceManifest;
      if (parsed?.workspaceId && parsed?.workspaceRoot) found.push(parsed);
    } catch {
      // Skip a corrupt manifest rather than failing discovery.
    }
  }
  return found;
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

export function createWorkspaceContext(
  workspaceRoot: string,
  homeDir: string,
  options: { dbScope?: DbScope } = {},
): WorkspaceContext {
  const normalizedRoot = resolve(workspaceRoot);
  const normalizedHome = resolve(homeDir);
  const workspaceId = computeWorkspaceId(normalizedRoot);
  const workspaceDataDir = join(normalizedHome, "workspaces", workspaceId);
  const sessionsDir = join(workspaceDataDir, "sessions");
  const scratchRootDir = join(workspaceDataDir, "scratch");

  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(scratchRootDir, { recursive: true });

  const dbPath = resolveWorkspaceDbPath({
    workspaceDataDir,
    homeDir: normalizedHome,
    dbScope: options.dbScope,
  });

  // With `workspace` scope each workspace owns its index; seed it from the legacy shared file so
  // switching scopes never drops history.
  if (options.dbScope === "workspace") {
    migrateLegacyDb({
      legacyPath: join(normalizedHome, "acode.db"),
      targetPath: dbPath,
    });
  }

  writeWorkspaceManifest(workspaceDataDir, {
    workspaceId,
    workspaceRoot: normalizedRoot,
    createdAt: new Date().toISOString(),
  });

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
