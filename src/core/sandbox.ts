import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { SandboxConfig } from "../config/types.js";

export type ResolvedSandboxBackend = "none" | "bwrap" | "seatbelt" | "docker";

export interface SandboxedSpawnSpec {
  file: string;
  args: string[];
  backend: ResolvedSandboxBackend;
  /** Sanitized environment variables to pass to spawn() when sandboxed */
  env?: Record<string, string>;
}

export interface SandboxProbeEnv {
  platform?: NodeJS.Platform;
  hasBinary?: (name: string) => boolean;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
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

function defaultHasBinary(name: string): boolean {
  const cached = binaryCache.get(name);
  if (cached !== undefined) return cached;
  const check = spawnSync("which", [name], { stdio: "ignore" });
  const available = check.status === 0;
  binaryCache.set(name, available);
  return available;
}

/**
 * Resolves the effective OS sandbox backend for the current platform and configuration.
 */
export function resolveSandboxBackend(
  config?: SandboxConfig,
  probe: SandboxProbeEnv = {},
): ResolvedSandboxBackend {
  const mode = config?.mode ?? "off";
  if (mode === "off") return "none";

  const platform = probe.platform ?? process.platform;
  const hasBinary = probe.hasBinary ?? defaultHasBinary;

  if (mode === "auto") {
    if (platform === "linux" && hasBinary("bwrap")) return "bwrap";
    if (platform === "darwin" && hasBinary("sandbox-exec")) return "seatbelt";
    if (hasBinary("docker")) return "docker";
    if (config?.failClosed) {
      throw new Error(
        `Sandbox mode "auto" enabled, but no supported sandbox binary (bwrap / sandbox-exec / docker) was found on ${platform}.`,
      );
    }
    return "none";
  }

  if (mode === "bwrap") {
    if (platform !== "linux" || !hasBinary("bwrap")) {
      if (config?.failClosed !== false) {
        throw new Error(
          `Sandbox mode "bwrap" requires Linux with bubblewrap (bwrap) installed on PATH.`,
        );
      }
      return "none";
    }
    return "bwrap";
  }

  if (mode === "seatbelt") {
    if (platform !== "darwin" || !hasBinary("sandbox-exec")) {
      if (config?.failClosed !== false) {
        throw new Error(`Sandbox mode "seatbelt" requires macOS with sandbox-exec available.`);
      }
      return "none";
    }
    return "seatbelt";
  }

  if (mode === "docker") {
    if (!hasBinary("docker")) {
      if (config?.failClosed !== false) {
        throw new Error(`Sandbox mode "docker" requires Docker CLI installed on PATH.`);
      }
      return "none";
    }
    return "docker";
  }

  return "none";
}

function escapeSbplString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Builds a minimal macOS Seatbelt (SBPL) policy allowing reads, restricting writes to
 * workspace + temp directories, and optionally blocking outbound network access.
 */
export function buildSeatbeltProfile(workspaceRoot: string, config?: SandboxConfig): string {
  const writableRoots = [
    resolve(workspaceRoot),
    "/tmp",
    "/private/tmp",
    "/var/folders",
    "/private/var/folders",
    ...(config?.extraWritablePaths ?? []).map((p) => resolve(workspaceRoot, p)),
  ];

  const writeRules = writableRoots
    .map((dir) => `  (subpath "${escapeSbplString(dir)}")`)
    .join("\n");

  const rules = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    "(allow file-write*",
    '  (literal "/dev/null")',
    '  (literal "/dev/tty")',
    writeRules,
    ")",
  ];

  if (!config?.allowNetwork) {
    rules.push("(deny network-outbound)");
  }

  return rules.join("\n");
}

/**
 * Wraps a shell command string in the configured OS-level sandbox (bwrap / seatbelt / docker)
 * or returns plain `bash -lc <command>` when sandbox is disabled.
 */
export function wrapCommandWithSandbox(
  command: string,
  workspaceRoot: string,
  config?: SandboxConfig,
  probe: SandboxProbeEnv = {},
): SandboxedSpawnSpec {
  const backend = resolveSandboxBackend(config, probe);
  const absWorkspace = resolve(workspaceRoot);

  if (backend === "none") {
    return {
      file: "bash",
      args: ["-lc", command],
      backend: "none",
    };
  }

  if (backend === "bwrap") {
    const userHome = resolve(probe.homeDir ?? homedir());
    const sanitizedEnv = buildSanitizedSandboxEnv(probe.env ?? process.env);

    const args: string[] = [
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
    ];

    // Mask host home directory so secrets (~/.ssh, ~/.aws, ~/.acode, ~/.bash_history, etc.)
    // are unreadable inside the sandbox; only the workspace (and explicit extra paths) are bound back.
    if (absWorkspace !== userHome) {
      args.push("--tmpfs", userHome);
    }

    args.push(
      "--bind",
      absWorkspace,
      absWorkspace,
      "--chdir",
      absWorkspace,
      "--unshare-user",
      "--disable-userns",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--cap-drop",
      "ALL",
      "--new-session",
      "--die-with-parent",
      "--clearenv",
    );

    for (const [k, v] of Object.entries(sanitizedEnv)) {
      args.push("--setenv", k, v);
    }

    for (const roPath of config?.extraReadOnlyPaths ?? []) {
      const abs = resolve(absWorkspace, roPath);
      args.push("--ro-bind", abs, abs);
    }
    for (const rwPath of config?.extraWritablePaths ?? []) {
      const abs = resolve(absWorkspace, rwPath);
      args.push("--bind", abs, abs);
    }
    if (!config?.allowNetwork) {
      args.push("--unshare-net");
    }
    args.push("--", "bash", "-lc", command);
    return { file: "bwrap", args, backend: "bwrap", env: sanitizedEnv };
  }

  if (backend === "seatbelt") {
    const sanitizedEnv = buildSanitizedSandboxEnv(probe.env ?? process.env);
    const profile = buildSeatbeltProfile(absWorkspace, config);
    return {
      file: "sandbox-exec",
      args: ["-p", profile, "bash", "-lc", command],
      backend: "seatbelt",
      env: sanitizedEnv,
    };
  }

  // docker
  const sanitizedEnv = buildSanitizedSandboxEnv(probe.env ?? process.env);
  const image = config?.dockerImage?.trim() || "node:22-slim";
  const args: string[] = [
    "run",
    "--rm",
    "-i",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "-v",
    `${absWorkspace}:${absWorkspace}`,
    "-w",
    absWorkspace,
  ];
  for (const roPath of config?.extraReadOnlyPaths ?? []) {
    const abs = resolve(absWorkspace, roPath);
    args.push("-v", `${abs}:${abs}:ro`);
  }
  for (const rwPath of config?.extraWritablePaths ?? []) {
    const abs = resolve(absWorkspace, rwPath);
    args.push("-v", `${abs}:${abs}`);
  }
  if (!config?.allowNetwork) {
    args.push("--network", "none");
  }
  args.push(image, "bash", "-lc", command);
  return { file: "docker", args, backend: "docker", env: sanitizedEnv };
}
