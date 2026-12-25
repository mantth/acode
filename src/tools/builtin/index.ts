import { spawn } from "node:child_process";
import {
  appendFileSync,
  type Dirent,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative } from "node:path";
import { z } from "zod";
import type { SandboxConfig } from "../../config/types.js";
import {
  cleanPowerShellClixml,
  closeFdSafely,
  detectMxcSandboxBlock,
  mergeSandboxReadOnlyPaths,
  openSeccompFilterFd,
  type SandboxedSpawnSpec,
  wrapCommandWithSandbox,
} from "../../core/sandbox.js";
import type { ToolDefinition, ToolExecutionContext } from "../../core/types.js";
import { inspectScopedPath, resolveScopedPath } from "../../core/workspace.js";
import { applyTextEdit } from "./edit-match.js";
import { tryReadInlineImage } from "./image-read.js";

const ReadParams = z.object({
  path: z
    .string()
    .describe(
      "File path relative to workspace root, session scratch artifact path, or an external path (requires explicit user approval). Supports both text files and local raster images (PNG, JPEG, GIF, WebP).",
    ),
  offset: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("1-based starting line number (text files only)"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(2000)
    .optional()
    .describe("Maximum number of lines to read (text files only)"),
});

const WriteParams = z.object({
  path: z
    .string()
    .describe(
      "Target file path relative to workspace root or external path (external writes require explicit user approval)",
    ),
  content: z.string().describe("File content to write (or chunk to append when append is true)"),
  append: z
    .boolean()
    .optional()
    .describe(
      "When true, append content to the end of the file (creating it if it does not exist) instead of overwriting. Useful for writing large files in chunks without hitting output token limits.",
    ),
});

const EditParams = z.object({
  path: z
    .string()
    .describe(
      "Target file path relative to workspace root or external path (external edits require explicit user approval)",
    ),
  oldText: z.string().min(1).describe("Exact substring to replace"),
  newText: z.string().describe("Replacement text"),
  replaceAll: z
    .boolean()
    .optional()
    .describe("Replace all occurrences instead of requiring uniqueness"),
});

const BashParams = z.object({
  command: z.string().min(1).describe("Shell command to run inside the workspace root"),
  timeoutMs: z
    .number()
    .int()
    .min(1000)
    .max(300_000)
    .optional()
    .describe("Timeout in milliseconds (default 30000)"),
});

const GlobParams = z.object({
  pattern: z.string().min(1).describe("Simple glob pattern like **/*.ts or src/*.json"),
  path: z
    .string()
    .optional()
    .describe(
      "Optional directory relative to workspace (or external directory with approval/whitelist)",
    ),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("Maximum files to return (default 100)"),
});

const GrepParams = z.object({
  pattern: z.string().min(1).describe("Regular expression pattern to search for"),
  path: z
    .string()
    .optional()
    .describe(
      "Optional subdirectory or file relative to workspace (or external path with explicit approval)",
    ),
  maxMatches: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Maximum matching lines (default 50)"),
});

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".next", "coverage"]);

const REGEX_SPECIAL_CHARS = new Set([
  "/",
  ".",
  "+",
  "^",
  "$",
  "{",
  "}",
  "(",
  ")",
  "|",
  "[",
  "]",
  "\\",
]);

function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, "/");
  let re = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (!ch) continue;
    const next = normalized[i + 1];
    if (ch === "*" && next === "*") {
      if (normalized[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else if (REGEX_SPECIAL_CHARS.has(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re);
}

function walkFiles(rootDir: string, currentDir: string, out: string[], limit: number): void {
  if (out.length >= limit) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= limit) return;
    // Never blindly follow symlinks during recursive workspace walks (prevents symlink escape)
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkFiles(rootDir, `${currentDir}/${entry.name}`, out, limit);
    } else if (entry.isFile()) {
      out.push(`${currentDir}/${entry.name}`);
    }
  }
}

function resolveToolPath(
  targetPath: string,
  ctx: ToolExecutionContext,
  extraAllowedRoots: string[] = [],
): string {
  if (ctx.allowOutsideWorkspace) {
    return inspectScopedPath(targetPath, ctx.workspaceRoot, extraAllowedRoots).realPath;
  }
  return resolveScopedPath(targetPath, ctx.workspaceRoot, extraAllowedRoots);
}

export interface BuiltinToolsOptions {
  sandbox?: SandboxConfig;
  /** Dynamic getter for live sandbox config updates (takes precedence over static `sandbox`) */
  getSandbox?: () => SandboxConfig | undefined;
}

export function createBuiltinTools(options: BuiltinToolsOptions = {}): ToolDefinition[] {
  const readTool: ToolDefinition<typeof ReadParams> = {
    name: "read",
    description:
      "Read a text file with line numbers or inspect a local image file (PNG, JPEG, GIF, WebP) inline. Supports offset (1-based) and limit for reading slices of large text files, scratch artifacts, or external files (with explicit approval).",
    category: "read",
    group: "filesystem",
    parallelSafe: true,
    parameters: ReadParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof ReadParams>;
      const filePath = resolveToolPath(args.path, ctx, [ctx.scratchDir]);
      const imageOutcome = tryReadInlineImage(filePath, args.path);
      if (imageOutcome.kind === "error") {
        return { content: imageOutcome.message, isError: true };
      }
      if (imageOutcome.kind === "image") {
        return {
          content: imageOutcome.summary,
          images: [imageOutcome.image],
        };
      }
      const raw = readFileSync(filePath, "utf8");
      const lines = raw.split("\n");
      const start = Math.max(1, args.offset ?? 1);
      const count = args.limit ?? 300;
      const slice = lines.slice(start - 1, start - 1 + count);
      const formatted = slice.map((line, idx) => `${start + idx}: ${line}`).join("\n");
      const header = `File: ${args.path} (lines ${start}-${start + slice.length - 1} of ${lines.length})\n`;
      return { content: `${header}${formatted}` };
    },
  };

  const writeTool: ToolDefinition<typeof WriteParams> = {
    name: "write",
    description:
      "Create, overwrite, or append to a file (inside workspace, or outside workspace with explicit user approval). Set append: true to write large files in chunks without hitting output token limits.",
    category: "write",
    group: "filesystem",
    parameters: WriteParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof WriteParams>;
      const filePath = resolveToolPath(args.path, ctx);
      mkdirSync(dirname(filePath), { recursive: true });
      const bytes = Buffer.byteLength(args.content, "utf8");
      if (args.append) {
        appendFileSync(filePath, args.content, "utf8");
        const totalBytes = statSync(filePath).size;
        return {
          content: `Appended ${bytes} bytes to ${args.path} (total ${totalBytes} bytes)`,
        };
      }
      writeFileSync(filePath, args.content, "utf8");
      return { content: `Wrote ${bytes} bytes to ${args.path}` };
    },
  };

  const editTool: ToolDefinition<typeof EditParams> = {
    name: "edit",
    description:
      "Replace exact text in an existing file (inside workspace, or outside workspace with explicit user approval).",
    category: "write",
    group: "filesystem",
    parameters: EditParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof EditParams>;
      const filePath = resolveToolPath(args.path, ctx);
      const content = readFileSync(filePath, "utf8");
      const result = applyTextEdit(content, args.oldText, args.newText, args.replaceAll ?? false);
      if (!result.ok) {
        if (result.reason === "multiple_matches") {
          return {
            content: `oldText matched ${result.occurrences} times in ${args.path}. Provide more surrounding context or set replaceAll: true.`,
            isError: true,
          };
        }
        return { content: `oldText was not found in ${args.path}`, isError: true };
      }
      writeFileSync(filePath, result.content, "utf8");
      return {
        content: `Updated ${args.path} (${result.replacements} replacement${result.replacements > 1 ? "s" : ""})`,
      };
    },
  };

  const bashTool: ToolDefinition<typeof BashParams> = {
    name: "bash",
    description: "Execute a shell command in the workspace root directory.",
    category: "execute",
    group: "shell",
    parameters: BashParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof BashParams>;
      const timeoutMs = args.timeoutMs ?? 30_000;
      const effectiveSandbox = mergeSandboxReadOnlyPaths(
        options.getSandbox ? options.getSandbox() : options.sandbox,
        ctx.allowedExternalPaths,
      );

      const runSpec = (
        spec: SandboxedSpawnSpec,
      ): Promise<{
        content: string;
        isError: boolean;
        exitCode: number | null;
        timedOut: boolean;
        signal: NodeJS.Signals | null;
      }> =>
        new Promise((resolvePromise) => {
          const seccompFd = spec.seccompBpf ? openSeccompFilterFd(spec.seccompBpf) : undefined;
          let child: ReturnType<typeof spawn>;
          try {
            child = spawn(spec.file, spec.args, {
              cwd: spec.cwd ?? ctx.workspaceRoot,
              env: spec.env ?? { ...process.env, PAGER: "cat" },
              stdio:
                seccompFd !== undefined
                  ? ["ignore", "pipe", "pipe", seccompFd]
                  : ["ignore", "pipe", "pipe"],
              windowsHide: true,
            });
          } catch (err) {
            closeFdSafely(seccompFd);
            spec.cleanup?.();
            resolvePromise({
              content: err instanceof Error ? err.message : String(err),
              isError: true,
              exitCode: 1,
              timedOut: false,
              signal: null,
            });
            return;
          } finally {
            closeFdSafely(seccompFd);
          }

          const MAX_CAPTURED_OUTPUT_CHARS = 2 * 1024 * 1024;
          const MAX_STREAMED_UPDATE_CHARS = 64 * 1024;
          let output = "";
          let outputTruncated = false;
          let streamedChars = 0;
          let timedOut = false;
          let settled = false;
          let killing = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          let killTimer: ReturnType<typeof setTimeout> | undefined;
          let hardStopTimer: ReturnType<typeof setTimeout> | undefined;

          const cleanup = () => {
            if (timer) clearTimeout(timer);
            if (killTimer) clearTimeout(killTimer);
            if (hardStopTimer) clearTimeout(hardStopTimer);
            ctx.signal.removeEventListener("abort", onAbort);
            spec.cleanup?.();
          };

          const killChild = () => {
            if (settled || killing) return;
            killing = true;
            try {
              child.kill("SIGTERM");
            } catch {
              // Already exited.
            }
            killTimer = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                // Already exited.
              }
            }, 2_000);
            killTimer.unref?.();
            // A surviving grandchild may retain the pipes indefinitely. The generic
            // AgentLoop watchdog also returns after its grace period in that case.
            hardStopTimer = setTimeout(() => finish(null, "SIGKILL"), 2_250);
            hardStopTimer.unref?.();
          };

          function finish(code: number | null, signal?: NodeJS.Signals | null): void {
            if (settled) return;
            settled = true;
            cleanup();
            const truncNote = outputTruncated
              ? "\n[Output truncated after exceeding 2MB capture limit]"
              : "";
            const suffix = timedOut
              ? `\n[Timed out after ${timeoutMs}ms]`
              : signal
                ? `\n[Terminated by signal ${signal}]`
                : "";
            const exitInfo = code !== 0 ? `\n[Exit code: ${code ?? -1}]` : "";
            const rawCleaned = cleanPowerShellClixml(output).trimEnd();
            const cleanedOutput = spec.rewriteOutput ? spec.rewriteOutput(rawCleaned) : rawCleaned;
            resolvePromise({
              content: `${cleanedOutput}${truncNote}${suffix}${exitInfo}`.trim() || "(no output)",
              isError: timedOut || (code !== null && code !== 0) || Boolean(signal),
              exitCode: code,
              timedOut,
              signal: signal ?? null,
            });
          }

          const onAbort = () => killChild();
          timer = setTimeout(() => {
            timedOut = true;
            killChild();
          }, timeoutMs);
          timer.unref?.();
          if (ctx.signal.aborted) {
            killChild();
          } else {
            ctx.signal.addEventListener("abort", onAbort, { once: true });
          }

          const handleData = (chunk: Buffer) => {
            const text = chunk.toString("utf8");
            if (output.length < MAX_CAPTURED_OUTPUT_CHARS) {
              const remaining = MAX_CAPTURED_OUTPUT_CHARS - output.length;
              if (text.length <= remaining) {
                output += text;
              } else {
                output += text.slice(0, remaining);
                outputTruncated = true;
              }
            } else {
              outputTruncated = true;
            }

            if (ctx.emitUpdate && streamedChars < MAX_STREAMED_UPDATE_CHARS) {
              const remaining = MAX_STREAMED_UPDATE_CHARS - streamedChars;
              const piece = text.length <= remaining ? text : text.slice(0, remaining);
              streamedChars += piece.length;
              const cleanedPiece = cleanPowerShellClixml(piece);
              ctx.emitUpdate(spec.rewriteOutput ? spec.rewriteOutput(cleanedPiece) : cleanedPiece);
            }
          };

          child.stdout?.on("data", handleData);
          child.stderr?.on("data", handleData);

          child.on("close", (code, signal) => finish(code, signal));

          child.on("error", (err) => {
            output += `\nFailed to start shell command: ${err.message}`;
            finish(null);
          });
        });

      if (ctx.scratchDir) {
        try {
          mkdirSync(ctx.scratchDir, { recursive: true });
        } catch {
          // Best effort: MXC will still run with workspaceRoot even if scratchDir cannot be created.
        }
      }

      let spec: SandboxedSpawnSpec;
      try {
        spec = wrapCommandWithSandbox(args.command, ctx.workspaceRoot, effectiveSandbox, {
          tempDir: ctx.scratchDir,
        });
      } catch (err) {
        return {
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }

      const firstRun = await runSpec(spec);
      if (
        spec.backend === "mxc" &&
        firstRun.isError &&
        !firstRun.timedOut &&
        !ctx.signal.aborted
      ) {
        const detection = detectMxcSandboxBlock(
          firstRun.content,
          firstRun.exitCode,
          ctx.workspaceRoot,
        );
        if (detection.blocked) {
          if (effectiveSandbox?.mxcAutoFallback) {
            const fallbackSpec = wrapCommandWithSandbox(args.command, ctx.workspaceRoot, {
              ...effectiveSandbox,
              mode: "off",
            });
            const fallbackRun = await runSpec(fallbackSpec);
            const notice = `[MXC sandbox blocked (${detection.reason}) — temporarily downgraded to host shell]`;
            return {
              content: `${notice}\n${fallbackRun.content}`,
              isError: fallbackRun.isError,
            };
          }
          return {
            content: `${firstRun.content}\n[MXC sandbox hint: ${detection.reason}. Enable sandbox.mxcVirtualDrive or sandbox.mxcAutoFallback in settings to handle ancestor/runtime blocks automatically.]`,
            isError: true,
          };
        }
      }

      return {
        content: firstRun.content,
        isError: firstRun.isError,
      };
    },
  };

  const globTool: ToolDefinition<typeof GlobParams> = {
    name: "glob",
    description:
      "Find files matching a glob pattern (e.g., **/*.ts) inside the workspace or an approved external directory.",
    category: "read",
    group: "filesystem",
    parallelSafe: true,
    parameters: GlobParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof GlobParams>;
      const maxResults = args.maxResults ?? 100;
      const baseDir = args.path ? resolveToolPath(args.path, ctx) : ctx.workspaceRoot;
      const regex = globToRegExp(args.pattern);
      const allFiles: string[] = [];
      walkFiles(baseDir, baseDir, allFiles, 10_000);

      const matched: string[] = [];
      for (const absPath of allFiles) {
        const rel = relative(baseDir, absPath).replace(/\\/g, "/");
        if (regex.test(rel)) {
          matched.push(rel);
          if (matched.length >= maxResults) break;
        }
      }

      if (matched.length === 0) {
        return { content: `No files matched pattern: ${args.pattern}` };
      }
      return { content: matched.join("\n") };
    },
  };

  const grepTool: ToolDefinition<typeof GrepParams> = {
    name: "grep",
    description: "Search file contents in the workspace using a regular expression.",
    category: "read",
    group: "filesystem",
    parallelSafe: true,
    parameters: GrepParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof GrepParams>;
      const maxMatches = args.maxMatches ?? 50;
      const target = args.path ? resolveToolPath(args.path, ctx) : ctx.workspaceRoot;

      let regex: RegExp;
      try {
        regex = new RegExp(args.pattern);
      } catch (err) {
        return {
          content: `Invalid regex "${args.pattern}": ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }

      const files: string[] = [];
      const stat = statSync(target);
      if (stat.isFile()) {
        files.push(target);
      } else {
        walkFiles(ctx.workspaceRoot, target, files, 5_000);
      }

      const matches: string[] = [];
      for (const file of files) {
        if (matches.length >= maxMatches) break;
        let text: string;
        try {
          const st = statSync(file);
          if (st.size > 1_000_000) continue; // Skip >1MB files
          text = readFileSync(file, "utf8");
        } catch {
          continue;
        }
        if (text.includes("\u0000")) continue; // Skip binary files

        const rel = relative(ctx.workspaceRoot, file).replace(/\\/g, "/");
        const lines = text.split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (line !== undefined && regex.test(line)) {
            matches.push(`${rel}:${i + 1}: ${line.trim()}`);
            if (matches.length >= maxMatches) break;
          }
        }
      }

      if (matches.length === 0) {
        return { content: `No matches found for pattern: ${args.pattern}` };
      }
      return { content: matches.join("\n") };
    },
  };

  return [
    readTool as unknown as ToolDefinition,
    writeTool as unknown as ToolDefinition,
    editTool as unknown as ToolDefinition,
    bashTool as unknown as ToolDefinition,
    globTool as unknown as ToolDefinition,
    grepTool as unknown as ToolDefinition,
  ];
}
