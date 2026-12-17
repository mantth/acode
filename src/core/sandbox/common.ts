import { spawnSync } from "node:child_process";
import type { SandboxConfig, SandboxLimitsConfig } from "../../config/types.js";

export const DEFAULT_SANDBOX_LIMITS: SandboxLimitsConfig = {
  memoryMb: 2048,
  cpuSeconds: 120,
  maxPids: 256,
  maxFileSizeMb: 128,
  maxOpenFiles: 1024,
  tmpfsSizeMb: 256,
  dockerCpus: 2,
};

export function resolveSandboxLimits(limits?: Partial<SandboxLimitsConfig>): SandboxLimitsConfig {
  return {
    memoryMb: limits?.memoryMb ?? DEFAULT_SANDBOX_LIMITS.memoryMb,
    cpuSeconds: limits?.cpuSeconds ?? DEFAULT_SANDBOX_LIMITS.cpuSeconds,
    maxPids: limits?.maxPids ?? DEFAULT_SANDBOX_LIMITS.maxPids,
    maxFileSizeMb: limits?.maxFileSizeMb ?? DEFAULT_SANDBOX_LIMITS.maxFileSizeMb,
    maxOpenFiles: limits?.maxOpenFiles ?? DEFAULT_SANDBOX_LIMITS.maxOpenFiles,
    tmpfsSizeMb: limits?.tmpfsSizeMb ?? DEFAULT_SANDBOX_LIMITS.tmpfsSizeMb,
    dockerCpus: limits?.dockerCpus ?? DEFAULT_SANDBOX_LIMITS.dockerCpus,
  };
}

/**
 * Builds bash `ulimit` lines enforcing hard+soft kernel rlimits before running the command.
 * Falls back silently only when an outer host/container hard limit is already stricter.
 */
export function buildUlimitPrefix(limits?: Partial<SandboxLimitsConfig>): string {
  const effective = resolveSandboxLimits(limits);
  const lines: string[] = ["ulimit -SHc 0 2>/dev/null || true"];
  if (effective.cpuSeconds > 0) {
    lines.push(`ulimit -SHt ${effective.cpuSeconds} 2>/dev/null || true`);
  }
  if (effective.maxFileSizeMb > 0) {
    lines.push(`ulimit -SHf ${effective.maxFileSizeMb * 1024} 2>/dev/null || true`);
  }
  if (effective.maxOpenFiles > 0) {
    lines.push(`ulimit -SHn ${effective.maxOpenFiles} 2>/dev/null || true`);
  }
  if (effective.maxPids > 0) {
    lines.push(`ulimit -SHu ${effective.maxPids} 2>/dev/null || true`);
  }
  if (effective.memoryMb > 0) {
    lines.push(`ulimit -SHv ${effective.memoryMb * 1024} 2>/dev/null || true`);
  }
  return `${lines.join("\n")}\n`;
}

export type ResolvedSandboxBackend = "none" | "bwrap" | "seatbelt" | "docker" | "mxc";

export interface SandboxedSpawnSpec {
  file: string;
  args: string[];
  backend: ResolvedSandboxBackend;
  /** Optional overridden working directory for spawn() (e.g. Windows subst virtual drive root) */
  cwd?: string;
  /** Sanitized environment variables to pass to spawn() when sandboxed */
  env?: Record<string, string>;
  /** Compiled Linux cBPF seccomp filter to pass on FD 3 when using bwrap --seccomp 3 */
  seccompBpf?: Buffer;
  /** Optional cleanup callback invoked after the spawned command finishes (e.g. unsubst drive) */
  cleanup?: () => void;
  /** Optional output rewriter (e.g. translating ephemeral Windows subst drive paths back to workspaceRoot) */
  rewriteOutput?: (text: string) => string;
}

export interface SandboxProbeEnv {
  platform?: NodeJS.Platform;
  arch?: string;
  hasBinary?: (name: string) => boolean;
  fileExists?: (filePath: string) => boolean;
  hasSystemdUserScope?: () => boolean;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional persistent temp directory (e.g. session scratchDir) to bind as TEMP/TMP inside Windows MXC */
  tempDir?: string;
  /** Resolves the Windows `wxc-exec.exe` shipped by @microsoft/mxc-sdk (MXC backend) */
  resolveMxcExec?: () => string | undefined;
  /** Test hook for Windows `subst <drive>: <target>` virtual drive creation */
  substDrive?: (driveLetter: string, targetPath: string) => boolean;
  /** Test hook for Windows `subst <drive>: /D` virtual drive cleanup */
  unsubstDrive?: (driveLetter: string) => void;
}

export type HostShellKind = "bash" | "git-bash" | "powershell" | "cmd";

export interface HostShellSpec {
  file: string;
  args: string[];
  kind: HostShellKind;
}

const SAFE_SANDBOX_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "TMPDIR",
  "TZ",
  "CI",
] as const;

/**
 * Returns a strict allowlist of non-secret environment variables for sandboxed child processes.
 * Prevents leaking API keys (OPENAI_API_KEY, ANTHROPIC_API_KEY, etc.) via `env` or `/proc/1/environ`.
 */
export function buildSanitizedSandboxEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const sanitized: Record<string, string> = { PAGER: "cat" };
  for (const key of SAFE_SANDBOX_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value === "string" && value.length > 0) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

const binaryCache = new Map<string, boolean>();

export function defaultHasBinary(name: string): boolean {
  const cached = binaryCache.get(name);
  if (cached !== undefined) return cached;
  const cmd = process.platform === "win32" ? "where" : "which";
  const check = spawnSync(cmd, [name], { stdio: "ignore", windowsHide: true });
  const available = check.status === 0;
  binaryCache.set(name, available);
  return available;
}

export function mergeSandboxReadOnlyPaths(
  config: SandboxConfig | undefined,
  extraPaths?: string[],
): SandboxConfig | undefined {
  if (!config || !extraPaths || extraPaths.length === 0) return config;
  const cleaned = extraPaths.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length === 0) return config;
  return {
    ...config,
    extraReadOnlyPaths: [...new Set([...(config.extraReadOnlyPaths ?? []), ...cleaned])],
  };
}
