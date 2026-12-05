#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initConfig } from "./config/init.js";
import { loadConfig, resolveHomeDir } from "./config/loader.js";
import type { AgentConfig } from "./config/types.js";
import { createRuntimeContainer } from "./core/runtime-container.js";
import { SessionRuntime } from "./core/session-runtime.js";
import {
  normalizePermissionMode,
  PERMISSION_MODES,
  type PermissionMode,
  THINKING_LEVELS,
  type ThinkingLevel,
} from "./core/types.js";
import { LOCALES, type Locale, normalizeLocale, pickText } from "./i18n/index.js";
import { builtinCommandsPlugin } from "./plugins/builtin-commands.js";
import { SqliteStore } from "./storage/sqlite-store.js";
import { createGuiPlugin } from "./ui/gui/gui-plugin.js";
import { createGuiServer } from "./ui/gui/server.js";
import { defaultTuiPlugin } from "./ui/tui/tui-plugin.js";

interface CliArgs {
  command?: "init";
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
  baseUrl?: string;
  cwd?: string;
  sessionId?: string;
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
  autoApprove?: boolean;
  help?: boolean;
  version?: boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = { plugins: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token) continue;
    if (token === "-h" || token === "--help") {
      args.help = true;
    } else if (token === "-v" || token === "--version") {
      args.version = true;
    } else if (token === "--auto-approve" || token === "-y") {
      args.autoApprove = true;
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
    } else if ((token === "--print" || token === "-p") && argv[i + 1]) {
      args.printPrompt = argv[++i];
    } else if (token === "init" && !args.command && !args.printPrompt) {
      args.command = "init";
    } else if (!token.startsWith("-") && !args.printPrompt) {
      args.printPrompt = token;
    }
  }
  return args;
}

function printHelp(locale: Locale = "en"): void {
  if (locale === "zh") {
    console.log(`acode — 轻量编码智能体

用法:
  acode [选项] [提示词]
  acode init [选项]            初始化生成 config.json（默认 .acode/config.json）

选项:
  -p, --print <prompt>         以无头打印模式运行单次提示并退出
  -P, --provider <name>        LLM 提供商 (openai, openai-compat, openai-responses, deepseek, openrouter, ollama, anthropic, gemini)
  -m, --model <model>          模型名称
  -t, --thinking <level>       思考/推理强度 (off, low, medium, high, xhigh)
      --base-url <url>         覆盖当前提供商的 API Base URL
      --plugin <name|path>     启用内置可选插件 (如 web-search, web-fetch, deepseek-search) 或外部模块 (可重复)
  -C, --cwd <dir>              工作区根目录 (默认: 当前目录)
  -s, --session <id>           恢复或创建指定会话 ID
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

Options:
  -p, --print <prompt>         Run a single prompt in headless print mode and exit
  -P, --provider <name>        LLM provider (openai, openai-compat, openai-responses, deepseek, openrouter, ollama, anthropic, gemini)
  -m, --model <model>          Model name
  -t, --thinking <level>       Thinking/reasoning effort (off, low, medium, high, xhigh)
      --base-url <url>         Override API base URL for active provider
      --plugin <name|path>     Enable an optional plugin (e.g. web-search, web-fetch, deepseek-search) or external module (repeatable)
  -C, --cwd <dir>              Workspace root directory (default: current directory)
  -s, --session <id>           Resume or create a specific session ID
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

  const workspaceRoot = parsed.cwd ?? process.cwd();
  const config = buildConfigForWorkspace(workspaceRoot);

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
      });
    },
  });

  // In GUI mode without an explicit --cwd or --session, do not auto-register process.cwd()
  // as a workspace; wait for the user to manually trust & open a directory in the UI.
  if (config.frontend === "gui" && !parsed.printPrompt && !parsed.cwd && !parsed.sessionId) {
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

  const reuseLatestSession = !parsed.sessionId && !parsed.printPrompt && config.frontend === "gui";

  const runtime = await SessionRuntime.create({
    workspaceRoot,
    config,
    sessionId: parsed.sessionId,
    reuseLatestSession,
    plugins: [builtinCommandsPlugin, defaultTuiPlugin, guiPlugin],
  });

  try {
    if (parsed.printPrompt) {
      runtime.eventBus.subscribe((event) => {
        if (event.type === "message_delta") {
          process.stdout.write(event.delta);
        } else if (event.type === "error") {
          process.stderr.write(`\nError: ${event.error}\n`);
        }
      });
      await runtime.prompt(parsed.printPrompt);
      process.stdout.write("\n");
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
    await runtime.dispose();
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
