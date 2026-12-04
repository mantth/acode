import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import type { SandboxConfig } from "../config/types.js";

export type ResolvedSandboxBackend = "none" | "bwrap" | "seatbelt" | "docker";

export interface SandboxedSpawnSpec {
  file: string;
  args: string[];
  backend: ResolvedSandboxBackend;
}

export interface SandboxProbeEnv {
  platform?: NodeJS.Platform;
  hasBinary?: (name: string) => boolean;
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
      "--bind",
      absWorkspace,
      absWorkspace,
      "--chdir",
      absWorkspace,
      "--unshare-pid",
      "--die-with-parent",
    ];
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
    return { file: "bwrap", args, backend: "bwrap" };
  }

  if (backend === "seatbelt") {
    const profile = buildSeatbeltProfile(absWorkspace, config);
    return {
      file: "sandbox-exec",
      args: ["-p", profile, "bash", "-lc", command],
      backend: "seatbelt",
    };
  }

  // docker
  const image = config?.dockerImage?.trim() || "node:22-slim";
  const args: string[] = [
    "run",
    "--rm",
    "-i",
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
  return { file: "docker", args, backend: "docker" };
}
