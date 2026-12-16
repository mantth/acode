import { execFile, execFileSync } from "node:child_process";
import { relative } from "node:path";
import { z } from "zod";
import type { AgentConfig } from "../../config/types.js";
import type { ToolDefinition, ToolExecutionContext } from "../../core/types.js";
import { inspectScopedPath, resolveScopedPath } from "../../core/workspace.js";
import type { AgentPlugin, PluginAPI } from "../types.js";

export interface RipgrepProbeResult {
  available: boolean;
  binaryPath: string;
  version?: string;
  reason?: string;
}

export interface RipgrepPluginOptions {
  /** Path or command name of the ripgrep binary (default: "rg") */
  binaryPath?: string;
  /** Optional custom probe function (useful for tests) */
  probeImpl?: (binaryPath: string) => RipgrepProbeResult;
  /** Default max matched lines returned per search (default: 50) */
  maxMatchesDefault?: number;
  /** Per-invocation timeout in milliseconds (default: 15000) */
  timeoutMs?: number;
}

/**
 * Synchronously probes whether `ripgrep` (`rg`) is installed and runnable.
 */
export function probeRipgrep(binaryPath = "rg"): RipgrepProbeResult {
  try {
    const out = execFileSync(binaryPath, ["--version"], {
      encoding: "utf8",
      timeout: 3_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const firstLine = out.split(/\r?\n/, 1)[0]?.trim();
    if (!firstLine) {
      return {
        available: false,
        binaryPath,
        reason: "Empty --version output",
      };
    }
    return {
      available: true,
      binaryPath,
      version: firstLine,
    };
  } catch (err) {
    return {
      available: false,
      binaryPath,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

const RgParams = z.object({
  pattern: z
    .string()
    .min(1)
    .describe(
      "Search pattern (regular expression by default, or literal string with fixedStrings)",
    ),
  path: z
    .string()
    .optional()
    .describe(
      "Optional directory or file path to search (relative to workspace root, or an approved external path)",
    ),
  glob: z
    .string()
    .optional()
    .describe("Optional glob filter passed to rg --glob (e.g. '*.ts' or '!*.test.ts')"),
  type: z
    .string()
    .optional()
    .describe("Optional ripgrep file type filter passed to rg --type (e.g. 'ts', 'py', 'rust')"),
  ignoreCase: z.boolean().optional().describe("Perform case-insensitive matching (-i)"),
  fixedStrings: z
    .boolean()
    .optional()
    .describe("Treat pattern as a literal string rather than a regex (-F)"),
  filesOnly: z
    .boolean()
    .optional()
    .describe("Return only matching file paths instead of matching lines (-l)"),
  contextLines: z
    .number()
    .int()
    .min(0)
    .max(10)
    .optional()
    .describe("Number of context lines to show before and after each match (-C)"),
  hidden: z
    .boolean()
    .optional()
    .describe("Search hidden files and directories (still excludes .git)"),
  maxMatches: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("Maximum number of result lines to return (default: 50)"),
});

function resolveRgTargetPath(rawPath: string, ctx: ToolExecutionContext): string {
  if (ctx.allowOutsideWorkspace) {
    return inspectScopedPath(rawPath, ctx.workspaceRoot).realPath;
  }
  return resolveScopedPath(rawPath, ctx.workspaceRoot);
}

function normalizeOutputPath(line: string, workspaceRoot: string): string {
  const normalizedRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedLine = line.replace(/\\/g, "/");
  if (normalizedLine.startsWith(`${normalizedRoot}/`)) {
    return normalizedLine.slice(normalizedRoot.length + 1);
  }
  if (normalizedLine.startsWith("./")) {
    return normalizedLine.slice(2);
  }
  return line;
}

function runRipgrep(
  binaryPath: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; signal: AbortSignal },
): Promise<{ exitCode: number; stdout: string; stderr: string; errorMessage?: string }> {
  return new Promise((resolve) => {
    execFile(
      binaryPath,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        signal: options.signal,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        const errWithCode = err as NodeJS.ErrnoException & { code?: number | string };
        const code = typeof errWithCode.code === "number" ? errWithCode.code : -1;
        resolve({
          exitCode: code,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          errorMessage: err.message,
        });
      },
    );
  });
}

export function createRgTool(
  options: { binaryPath?: string; maxMatchesDefault?: number; timeoutMs?: number } = {},
): ToolDefinition {
  const binaryPath = options.binaryPath ?? "rg";
  const maxMatchesDefault = options.maxMatchesDefault ?? 50;
  const timeoutMs = options.timeoutMs ?? 15_000;

  const tool: ToolDefinition<typeof RgParams> = {
    name: "rg",
    description:
      "Fast recursive file content search powered by ripgrep (rg). Respects .gitignore by default; supports regex/fixed-string matching, glob/type filters, case-insensitive search, context lines, and files-only listing. Prefer rg over grep when available.",
    category: "read",
    group: "filesystem",
    parallelSafe: true,
    parameters: RgParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof RgParams>;
      const maxMatches = args.maxMatches ?? maxMatchesDefault;
      const targetAbs = args.path ? resolveRgTargetPath(args.path, ctx) : ctx.workspaceRoot;
      const relTarget = relative(ctx.workspaceRoot, targetAbs);
      const searchTarget =
        !relTarget || relTarget === "."
          ? "."
          : !relTarget.startsWith("..") && !relTarget.startsWith("/")
            ? relTarget
            : targetAbs;

      const rgArgs: string[] = [
        "--color=never",
        "--no-heading",
        "--with-filename",
        "--max-filesize=2M",
      ];

      if (args.filesOnly) {
        rgArgs.push("--files-with-matches");
      } else {
        rgArgs.push("--line-number");
        if (typeof args.contextLines === "number" && args.contextLines > 0) {
          rgArgs.push(`--context=${args.contextLines}`);
        }
      }

      if (args.ignoreCase) rgArgs.push("--ignore-case");
      if (args.fixedStrings) rgArgs.push("--fixed-strings");
      if (args.hidden) {
        rgArgs.push("--hidden", "--glob=!.git");
      }
      if (args.glob?.trim()) {
        rgArgs.push(`--glob=${args.glob.trim()}`);
      }
      if (args.type?.trim()) {
        rgArgs.push(`--type=${args.type.trim()}`);
      }

      rgArgs.push("--", args.pattern, searchTarget);

      const res = await runRipgrep(binaryPath, rgArgs, {
        cwd: ctx.workspaceRoot,
        timeoutMs,
        signal: ctx.signal,
      });

      // ripgrep exit code 1 means "no matches found"
      if (res.exitCode === 1 && !res.stdout.trim()) {
        return { content: `No matches found for pattern: ${args.pattern}` };
      }

      if (res.exitCode !== 0 && !res.stdout.trim()) {
        const detail =
          res.stderr.trim() || res.errorMessage || `rg exited with code ${res.exitCode}`;
        return {
          content: `ripgrep failed: ${detail}`,
          isError: true,
        };
      }

      const rawLines = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0)
        .map((line) => normalizeOutputPath(line, ctx.workspaceRoot));

      if (rawLines.length === 0) {
        return { content: `No matches found for pattern: ${args.pattern}` };
      }

      if (rawLines.length > maxMatches) {
        const sliced = rawLines.slice(0, maxMatches);
        sliced.push(`... (truncated: showing ${maxMatches} of ${rawLines.length} lines)`);
        return { content: sliced.join("\n") };
      }

      return { content: rawLines.join("\n") };
    },
  };

  return tool as unknown as ToolDefinition;
}

/**
 * Optional `ripgrep` plugin — enable via `plugins: ["ripgrep"]` in config.json or `--plugin ripgrep`.
 * Automatically probes whether `rg` is available in the environment and injects the `rg` tool only
 * when ripgrep is usable (otherwise gracefully falls back to the built-in `grep` tool).
 */
export function createRipgrepPlugin(options: RipgrepPluginOptions = {}): AgentPlugin {
  const binaryPath = options.binaryPath ?? "rg";
  const probeFn = options.probeImpl ?? probeRipgrep;

  return {
    name: "ripgrep",
    version: "1.0.0",
    description:
      "Auto-detects ripgrep (rg) and registers the fast `rg` search tool when available.",

    setup(api: PluginAPI, _config: AgentConfig) {
      const probe = probeFn(binaryPath);
      if (!probe.available) {
        return;
      }
      api.registerTool(
        createRgTool({
          binaryPath: probe.binaryPath,
          maxMatchesDefault: options.maxMatchesDefault,
          timeoutMs: options.timeoutMs,
        }),
      );
    },
  };
}
