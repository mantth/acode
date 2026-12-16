#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AcpServer } from "./acp/server.js";
import { initConfig } from "./config/init.js";
import { loadConfig, resolveHomeDir } from "./config/loader.js";
import type { AgentConfig } from "./config/types.js";
import { createRuntimeContainer } from "./core/runtime-container.js";
import { SessionRuntime } from "./core/session-runtime.js";
import {
  type AgentEvent,
  extractTextFromBlocks,
  normalizePermissionMode,
  PERMISSION_MODES,
  type PermissionMode,
  type StopReason,
  THINKING_LEVELS,
  type ThinkingLevel,
  type TokenUsage,
} from "./core/types.js";
import { computeWorkspaceId, resolveWorkspaceDbPath } from "./core/workspace.js";
import { LOCALES, type Locale, normalizeLocale, pickText } from "./i18n/index.js";
import { builtinCommandsPlugin } from "./plugins/builtin-commands.js";
import { SqliteStore } from "./storage/sqlite-store.js";
import type { ToolRegistry } from "./tools/registry.js";
import { createGuiPlugin } from "./ui/gui/gui-plugin.js";
import { createGuiServer } from "./ui/gui/server.js";
import { defaultTuiPlugin } from "./ui/tui/tui-plugin.js";

export const OUTPUT_FORMATS = ["text", "json", "stream-json"] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export interface CliArgs {
  command?: "init" | "sessions" | "acp";
  subcommand?: string;
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
  baseUrl?: string;
  cwd?: string;
  sessionId?: string;
  continueSession?: boolean;
  frontend?: string;
  locale?: Locale;
  permissionMode?: PermissionMode;
  host?: string;
  port?: number;
  configPath?: string;
  global?: boolean;
  force?: boolean;
  plugins: string[];
  printPrompt?: string;
  printFromStdin?: boolean;
  promptFile?: string;
  outputFormat: OutputFormat;
  json?: boolean;
  maxTurns?: number;
  timeoutSeconds?: number;
  systemPrompt?: string;
  appendSystemPrompts: string[];
  appendSystemPromptFiles: string[];
  allowedTools: string[];
  disallowedTools: string[];
  limit?: number;
  quiet?: boolean;
  autoApprove?: boolean;
  help?: boolean;
  version?: boolean;
}

function parseCsvList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    plugins: [],
    outputFormat: "text",
    appendSystemPrompts: [],
    appendSystemPromptFiles: [],
    allowedTools: [],
    disallowedTools: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token) continue;
    if (token === "-h" || token === "--help") {
      args.help = true;
    } else if (token === "-v" || token === "--version") {
      args.version = true;
    } else if (token === "--auto-approve" || token === "-y") {
      args.autoApprove = true;
    } else if (token === "-q" || token === "--quiet") {
      args.quiet = true;
    } else if (token === "--continue") {
      args.continueSession = true;
    } else if (token === "--json") {
      args.json = true;
      args.outputFormat = "json";
    } else if (token === "--output-format" && argv[i + 1]) {
      const raw = argv[++i]?.trim().toLowerCase();
      if (!raw || !OUTPUT_FORMATS.includes(raw as OutputFormat)) {
        throw new Error(
          `Invalid --output-format value "${raw ?? ""}". Expected one of: ${OUTPUT_FORMATS.join(", ")}`,
        );
      }
      args.outputFormat = raw as OutputFormat;
      if (raw === "json") args.json = true;
    } else if ((token === "--permission-mode" || token === "--mode") && argv[i + 1]) {
      const raw = argv[++i];
      const normalized = normalizePermissionMode(raw);
      if (!normalized) {
        throw new Error(
          `Invalid --permission-mode value "${raw ?? ""}". Expected one of: ${PERMISSION_MODES.join(", ")}`,
        );
      }
      args.permissionMode = normalized;
    } else if ((token === "--provider" || token === "-P") && argv[i + 1]) {
      args.provider = argv[++i];
    } else if ((token === "--model" || token === "-m") && argv[i + 1]) {
      args.model = argv[++i];
    } else if ((token === "--thinking" || token === "-t") && argv[i + 1]) {
      const val = argv[++i]?.trim().toLowerCase();
      if (!val || !THINKING_LEVELS.includes(val as ThinkingLevel)) {
        throw new Error(
          `Invalid --thinking value "${val ?? ""}". Expected one of: ${THINKING_LEVELS.join(", ")}`,
        );
      }
      args.thinking = val as ThinkingLevel;
    } else if (token === "--base-url" && argv[i + 1]) {
      args.baseUrl = argv[++i];
    } else if ((token === "--cwd" || token === "-C") && argv[i + 1]) {
      args.cwd = argv[++i];
    } else if ((token === "--session" || token === "-s") && argv[i + 1]) {
      args.sessionId = argv[++i];
    } else if (token === "--resume" || token === "-resume" || token === "-r") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        args.sessionId = argv[++i];
      } else {
        args.continueSession = true;
      }
    } else if (token === "--max-turns" && argv[i + 1]) {
      const raw = argv[++i];
      const parsedTurns = Number.parseInt(raw ?? "", 10);
      if (!Number.isFinite(parsedTurns) || parsedTurns < 1) {
        throw new Error(
          `Invalid --max-turns value "${raw ?? ""}". Expected a positive integer >= 1.`,
        );
      }
      args.maxTurns = parsedTurns;
    } else if (token === "--timeout" && argv[i + 1]) {
      const raw = argv[++i];
      const parsedTimeout = Number(raw ?? "");
      if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
        throw new Error(
          `Invalid --timeout value "${raw ?? ""}". Expected a positive number of seconds.`,
        );
      }
      args.timeoutSeconds = parsedTimeout;
    } else if (token === "--system-prompt" && argv[i + 1]) {
      args.systemPrompt = argv[++i];
    } else if (token === "--append-system-prompt" && argv[i + 1]) {
      const text = argv[++i];
      if (text) args.appendSystemPrompts.push(text);
    } else if (token === "--append-system-prompt-file" && argv[i + 1]) {
      const file = argv[++i];
      if (file) args.appendSystemPromptFiles.push(file);
    } else if (token === "--allowed-tools" && argv[i + 1]) {
      const raw = argv[++i];
      if (raw) args.allowedTools.push(...parseCsvList(raw));
    } else if (token === "--disallowed-tools" && argv[i + 1]) {
      const raw = argv[++i];
      if (raw) args.disallowedTools.push(...parseCsvList(raw));
    } else if (token === "--limit" && argv[i + 1]) {
      const raw = argv[++i];
      const parsedLimit = Number.parseInt(raw ?? "", 10);
      if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
        throw new Error(`Invalid --limit value "${raw ?? ""}". Expected a positive integer >= 1.`);
      }
      args.limit = parsedLimit;
    } else if (token === "--frontend" && argv[i + 1]) {
      args.frontend = argv[++i];
    } else if ((token === "--lang" || token === "--locale") && argv[i + 1]) {
      const raw = argv[++i];
      const normalized = normalizeLocale(raw);
      if (!normalized) {
        throw new Error(
          `Invalid --lang value "${raw ?? ""}". Expected one of: ${LOCALES.join(", ")}`,
        );
      }
      args.locale = normalized;
    } else if (token === "--host" && argv[i + 1]) {
      args.host = argv[++i];
    } else if (token === "--port" && argv[i + 1]) {
      const raw = argv[++i];
      const parsedPort = Number.parseInt(raw ?? "", 10);
      if (!Number.isFinite(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new Error(
          `Invalid --port value "${raw ?? ""}". Expected an integer between 0 and 65535.`,
        );
      }
      args.port = parsedPort;
    } else if (token === "--plugin" && argv[i + 1]) {
      const spec = argv[++i];
      if (spec) args.plugins.push(spec);
    } else if ((token === "--config" || token === "-c") && argv[i + 1]) {
      args.configPath = argv[++i];
    } else if (token === "--global" || token === "-g") {
      args.global = true;
    } else if (token === "--force" || token === "-f") {
      args.force = true;
    } else if (token === "--prompt-file" && argv[i + 1]) {
      args.promptFile = argv[++i];
    } else if (token === "--print" || token === "-p") {
      const next = argv[i + 1];
      if (!next || next === "-") {
        args.printFromStdin = true;
        if (next === "-") i++;
      } else if (next.startsWith("-")) {
        args.printFromStdin = true;
      } else {
        args.printPrompt = argv[++i];
      }
    } else if (token === "init" && !args.command && !args.printPrompt) {
      args.command = "init";
    } else if (token === "--acp" || (token === "acp" && !args.command && !args.printPrompt)) {
      args.command = "acp";
    } else if (token === "sessions" && !args.command && !args.printPrompt) {
      args.command = "sessions";
    } else if (args.command === "sessions" && !args.subcommand && !token.startsWith("-")) {
      args.subcommand = token;
    } else if (!token.startsWith("-") && !args.printPrompt) {
      args.printPrompt = token;
    }
  }
  return args;
}

export function applyToolFilters(
  registry: ToolRegistry,
  options: { allowedTools?: string[]; disallowedTools?: string[] },
): void {
  const allowed = (options.allowedTools ?? []).map((t) => t.trim()).filter(Boolean);
  const disallowed = (options.disallowedTools ?? []).map((t) => t.trim()).filter(Boolean);

  if (allowed.length > 0) {
    const allowedSet = new Set(allowed);
    for (const tool of registry.list()) {
      if (!allowedSet.has(tool.name)) {
        registry.unregister(tool.name);
      }
    }
  }

  if (disallowed.length > 0) {
    for (const name of disallowed) {
      registry.unregister(name);
    }
  }
}

export interface HeadlessResultPayload {
  type: "result";
  session_id: string;
  workspace_root: string;
  provider: string;
  model: string;
  stop_reason: StopReason;
  is_error: boolean;
  error: string | null;
  result: string;
  turns: number;
  duration_ms: number;
  usage: TokenUsage;
}

export interface HeadlessExecutionResult {
  payload: HeadlessResultPayload;
  exitCode: number;
}

function addTokenUsage(target: TokenUsage, delta?: TokenUsage): void {
  if (!delta) return;
  target.inputTokens += delta.inputTokens ?? 0;
  target.outputTokens += delta.outputTokens ?? 0;
  target.totalTokens += delta.totalTokens ?? 0;
  if (typeof delta.cacheReadTokens === "number") {
    target.cacheReadTokens = (target.cacheReadTokens ?? 0) + delta.cacheReadTokens;
  }
  if (typeof delta.cacheWriteTokens === "number") {
    target.cacheWriteTokens = (target.cacheWriteTokens ?? 0) + delta.cacheWriteTokens;
  }
}

export async function executeHeadlessPrompt(
  runtime: SessionRuntime,
  promptText: string,
  options: {
    outputFormat: OutputFormat;
    timeoutSeconds?: number;
    quiet?: boolean;
    stdout?: { write: (chunk: string) => unknown };
    stderr?: { write: (chunk: string) => unknown };
  },
): Promise<HeadlessExecutionResult> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const outputFormat = options.outputFormat;
  const startedAt = Date.now();
  const sessionInfo = runtime.getSessionInfo();

  const writeNdjson = (record: Record<string, unknown>) => {
    stdout.write(`${JSON.stringify(record)}\n`);
  };

  if (outputFormat === "stream-json") {
    writeNdjson({
      type: "init",
      session_id: sessionInfo.sessionId,
      workspace_root: runtime.workspace.workspaceRoot,
      provider: sessionInfo.provider,
      model: sessionInfo.model,
      timestamp: new Date().toISOString(),
    });
  }

  let streamedText = "";
  let lastAssistantText = "";
  let turns = 0;
  let stopReason: StopReason = "stop";
  const errors: string[] = [];
  const usage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };

  const unsubscribe = runtime.eventBus.subscribe((event: AgentEvent) => {
    if (event.type === "message_delta") {
      streamedText += event.delta;
      if (outputFormat === "text") {
        stdout.write(event.delta);
      } else if (outputFormat === "stream-json") {
        writeNdjson({
          type: "message_delta",
          session_id: event.sessionId,
          message_id: event.messageId,
          delta: event.delta,
        });
      }
    } else if (event.type === "thinking_delta") {
      if (outputFormat === "stream-json") {
        writeNdjson({
          type: "thinking_delta",
          session_id: event.sessionId,
          message_id: event.messageId,
          delta: event.delta,
        });
      }
    } else if (event.type === "message_end") {
      const text = extractTextFromBlocks(event.message.content);
      if (text) lastAssistantText = text;
    } else if (event.type === "tool_start") {
      if (outputFormat === "stream-json") {
        writeNdjson({
          type: "tool_start",
          session_id: event.sessionId,
          tool_call_id: event.toolCallId,
          tool_name: event.toolName,
          args: event.args,
          timestamp: event.timestamp,
        });
      }
    } else if (event.type === "tool_end") {
      if (outputFormat === "stream-json") {
        writeNdjson({
          type: "tool_end",
          session_id: event.sessionId,
          tool_call_id: event.toolCallId,
          tool_name: event.toolName,
          is_error: Boolean(event.result.isError),
          duration_ms: event.durationMs,
          timestamp: event.timestamp,
        });
      }
    } else if (event.type === "turn_end") {
      turns += 1;
      stopReason = event.stopReason;
      addTokenUsage(usage, event.usage);
      if (outputFormat === "stream-json") {
        writeNdjson({
          type: "turn_end",
          session_id: event.sessionId,
          turn_index: event.turnIndex,
          stop_reason: event.stopReason,
          usage: event.usage ?? null,
          timestamp: event.timestamp,
        });
      }
    } else if (event.type === "agent_end") {
      stopReason = event.stopReason;
    } else if (event.type === "progress_checkpoint") {
      if (outputFormat === "stream-json") {
        writeNdjson({
          type: "progress_checkpoint",
          session_id: event.sessionId,
          reason: event.reason,
          limit: event.limit,
          steps: event.steps,
          tool_calls: event.toolCalls,
          timestamp: event.timestamp,
        });
      }
    } else if (event.type === "error") {
      errors.push(event.error);
      if (outputFormat === "text") {
        if (!options.quiet) {
          stderr.write(`\nError: ${event.error}\n`);
        }
      } else if (outputFormat === "stream-json") {
        writeNdjson({
          type: "error",
          session_id: event.sessionId,
          error: event.error,
          recoverable: event.recoverable,
          timestamp: event.timestamp,
        });
      }
    }
  });

  let timedOut = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  if (options.timeoutSeconds && options.timeoutSeconds > 0) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      runtime.abort();
    }, options.timeoutSeconds * 1000);
    timeoutHandle.unref?.();
  }

  let thrownError: string | null = null;
  try {
    await runtime.prompt(promptText);
  } catch (err) {
    thrownError = err instanceof Error ? err.message : String(err);
    errors.push(thrownError);
    if (outputFormat === "text" && !options.quiet) {
      stderr.write(`\nError: ${thrownError}\n`);
    }
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    unsubscribe();
  }

  if (timedOut) {
    stopReason = "aborted";
    const timeoutMsg = `Execution timed out after ${options.timeoutSeconds}s`;
    errors.push(timeoutMsg);
    if (outputFormat === "text" && !options.quiet) {
      stderr.write(`\nError: ${timeoutMsg}\n`);
    }
  }

  const finalSession = runtime.getSessionInfo();
  const finalStopReason = stopReason as StopReason;
  const isError =
    timedOut ||
    thrownError !== null ||
    errors.length > 0 ||
    finalStopReason === "error" ||
    finalStopReason === "aborted";

  const payload: HeadlessResultPayload = {
    type: "result",
    session_id: finalSession.sessionId,
    workspace_root: runtime.workspace.workspaceRoot,
    provider: finalSession.provider,
    model: finalSession.model,
    stop_reason: finalStopReason,
    is_error: isError,
    error: errors.at(-1) ?? null,
    result: streamedText || lastAssistantText,
    turns,
    duration_ms: Date.now() - startedAt,
    usage,
  };

  if (outputFormat === "text") {
    stdout.write("\n");
  } else if (outputFormat === "json") {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (outputFormat === "stream-json") {
    writeNdjson(payload as unknown as Record<string, unknown>);
  }

  const exitCode = timedOut ? 124 : isError ? 1 : 0;
  return { payload, exitCode };
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function redirectConsoleToStderr(quiet?: boolean): () => void {
  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  const writeToStderr = (...args: unknown[]) => {
    if (quiet) return;
    process.stderr.write(`${args.map((a) => (typeof a === "string" ? a : String(a))).join(" ")}\n`);
  };
  console.log = writeToStderr;
  console.info = writeToStderr;
  console.warn = writeToStderr;
  return () => {
    console.log = origLog;
    console.info = origInfo;
    console.warn = origWarn;
  };
}

function printHelp(locale: Locale = "en"): void {
  if (locale === "zh") {
    console.log(`acode — 轻量编码智能体

用法:
  acode [选项] [提示词]
  acode init [选项]            初始化生成 config.json（默认 .acode/config.json）
  acode sessions [list] [选项] 列出当前工作区的历史会话
  acode acp [选项]             启动 ACP (Agent Client Protocol) stdio JSON-RPC 服务（也支持 --acp）

选项:
  -p, --print [prompt]         以无头打印模式运行单次提示并退出（传入 "-" 或省略时从 stdin 读取）
      --prompt-file <path>     从文件读取提示词并以无头模式运行
      --output-format <fmt>    无头输出格式 (text | json | stream-json, 默认: text)
      --json                   等同于 --output-format json（sessions list 也可使用）
  -P, --provider <name>        LLM 提供商 (openai, openai-compat, openai-responses, deepseek, openrouter, ollama, anthropic, gemini)
  -m, --model <model>          模型名称
  -t, --thinking <level>       思考/推理强度 (off, low, medium, high, xhigh)
      --base-url <url>         覆盖当前提供商的 API Base URL
      --plugin <name|path>     启用内置可选插件 (如 web-search, web-fetch, deepseek-search, ask-question, opencode-provider, trace-inspector, ripgrep) 或外部模块 (可重复)
  -C, --cwd <dir>              工作区根目录 (默认: 当前目录)
  -s, --session <id>           恢复或创建指定会话 ID
  -r, --resume [id]            恢复指定会话 ID；省略 ID 时恢复最近一次会话
      --continue               恢复当前工作区最近一次会话
      --max-turns <n>          限制单次运行的最大推理轮数
      --timeout <seconds>      无头模式超时时间（秒，超时退出码 124）
      --system-prompt <text>   覆盖默认系统提示词
      --append-system-prompt <text>       在系统提示词末尾追加额外指令（可重复）
      --append-system-prompt-file <path>  从文件追加额外系统提示词（可重复）
      --allowed-tools <list>   仅允许使用的工具列表（逗号分隔或可重复）
      --disallowed-tools <list> 禁止使用的工具列表（逗号分隔或可重复）
      --limit <n>              配合 sessions list 使用，限制返回数量（默认: 30）
  -q, --quiet                  无头模式下静默非必要 stderr 输出
      --frontend <name>        前端适配器插件名 (tui | gui, 默认: tui)
      --lang <en|zh>           界面语言 (en | zh, 默认: en; 也可通过 ACODE_LANG 设置)
      --permission-mode <mode> 权限模式 (default | read-only | auto-edit | full-auto; 也可通过 ACODE_PERMISSION_MODE 设置)
      --host <host>            GUI 服务监听地址 (默认: 127.0.0.1)
      --port <port>            GUI 服务监听端口 (默认: 3789)
  -c, --config <path>          额外配置文件 JSON 路径（init 时作为输出路径）
  -g, --global                 配合 init 使用，生成全局配置 ~/.acode/config.json
  -f, --force                  配合 init 使用，覆盖已存在的 config.json
  -y, --auto-approve           等同于 --permission-mode full-auto，自动批准所有工具调用
  -v, --version                显示版本号
  -h, --help                   显示此帮助信息`);
    return;
  }

  console.log(`acode — A Lightweight Coding Agent

Usage:
  acode [options] [prompt]
  acode init [options]         Initialize a starter config.json (default: .acode/config.json)
  acode sessions [list] [opts] List recorded sessions for the workspace
  acode acp [options]          Start the ACP (Agent Client Protocol) stdio JSON-RPC server (also --acp)

Options:
  -p, --print [prompt]         Run a single prompt in headless print mode (pass "-" or omit to read stdin)
      --prompt-file <path>     Read prompt from a file and run in headless print mode
      --output-format <fmt>    Headless output format (text | json | stream-json, default: text)
      --json                   Shorthand for --output-format json (also supported by sessions list)
  -P, --provider <name>        LLM provider (openai, openai-compat, openai-responses, deepseek, openrouter, ollama, anthropic, gemini)
  -m, --model <model>          Model name
  -t, --thinking <level>       Thinking/reasoning effort (off, low, medium, high, xhigh)
      --base-url <url>         Override API base URL for active provider
      --plugin <name|path>     Enable an optional plugin (e.g. web-search, web-fetch, deepseek-search, ask-question, opencode-provider, trace-inspector, ripgrep) or external module (repeatable)
  -C, --cwd <dir>              Workspace root directory (default: current directory)
  -s, --session <id>           Resume or create a specific session ID
  -r, --resume [id]            Resume a session by ID, or resume the latest session when omitted
      --continue               Resume the most recently updated session in this workspace
      --max-turns <n>          Maximum LLM reasoning steps for this run
      --timeout <seconds>      Headless execution timeout in seconds (exit code 124 on timeout)
      --system-prompt <text>   Override the default system prompt
      --append-system-prompt <text>       Append extra instructions to the system prompt (repeatable)
      --append-system-prompt-file <path>  Append instructions from a file to the system prompt (repeatable)
      --allowed-tools <list>   Restrict available tools to this list (comma-separated or repeatable)
      --disallowed-tools <list> Disable specific tools (comma-separated or repeatable)
      --limit <n>              Maximum sessions to return for sessions list (default: 30)
  -q, --quiet                  Suppress non-essential stderr output in headless mode
      --frontend <name>        Frontend adapter plugin name (tui | gui, default: tui)
      --lang <en|zh>           UI language (en | zh, default: en; also configurable via ACODE_LANG)
      --permission-mode <mode> Permission mode (default | read-only | auto-edit | full-auto; also via ACODE_PERMISSION_MODE)
      --host <host>            Bind host for GUI server (default: 127.0.0.1)
      --port <port>            Listen port for GUI server (default: 3789)
  -c, --config <path>          Additional config JSON file path (or output path for init)
  -g, --global                 With init: create global config at ~/.acode/config.json
  -f, --force                  With init: overwrite existing config.json
  -y, --auto-approve           Shorthand for --permission-mode full-auto (auto-approve all tool calls)
  -v, --version                Show version
  -h, --help                   Show this help message`);
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const parsed = parseCliArgs(argv);

  if (parsed.help) {
    const helpLocale =
      parsed.locale ?? normalizeLocale(process.env.ACODE_LANG ?? process.env.ACODE_LOCALE) ?? "en";
    printHelp(helpLocale);
    return;
  }

  if (parsed.version) {
    console.log("acode 0.1.0");
    return;
  }

  if (parsed.command === "init") {
    const cliLocale =
      parsed.locale ?? normalizeLocale(process.env.ACODE_LANG ?? process.env.ACODE_LOCALE) ?? "en";
    const result = initConfig({
      workspaceRoot: parsed.cwd ?? process.cwd(),
      configPath: parsed.configPath,
      global: parsed.global,
      force: parsed.force,
      provider: parsed.provider,
      model: parsed.model,
      baseUrl: parsed.baseUrl,
      locale: parsed.locale ?? cliLocale,
      permissionMode: parsed.autoApprove ? "full-auto" : parsed.permissionMode,
      frontend: parsed.frontend,
      thinkingLevel: parsed.thinking,
    });

    if (!result.created && !result.overwritten) {
      if (cliLocale === "zh") {
        console.log(`配置文件已存在: ${result.filePath}`);
        console.log("如需覆盖，请添加 --force (-f) 参数重新运行。");
      } else {
        console.log(`Config file already exists: ${result.filePath}`);
        console.log("Re-run with --force (-f) to overwrite it.");
      }
      return;
    }

    if (cliLocale === "zh") {
      console.log(
        `${result.overwritten ? "已覆盖配置文件" : "已创建配置文件"}: ${result.filePath}`,
      );
    } else {
      console.log(
        `${result.overwritten ? "Overwrote config file" : "Created config file"}: ${result.filePath}`,
      );
    }
    return;
  }

  const workspaceRoot = parsed.cwd ?? process.cwd();

  if (parsed.command === "sessions") {
    const sub = parsed.subcommand ?? "list";
    if (sub !== "list") {
      throw new Error(`Unknown sessions subcommand "${sub}". Supported: list`);
    }
    const cfg = loadConfig({
      workspaceRoot,
      configPath: parsed.configPath,
    });
    const homeDir = resolveHomeDir(cfg.homeDir);
    const workspaceId = computeWorkspaceId(resolve(workspaceRoot));
    const workspaceDataDir = join(resolve(homeDir), "workspaces", workspaceId);
    const dbPath = resolveWorkspaceDbPath({
      workspaceDataDir,
      homeDir: resolve(homeDir),
      dbScope: cfg.storage?.dbScope,
    });

    let sessions: ReturnType<SqliteStore["listSessions"]> = [];
    if (existsSync(dbPath)) {
      const sqlite = new SqliteStore(dbPath);
      try {
        sessions = sqlite.listSessions(workspaceId, parsed.limit ?? 30);
      } finally {
        sqlite.close();
      }
    }

    if (parsed.json || parsed.outputFormat === "json") {
      process.stdout.write(`${JSON.stringify(sessions, null, 2)}\n`);
      return;
    }

    if (sessions.length === 0) {
      console.log(
        pickText(
          parsed.locale ?? cfg.locale,
          "No sessions found for this workspace.",
          "当前工作区暂无历史会话。",
        ),
      );
      return;
    }
    for (const s of sessions) {
      const title = (s.title || "(untitled)").replace(/\s+/g, " ").slice(0, 60);
      console.log(`${s.sessionId}\t${s.updatedAt}\t${s.provider}/${s.model}\t${title}`);
    }
    return;
  }

  const overrides: Partial<AgentConfig> = {};
  if (parsed.provider) overrides.defaultProvider = parsed.provider;
  if (parsed.model) overrides.defaultModel = parsed.model;
  if (parsed.thinking) overrides.thinkingLevel = parsed.thinking;
  if (parsed.frontend) overrides.frontend = parsed.frontend;
  if (parsed.locale) overrides.locale = parsed.locale;
  if (parsed.permissionMode) overrides.permissionMode = parsed.permissionMode;
  if (parsed.autoApprove) {
    overrides.permissionMode = "full-auto";
  }
  if (parsed.maxTurns !== undefined) {
    overrides.maxInnerSteps = parsed.maxTurns;
  }
  if (parsed.systemPrompt !== undefined) {
    overrides.systemPrompt = parsed.systemPrompt;
  }

  const appendSegments: string[] = [...parsed.appendSystemPrompts];
  for (const filePath of parsed.appendSystemPromptFiles) {
    appendSegments.push(readFileSync(resolve(filePath), "utf8").trim());
  }
  const combinedAppend = appendSegments.filter((s) => s.length > 0).join("\n\n");
  if (combinedAppend) {
    overrides.appendSystemPrompt = combinedAppend;
  }

  const buildConfigForWorkspace = (
    targetWorkspaceRoot: string,
    extraOverrides?: Partial<AgentConfig>,
  ): AgentConfig => {
    const cfg = loadConfig({
      workspaceRoot: targetWorkspaceRoot,
      configPath: parsed.configPath,
      overrides: {
        ...overrides,
        ...extraOverrides,
      },
    });

    if (parsed.plugins.length > 0) {
      for (const p of parsed.plugins) {
        if (!cfg.plugins.includes(p)) {
          cfg.plugins.push(p);
        }
      }
    }

    if (parsed.baseUrl) {
      const activeProvider = cfg.providers[cfg.defaultProvider];
      if (activeProvider) {
        activeProvider.baseUrl = parsed.baseUrl;
        activeProvider.preferRemoteModels = true;
      }
    }

    return cfg;
  };

  if (parsed.command === "acp") {
    const restoreConsole = redirectConsoleToStderr(parsed.quiet);
    const acpServer = new AcpServer({
      defaultCwd: workspaceRoot,
      createRuntime: async ({ cwd, sessionId }) => {
        const sessionConfig = buildConfigForWorkspace(cwd);
        const runtime = await SessionRuntime.create({
          workspaceRoot: cwd,
          config: sessionConfig,
          sessionId,
          plugins: [builtinCommandsPlugin],
        });
        if (parsed.allowedTools.length > 0 || parsed.disallowedTools.length > 0) {
          applyToolFilters(runtime.toolRegistry, {
            allowedTools: parsed.allowedTools,
            disallowedTools: parsed.disallowedTools,
          });
        }
        return runtime;
      },
    });

    const onSignal = () => {
      void acpServer.stop();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      await acpServer.start();
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      await acpServer.stop();
      restoreConsole();
    }
    return;
  }

  const config = buildConfigForWorkspace(workspaceRoot);

  // Resolve headless prompt from --prompt-file, -p, or piped stdin
  let resolvedPrintPrompt = parsed.printPrompt;
  if (parsed.promptFile) {
    resolvedPrintPrompt = readFileSync(resolve(parsed.promptFile), "utf8").trim();
  } else if (
    parsed.printFromStdin ||
    (!resolvedPrintPrompt && config.frontend !== "gui" && process.stdin.isTTY === false)
  ) {
    const stdinText = await readStdinText();
    if (stdinText.length > 0) {
      resolvedPrintPrompt = stdinText;
    } else if (parsed.printFromStdin) {
      throw new Error("No prompt received on stdin.");
    }
  }

  const guiPlugin = createGuiPlugin({
    host: parsed.host,
    port: parsed.port,
    createWorkspaceContainer: async (nextWorkspaceRoot, current) => {
      const nextConfig = buildConfigForWorkspace(nextWorkspaceRoot, {
        locale: current?.getLocale() ?? config.locale,
        permissionMode: current?.getPermissionMode() ?? config.permissionMode,
        thinkingLevel: current?.getThinkingLevel() ?? config.thinkingLevel,
      });
      return await createRuntimeContainer({
        workspaceRoot: nextWorkspaceRoot,
        config: nextConfig,
        plugins: [builtinCommandsPlugin, defaultTuiPlugin, guiPlugin],
        connectMcpInBackground: true,
      });
    },
  });

  // In GUI mode without an explicit --cwd or --session, do not auto-register process.cwd()
  // as a workspace; wait for the user to manually trust & open a directory in the UI.
  if (
    config.frontend === "gui" &&
    !resolvedPrintPrompt &&
    !parsed.cwd &&
    !parsed.sessionId &&
    !parsed.continueSession
  ) {
    const sharedSqlite = new SqliteStore(join(resolveHomeDir(config.homeDir), "acode.db"));
    const server = createGuiServer(null, {
      host: parsed.host,
      port: parsed.port,
      baseConfig: config,
      sharedSqlite,
      createWorkspaceContainer: async (nextWorkspaceRoot, current) => {
        const nextConfig = buildConfigForWorkspace(nextWorkspaceRoot, {
          locale: current?.getLocale() ?? config.locale,
          permissionMode: current?.getPermissionMode() ?? config.permissionMode,
          thinkingLevel: current?.getThinkingLevel() ?? config.thinkingLevel,
        });
        return await createRuntimeContainer({
          workspaceRoot: nextWorkspaceRoot,
          config: nextConfig,
          plugins: [builtinCommandsPlugin, defaultTuiPlugin, guiPlugin],
          connectMcpInBackground: true,
        });
      },
    });

    try {
      const info = await server.start();
      console.log("");
      console.log(
        pickText(
          config.locale,
          "  acode — A Lightweight Coding Agent (GUI)",
          "  acode — 轻量编码智能体 (GUI)",
        ),
      );
      console.log(`  ${pickText(config.locale, "Local URL :", "本地地址 :")} ${info.url}`);
      console.log(
        `  ${pickText(config.locale, "Workspace :", "工作区   :")} ${pickText(config.locale, "(waiting for user to trust & open a directory)", "（等待用户手动信任并选择目录）")}`,
      );
      console.log(
        pickText(
          config.locale,
          "  Press Ctrl+C to stop the GUI server.",
          "  按 Ctrl+C 停止 GUI 服务。",
        ),
      );
      console.log("");

      await new Promise<void>((resolveStop) => {
        const onSignal = () => {
          process.off("SIGINT", onSignal);
          process.off("SIGTERM", onSignal);
          resolveStop();
        };
        process.on("SIGINT", onSignal);
        process.on("SIGTERM", onSignal);
      });
    } finally {
      await server.stop();
      sharedSqlite.close();
    }
    return;
  }

  const reuseLatestSession =
    Boolean(parsed.continueSession) ||
    (!parsed.sessionId && !resolvedPrintPrompt && config.frontend === "gui");

  const isMachineOutput =
    Boolean(resolvedPrintPrompt) &&
    (parsed.outputFormat === "json" || parsed.outputFormat === "stream-json");
  const restoreConsole = isMachineOutput ? redirectConsoleToStderr(parsed.quiet) : undefined;

  let runtime: SessionRuntime | undefined;
  try {
    runtime = await SessionRuntime.create({
      workspaceRoot,
      config,
      sessionId: parsed.sessionId,
      reuseLatestSession,
      plugins: [builtinCommandsPlugin, defaultTuiPlugin, guiPlugin],
    });

    if (parsed.allowedTools.length > 0 || parsed.disallowedTools.length > 0) {
      applyToolFilters(runtime.toolRegistry, {
        allowedTools: parsed.allowedTools,
        disallowedTools: parsed.disallowedTools,
      });
    }

    if (resolvedPrintPrompt) {
      const { exitCode } = await executeHeadlessPrompt(runtime, resolvedPrintPrompt, {
        outputFormat: parsed.outputFormat,
        timeoutSeconds: parsed.timeoutSeconds,
        quiet: parsed.quiet,
      });
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
      return;
    }

    const frontend = runtime.getFrontend(config.frontend);
    if (!frontend) {
      throw new Error(
        `Frontend adapter "${config.frontend}" is not registered. Loaded frontends: ${runtime.pluginHost
          .listFrontends()
          .map((f) => f.name)
          .join(", ")}`,
      );
    }

    await frontend.start(runtime);
  } finally {
    if (runtime) {
      await runtime.dispose();
    }
    restoreConsole?.();
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isDirectExecution()) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
