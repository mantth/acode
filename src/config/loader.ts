import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { normalizePermissionMode } from "../core/types.js";
import { normalizeLocale } from "../i18n/index.js";
import {
  type AgentConfig,
  AgentConfigSchema,
  type ModelConfigObject,
  type ModelEntry,
  type ProviderConfig,
} from "./types.js";

export function normalizeModelEntry(entry: ModelEntry): ModelConfigObject {
  return typeof entry === "string" ? { id: entry } : entry;
}

export function resolveModelLimits(
  providerCfg: ProviderConfig | undefined,
  modelId: string,
  fallback: { contextWindow: number; maxOutputTokens: number },
): { contextWindow: number; maxOutputTokens: number } {
  const modelObj = providerCfg?.models?.map(normalizeModelEntry).find((m) => m.id === modelId);
  return {
    contextWindow: modelObj?.contextWindow ?? providerCfg?.contextWindow ?? fallback.contextWindow,
    maxOutputTokens:
      modelObj?.maxOutputTokens ?? providerCfg?.maxOutputTokens ?? fallback.maxOutputTokens,
  };
}

export const BUILTIN_PROVIDERS: Record<string, ProviderConfig> = {
  openai: {
    protocol: "openai-compat",
    apiKeyEnv: "OPENAI_API_KEY",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o",
    models: [
      { id: "gpt-4o", contextWindow: 128_000, maxOutputTokens: 16_384 },
      { id: "gpt-4o-mini", contextWindow: 128_000, maxOutputTokens: 16_384 },
      { id: "o3-mini", contextWindow: 200_000, maxOutputTokens: 100_000 },
    ],
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
  },
  "openai-compat": {
    protocol: "openai-compat",
    apiKeyEnv: "OPENAI_API_KEY",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    models: ["gpt-4o-mini", "gpt-4o"],
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
  },
  "openai-responses": {
    protocol: "openai-responses",
    apiKeyEnv: "OPENAI_API_KEY",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o",
    models: [
      { id: "gpt-4o", contextWindow: 128_000, maxOutputTokens: 16_384 },
      { id: "gpt-4o-mini", contextWindow: 128_000, maxOutputTokens: 16_384 },
      { id: "o3-mini", contextWindow: 200_000, maxOutputTokens: 100_000 },
    ],
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    store: false,
  },
  deepseek: {
    protocol: "openai-compat",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    models: [
      { id: "deepseek-chat", contextWindow: 64_000, maxOutputTokens: 8_192 },
      { id: "deepseek-reasoner", contextWindow: 64_000, maxOutputTokens: 8_192 },
    ],
    contextWindow: 64_000,
    maxOutputTokens: 8_192,
  },
  openrouter: {
    protocol: "openai-compat",
    apiKeyEnv: "OPENROUTER_API_KEY",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-4",
    models: [
      "anthropic/claude-sonnet-4",
      "openai/gpt-4o",
      "google/gemini-2.5-flash",
      "deepseek/deepseek-chat",
    ],
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
  },
  ollama: {
    protocol: "openai-compat",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen2.5-coder:14b",
    models: ["qwen2.5-coder:14b", "llama3.3:70b", "deepseek-r1:14b"],
    contextWindow: 32_768,
    maxOutputTokens: 4_096,
  },
  anthropic: {
    protocol: "anthropic",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    baseUrl: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-4-20250514",
    models: [
      { id: "claude-sonnet-4-20250514", contextWindow: 200_000, maxOutputTokens: 16_384 },
      { id: "claude-3-7-sonnet-20250219", contextWindow: 200_000, maxOutputTokens: 16_384 },
      { id: "claude-3-5-haiku-20241022", contextWindow: 200_000, maxOutputTokens: 8_192 },
    ],
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
  },
  gemini: {
    protocol: "gemini",
    apiKeyEnv: "GEMINI_API_KEY",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
    models: [
      { id: "gemini-2.5-flash", contextWindow: 1_000_000, maxOutputTokens: 8_192 },
      { id: "gemini-2.5-pro", contextWindow: 1_000_000, maxOutputTokens: 8_192 },
    ],
    contextWindow: 1_000_000,
    maxOutputTokens: 8_192,
  },
};

export interface LoadConfigOptions {
  workspaceRoot?: string;
  configPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  overrides?: Omit<Partial<AgentConfig>, "permissions" | "subAgents" | "sandbox"> & {
    permissions?: Partial<AgentConfig["permissions"]>;
    subAgents?: Partial<AgentConfig["subAgents"]>;
    sandbox?: Partial<AgentConfig["sandbox"]>;
  };
}

function readJsonFileIfExists(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid config JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    const existing = result[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      result[key] = deepMerge(existing, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

export function resolveHomeDir(
  explicitHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (explicitHome) return resolve(explicitHome);
  if (env.ACODE_HOME) return resolve(env.ACODE_HOME);
  return join(homedir(), ".acode");
}

function inferDefaultProviderFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  if (env.ACODE_PROVIDER) return env.ACODE_PROVIDER;
  if (env.OPENAI_API_KEY) return "openai";
  if (env.ANTHROPIC_API_KEY) return "anthropic";
  if (env.GEMINI_API_KEY) return "gemini";
  if (env.DEEPSEEK_API_KEY) return "deepseek";
  if (env.OPENROUTER_API_KEY) return "openrouter";
  return undefined;
}

export function loadConfig(options: LoadConfigOptions = {}): AgentConfig {
  const env = options.env ?? process.env;
  const homeDir = resolveHomeDir(options.homeDir, env);
  const workspaceRoot = resolve(options.workspaceRoot ?? process.cwd());

  const globalConfigPath = join(homeDir, "config.json");
  const projectConfigPath = join(workspaceRoot, ".acode", "config.json");

  let merged: Record<string, unknown> = {
    homeDir,
    providers: BUILTIN_PROVIDERS,
  };

  merged = deepMerge(merged, readJsonFileIfExists(globalConfigPath));
  merged = deepMerge(merged, readJsonFileIfExists(projectConfigPath));

  if (options.configPath) {
    merged = deepMerge(merged, readJsonFileIfExists(resolve(options.configPath)));
  }

  // Apply standard environment overrides
  const envProviders: Record<string, Record<string, unknown>> = {};
  if (env.OPENAI_BASE_URL) {
    envProviders.openai = { baseUrl: env.OPENAI_BASE_URL, preferRemoteModels: true };
    envProviders["openai-compat"] = { baseUrl: env.OPENAI_BASE_URL, preferRemoteModels: true };
    envProviders["openai-responses"] = { baseUrl: env.OPENAI_BASE_URL, preferRemoteModels: true };
  }
  if (env.ANTHROPIC_BASE_URL) {
    envProviders.anthropic = { baseUrl: env.ANTHROPIC_BASE_URL };
  }
  if (env.GEMINI_BASE_URL) {
    envProviders.gemini = { baseUrl: env.GEMINI_BASE_URL };
  }
  if (Object.keys(envProviders).length > 0) {
    merged = deepMerge(merged, { providers: envProviders });
  }

  const inferredProvider = inferDefaultProviderFromEnv(env);
  if (inferredProvider && !merged.defaultProvider) {
    merged.defaultProvider = inferredProvider;
  }
  if (env.ACODE_PROVIDER) {
    merged.defaultProvider = env.ACODE_PROVIDER;
  }
  if (env.ACODE_MODEL) {
    merged.defaultModel = env.ACODE_MODEL;
  }
  if (env.ACODE_THINKING) {
    merged.thinkingLevel = env.ACODE_THINKING.trim().toLowerCase();
  }
  const envLocale = normalizeLocale(env.ACODE_LANG ?? env.ACODE_LOCALE);
  if (envLocale) {
    merged.locale = envLocale;
  }
  const envPermissionMode = normalizePermissionMode(env.ACODE_PERMISSION_MODE);
  if (envPermissionMode) {
    merged.permissionMode = envPermissionMode;
  }
  const envSubAgents: Record<string, unknown> = {};
  if (env.ACODE_SUBAGENT_PROVIDER) {
    envSubAgents.defaultProvider = env.ACODE_SUBAGENT_PROVIDER.trim();
  }
  if (env.ACODE_SUBAGENT_MODEL) {
    envSubAgents.defaultModel = env.ACODE_SUBAGENT_MODEL.trim();
  }
  if (env.ACODE_SUBAGENT_THINKING) {
    envSubAgents.defaultThinkingLevel = env.ACODE_SUBAGENT_THINKING.trim().toLowerCase();
  }
  if (Object.keys(envSubAgents).length > 0) {
    merged = deepMerge(merged, { subAgents: envSubAgents });
  }
  if (env.ACODE_SANDBOX_MODE) {
    merged = deepMerge(merged, {
      sandbox: { mode: env.ACODE_SANDBOX_MODE.trim().toLowerCase() },
    });
  }
  if (env.ACODE_BASE_URL) {
    const activeProvider = String(merged.defaultProvider ?? "openai");
    merged = deepMerge(merged, {
      providers: {
        [activeProvider]: { baseUrl: env.ACODE_BASE_URL, preferRemoteModels: true },
      },
    });
  }
  if (env.ACODE_API_KEY) {
    const activeProvider = String(merged.defaultProvider ?? "openai");
    merged = deepMerge(merged, {
      providers: {
        [activeProvider]: { apiKey: env.ACODE_API_KEY },
      },
    });
  }

  if (options.overrides) {
    merged = deepMerge(merged, options.overrides as Record<string, unknown>);
  }

  if (typeof merged.locale === "string") {
    const normalized = normalizeLocale(merged.locale);
    if (normalized) {
      merged.locale = normalized;
    }
  }
  if (typeof merged.permissionMode === "string") {
    const normalizedMode = normalizePermissionMode(merged.permissionMode);
    if (normalizedMode) {
      merged.permissionMode = normalizedMode;
    }
  }

  const parsed = AgentConfigSchema.parse(merged);

  // If user switched defaultProvider but did not explicitly set defaultModel, pick provider default
  const providerCfg = parsed.providers[parsed.defaultProvider];
  if (
    providerCfg?.defaultModel &&
    !env.ACODE_MODEL &&
    !options.overrides?.defaultModel &&
    merged.defaultModel === undefined
  ) {
    parsed.defaultModel = providerCfg.defaultModel;
  }

  return parsed;
}

export function resolveProviderApiKey(
  providerConfig: ProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (providerConfig.apiKey) return providerConfig.apiKey;
  if (providerConfig.apiKeyEnv && env[providerConfig.apiKeyEnv]) {
    return env[providerConfig.apiKeyEnv];
  }
  return undefined;
}
