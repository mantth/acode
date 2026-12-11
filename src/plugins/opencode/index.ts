import { randomUUID } from "node:crypto";
import { resolveProviderApiKey } from "../../config/loader.js";
import type { AgentConfig, ProviderConfig } from "../../config/types.js";
import { OpenAICompatProvider } from "../../llm/providers/openai-compat.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent, RemoteModelInfo } from "../../llm/types.js";
import type { AgentPlugin, PluginAPI } from "../types.js";

/** Default OpenCode Go inference base URL (OpenAI-compatible surface). */
export const OPENCODE_GO_BASE_URL = "https://opencode.ai/inference/go/v1";
/** OpenCode Go requires a stable per-conversation id in this header. */
export const OPENCODE_GO_SESSION_HEADER = "x-opencode-session";
/** Built-in provider names treated as OpenCode Go when configured. */
export const OPENCODE_PROVIDER_NAMES = ["opencode", "opencode-go"] as const;
/** Identify acode instead of a generic SDK/HTTP client, as OpenCode Go requests. */
export const OPENCODE_USER_AGENT = "acode/0.1.0";

const MAX_SESSION_ID_LENGTH = 128;

export interface OpencodeProviderPluginOptions {
  /** Extra provider names to wrap (providers with an OpenCode Go baseUrl are auto-detected). */
  providerNames?: string[];
  /** Base URL used when `providers.<name>.baseUrl` is omitted. */
  baseUrl?: string;
  /** Custom user agent sent to OpenCode Go. */
  userAgent?: string;
  /** Environment used to resolve `providers.<name>.apiKeyEnv`. */
  env?: NodeJS.ProcessEnv;
  /** Injectable fetch implementation for tests or HTTP proxies. */
  fetchImpl?: typeof fetch;
}

export function isOpencodeGoBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    return url.hostname === "opencode.ai" && /\/inference\/go(?:\/|$)/.test(url.pathname);
  } catch {
    return false;
  }
}

/** True when a config contains an OpenCode Go provider that needs session-header routing. */
export function isOpencodeProviderConfig(config: AgentConfig): boolean {
  return Object.entries(config.providers).some(
    ([name, cfg]) =>
      (OPENCODE_PROVIDER_NAMES as readonly string[]).includes(name) ||
      isOpencodeGoBaseUrl(cfg.baseUrl),
  );
}

function sanitizeSessionId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value
    .trim()
    .replace(/[^A-Za-z0-9._:-]+/g, "_")
    .slice(0, MAX_SESSION_ID_LENGTH);
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Thin OpenAI-compatible wrapper that adds the headers OpenCode Go requires:
 * - `x-opencode-session`: stable conversation id (acode session id when available)
 * - `User-Agent`: acode's own client identity instead of the underlying fetch default
 */
class OpencodeGoProvider implements LLMProvider {
  readonly protocol = "openai-compat";
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly userAgent: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly configuredHeaders: Record<string, string>;
  /** Stable id for internal calls (compaction/eval) that carry no conversation context. */
  private readonly fallbackSessionId = `acode-${randomUUID()}`;

  constructor(
    readonly name: string,
    providerConfig: ProviderConfig,
    options: {
      baseUrl: string;
      userAgent: string;
      env?: NodeJS.ProcessEnv;
      fetchImpl?: typeof fetch;
    },
  ) {
    this.baseUrl = providerConfig.baseUrl ?? options.baseUrl;
    this.apiKey = resolveProviderApiKey(providerConfig, options.env ?? process.env);
    this.userAgent = options.userAgent;
    this.fetchImpl = options.fetchImpl;
    this.configuredHeaders = providerConfig.headers ?? {};
  }

  private delegate(sessionId: string): OpenAICompatProvider {
    return new OpenAICompatProvider({
      name: this.name,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      headers: {
        ...this.configuredHeaders,
        "User-Agent": this.userAgent,
        [OPENCODE_GO_SESSION_HEADER]: sessionId,
      },
      fetchImpl: this.fetchImpl,
    });
  }

  async *stream(request: LLMRequest): AsyncIterable<LLMStreamEvent> {
    const sessionId = sanitizeSessionId(request.sessionId) ?? this.fallbackSessionId;
    yield* this.delegate(sessionId).stream(request);
  }

  async listModels(signal?: AbortSignal): Promise<RemoteModelInfo[]> {
    return (await this.delegate(this.fallbackSessionId).listModels?.(signal)) ?? [];
  }
}

/**
 * OpenCode Go provider plugin (`opencode-provider`).
 *
 * Wraps configured OpenAI-compatible providers targeting `opencode.ai/inference/go`
 * (including providers named `opencode` / `opencode-go`) so streaming chat requests
 * satisfy Go's mandatory session-header routing.
 */
export function createOpencodeProviderPlugin(
  options: OpencodeProviderPluginOptions = {},
): AgentPlugin {
  return {
    name: "opencode-provider",
    version: "0.1.0",
    description:
      "OpenCode Go provider adapter: sends x-opencode-session and a stable client User-Agent",
    setup(api: PluginAPI, config: AgentConfig) {
      const names = new Set<string>([...OPENCODE_PROVIDER_NAMES, ...(options.providerNames ?? [])]);
      for (const [name, cfg] of Object.entries(config.providers)) {
        if (isOpencodeGoBaseUrl(cfg.baseUrl)) names.add(name);
      }

      for (const name of names) {
        const providerConfig = config.providers[name];
        if (providerConfig?.protocol !== "openai-compat") continue;
        api.registerProvider(
          name,
          new OpencodeGoProvider(name, providerConfig, {
            baseUrl: options.baseUrl ?? OPENCODE_GO_BASE_URL,
            userAgent: options.userAgent ?? OPENCODE_USER_AGENT,
            env: options.env,
            fetchImpl: options.fetchImpl,
          }),
        );
      }
    },
  };
}

export const opencodeProviderPlugin: AgentPlugin = createOpencodeProviderPlugin();
