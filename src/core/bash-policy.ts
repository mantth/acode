import { isAbsolute, relative, resolve } from "node:path";

export type BashCommandRisk = "read_only" | "mutating" | "dangerous";

export interface BashCommandAnalysis {
  risk: BashCommandRisk;
  referencesOutsideWorkspace: boolean;
  outsidePaths: string[];
  reasons: string[];
}

const READ_ONLY_COMMANDS = new Set([
  "ls",
  "ll",
  "dir",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "file",
  "stat",
  "which",
  "whereis",
  "type",
  "whoami",
  "id",
  "uname",
  "hostname",
  "date",
  "echo",
  "printf",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "fd",
  "tree",
  "diff",
  "cmp",
  "sort",
  "uniq",
  "cut",
  "tr",
  "jq",
  "yq",
  "readlink",
  "realpath",
  "basename",
  "dirname",
  "du",
  "df",
  "env",
  "printenv",
  "ps",
  "true",
  "false",
  "test",
  "[",
  "nl",
  "awk",
]);

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "describe",
  "ls-files",
  "ls-tree",
  "blame",
  "shortlog",
  "cat-file",
  "grep",
  "reflog",
  "merge-base",
  "name-rev",
  "for-each-ref",
]);

const VERSION_ONLY_COMMANDS = new Set([
  "node",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "python",
  "python3",
  "go",
  "rustc",
  "cargo",
  "tsc",
  "java",
  "javac",
  "git",
]);

const SAFE_DEVICE_PATHS = new Set(["/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr"]);

const DANGEROUS_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /(?:^|[;&|]\s*)(?:sudo|su|doas)\b/,
    reason: "Privilege escalation command (sudo/su/doas)",
  },
  {
    re: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*|--recursive|--force)\b/,
    reason: "Recursive or forced deletion (rm -r/-f)",
  },
  {
    re: /\b(?:mkfs(?:\.[a-z0-9]+)?|wipefs|fdisk|parted|shred)\b/,
    reason: "Destructive disk/file erasure command",
  },
  {
    re: /\bdd\b[^;&|]*\bof=/,
    reason: "Raw disk/file write via dd",
  },
  {
    re: /\b(?:shutdown|reboot|poweroff|halt|init\s+[06])\b/,
    reason: "System power/state command",
  },
  {
    re: /\b(?:kill\s+-9|killall|pkill)\b/,
    reason: "Forceful process termination",
  },
  {
    re: /\b(?:chmod\s+(?:-R|777)|chown\b)/,
    reason: "Broad permission/ownership modification",
  },
  {
    re: /\b(?:curl|wget)\b[^|]*\|\s*(?:sh|bash|zsh|dash|python3?|node)\b/,
    reason: "Piping remote content directly into an interpreter",
  },
  {
    re: /\bgit\s+(?:reset\s+--hard|push\s+(?:[^;&|]*\s)?(?:-f|--force|--force-with-lease)|clean\s+-[a-zA-Z]*[fd])/,
    reason: "Destructive git history/working-tree command",
  },
  {
    re: /(?:^|[;&|]\s*)(?:eval|exec)\s+/,
    reason: "Dynamic shell evaluation (eval/exec)",
  },
];

/**
 * Splits a shell command into top-level segments separated by |, &&, ||, ;, or newline,
 * respecting single and double quotes.
 */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? "";
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (!inSingle && !inDouble) {
      const next = command[i + 1] ?? "";
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        if (current.trim()) segments.push(current.trim());
        current = "";
        i++;
        continue;
      }
      if (ch === "|" || ch === ";" || ch === "\n") {
        if (current.trim()) segments.push(current.trim());
        current = "";
        continue;
      }
    }

    current += ch;
  }

  if (current.trim()) segments.push(current.trim());
  return segments;
}

/**
 * Tokenizes a single shell command segment into unquoted word tokens.
 */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i] ?? "";
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (current.length > 0) tokens.push(current);
  return tokens;
}

/**
 * Detects unquoted shell mutation/indirection operators: redirects (> >> >| &> <>),
 * command substitution ($(...) / `...`), and process substitution (<(...) / >(...)).
 */
function hasUnquotedMutationOperators(command: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? "";
    const next = command[i + 1] ?? "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }

    if (!inSingle) {
      // Backticks and $(...) run even inside double quotes
      if (ch === "`" || (ch === "$" && next === "(")) {
        return true;
      }
    }

    if (!inSingle && !inDouble) {
      if (ch === ">" || (ch === "<" && (next === "(" || next === ">"))) {
        return true;
      }
      // Single "&" backgrounding (ignore "&&" and fd redirects like "2>&1")
      if (ch === "&" && next !== "&" && command[i - 1] !== "&" && command[i - 1] !== ">") {
        return true;
      }
    }
  }

  return false;
}

function isOutsideWorkspacePath(token: string, workspaceRoot: string): boolean {
  if (!token || SAFE_DEVICE_PATHS.has(token)) return false;
  // Ignore URLs (http://, https://, file://, ssh://)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(token)) return false;

  if (
    token === "~" ||
    token.startsWith("~/") ||
    token === "$HOME" ||
    token.startsWith("$HOME/") ||
    /^\$\{HOME\}(?:\/|$)/.test(token)
  ) {
    return true;
  }

  if (
    token === ".." ||
    token.startsWith("../") ||
    token.includes("/../") ||
    token.endsWith("/..")
  ) {
    return true;
  }

  // Unix or Windows absolute path (skip flag-like tokens such as -I/foo handled below)
  if (isAbsolute(token) || /^[a-zA-Z]:[\\/]/.test(token)) {
    const normWs = resolve(workspaceRoot);
    const resolved = resolve(token);
    const rel = relative(normWs, resolved);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      return true;
    }
  }

  return false;
}

function isSegmentReadOnly(tokens: string[]): boolean {
  if (tokens.length === 0) return false;

  // Strip leading VAR=val environment assignments
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx] ?? "")) {
    idx++;
  }
  const cmd = tokens[idx];
  if (!cmd) return false;
  const args = tokens.slice(idx + 1);

  if (cmd === "git") {
    // Skip global git flags like -C <dir>, --no-pager, -c k=v
    let subIdx = 0;
    while (subIdx < args.length) {
      const arg = args[subIdx] ?? "";
      if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree") {
        subIdx += 2;
        continue;
      }
      if (arg.startsWith("-")) {
        subIdx++;
        continue;
      }
      break;
    }
    const sub = args[subIdx];
    if (!sub) return false;
    const subArgs = args.slice(subIdx + 1);

    if (GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return true;
    if (sub === "branch") {
      return !subArgs.some((a) => /^-(?:[dDmMcC]|-delete|-move|-copy|-edit-description)$/.test(a));
    }
    if (sub === "tag") {
      return (
        subArgs.length === 0 ||
        subArgs.every((a) => a === "-l" || a === "--list" || a === "-n" || !a.startsWith("-"))
      );
    }
    if (sub === "remote") {
      return (
        subArgs.length === 0 ||
        subArgs[0] === "-v" ||
        subArgs[0] === "show" ||
        subArgs[0] === "get-url"
      );
    }
    if (sub === "config") {
      return subArgs.some(
        (a) => a === "--get" || a === "--get-all" || a === "--list" || a === "-l",
      );
    }
    return false;
  }

  if (cmd === "find") {
    return !args.some(
      (a) =>
        a === "-exec" ||
        a === "-execdir" ||
        a === "-ok" ||
        a === "-okdir" ||
        a === "-delete" ||
        a === "-fprint" ||
        a === "-fls",
    );
  }

  if (cmd === "sed") {
    return !args.some((a) => a === "-i" || a.startsWith("-i") || a.startsWith("--in-place"));
  }

  if (VERSION_ONLY_COMMANDS.has(cmd)) {
    return (
      args.length === 1 && (args[0] === "-v" || args[0] === "--version" || args[0] === "version")
    );
  }

  return READ_ONLY_COMMANDS.has(cmd);
}

/**
 * Classifies a bash command into `read_only`, `mutating`, or `dangerous`,
 * and detects references to paths outside `workspaceRoot`.
 */
export function analyzeBashCommand(command: string, workspaceRoot: string): BashCommandAnalysis {
  const trimmed = command.trim();
  const reasons: string[] = [];
  const outsidePaths: string[] = [];

  // 1. Check high-risk / destructive command patterns first
  let isDangerous = false;
  for (const rule of DANGEROUS_PATTERNS) {
    if (rule.re.test(trimmed)) {
      isDangerous = true;
      reasons.push(rule.reason);
    }
  }

  // 2. Split segments and inspect tokens for outside-workspace paths and read-only safety
  const segments = splitShellSegments(trimmed);
  let allReadOnly = segments.length > 0 && !isDangerous && !hasUnquotedMutationOperators(trimmed);

  for (const seg of segments) {
    const tokens = tokenizeSegment(seg);
    if (tokens.length === 0) continue;

    // Bare `cd` jumps to $HOME; `cd <target>` checked against workspaceRoot
    const firstCmd = tokens.find((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
    if (firstCmd === "cd") {
      const cdIdx = tokens.indexOf("cd");
      const target = tokens[cdIdx + 1];
      if (!target || isOutsideWorkspacePath(target, workspaceRoot)) {
        outsidePaths.push(target ?? "~");
      }
      allReadOnly = false;
    }

    for (const rawTok of tokens) {
      // Handle --flag=/outside/path or -C/outside/path
      const eqIdx = rawTok.indexOf("=");
      const candidate = rawTok.startsWith("-") && eqIdx !== -1 ? rawTok.slice(eqIdx + 1) : rawTok;
      if (isOutsideWorkspacePath(candidate, workspaceRoot)) {
        if (!outsidePaths.includes(candidate)) {
          outsidePaths.push(candidate);
        }
      }
    }

    if (allReadOnly && !isSegmentReadOnly(tokens)) {
      allReadOnly = false;
    }
  }

  const referencesOutsideWorkspace = outsidePaths.length > 0;
  if (referencesOutsideWorkspace) {
    reasons.push(`References path outside workspace: ${outsidePaths.slice(0, 3).join(", ")}`);
  }

  const risk: BashCommandRisk = isDangerous ? "dangerous" : allReadOnly ? "read_only" : "mutating";

  return {
    risk,
    referencesOutsideWorkspace,
    outsidePaths,
    reasons,
  };
}
