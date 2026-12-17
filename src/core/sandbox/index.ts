import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { SandboxConfig } from "../../config/types.js";
import {
  defaultHasBinary,
  type HostShellSpec,
  type ResolvedSandboxBackend,
  resolveSandboxLimits,
  type SandboxedSpawnSpec,
  type SandboxProbeEnv,
} from "./common.js";
import { wrapWithMacosSeatbelt } from "./darwin.js";
import { wrapWithDocker } from "./docker.js";
import { wrapWithLinuxBwrap } from "./linux.js";
import {
  MXC_INSTALL_HINT,
  resolveMxcExecForConfig,
  resolveWindowsHostShell,
  toMxcPath,
  wrapWithWindowsMxc,
} from "./windows.js";

export {
  buildSanitizedSandboxEnv,
  buildUlimitPrefix,
  DEFAULT_SANDBOX_LIMITS,
  type HostShellKind,
  type HostShellSpec,
  mergeSandboxReadOnlyPaths,
  type ResolvedSandboxBackend,
  resolveSandboxLimits,
  type SandboxedSpawnSpec,
  type SandboxProbeEnv,
} from "./common.js";
export { buildSeatbeltProfile, wrapWithMacosSeatbelt } from "./darwin.js";
export { wrapWithDocker } from "./docker.js";
export {
  buildSeccompFilterBpf,
  closeFdSafely,
  openSeccompFilterFd,
  wrapWithLinuxBwrap,
} from "./linux.js";
export {
  acquireMxcVirtualDrive,
  buildMxcEnv,
  buildMxcPolicy,
  cleanPowerShellClixml,
  detectMxcSandboxBlock,
  encodePowerShellCommand,
  findWindowsGitBash,
  findWindowsPwsh,
  MXC_EXEC_FILENAME,
  MXC_INSTALL_HINT,
  type MxcPolicyInput,
  type MxcSandboxBlockDetection,
  mxcExecCandidates,
  resolveMxcExecForConfig,
  resolveMxcExecPath,
  resolveWindowsHostShell,
  rewriteMxcVirtualDrivePaths,
  stripAnsiSequences,
  toMxcPath,
  wrapWithWindowsMxc,
} from "./windows.js";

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
    // MXC is a native Windows boundary with no VM or container runtime behind it, so it beats
    // docker (a whole Desktop VM) whenever the SDK is installed.
    if (platform === "win32" && resolveMxcExecForConfig(config, probe)) return "mxc";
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

  if (mode === "mxc") {
    if (platform !== "win32" || !resolveMxcExecForConfig(config, probe)) {
      if (config?.failClosed !== false) {
        throw new Error(`Sandbox mode "mxc" requires Windows and the MXC SDK. ${MXC_INSTALL_HINT}`);
      }
      return "none";
    }
    return "mxc";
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

/**
 * Resolves the native host shell for running commands without an OS sandbox.
 * On Windows, avoids bare `bash` (which launches WSL's System32\bash.exe) and instead
 * prefers Git Bash (native Windows POSIX shell) or falls back to PowerShell.
 */
export function resolveHostShell(command: string, probe: SandboxProbeEnv = {}): HostShellSpec {
  const platform = probe.platform ?? process.platform;
  const env = probe.env ?? process.env;
  const hasBinary = probe.hasBinary ?? defaultHasBinary;
  const fileExists = probe.fileExists ?? existsSync;

  const explicitShell = env.ACODE_SHELL?.trim();
  if (explicitShell) {
    const lower = explicitShell.toLowerCase();
    if (
      lower.endsWith("pwsh") ||
      lower.endsWith("pwsh.exe") ||
      lower.endsWith("powershell") ||
      lower.endsWith("powershell.exe")
    ) {
      return {
        file: explicitShell,
        args: ["-NoLogo", "-NoProfile", "-Command", command],
        kind: "powershell",
      };
    }
    if (lower.endsWith("cmd") || lower.endsWith("cmd.exe")) {
      return {
        file: explicitShell,
        args: ["/d", "/s", "/c", command],
        kind: "cmd",
      };
    }
    return {
      file: explicitShell,
      args: [platform === "win32" ? "-c" : "-lc", command],
      kind: platform === "win32" ? "git-bash" : "bash",
    };
  }

  if (platform !== "win32") {
    return {
      file: "bash",
      args: ["-lc", command],
      kind: "bash",
    };
  }

  return resolveWindowsHostShell(command, env, hasBinary, fileExists);
}

/**
 * Wraps a shell command string in the configured OS-level sandbox (bwrap / seatbelt / mxc / docker)
 * or returns the native host shell when sandbox is disabled.
 */
export function wrapCommandWithSandbox(
  command: string,
  workspaceRoot: string,
  config?: SandboxConfig,
  probe: SandboxProbeEnv = {},
): SandboxedSpawnSpec {
  const backend = resolveSandboxBackend(config, probe);
  const absWorkspace = /^[a-zA-Z]:[\\/]/.test(workspaceRoot)
    ? toMxcPath(workspaceRoot)
    : resolve(workspaceRoot);

  if (backend === "none") {
    const shell = resolveHostShell(command, probe);
    return {
      file: shell.file,
      args: shell.args,
      backend: "none",
    };
  }

  const limits = resolveSandboxLimits(config?.limits);

  if (backend === "bwrap") {
    return wrapWithLinuxBwrap({ command, absWorkspace, config, limits, probe });
  }

  if (backend === "seatbelt") {
    return wrapWithMacosSeatbelt({ command, absWorkspace, config, limits, probe });
  }

  if (backend === "mxc") {
    return wrapWithWindowsMxc({ command, absWorkspace, config, limits, probe });
  }

  return wrapWithDocker({ command, absWorkspace, config, limits, probe });
}
