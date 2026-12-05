import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SandboxConfig, SandboxLimitsConfig } from "../config/types.js";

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

export type ResolvedSandboxBackend = "none" | "bwrap" | "seatbelt" | "docker";

export interface SandboxedSpawnSpec {
  file: string;
  args: string[];
  backend: ResolvedSandboxBackend;
  /** Sanitized environment variables to pass to spawn() when sandboxed */
  env?: Record<string, string>;
  /** Compiled Linux cBPF seccomp filter to pass on FD 3 when using bwrap --seccomp 3 */
  seccompBpf?: Buffer;
}

export interface SandboxProbeEnv {
  platform?: NodeJS.Platform;
  arch?: string;
  hasBinary?: (name: string) => boolean;
  fileExists?: (filePath: string) => boolean;
  hasSystemdUserScope?: () => boolean;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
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
let systemdUserScopeCache: boolean | undefined;

function defaultHasBinary(name: string): boolean {
  const cached = binaryCache.get(name);
  if (cached !== undefined) return cached;
  const cmd = process.platform === "win32" ? "where" : "which";
  const check = spawnSync(cmd, [name], { stdio: "ignore", windowsHide: true });
  const available = check.status === 0;
  binaryCache.set(name, available);
  return available;
}

function defaultHasSystemdUserScope(): boolean {
  if (systemdUserScopeCache !== undefined) return systemdUserScopeCache;
  if (process.platform !== "linux" || !defaultHasBinary("systemd-run")) {
    systemdUserScopeCache = false;
    return false;
  }
  const check = spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--", "true"], {
    stdio: "ignore",
    timeout: 3000,
  });
  systemdUserScopeCache = check.status === 0;
  return systemdUserScopeCache;
}

// High-risk Linux syscalls blocked inside bwrap via cBPF seccomp filter (SECCOMP_RET_ERRNO | EPERM)
const BLOCKED_SYSCALLS_X64 = [
  101, // ptrace
  103, // syslog
  155, // pivot_root
  161, // chroot
  163, // acct
  165, // mount
  166, // umount2
  167, // swapon
  168, // swapoff
  169, // reboot
  175, // init_module
  176, // delete_module
  179, // quotactl
  246, // kexec_load
  248, // add_key
  249, // request_key
  250, // keyctl
  272, // unshare
  298, // perf_event_open
  304, // open_by_handle_at
  308, // setns
  310, // process_vm_readv
  311, // process_vm_writev
  313, // finit_module
  320, // kexec_file_load
  321, // bpf
  323, // userfaultfd
  425, // io_uring_setup
  426, // io_uring_enter
  427, // io_uring_register
  428, // open_tree
  429, // move_mount
  430, // fsopen
  431, // fsconfig
  432, // fsmount
  433, // fspick
  442, // mount_setattr
] as const;

const BLOCKED_SYSCALLS_ARM64 = [
  39, // umount2
  40, // mount
  41, // pivot_root
  51, // chroot
  60, // quotactl
  89, // acct
  97, // unshare
  104, // kexec_load
  105, // init_module
  106, // delete_module
  116, // syslog
  117, // ptrace
  142, // reboot
  217, // add_key
  218, // request_key
  219, // keyctl
  224, // swapon
  225, // swapoff
  241, // perf_event_open
  265, // open_by_handle_at
  268, // setns
  270, // process_vm_readv
  271, // process_vm_writev
  273, // finit_module
  280, // bpf
  282, // userfaultfd
  294, // kexec_file_load
  425, // io_uring_setup
  426, // io_uring_enter
  427, // io_uring_register
  428, // open_tree
  429, // move_mount
  430, // fsopen
  431, // fsconfig
  432, // fsmount
  433, // fspick
  442, // mount_setattr
] as const;

/**
 * Compiles a minimal Linux cBPF seccomp filter (struct sock_filter[]) that blocks
 * high-risk kernel syscalls with EPERM and rejects non-native syscall ABIs (e.g. i386 on x64).
 */
export function buildSeccompFilterBpf(arch: string = process.arch): Buffer | null {
  let auditArch: number;
  let blocked: readonly number[];
  if (arch === "x64") {
    auditArch = 0xc000003e; // AUDIT_ARCH_X86_64
    blocked = BLOCKED_SYSCALLS_X64;
  } else if (arch === "arm64") {
    auditArch = 0xc00000b7; // AUDIT_ARCH_AARCH64
    blocked = BLOCKED_SYSCALLS_ARM64;
  } else {
    return null;
  }

  const BPF_LD_W_ABS = 0x20;
  const BPF_JMP_JEQ_K = 0x15;
  const BPF_RET_K = 0x06;
  const SECCOMP_RET_ALLOW = 0x7fff0000;
  const SECCOMP_RET_EPERM = 0x00050001; // SECCOMP_RET_ERRNO | EPERM(1)

  const instructions: Array<[number, number, number, number]> = [
    [BPF_LD_W_ABS, 0, 0, 4], // load seccomp_data.arch
    [BPF_JMP_JEQ_K, 1, 0, auditArch], // if arch == native, skip EPERM
    [BPF_RET_K, 0, 0, SECCOMP_RET_EPERM], // reject foreign ABI
    [BPF_LD_W_ABS, 0, 0, 0], // load seccomp_data.nr
  ];

  const n = blocked.length;
  for (let i = 0; i < n; i++) {
    const nr = blocked[i] ?? 0;
    instructions.push([BPF_JMP_JEQ_K, n - i, 0, nr]);
  }
  instructions.push([BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW]);
  instructions.push([BPF_RET_K, 0, 0, SECCOMP_RET_EPERM]);

  const buf = Buffer.alloc(instructions.length * 8);
  for (let i = 0; i < instructions.length; i++) {
    const inst = instructions[i];
    if (!inst) continue;
    const offset = i * 8;
    buf.writeUInt16LE(inst[0], offset);
    buf.writeUInt8(inst[1], offset + 2);
    buf.writeUInt8(inst[2], offset + 3);
    buf.writeUInt32LE(inst[3] >>> 0, offset + 4);
  }
  return buf;
}

/**
 * Opens a read-only file descriptor containing the compiled cBPF seccomp filter
 * for passing to `bwrap --seccomp 3`. Caller must close the FD after `spawn()`.
 */
export function openSeccompFilterFd(bpf: Buffer): number {
  const filterPath = join(tmpdir(), `acode-seccomp-${process.arch}-v1.bpf`);
  if (!existsSync(filterPath)) {
    writeFileSync(filterPath, bpf, { mode: 0o600 });
  }
  return openSync(filterPath, "r");
}

export function closeFdSafely(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {
    // ignore already-closed fd
  }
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

function isWindowsWslBashPath(filePath: string): boolean {
  const normalized = filePath.replace(/\//g, "\\").toLowerCase();
  return (
    normalized.includes("\\windows\\system32\\bash.exe") ||
    normalized.includes("\\windows\\sysnative\\bash.exe") ||
    normalized.includes("\\windowsapps\\")
  );
}

function findWindowsGitBash(
  env: NodeJS.ProcessEnv,
  fileExists: (filePath: string) => boolean,
): string | undefined {
  const candidates: string[] = [];
  const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const localAppData = env.LOCALAPPDATA;

  candidates.push(
    `${programFiles}\\Git\\bin\\bash.exe`,
    `${programFiles}\\Git\\usr\\bin\\bash.exe`,
    `${programFilesX86}\\Git\\bin\\bash.exe`,
    `${programFilesX86}\\Git\\usr\\bin\\bash.exe`,
  );
  if (localAppData) {
    candidates.push(
      `${localAppData}\\Programs\\Git\\bin\\bash.exe`,
      `${localAppData}\\Programs\\Git\\usr\\bin\\bash.exe`,
    );
  }

  const pathEnv = env.PATH ?? env.Path ?? "";
  for (const rawDir of pathEnv.split(";")) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    const cleaned = dir.replace(/[\\/]+$/, "");
    const candidate = `${cleaned}\\bash.exe`;
    if (!isWindowsWslBashPath(candidate)) {
      candidates.push(candidate);
    }
  }

  for (const candidate of candidates) {
    if (!isWindowsWslBashPath(candidate) && fileExists(candidate)) {
      return candidate;
    }
  }
  return undefined;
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

  const gitBash = findWindowsGitBash(env, fileExists);
  if (gitBash) {
    return {
      file: gitBash,
      args: ["-c", command],
      kind: "git-bash",
    };
  }

  if (hasBinary("pwsh")) {
    return {
      file: "pwsh",
      args: ["-NoLogo", "-NoProfile", "-Command", command],
      kind: "powershell",
    };
  }

  return {
    file: "powershell.exe",
    args: ["-NoLogo", "-NoProfile", "-Command", command],
    kind: "powershell",
  };
}

/**
 * Wraps a shell command string in the configured OS-level sandbox (bwrap / seatbelt / docker)
 * or returns the native host shell when sandbox is disabled.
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
    const shell = resolveHostShell(command, probe);
    return {
      file: shell.file,
      args: shell.args,
      backend: "none",
    };
  }

  const limits = resolveSandboxLimits(config?.limits);

  if (backend === "bwrap") {
    const userHome = resolve(probe.homeDir ?? homedir());
    const sanitizedEnv = buildSanitizedSandboxEnv(probe.env ?? process.env);
    const seccompBpf = buildSeccompFilterBpf(probe.arch ?? process.arch) ?? undefined;
    const shmSizeMb = limits.tmpfsSizeMb > 0 ? Math.min(64, limits.tmpfsSizeMb) : 64;

    const bwrapArgs: string[] = [
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--size",
      String(shmSizeMb * 1024 * 1024),
      "--tmpfs",
      "/dev/shm",
      "--proc",
      "/proc",
    ];

    if (limits.tmpfsSizeMb > 0) {
      bwrapArgs.push("--size", String(limits.tmpfsSizeMb * 1024 * 1024));
    }
    bwrapArgs.push("--tmpfs", "/tmp");

    // Mask host home directory so secrets (~/.ssh, ~/.aws, ~/.acode, ~/.bash_history, etc.)
    // are unreadable inside the sandbox; only the workspace (and explicit extra paths) are bound back.
    if (absWorkspace !== userHome) {
      // Cap masked home tmpfs to 16 MB to prevent tmpfs memory exhaustion
      bwrapArgs.push("--size", String(16 * 1024 * 1024), "--tmpfs", userHome);
    }

    bwrapArgs.push(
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

    if (seccompBpf) {
      bwrapArgs.push("--seccomp", "3");
    }

    for (const [k, v] of Object.entries(sanitizedEnv)) {
      bwrapArgs.push("--setenv", k, v);
    }

    for (const roPath of config?.extraReadOnlyPaths ?? []) {
      const abs = resolve(absWorkspace, roPath);
      bwrapArgs.push("--ro-bind", abs, abs);
    }
    for (const rwPath of config?.extraWritablePaths ?? []) {
      const abs = resolve(absWorkspace, rwPath);
      bwrapArgs.push("--bind", abs, abs);
    }
    if (!config?.allowNetwork) {
      bwrapArgs.push("--unshare-net");
    }
    const guardedCommand = `${buildUlimitPrefix(limits)}${command}`;
    bwrapArgs.push("--", "bash", "-lc", guardedCommand);

    // Wrap with systemd-run --user --scope when available to enforce real cgroup v2 aggregate limits
    const useSystemdScope = (probe.hasSystemdUserScope ?? defaultHasSystemdUserScope)();
    if (useSystemdScope) {
      const sdArgs: string[] = ["--user", "--scope", "--quiet"];
      if (limits.memoryMb > 0) {
        sdArgs.push("-p", `MemoryMax=${limits.memoryMb}M`, "-p", "MemorySwapMax=0");
      }
      if (limits.maxPids > 0) {
        sdArgs.push("-p", `TasksMax=${limits.maxPids}`);
      }
      if (limits.dockerCpus > 0) {
        sdArgs.push("-p", `CPUQuota=${Math.max(1, Math.round(limits.dockerCpus * 100))}%`);
      }
      sdArgs.push("--", "bwrap", ...bwrapArgs);
      // Note: systemd-run needs DBUS_SESSION_BUS_ADDRESS / XDG_RUNTIME_DIR in its own outer env to talk to user systemd;
      // bwrap's --clearenv + --setenv still strips everything before the sandboxed command runs.
      const sdEnv: Record<string, string> = { ...sanitizedEnv };
      const srcEnv = probe.env ?? process.env;
      if (srcEnv.XDG_RUNTIME_DIR) sdEnv.XDG_RUNTIME_DIR = srcEnv.XDG_RUNTIME_DIR;
      if (srcEnv.DBUS_SESSION_BUS_ADDRESS) {
        sdEnv.DBUS_SESSION_BUS_ADDRESS = srcEnv.DBUS_SESSION_BUS_ADDRESS;
      }
      return { file: "systemd-run", args: sdArgs, backend: "bwrap", env: sdEnv, seccompBpf };
    }

    return { file: "bwrap", args: bwrapArgs, backend: "bwrap", env: sanitizedEnv, seccompBpf };
  }

  if (backend === "seatbelt") {
    const sanitizedEnv = buildSanitizedSandboxEnv(probe.env ?? process.env);
    const profile = buildSeatbeltProfile(absWorkspace, config);
    const guardedCommand = `${buildUlimitPrefix(limits)}${command}`;
    return {
      file: "sandbox-exec",
      args: ["-p", profile, "bash", "-lc", guardedCommand],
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
  ];
  if (limits.memoryMb > 0) {
    args.push(`--memory=${limits.memoryMb}m`, `--memory-swap=${limits.memoryMb}m`);
  }
  if (limits.dockerCpus > 0) {
    args.push(`--cpus=${limits.dockerCpus}`);
  }
  if (limits.maxPids > 0) {
    args.push(`--pids-limit=${limits.maxPids}`);
  }
  if (limits.cpuSeconds > 0) {
    args.push("--ulimit", `cpu=${limits.cpuSeconds}:${limits.cpuSeconds}`);
  }
  if (limits.maxFileSizeMb > 0) {
    const bytes = limits.maxFileSizeMb * 1024 * 1024;
    args.push("--ulimit", `fsize=${bytes}:${bytes}`);
  }
  if (limits.maxOpenFiles > 0) {
    args.push("--ulimit", `nofile=${limits.maxOpenFiles}:${limits.maxOpenFiles}`);
  }
  if (limits.tmpfsSizeMb > 0) {
    args.push("--tmpfs", `/tmp:rw,noexec,nosuid,size=${limits.tmpfsSizeMb}m`);
  }
  args.push("-v", `${absWorkspace}:${absWorkspace}`, "-w", absWorkspace);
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
