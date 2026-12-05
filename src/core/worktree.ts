import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

export interface GitRepoInfo {
  isGitRepo: boolean;
  gitRoot: string | null;
  branch: string | null;
  headCommit: string | null;
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  baseBranch: string | null;
  headCommit: string;
  createdAt: string;
}

export interface WorktreeListItem {
  path: string;
  head: string;
  branch: string | null;
  isMain: boolean;
  bare?: boolean;
  detached?: boolean;
}

export interface WorktreeStatusSummary {
  path: string;
  branch: string | null;
  baseBranch: string | null;
  exists: boolean;
  dirtyCount: number;
  aheadCount: number;
  changedFiles: string[];
}

export interface MergeWorktreeResult {
  merged: boolean;
  branch: string;
  targetBranch: string | null;
  summary: string;
}

export interface CreateWorktreeOptions {
  /** Path inside the main git repository (usually workspace.workspaceRoot) */
  repoRoot: string;
  /** Directory under which worktrees are stored (e.g. join(workspaceDataDir, "worktrees")) */
  worktreesBaseDir: string;
  /** Optional short label used for folder and branch name */
  label?: string;
  /** Optional explicit branch name (defaults to acode/<slug>) */
  branch?: string;
  /** Optional base commit/ref (defaults to HEAD) */
  baseRef?: string;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function tryRunGit(cwd: string, args: string[]): string | null {
  try {
    return runGit(cwd, args);
  } catch {
    return null;
  }
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "agent";
}

/**
 * Inspects whether `dir` is inside a git repository and returns its root, branch, and HEAD commit.
 */
export function inspectGitRepo(dir: string): GitRepoInfo {
  const absDir = resolve(dir);
  if (!existsSync(absDir)) {
    return { isGitRepo: false, gitRoot: null, branch: null, headCommit: null };
  }

  const gitRoot = tryRunGit(absDir, ["rev-parse", "--show-toplevel"]);
  if (!gitRoot) {
    return { isGitRepo: false, gitRoot: null, branch: null, headCommit: null };
  }

  const branch =
    tryRunGit(absDir, ["symbolic-ref", "--short", "HEAD"]) ??
    tryRunGit(absDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const headCommit = tryRunGit(absDir, ["rev-parse", "--short", "HEAD"]);

  return {
    isGitRepo: true,
    gitRoot: resolve(gitRoot),
    branch: branch && branch !== "HEAD" ? branch : null,
    headCommit,
  };
}

/**
 * Creates a new isolated git worktree + branch under `worktreesBaseDir`.
 */
export function createGitWorktree(options: CreateWorktreeOptions): WorktreeInfo {
  const repoInfo = inspectGitRepo(options.repoRoot);
  if (!repoInfo.isGitRepo || !repoInfo.gitRoot) {
    throw new Error(`Directory "${options.repoRoot}" is not a git repository.`);
  }
  if (!repoInfo.headCommit) {
    throw new Error(
      `Git repository "${repoInfo.gitRoot}" has no commits yet. Create an initial commit before using git worktree.`,
    );
  }

  mkdirSync(options.worktreesBaseDir, { recursive: true });

  const suffix = randomUUID().slice(0, 8);
  const slug = `${sanitizeSlug(options.label ?? "session")}-${suffix}`;
  const branch = options.branch?.trim() || `acode/${slug}`;
  const worktreePath = resolve(options.worktreesBaseDir, slug);
  const baseRef = options.baseRef?.trim() || "HEAD";

  try {
    runGit(repoInfo.gitRoot, ["worktree", "add", "-b", branch, worktreePath, baseRef]);
  } catch (err) {
    const detail =
      err instanceof Error && "stderr" in err
        ? String((err as { stderr?: unknown }).stderr ?? err.message).trim()
        : err instanceof Error
          ? err.message
          : String(err);
    throw new Error(`Failed to create git worktree (${branch}): ${detail}`);
  }

  const headCommit =
    tryRunGit(worktreePath, ["rev-parse", "--short", "HEAD"]) ?? repoInfo.headCommit;

  return {
    path: worktreePath,
    branch,
    baseBranch: repoInfo.branch,
    headCommit,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Lists all worktrees registered in the git repository containing `repoRoot`.
 */
export function listGitWorktrees(repoRoot: string): WorktreeListItem[] {
  const repoInfo = inspectGitRepo(repoRoot);
  if (!repoInfo.isGitRepo || !repoInfo.gitRoot) return [];

  const raw = tryRunGit(repoInfo.gitRoot, ["worktree", "list", "--porcelain"]);
  if (!raw) return [];

  const items: WorktreeListItem[] = [];
  const blocks = raw.split(/\r?\n\r?\n/);

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block?.trim()) continue;

    let wtPath = "";
    let head = "";
    let branch: string | null = null;
    let bare = false;
    let detached = false;

    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        wtPath = resolve(line.slice("worktree ".length).trim());
      } else if (line.startsWith("HEAD ")) {
        head = line.slice("HEAD ".length).trim().slice(0, 12);
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "bare") {
        bare = true;
      } else if (line === "detached") {
        detached = true;
      }
    }

    if (wtPath) {
      items.push({
        path: wtPath,
        head,
        branch,
        isMain: i === 0 || wtPath === repoInfo.gitRoot,
        bare: bare || undefined,
        detached: detached || undefined,
      });
    }
  }

  return items;
}

/**
 * Finds the registered worktree currently checked out on `branch`, if any.
 */
export function findWorktreeByBranch(
  repoRoot: string,
  branch: string,
): WorktreeListItem | undefined {
  return listGitWorktrees(repoRoot).find((item) => item.branch === branch);
}

/**
 * Summarizes the working-tree status and commit count ahead of `baseBranch` for a git worktree.
 */
export function getWorktreeStatus(
  worktreePath: string,
  baseBranch?: string | null,
): WorktreeStatusSummary {
  const absPath = resolve(worktreePath);
  if (!existsSync(absPath)) {
    return {
      path: absPath,
      branch: null,
      baseBranch: baseBranch ?? null,
      exists: false,
      dirtyCount: 0,
      aheadCount: 0,
      changedFiles: [],
    };
  }

  const branch =
    tryRunGit(absPath, ["symbolic-ref", "--short", "HEAD"]) ??
    tryRunGit(absPath, ["rev-parse", "--abbrev-ref", "HEAD"]);

  const porcelain = tryRunGit(absPath, ["status", "--porcelain"]) ?? "";
  const changedFiles = porcelain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.slice(3).trim() || line)
    .slice(0, 30);

  let aheadCount = 0;
  if (baseBranch) {
    const revCount = tryRunGit(absPath, ["rev-list", "--count", `${baseBranch}..HEAD`]);
    if (revCount) {
      const parsed = Number.parseInt(revCount, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        aheadCount = parsed;
      }
    }
  }

  return {
    path: absPath,
    branch: branch && branch !== "HEAD" ? branch : null,
    baseBranch: baseBranch ?? null,
    exists: true,
    dirtyCount: changedFiles.length,
    aheadCount,
    changedFiles,
  };
}

export interface MergeVerifyContext {
  repoRoot: string;
  branch: string;
  /** Path of the worktree checked out on `branch`, when one is registered */
  worktreePath: string | null;
}

export interface MergeVerifyResult {
  ok: boolean;
  summary: string;
}

export interface MergeWorktreeOptions {
  /**
   * Pre-merge gate. When it resolves to `{ ok: false }` the merge is refused and the
   * main branch is left untouched (used to enforce the self-check suite before merge).
   */
  verify?: (ctx: MergeVerifyContext) => MergeVerifyResult | Promise<MergeVerifyResult>;
  /**
   * Refuse to merge when the worktree still has uncommitted changes (default: true).
   * Without this guard an agent that edited files but never committed would "merge"
   * successfully while contributing nothing.
   */
  requireCleanWorktree?: boolean;
}

/**
 * Merges a worktree branch into the main workspace's current branch.
 * Rejects cleanly if the main workspace has uncommitted changes, the worktree has
 * uncommitted changes, a pre-merge verify gate fails, or merge conflicts occur.
 */
export async function mergeGitWorktree(
  repoRoot: string,
  branch: string,
  options: MergeWorktreeOptions = {},
): Promise<MergeWorktreeResult> {
  const repoInfo = inspectGitRepo(repoRoot);
  if (!repoInfo.isGitRepo || !repoInfo.gitRoot) {
    throw new Error(`Directory "${repoRoot}" is not a git repository.`);
  }

  const mainDirty = tryRunGit(repoInfo.gitRoot, ["status", "--porcelain"]);
  if (mainDirty) {
    throw new Error(
      "Main workspace has uncommitted changes. Commit or stash them before merging a worktree branch.",
    );
  }

  const worktree = findWorktreeByBranch(repoInfo.gitRoot, branch);
  const worktreePath = worktree?.path ?? null;

  if (options.requireCleanWorktree !== false && worktreePath && existsSync(worktreePath)) {
    const worktreeDirty = tryRunGit(worktreePath, ["status", "--porcelain"]);
    if (worktreeDirty) {
      const changed = worktreeDirty
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(0, 10)
        .map((line) => line.slice(3).trim() || line);
      throw new Error(
        `Worktree for "${branch}" has uncommitted changes (${changed.length} file(s): ${changed.join(", ")}). Commit them inside the worktree before merging, otherwise the changes would be silently dropped.`,
      );
    }
  }

  if (options.verify) {
    const verdict = await options.verify({
      repoRoot: repoInfo.gitRoot,
      branch,
      worktreePath,
    });
    if (!verdict.ok) {
      throw new Error(`Merge gate refused "${branch}": ${verdict.summary}`);
    }
  }

  try {
    const output = runGit(repoInfo.gitRoot, ["merge", "--no-edit", branch]);
    return {
      merged: true,
      branch,
      targetBranch: repoInfo.branch,
      summary: output || `Merged ${branch} into ${repoInfo.branch ?? "HEAD"}`,
    };
  } catch (err) {
    // Abort conflicted merge so main workspace stays clean
    tryRunGit(repoInfo.gitRoot, ["merge", "--abort"]);
    const detail =
      err instanceof Error && "stderr" in err
        ? String((err as { stderr?: unknown }).stderr ?? err.message).trim()
        : err instanceof Error
          ? err.message
          : String(err);
    throw new Error(`Merge conflict or error merging "${branch}": ${detail}`);
  }
}

/**
 * Removes a git worktree and optionally deletes its associated branch.
 */
export function removeGitWorktree(
  repoRoot: string,
  worktreePath: string,
  options?: { branch?: string | null; deleteBranch?: boolean; force?: boolean },
): void {
  const repoInfo = inspectGitRepo(repoRoot);
  const absWorktree = resolve(worktreePath);

  if (repoInfo.isGitRepo && repoInfo.gitRoot) {
    const args = ["worktree", "remove"];
    if (options?.force !== false) {
      args.push("--force");
    }
    args.push(absWorktree);
    const res = tryRunGit(repoInfo.gitRoot, args);
    if (res === null && existsSync(absWorktree)) {
      rmSync(absWorktree, { recursive: true, force: true });
      tryRunGit(repoInfo.gitRoot, ["worktree", "prune"]);
    }

    if (options?.deleteBranch && options.branch) {
      tryRunGit(repoInfo.gitRoot, ["branch", "-D", options.branch]);
    }
  } else if (existsSync(absWorktree)) {
    rmSync(absWorktree, { recursive: true, force: true });
  }
}
