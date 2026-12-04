import { resolveProviderApiKey } from "../../config/loader.js";
import type { AgentConfig } from "../../config/types.js";
import type { ToolDefinition } from "../../core/types.js";
import type { AgentPlugin } from "../types.js";
import {
  createWebFetchTool,
  createWebSearchTool,
  type WebFetchProvider,
  type WebSearchProvider,
  type WebSearchResultItem,
} from "./web-tools.js";

const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1";
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export interface DeepSeekWebToolsOptions {
  config: AgentConfig;
  getActiveProviderName?: () => string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /** Maximum retries on transient 408/429/5xx errors (default: 2) */
  maxRetries?: number;
  /** Base backoff delay in ms for retries (default: 400) */
  retryBaseDelayMs?: number;
}

export interface DeepSeekSearchPluginOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  retryBaseDelayMs?: number;
}

interface DeepSeekSearchResultItem {
  rerank_score?: number;
  title?: string;
  url?: string;
  snippet?: string;
  summary?: string;
  content?: string;
  site_name?: string | null;
  site_icon?: string | null;
  date?: string | null;
  authority?: number;
}

interface DeepSeekErrorResponse {
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
}

/**
 * Normalizes a DeepSeek API base URL to the `/v1/tools/<action>` endpoint
 * whether baseUrl is `https://api.deepseek.com` or `https://api.deepseek.com/v1`.
 */
export function buildDeepSeekToolEndpoint(baseUrl: string, action: "search" | "fetch"): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/tools/${action}`;
  }
  return `${trimmed}/v1/tools/${action}`;
}

function resolveDeepSeekCredentials(
  config: AgentConfig,
  activeProviderName: string,
  env: NodeJS.ProcessEnv,
): { apiKey?: string; baseUrl: string; headers: Record<string, string> } {
  const deepseekCfg = config.providers.deepseek;
  const deepseekKey = deepseekCfg ? resolveProviderApiKey(deepseekCfg, env) : env.DEEPSEEK_API_KEY;
  if (deepseekKey) {
    return {
      apiKey: deepseekKey,
      baseUrl: deepseekCfg?.baseUrl ?? DEFAULT_DEEPSEEK_BASE_URL,
      headers: deepseekCfg?.headers ?? {},
    };
  }

  // Fallback: user may be testing DeepSeek via OPENAI_BASE_URL / ACODE_BASE_URL + OPENAI_API_KEY
  const activeCfg = config.providers[activeProviderName];
  if (activeCfg) {
    const activeKey = resolveProviderApiKey(activeCfg, env);
    if (activeKey && activeCfg.baseUrl?.toLowerCase().includes("deepseek")) {
      return {
        apiKey: activeKey,
        baseUrl: activeCfg.baseUrl,
        headers: activeCfg.headers ?? {},
      };
    }
  }

  for (const providerCfg of Object.values(config.providers)) {
    if (providerCfg.baseUrl?.toLowerCase().includes("deepseek")) {
      const key = resolveProviderApiKey(providerCfg, env);
      if (key) {
        return {
          apiKey: key,
          baseUrl: providerCfg.baseUrl,
          headers: providerCfg.headers ?? {},
        };
      }
    }
  }

  return {
    apiKey: undefined,
    baseUrl: deepseekCfg?.baseUrl ?? DEFAULT_DEEPSEEK_BASE_URL,
    headers: deepseekCfg?.headers ?? {},
  };
}

export function hasDeepSeekCredentials(
  config: AgentConfig,
  env: NodeJS.ProcessEnv = process.env,
  activeProviderName?: string,
): boolean {
  const creds = resolveDeepSeekCredentials(
    config,
    activeProviderName ?? config.defaultProvider,
    env,
  );
  return Boolean(creds.apiKey);
}

async function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function callDeepSeekToolApi<TResponse>(params: {
  action: "search" | "fetch";
  body: Record<string, unknown>;
  options: DeepSeekWebToolsOptions;
  signal: AbortSignal;
}): Promise<TResponse> {
  const env = params.options.env ?? process.env;
  const fetchImpl = params.options.fetchImpl ?? fetch;
  const maxRetries = params.options.maxRetries ?? 2;
  const baseDelay = params.options.retryBaseDelayMs ?? 400;

  const activeProvider =
    params.options.getActiveProviderName?.() ?? params.options.config.defaultProvider;
  const creds = resolveDeepSeekCredentials(params.options.config, activeProvider, env);
  if (!creds.apiKey) {
    throw new Error(
      "DeepSeek API key not found. Set DEEPSEEK_API_KEY (or configure providers.deepseek.apiKey) to use DeepSeek web_search / web_fetch.",
    );
  }

  const endpoint = buildDeepSeekToolEndpoint(creds.baseUrl, params.action);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${creds.apiKey}`,
    ...creds.headers,
  };

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (params.signal.aborted) {
      throw new Error("Request aborted.");
    }

    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(params.body),
        signal: params.signal,
      });
    } catch (err) {
      if (params.signal.aborted) {
        throw new Error("Request aborted.");
      }
      if (attempt < maxRetries) {
        await sleepWithAbort(baseDelay * 2 ** attempt, params.signal);
        continue;
      }
      throw new Error(
        `DeepSeek ${params.action} network error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (response.ok) {
      return (await response.json()) as TResponse;
    }

    const rawErr = await response.text().catch(() => "");
    let errMessage = rawErr.slice(0, 400);
    try {
      const parsed = JSON.parse(rawErr) as DeepSeekErrorResponse;
      if (parsed.error?.message) {
        errMessage = parsed.error.message;
      }
    } catch {
      // Keep raw text snippet
    }

    if (RETRYABLE_STATUSES.has(response.status) && attempt < maxRetries) {
      await sleepWithAbort(baseDelay * 2 ** attempt, params.signal);
      continue;
    }

    throw new Error(`DeepSeek ${params.action} failed (HTTP ${response.status}): ${errMessage}`);
  }

  throw new Error(`DeepSeek ${params.action} failed after retries.`);
}

/**
 * DeepSeek Search API implementation of the generic `WebSearchProvider` interface.
 */
export function createDeepSeekSearchProvider(options: DeepSeekWebToolsOptions): WebSearchProvider {
  return {
    name: "deepseek",
    async search(request, signal) {
      const body: Record<string, unknown> = {
        query: request.query,
        count: request.count ?? 10,
        need_content: request.needContent ?? false,
      };
      if (request.oriQuestion) body.ori_question = request.oriQuestion;
      if (request.localization) body.localization = request.localization;

      const data = await callDeepSeekToolApi<{ results?: DeepSeekSearchResultItem[] }>({
        action: "search",
        body,
        options,
        signal,
      });

      const items = Array.isArray(data.results) ? data.results : [];
      return items.map(
        (item): WebSearchResultItem => ({
          title: item.title?.trim() || "(untitled)",
          url: item.url?.trim() || "",
          snippet: item.snippet,
          summary: item.summary,
          content: item.content,
          siteName: item.site_name ?? undefined,
          date: item.date ?? undefined,
          score: item.rerank_score,
          authority: item.authority,
        }),
      );
    },
  };
}

/**
 * DeepSeek Fetch API implementation of the generic `WebFetchProvider` interface.
 */
export function createDeepSeekFetchProvider(options: DeepSeekWebToolsOptions): WebFetchProvider {
  return {
    name: "deepseek",
    async fetch(request, signal) {
      const data = await callDeepSeekToolApi<{ title?: string; content?: string }>({
        action: "fetch",
        body: { url: request.url },
        options,
        signal,
      });

      let content = data.content?.trim() || "(empty page content)";
      if (request.maxChars && content.length > request.maxChars) {
        content = `${content.slice(0, request.maxChars)}\n\n[... truncated at ${request.maxChars} chars]`;
      }
      return {
        url: request.url,
        title: data.title?.trim() || undefined,
        content,
      };
    },
  };
}

/**
 * Creates `web_search` and `web_fetch` tools powered by DeepSeek's Search & Fetch Tool APIs
 * (https://api-docs.deepseek.com/zh-cn/guides/search/).
 */
export function createDeepSeekWebTools(options: DeepSeekWebToolsOptions): ToolDefinition[] {
  const searchTool = createWebSearchTool(
    createDeepSeekSearchProvider(options),
    "Search the live web using DeepSeek Search API. Returns ranked results with title, URL, summary, score, authority, and optional full page content.",
  );
  const fetchTool = createWebFetchTool(
    createDeepSeekFetchProvider(options),
    "Fetch a web page as clean Markdown text using DeepSeek Fetch API. Useful for reading full articles or documentation found via web_search.",
  );
  return [searchTool, fetchTool];
}

/**
 * Optional plugin providing DeepSeek-backed `web_search` and `web_fetch` tools.
 * Enable via `plugins: ["deepseek-search"]` in config.json, `--plugin deepseek-search`,
 * or pass `createDeepSeekSearchPlugin()` programmatically.
 */
export function createDeepSeekSearchPlugin(options: DeepSeekSearchPluginOptions = {}): AgentPlugin {
  return {
    name: "deepseek-search",
    version: "0.1.0",
    description: "Optional DeepSeek Search & Fetch API plugin (web_search, web_fetch)",
    setup(api, config) {
      for (const tool of createDeepSeekWebTools({
        config,
        env: options.env,
        fetchImpl: options.fetchImpl,
        maxRetries: options.maxRetries,
        retryBaseDelayMs: options.retryBaseDelayMs,
      })) {
        api.registerTool(tool);
      }
    },
  };
}

export const deepseekSearchPlugin: AgentPlugin = createDeepSeekSearchPlugin();
