import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { PermissionMode, ThinkingLevel } from "../core/types.js";
import type { Locale } from "../i18n/index.js";
import { BUILTIN_PROVIDERS, resolveHomeDir } from "./loader.js";
import { AgentConfigSchema } from "./types.js";

const DEFAULT_MODELS_BY_PROVIDER: Record<string, string> = {
  openai: "gpt-4o",
  "openai-compat": "gpt-4o",
  "openai-responses": "gpt-5",
  deepseek: "deepseek-chat",
  openrouter: "openai/gpt-4o",
  ollama: "qwen2.5-coder:14b",
  anthropic: "claude-sonnet-4-20250514",
  gemini: "gemini-2.5-pro",
};

export interface InitConfigOptions {
  workspaceRoot?: string;
  homeDir?: string;
  configPath?: string;
  global?: boolean;
  force?: boolean;
  provider?: string;
  model?: string;
  baseUrl?: string;
  locale?: Locale;
  permissionMode?: PermissionMode;
  frontend?: string;
  thinkingLevel?: ThinkingLevel;
  env?: NodeJS.ProcessEnv;
}

export interface InitConfigResult {
  filePath: string;
  created: boolean;
  overwritten: boolean;
  config: Record<string, unknown>;
}

export function resolveInitConfigPath(options: InitConfigOptions = {}): string {
  const env = options.env ?? process.env;
  if (options.configPath) {
    return resolve(options.configPath);
  }
  if (options.global) {
    return join(resolveHomeDir(options.homeDir, env), "config.json");
  }
  const workspaceRoot = resolve(options.workspaceRoot ?? process.cwd());
  return join(workspaceRoot, ".acode", "config.json");
}

export function buildDefaultConfigTemplate(
  options: InitConfigOptions = {},
): Record<string, unknown> {
  const providerName = options.provider?.trim() || "openai";
  const builtin = BUILTIN_PROVIDERS[providerName];
  const defaultModel =
    options.model?.trim() || DEFAULT_MODELS_BY_PROVIDER[providerName] || "gpt-4o";

  const providerBlock: Record<string, unknown> = {
    protocol: builtin?.protocol ?? "openai-compat",
  };
  if (builtin?.apiKeyEnv) {
    providerBlock.apiKeyEnv = builtin.apiKeyEnv;
  } else if (providerName !== "ollama") {
    providerBlock.apiKeyEnv = "OPENAI_API_KEY";
  }
  const resolvedBaseUrl = options.baseUrl?.trim() || builtin?.baseUrl;
  if (resolvedBaseUrl) {
    providerBlock.baseUrl = resolvedBaseUrl;
  }

  const template: Record<string, unknown> = {
    defaultProvider: providerName,
    defaultModel,
    frontend: options.frontend?.trim() || "tui",
    locale: options.locale ?? "en",
    permissionMode: options.permissionMode ?? "default",
    thinkingLevel: options.thinkingLevel ?? "off",
    // Runaway turns are bounded by the request/tool watchdogs, repeat detection and
    // your own abort. maxInnerSteps / maxToolCallsPerTurn default to 0 (no ceiling);
    maxInnerSteps: 0,
    maxToolCallsPerTurn: 0,
    maxConsecutiveToolErrors: 5,
    maxRepeatedToolResults: 2,
    maxConsecutiveLengthResponses: 2,
    maxEmptyResponseRetries: 1,
    turnTimeoutMs: 1_200_000,
    llmIdleTimeoutMs: 60_000,
    toolExecutionTimeoutMs: 300_000,
    providers: {
      [providerName]: providerBlock,
    },
    mcpServers: {},
    plugins: [],
    // Programmatic Tool Calling (enabled via plugins: ["ptc"]).
    // allowedTools wins over allowedCategories when non-empty.
    ptc: {
      allowedTools: [],
      allowedCategories: ["read"],
      outputFormat: "json",
    },
    selfCheck: {
      enabled: true,
      // Empty array auto-detects `typecheck` / `lint` / `test` scripts from package.json.
      commands: [],
      requireForMerge: true,
    },
    // Per-session JSONL execution traces powering the `trace_summary` tool.
    trace: {
      enabled: true,
    },
    // Offline eval suites: opt-in because each run spends real tokens.
    evals: {
      enabled: false,
      suites: ["evals/smoke.json"],
      // Set true to also run the suites as a worktree merge gate.
      requireForMerge: false,
      minPassRate: 1,
    },
    // "shared" = one acode.db for all workspaces; "workspace" = one per workspace data dir.
    storage: {
      dbScope: "shared",
    },
    // "auto" picks the cheapest enforced boundary: mxc (Windows), bwrap (Linux),
    // seatbelt (macOS), docker as a last resort.
    sandbox: {
      mode: "off",
      allowNetwork: false,
      failClosed: true,
      // Windows: "mxc" needs the optional @microsoft/mxc-sdk (or place wxc-exec.exe in
      // <ACODE_HOME>/bin/, or set mxcExecPath). "auto" skips it when it is not installed.
    },
  };

  // Validate against schema to guarantee the generated config is always loadable
  AgentConfigSchema.parse(template);

  return template;
}

export function initConfig(options: InitConfigOptions = {}): InitConfigResult {
  const filePath = resolveInitConfigPath(options);
  const template = buildDefaultConfigTemplate(options);
  const alreadyExists = existsSync(filePath);

  if (alreadyExists && !options.force) {
    return {
      filePath,
      created: false,
      overwritten: false,
      config: template,
    };
  }

  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(template, null, 2)}\n`, "utf8");

  return {
    filePath,
    created: !alreadyExists,
    overwritten: alreadyExists,
    config: template,
  };
}
