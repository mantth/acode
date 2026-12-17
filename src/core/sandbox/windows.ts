import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SandboxConfig, SandboxLimitsConfig } from "../../config/types.js";
import {
  defaultHasBinary,
  type HostShellSpec,
  resolveSandboxLimits,
  type SandboxedSpawnSpec,
  type SandboxProbeEnv,
} from "./common.js";

/**
 * Filename of the MXC executor inside the SDK's `bin/<arch>/` directory.
 */
export const MXC_EXEC_FILENAME = "wxc-exec.exe";

/** Guidance shown when `sandbox.mode` asks for MXC but no executor can be found. */
export const MXC_INSTALL_HINT =
  "MXC is an optional dependency. Install it with `pnpm add -D @microsoft/mxc-sdk` (Windows only, ~119 MB), " +
  `or place ${MXC_EXEC_FILENAME} at <ACODE_HOME>/bin/, or point sandbox.mxcExecPath at an existing copy.`;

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

/** Converts a Windows path to the form the MXC policy expects (absolute, backslash-normalized). */
export function toMxcPath(target: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(target)) {
    return target.replace(/\//g, "\\");
  }
  return resolve(target).replace(/\//g, "\\");
}

/**
 * Environment allowlist for an MXC-contained command.
 *
 * Deliberately not `buildSanitizedSandboxEnv`: the Windows loader needs `SystemRoot` and
 * `ComSpec` to start `cmd.exe`, and the profile locations for `LOCALAPPDATA`/`APPDATA` are what
 * let bundled tooling resolve its caches. Secrets are still filtered by the shared deny patterns,
 * and MXC itself denies everything outside the workspace regardless of what the env says.
 */
export function buildMxcEnv(
  env: NodeJS.ProcessEnv,
  options?: { workspaceRoot?: string; tempDir?: string },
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

  // Redirect TEMP/TMP/TMPDIR to a persistent, policy-writable directory so tools and test
  // runners do not fail against host %TEMP% or lose files inside MXC's ephemeral profile.
  if (options?.tempDir) {
    const mxcTemp = toMxcPath(options.tempDir);
    out.TEMP = mxcTemp;
    out.TMP = mxcTemp;
    out.TMPDIR = mxcTemp;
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

/**
 * Rewrites ephemeral Windows `subst` virtual-drive paths (e.g. `Z:\foo\bar` or `Z:/foo/bar`)
 * emitted by a sandboxed command back to the real host `workspaceRoot` so subsequent tool calls
 * (`read`, `edit`, `glob`, etc.) and users never see a drive letter that has already been unmounted.
 */
export function rewriteMxcVirtualDrivePaths(
  text: string,
  driveLetter: string,
  workspaceRoot: string,
): string {
  const normalizedLetter = normalizeWindowsDriveLetter(driveLetter);
  if (!normalizedLetter || !text) return text;
  const winRoot = toMxcPath(workspaceRoot).replace(/\\+$/, "");
  const posixRoot = winRoot.replace(/\\/g, "/");
  const pattern = new RegExp(`(?<![A-Za-z0-9_])${normalizedLetter}:([\\\\/])`, "gi");
  return text.replace(pattern, (_match, sep: string) =>
    sep === "/" ? `${posixRoot}/` : `${winRoot}\\`,
  );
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

export interface MxcPolicyInput {
  command: string;
  workspaceRoot: string;
  /** Optional Windows `subst` virtual drive root (e.g. `Z:\`) aliasing `workspaceRoot` */
  virtualDriveRoot?: string;
  /** Optional persistent temp directory (e.g. session scratchDir) granted read-write */
  tempDir?: string;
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

function isWindowsWslBashPath(filePath: string): boolean {
  const normalized = filePath.replace(/\//g, "\\").toLowerCase();
  return (
    normalized.includes("\\windows\\system32\\bash.exe") ||
    normalized.includes("\\windows\\sysnative\\bash.exe") ||
    normalized.includes("\\windowsapps\\")
  );
}

export function findWindowsGitBash(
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

export function resolveWindowsHostShell(
  command: string,
  env: NodeJS.ProcessEnv,
  hasBinary: (name: string) => boolean,
  fileExists: (filePath: string) => boolean,
): HostShellSpec {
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

  const effectiveCwd = input.virtualDriveRoot ? toMxcPath(input.virtualDriveRoot) : workspaceRoot;
  const writable = [
    ...(input.virtualDriveRoot ? [toMxcPath(input.virtualDriveRoot)] : []),
    workspaceRoot,
    ...(input.tempDir ? [resolveMxcEntry(input.tempDir)] : []),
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
      cwd: effectiveCwd,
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

export function wrapWithWindowsMxc(params: {
  command: string;
  absWorkspace: string;
  config?: SandboxConfig;
  limits: SandboxLimitsConfig;
  probe: SandboxProbeEnv;
}): SandboxedSpawnSpec {
  const { command, absWorkspace, config, limits, probe } = params;
  const execPath = resolveMxcExecForConfig(config, probe);
  if (!execPath) {
    // resolveSandboxBackend already validated this; guard anyway for direct callers.
    throw new Error("MXC sandbox selected but wxc-exec.exe could not be located.");
  }
  // `subst` creates a per-logon-session DOS device symlink that is invisible inside an
  // `isolation_session` (which runs under a separate isolated Windows user/session).
  const containment = config?.mxcContainment ?? "process";
  const virtualDrive =
    config?.mxcVirtualDrive !== false && containment !== "isolation_session"
      ? acquireMxcVirtualDrive(absWorkspace, probe, config?.mxcVirtualDriveLetter)
      : null;
  const effectiveCwd = virtualDrive?.driveRoot ?? absWorkspace;
  const policy = buildMxcPolicy({
    command,
    workspaceRoot: absWorkspace,
    virtualDriveRoot: virtualDrive?.driveRoot,
    tempDir: probe.tempDir,
    config,
    limits,
    probe,
  });
  // Pass the policy inline so no temp file has to be created, secured, or cleaned up.
  const encoded = Buffer.from(JSON.stringify(policy), "utf8").toString("base64");
  const mxcEnv = buildMxcEnv(probe.env ?? process.env, {
    workspaceRoot: effectiveCwd,
    tempDir: probe.tempDir,
  });
  if (config?.mxcShell === "git-bash") {
    mxcEnv.CHERE_INVOKING = "1";
  }
  return {
    file: execPath,
    // One-shot containment runs take the config alone; lifecycle operations (provision /
    // start / exec / stop) are a separate path and are not used here.
    args: ["--config-base64", encoded],
    backend: "mxc",
    ...(virtualDrive
      ? {
          cwd: virtualDrive.driveRoot,
          cleanup: virtualDrive.cleanup,
          rewriteOutput: (text: string) =>
            rewriteMxcVirtualDrivePaths(text, virtualDrive.driveLetter, absWorkspace),
        }
      : {}),
    env: mxcEnv,
  };
}
