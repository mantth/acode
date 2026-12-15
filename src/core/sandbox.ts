import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
}

export interface SandboxProbeEnv {
  platform?: NodeJS.Platform;
  arch?: string;
  hasBinary?: (name: string) => boolean;
  fileExists?: (filePath: string) => boolean;
  hasSystemdUserScope?: () => boolean;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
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
 * Locates `wxc-exec.exe`, the CLI shipped inside `@microsoft/mxc-sdk`.
 *
 * MXC is an execution-boundary service rather than a shell wrapper: the policy JSON is handed to
 * a dedicated executor that enforces it, so the agent cannot widen its own boundary by editing
 * config at runtime.
 */
/**
 * Environment allowlist for an MXC-contained command.
 *
 * Deliberately not `buildSanitizedSandboxEnv`: the Windows loader needs `SystemRoot` and
 * `ComSpec` to start `cmd.exe`, and the profile locations for `LOCALAPPDATA`/`APPDATA` are what
 * let bundled tooling resolve its caches. Secrets are still filtered by the shared deny patterns,
 * and MXC itself denies everything outside the workspace regardless of what the env says.
 */
function inferWindowsParentDir(winPath: string): string | undefined {
  const cleaned = winPath.replace(/\//g, "\\").replace(/\\+$/, "");
  // Already a drive root like "F:"
  if (cleaned.length <= 2) return undefined;
  const idx = cleaned.lastIndexOf("\\");
  if (idx <= 2) {
    return `${cleaned.slice(0, 2)}\\`;
  }
  return cleaned.slice(0, idx);
}

export function buildMxcEnv(
  env: NodeJS.ProcessEnv,
  options?: { workspaceRoot?: string },
): Record<string, string> {
  const allowed = [
    "PATH",
    "PATHEXT",
    "SystemRoot",
    "SystemDrive",
    "windir",
    "ComSpec",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "LANG",
    "TZ",
    "CI",
    "NO_COLOR",
    "TERM",
    "NODE_PRESERVE_SYMLINKS",
    "NODE_PRESERVE_SYMLINKS_MAIN",
    "GIT_CEILING_DIRECTORIES",
  ];

  const out: Record<string, string> = {};
  for (const key of allowed) {
    const value = env[key];
    if (typeof value === "string") out[key] = value;
  }

  // Prevent Node.js module resolution from calling realpath() on ancestor directories
  // (e.g. F:\ when workspace is F:\dev), which triggers MXC access violations.
  if (!out.NODE_PRESERVE_SYMLINKS) {
    out.NODE_PRESERVE_SYMLINKS = "1";
  }
  if (!out.NODE_PRESERVE_SYMLINKS_MAIN) {
    out.NODE_PRESERVE_SYMLINKS_MAIN = "1";
  }

  // Stop `git` from walking upward above the workspace into the drive root.
  if (options?.workspaceRoot) {
    const mxcWs = toMxcPath(options.workspaceRoot);
    const parent = inferWindowsParentDir(mxcWs);
    if (parent) {
      out.GIT_CEILING_DIRECTORIES = out.GIT_CEILING_DIRECTORIES
        ? `${out.GIT_CEILING_DIRECTORIES};${parent}`
        : parent;
    }
  }

  return out;
}

const VIRTUAL_DRIVE_CANDIDATES = [
  "Z",
  "Y",
  "X",
  "W",
  "V",
  "U",
  "T",
  "S",
  "R",
  "Q",
  "P",
  "O",
  "N",
] as const;

const activeSubstDrives = new Set<string>();
let substExitHookRegistered = false;

function defaultSubstDrive(driveLetter: string, targetPath: string): boolean {
  const res = spawnSync("subst", [`${driveLetter}:`, targetPath], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 3_000,
  });
  return res.status === 0;
}

function defaultUnsubstDrive(driveLetter: string): void {
  try {
    spawnSync("subst", [`${driveLetter}:`, "/D"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 3_000,
    });
  } catch {
    // ignore cleanup errors
  }
}

function registerSubstExitCleanup(): void {
  if (substExitHookRegistered) return;
  substExitHookRegistered = true;
  process.once("exit", () => {
    for (const letter of activeSubstDrives) {
      defaultUnsubstDrive(letter);
    }
    activeSubstDrives.clear();
  });
}

function isWindowsDriveRoot(winPath: string): boolean {
  return /^[a-zA-Z]:\\?$/.test(winPath.replace(/\//g, "\\").trim());
}

function normalizeWindowsDriveLetter(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .trim()
    .replace(/[:\\/]+$/g, "")
    .toUpperCase();
  return /^[A-Z]$/.test(cleaned) ? cleaned : undefined;
}

/**
 * Maps a non-root Windows workspace (e.g. `F:\dev`) to a temporary unused virtual drive
 * (`Z:\`, `Y:\`, ...) via `subst` so tools like Node.js / git / tsc treat the workspace
 * itself as a drive root and never probe the parent drive root (`F:\`).
 */
export function acquireMxcVirtualDrive(
  workspaceRoot: string,
  probe: SandboxProbeEnv = {},
  preferredDriveLetter?: string,
): { driveLetter: string; driveRoot: string; cleanup: () => void } | null {
  if ((probe.platform ?? process.platform) !== "win32") return null;
  const normalizedTarget = toMxcPath(workspaceRoot).replace(/\\+$/, "");
  if (!/^[a-zA-Z]:\\/.test(normalizedTarget) || isWindowsDriveRoot(normalizedTarget)) {
    return null;
  }

  const fileExists = probe.fileExists ?? existsSync;
  const substDrive = probe.substDrive ?? defaultSubstDrive;
  const unsubstDrive = probe.unsubstDrive ?? defaultUnsubstDrive;
  const useDefaultCleanup = !probe.unsubstDrive;

  const preferred = normalizeWindowsDriveLetter(preferredDriveLetter);
  const candidates = preferred
    ? [preferred, ...VIRTUAL_DRIVE_CANDIDATES.filter((letter) => letter !== preferred)]
    : VIRTUAL_DRIVE_CANDIDATES;

  for (const letter of candidates) {
    if (activeSubstDrives.has(letter)) continue;
    const driveRoot = `${letter}:\\`;
    if (fileExists(driveRoot)) continue;
    if (!substDrive(letter, normalizedTarget)) continue;

    if (useDefaultCleanup) {
      activeSubstDrives.add(letter);
      registerSubstExitCleanup();
    }
    let released = false;
    return {
      driveLetter: letter,
      driveRoot,
      cleanup: () => {
        if (released) return;
        released = true;
        activeSubstDrives.delete(letter);
        unsubstDrive(letter);
      },
    };
  }

  return null;
}

export interface MxcSandboxBlockDetection {
  blocked: boolean;
  reason?: string;
}

/**
 * Detects whether a failed MXC-sandboxed command hit a Windows MXC containment /
 * ancestor-directory access restriction (such as Node.js probing `F:\` when the
 * workspace is `F:\dev`, or `STATUS_DLL_INIT_FAILED`), so callers can surface a
 * clear hint or perform an opt-in temporary downgrade.
 */
export function detectMxcSandboxBlock(
  output: string,
  exitCode: number | null,
  workspaceRoot: string,
): MxcSandboxBlockDetection {
  if (exitCode === 0) return { blocked: false };
  const text = output || "";

  if (
    exitCode === -1073741502 ||
    exitCode === 3221225794 ||
    /STATUS_DLL_INIT_FAILED|0xc0000142/i.test(text)
  ) {
    return {
      blocked: true,
      reason: "Windows DLL initialization blocked inside MXC (STATUS_DLL_INIT_FAILED)",
    };
  }

  if (/\bwxc-exec\b.*(?:error|denied|failed|policy|containment)/i.test(text)) {
    return {
      blocked: true,
      reason: "MXC executor containment or policy error",
    };
  }

  const normalizedWs = workspaceRoot.replace(/\//g, "\\");
  const driveMatch = normalizedWs.match(/^([a-zA-Z]):\\/);
  const driveLetter = driveMatch?.[1];
  const hasAccessDenied =
    /\b(?:EPERM|EACCES)\b|Access is denied|UnauthorizedAccessException|PermissionDenied|拒绝访问/i.test(
      text,
    );

  if (hasAccessDenied && driveLetter) {
    // Check if the error specifically mentions the drive root (e.g. `F:\`, `F:/`, `'F:\'`)
    const driveRootRe = new RegExp(`(?:^|['"\\s(])${driveLetter}:[\\\\/](?:['"\\s,):]|$)`, "i");
    if (driveRootRe.test(text)) {
      return {
        blocked: true,
        reason: `MXC blocked ancestor drive root access (${driveLetter}:\\)`,
      };
    }
    const parent = inferWindowsParentDir(normalizedWs);
    if (parent && text.toLowerCase().includes(parent.toLowerCase())) {
      return {
        blocked: true,
        reason: `MXC blocked parent directory access (${parent})`,
      };
    }
  }

  return { blocked: false };
}

/**
 * Resolves the MXC executor, honouring an explicit `sandbox.mxcExecPath` before discovery.
 * Callers that already have a SandboxConfig should prefer this over bare discovery.
 */
export function resolveMxcExecForConfig(
  config?: SandboxConfig,
  probe: SandboxProbeEnv = {},
): string | undefined {
  const explicit = config?.mxcExecPath?.trim();
  if (explicit) {
    const fileExists = probe.fileExists ?? existsSync;
    return fileExists(explicit) ? explicit : undefined;
  }
  return resolveMxcExecPath(probe);
}

/**
 * Filename of the MXC executor inside the SDK's `bin/<arch>/` directory.
 */
export const MXC_EXEC_FILENAME = "wxc-exec.exe";

/**
 * Every location searched for `wxc-exec.exe`, in priority order.
 *
 * The SDK is an *optional* peer dependency: it ships ~119 MB of Windows binaries plus native
 * modules, so it is only installed by Windows users who want this backend. That makes a
 * predictable manual drop location (`<homeDir>/bin`) worth supporting alongside node_modules.
 */
export function mxcExecCandidates(probe: SandboxProbeEnv = {}): string[] {
  if ((probe.platform ?? process.platform) !== "win32") return [];
  const archDir = (probe.arch ?? process.arch) === "arm64" ? "arm64" : "x64";
  const env = probe.env ?? process.env;
  const candidates: string[] = [];

  // 0. Explicit override: env var, for operators pointing at a side-by-side install.
  const fromEnv = env.ACODE_MXC_EXEC?.trim();
  if (fromEnv) candidates.push(fromEnv);

  const sdkRelative = ["node_modules", "@microsoft", "mxc-sdk", "bin", archDir, MXC_EXEC_FILENAME];

  // 1. Manual drop location that does not require touching the project's dependencies.
  const homeDir = probe.homeDir ?? env.ACODE_HOME ?? join(homedir(), ".acode");
  candidates.push(join(homeDir, "bin", MXC_EXEC_FILENAME));

  // 2. Package layout next to the running executable (packaged desktop app, or `node dist/…`)
  const execDir = dirname(process.execPath);
  candidates.push(
    join(execDir, ...sdkRelative),
    join(resolve(execDir, ".."), ...sdkRelative),
    join(resolve(execDir, "..", ".."), ...sdkRelative),
  );

  // 3. Project-local install (the common case for `acode` run from a checkout)
  candidates.push(
    join(process.cwd(), ...sdkRelative),
    join(resolve(process.cwd(), ".."), ...sdkRelative),
  );

  return [...new Set(candidates)];
}

export function resolveMxcExecPath(probe: SandboxProbeEnv = {}): string | undefined {
  if (probe.resolveMxcExec) return probe.resolveMxcExec();
  const fileExists = probe.fileExists ?? existsSync;
  return mxcExecCandidates(probe).find((candidate) => fileExists(candidate));
}

/** Guidance shown when `sandbox.mode` asks for MXC but no executor can be found. */
export const MXC_INSTALL_HINT =
  "MXC is an optional dependency. Install it with `pnpm add -D @microsoft/mxc-sdk` (Windows only, ~119 MB), " +
  `or place ${MXC_EXEC_FILENAME} at <ACODE_HOME>/bin/, or point sandbox.mxcExecPath at an existing copy.`;

/** Converts a Windows path to the form the MXC policy expects (absolute, backslash-normalized). */
export function toMxcPath(target: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(target)) {
    return target.replace(/\//g, "\\");
  }
  return resolve(target).replace(/\//g, "\\");
}

export interface MxcPolicyInput {
  command: string;
  workspaceRoot: string;
  /** Optional Windows `subst` virtual drive root (e.g. `Z:\`) aliasing `workspaceRoot` */
  virtualDriveRoot?: string;
  config?: SandboxConfig;
  limits?: SandboxLimitsConfig;
  probe?: SandboxProbeEnv;
}

/**
 * Encodes a PowerShell script as UTF-16LE Base64 for `-EncodedCommand`, prepending UTF-8 console
 * encoding setup so non-ASCII / CJK output never gets mojibaked on Windows.
 */
export function encodePowerShellCommand(command: string): string {
  const utf8Header =
    "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;\n";
  return Buffer.from(`${utf8Header}${command}`, "utf16le").toString("base64");
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Strips ANSI CSI (colors/cursor) and OSC sequences so raw terminal styling never reaches UIs/LLM. */
export function stripAnsiSequences(text: string): string {
  if (!text.includes("\x1b")) return text;
  return (
    text
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI escape stripping
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional OSC escape stripping
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
  );
}

function decodeClixmlEscapes(text: string): string {
  return text
    .replace(/_x000D__x000A_/gi, "\n")
    .replace(/_x000A_/gi, "\n")
    .replace(/_x000D_/gi, "")
    .replace(/_x0009_/gi, "\t")
    .replace(/_x001B_/gi, "\x1b");
}

/**
 * Unwraps PowerShell CLIXML stderr blocks (`#< CLIXML\n<Objs ...><S S="Error">...</S></Objs>`)
 * into clean, readable plain text, and always strips ANSI escape sequences.
 */
export function cleanPowerShellClixml(raw: string): string {
  if (!raw.includes("#< CLIXML")) return stripAnsiSequences(raw);

  return stripAnsiSequences(
    raw
      .replace(/#< CLIXML\r?\n?<Objs\b[\s\S]*?<\/Objs>/g, (block) => {
        const parts: string[] = [];
        const stringTagRe = /<S(?:\s+S="[^"]*")?>([\s\S]*?)<\/S>/g;
        for (const match of block.matchAll(stringTagRe)) {
          const inner = match[1] ?? "";
          parts.push(decodeClixmlEscapes(decodeXmlEntities(inner)));
        }
        if (parts.length === 0) return "";
        return stripAnsiSequences(parts.join("")).trimEnd();
      })
      .replace(/#< CLIXML\r?\n?/g, ""),
  );
}

function quoteWindowsCmdArg(arg: string): string {
  if (arg.length > 0 && !/[\s"&|<>^()]/.test(arg)) {
    return arg;
  }
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

function inferGitInstallRoot(bashExePath: string): string | undefined {
  const normalized = bashExePath.replace(/\//g, "\\");
  const lower = normalized.toLowerCase();
  if (lower.endsWith("\\usr\\bin\\bash.exe")) {
    return normalized.slice(0, -"\\usr\\bin\\bash.exe".length);
  }
  if (lower.endsWith("\\bin\\bash.exe")) {
    return normalized.slice(0, -"\\bin\\bash.exe".length);
  }
  const idx = normalized.lastIndexOf("\\");
  return idx > 2 ? normalized.slice(0, idx) : undefined;
}

function inferWindowsExeDir(exePath: string): string | undefined {
  const normalized = exePath.replace(/\//g, "\\");
  const idx = normalized.lastIndexOf("\\");
  return idx > 2 ? normalized.slice(0, idx) : undefined;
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

function collectWindowsPathReadOnlyDirs(
  env: NodeJS.ProcessEnv,
  fileExists: (filePath: string) => boolean,
): string[] {
  const pathEnv = env.PATH ?? env.Path ?? "";
  if (!pathEnv) return [];
  const dirs: string[] = [];
  for (const rawDir of pathEnv.split(";")) {
    const trimmed = rawDir.trim().replace(/^"|"$/g, "");
    if (!trimmed || !/^[a-zA-Z]:[\\/]/.test(trimmed)) continue;
    const cleaned = trimmed.replace(/\//g, "\\").replace(/\\+$/, "");
    // Skip drive roots like "C:" or Windows system dirs already accessible to the OS loader
    if (cleaned.length <= 2) continue;
    const lower = cleaned.toLowerCase();
    if (lower === "c:\\windows" || lower.startsWith("c:\\windows\\system32")) continue;
    if (!fileExists(cleaned)) continue;
    dirs.push(cleaned);
    // Tool managers like Volta / Git keep shims in `\bin` and actual runtimes in the parent dir
    if (
      lower.endsWith("\\volta\\bin") ||
      lower.endsWith("\\git\\cmd") ||
      lower.endsWith("\\git\\bin")
    ) {
      const parent = inferWindowsExeDir(cleaned);
      if (parent && parent.length > 2) {
        dirs.push(parent);
      }
    }
  }
  return dirs;
}

export function findWindowsPwsh(
  env: NodeJS.ProcessEnv,
  fileExists: (filePath: string) => boolean,
): string | undefined {
  const candidates: string[] = [];
  const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const localAppData = env.LOCALAPPDATA;

  candidates.push(
    `${programFiles}\\PowerShell\\7\\pwsh.exe`,
    `${programFiles}\\PowerShell\\7-preview\\pwsh.exe`,
    `${programFilesX86}\\PowerShell\\7\\pwsh.exe`,
  );
  if (localAppData) {
    candidates.push(`${localAppData}\\Microsoft\\powershell\\pwsh.exe`);
  }

  const pathEnv = env.PATH ?? env.Path ?? "";
  for (const rawDir of pathEnv.split(";")) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    const cleaned = dir.replace(/[\\/]+$/, "");
    candidates.push(`${cleaned}\\pwsh.exe`);
  }

  for (const candidate of candidates) {
    if (fileExists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Builds the MXC policy document for a single `containment: "process"` run.
 *
 * Deliberate choices:
 * - `process.container` is one-shot: there is no provision/start/exec lifecycle for it, so the
 *   policy is produced per command.
 * - Defaults to `mxcShell: "pwsh"` (prefers PowerShell 7 `pwsh.exe` and auto-grants its install
 *   directory read-only, falling back to `powershell.exe` when `pwsh` is absent), encoded via
 *   UTF-16LE Base64 `-EncodedCommand` so CreateProcessW quoting and UTF-8 output never break.
 *   Also supports `mxcShell: "powershell"`, `mxcShell: "git-bash"` (auto-granting Git's install
 *   root read-only), and `mxcShell: "cmd"`.
 * - Only the workspace is writable; the rest of the filesystem is denied by omission, which is
 *   the inverse of the bwrap "bind / read-only" approach and strictly tighter.
 */
export function buildMxcPolicy(input: MxcPolicyInput): Record<string, unknown> {
  const limits = input.limits ?? resolveSandboxLimits(input.config?.limits);
  const workspaceRoot = toMxcPath(input.workspaceRoot);
  const env = input.probe?.env ?? process.env;
  const fileExists = input.probe?.fileExists ?? existsSync;
  const hasBinary = input.probe?.hasBinary ?? defaultHasBinary;
  const mxcShell = input.config?.mxcShell ?? "pwsh";

  const resolveMxcEntry = (p: string): string =>
    /^[a-zA-Z]:[\\/]/.test(p) ? toMxcPath(p) : toMxcPath(resolve(input.workspaceRoot, p));

  const writable = [
    ...(input.virtualDriveRoot ? [toMxcPath(input.virtualDriveRoot)] : []),
    workspaceRoot,
    ...(input.config?.extraWritablePaths ?? []).map(resolveMxcEntry),
  ];
  const writableSet = new Set(writable.map((p) => p.toLowerCase()));

  // The workspace goes in `readwritePaths` only: listing a path as readonly AND readwrite makes
  // the deny rule win, which silently turns every write in the sandbox into "access denied".
  const readOnlyRaw = (input.config?.extraReadOnlyPaths ?? []).map(resolveMxcEntry);
  if (input.config?.mxcAllowPathReadOnly !== false) {
    readOnlyRaw.push(...collectWindowsPathReadOnlyDirs(env, fileExists));
  }

  const buildPwshOrPowerShellCommand = (preferPwsh: boolean): string => {
    const encoded = encodePowerShellCommand(input.command);
    if (preferPwsh) {
      const pwshPath = findWindowsPwsh(env, fileExists);
      if (pwshPath) {
        const pwshDir = inferWindowsExeDir(pwshPath);
        if (pwshDir) {
          readOnlyRaw.push(pwshDir);
        }
        return `${quoteWindowsCmdArg(pwshPath)} -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${encoded}`;
      }
      if (hasBinary("pwsh")) {
        return `pwsh.exe -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${encoded}`;
      }
    }
    return `powershell.exe -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${encoded}`;
  };

  let commandLine: string;
  if (mxcShell === "cmd") {
    commandLine = `cmd /c ${input.command}`;
  } else if (mxcShell === "git-bash") {
    const gitBash = findWindowsGitBash(env, fileExists);
    if (gitBash) {
      const gitRoot = inferGitInstallRoot(gitBash);
      if (gitRoot) {
        readOnlyRaw.push(gitRoot);
      }
      commandLine = `${quoteWindowsCmdArg(gitBash)} -c ${quoteWindowsCmdArg(input.command)}`;
    } else {
      commandLine = buildPwshOrPowerShellCommand(true);
    }
  } else if (mxcShell === "powershell") {
    commandLine = buildPwshOrPowerShellCommand(false);
  } else {
    commandLine = buildPwshOrPowerShellCommand(true);
  }

  const readOnly = [...new Set(readOnlyRaw)].filter((p) => !writableSet.has(p.toLowerCase()));

  const policy: Record<string, unknown> = {
    version: "1.0.0",
    containment: input.config?.mxcContainment ?? "process",
    process: {
      commandLine,
      // MXC requires a wall-clock bound inside `process` (a top-level timeoutMs is rejected as
      // an unknown field); reuse the CPU budget as the ceiling.
      ...(limits.cpuSeconds > 0 ? { timeout: limits.cpuSeconds * 1000 } : {}),
    },
    filesystem: {
      ...(readOnly.length > 0 ? { readonlyPaths: readOnly } : {}),
      readwritePaths: [...new Set(writable)],
    },
    network: {
      egress: { default: input.config?.allowNetwork ? "allow" : "deny" },
    },
    // PowerShell (pwsh.exe / powershell.exe) and many Windows CLI tools link user32.dll and
    // require Win32k syscalls during DLL init; otherwise MXC exits with STATUS_DLL_INIT_FAILED.
    ui: {
      disable: false,
    },
  };

  return policy;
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

  const pwshPath = findWindowsPwsh(env, fileExists);
  if (pwshPath) {
    return {
      file: pwshPath,
      args: ["-NoLogo", "-NoProfile", "-Command", command],
      kind: "powershell",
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

  if (backend === "mxc") {
    const execPath = resolveMxcExecForConfig(config, probe);
    if (!execPath) {
      // resolveSandboxBackend already validated this; guard anyway for direct callers.
      throw new Error("MXC sandbox selected but wxc-exec.exe could not be located.");
    }
    const virtualDrive =
      config?.mxcVirtualDrive !== false
        ? acquireMxcVirtualDrive(absWorkspace, probe, config?.mxcVirtualDriveLetter)
        : null;
    const effectiveCwd = virtualDrive?.driveRoot ?? absWorkspace;
    const policy = buildMxcPolicy({
      command,
      workspaceRoot: absWorkspace,
      virtualDriveRoot: virtualDrive?.driveRoot,
      config,
      limits,
      probe,
    });
    // Pass the policy inline so no temp file has to be created, secured, or cleaned up.
    const encoded = Buffer.from(JSON.stringify(policy), "utf8").toString("base64");
    const mxcEnv = buildMxcEnv(probe.env ?? process.env, { workspaceRoot: effectiveCwd });
    if (config?.mxcShell === "git-bash") {
      mxcEnv.CHERE_INVOKING = "1";
    }
    return {
      file: execPath,
      // One-shot containment runs take the config alone; lifecycle operations (provision /
      // start / exec / stop) are a separate path and are not used here.
      args: ["--config-base64", encoded],
      backend: "mxc",
      ...(virtualDrive ? { cwd: virtualDrive.driveRoot, cleanup: virtualDrive.cleanup } : {}),
      env: mxcEnv,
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
