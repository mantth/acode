import { z } from "zod";
import { resolveProviderApiKey } from "../config/loader.js";
import type { AgentConfig } from "../config/types.js";
import type { ToolDefinition } from "../core/types.js";
import type { AgentPlugin } from "./types.js";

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

const WebSearchParams = z.object({
  query: z
    .string()
    .trim()
    .min(1, "query cannot be blank")
    .max(128, "query must be at most 128 characters")
    .describe(
      'Search query (1-128 chars). Supports operators: site:, -site:, -keyword, -"phrase", "exact phrase", lang:zh,en, after:YYYY-MM-DD, before:YYYY-MM-DD.',
    ),
  count: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Number of search results to return (1-50, default 10)"),
  ori_question: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe("Optional original user question (1-128 chars) to help search intent"),
  localization: z.string().optional().describe("Optional IP address for localized search results"),
  need_content: z
    .boolean()
    .optional()
    .describe("Whether to include full page body in content field (default false)"),
});

const WebFetchParams = z.object({
  url: z
    .string()
    .trim()
    .min(1)
    .max(8192, "url must be at most 8192 characters")
    .describe("HTTP/HTTPS URL to fetch as Markdown (must have a host and no username/password)"),
});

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

  // Fallback: user may be testing DeepSeek via OPENAI_BASE_URL / ATEAM_BASE_URL + OPENAI_API_KEY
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
}): Promise<{ ok: true; data: TResponse } | { ok: false; error: string }> {
  const env = params.options.env ?? process.env;
  const fetchImpl = params.options.fetchImpl ?? fetch;
  const maxRetries = params.options.maxRetries ?? 2;
  const baseDelay = params.options.retryBaseDelayMs ?? 400;

  const activeProvider =
    params.options.getActiveProviderName?.() ?? params.options.config.defaultProvider;
  const creds = resolveDeepSeekCredentials(params.options.config, activeProvider, env);
  if (!creds.apiKey) {
    return {
      ok: false,
      error:
        "DeepSeek API key not found. Set DEEPSEEK_API_KEY (or configure providers.deepseek.apiKey) to use web_search / web_fetch.",
    };
  }

  const endpoint = buildDeepSeekToolEndpoint(creds.baseUrl, params.action);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${creds.apiKey}`,
    ...creds.headers,
  };

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (params.signal.aborted) {
      return { ok: false, error: "Request aborted." };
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
        return { ok: false, error: "Request aborted." };
      }
      if (attempt < maxRetries) {
        await sleepWithAbort(baseDelay * 2 ** attempt, params.signal);
        continue;
      }
      return {
        ok: false,
        error: `DeepSeek ${params.action} network error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (response.ok) {
      const data = (await response.json()) as TResponse;
      return { ok: true, data };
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

    return {
      ok: false,
      error: `DeepSeek ${params.action} failed (HTTP ${response.status}): ${errMessage}`,
    };
  }

  return { ok: false, error: `DeepSeek ${params.action} failed after retries.` };
}

function formatSearchResults(query: string, results: DeepSeekSearchResultItem[]): string {
  if (results.length === 0) {
    return `No search results found for query: "${query}"`;
  }

  const blocks = results.map((item, idx) => {
    const title = item.title?.trim() || "(untitled)";
    const url = item.url?.trim() || "";
    const metaParts: string[] = [];
    if (item.site_name) metaParts.push(item.site_name);
    if (item.date) metaParts.push(item.date);
    if (typeof item.rerank_score === "number") {
      metaParts.push(`score=${item.rerank_score.toFixed(2)}`);
    }
    if (typeof item.authority === "number" && item.authority >= 0) {
      metaParts.push(`authority=${item.authority}`);
    }

    const lines = [`${idx + 1}. ${title}`, `   URL: ${url}`];
    if (metaParts.length > 0) {
      lines.push(`   Meta: ${metaParts.join(" | ")}`);
    }
    const bodyText = item.summary?.trim() || item.snippet?.trim();
    if (bodyText) {
      lines.push(`   Summary: ${bodyText}`);
    }
    if (item.content?.trim()) {
      lines.push(`   Content:\n${item.content.trim()}`);
    }
    return lines.join("\n");
  });

  return `Search results for "${query}" (${results.length} hits):\n\n${blocks.join("\n\n")}`;
}

function validateFetchUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "Invalid URL format.";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "URL must use http:// or https:// protocol.";
  }
  if (!parsed.hostname) {
    return "URL must include a valid host.";
  }
  if (parsed.username || parsed.password) {
    return "URL must not contain embedded username or password credentials.";
  }
  return null;
}

/**
 * Creates `web_search` and `web_fetch` tools powered by DeepSeek's Search & Fetch Tool APIs
 * (https://api-docs.deepseek.com/zh-cn/guides/search/).
 */
export function createDeepSeekWebTools(options: DeepSeekWebToolsOptions): ToolDefinition[] {
  const webSearchTool: ToolDefinition<typeof WebSearchParams> = {
    name: "web_search",
    description:
      "Search the live web using DeepSeek Search API. Returns ranked results with title, URL, summary, score, authority, and optional full page content.",
    category: "network",
    parameters: WebSearchParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof WebSearchParams>;
      const body: Record<string, unknown> = {
        query: args.query,
        count: args.count ?? 10,
        need_content: args.need_content ?? false,
      };
      if (args.ori_question) body.ori_question = args.ori_question;
      if (args.localization) body.localization = args.localization;

      const res = await callDeepSeekToolApi<{ results?: DeepSeekSearchResultItem[] }>({
        action: "search",
        body,
        options,
        signal: ctx.signal,
      });

      if (!res.ok) {
        return { content: res.error, isError: true };
      }

      const items = Array.isArray(res.data.results) ? res.data.results : [];
      return {
        content: formatSearchResults(args.query, items),
        details: { resultCount: items.length },
      };
    },
  };

  const webFetchTool: ToolDefinition<typeof WebFetchParams> = {
    name: "web_fetch",
    description:
      "Fetch a web page as clean Markdown text using DeepSeek Fetch API. Useful for reading full articles or documentation found via web_search.",
    category: "network",
    parameters: WebFetchParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof WebFetchParams>;
      const urlError = validateFetchUrl(args.url);
      if (urlError) {
        return { content: `Invalid url: ${urlError}`, isError: true };
      }

      const res = await callDeepSeekToolApi<{ title?: string; content?: string }>({
        action: "fetch",
        body: { url: args.url },
        options,
        signal: ctx.signal,
      });

      if (!res.ok) {
        return { content: res.error, isError: true };
      }

      const title = res.data.title?.trim();
      const content = res.data.content?.trim() || "(empty page content)";
      const header = title ? `# ${title}\nSource: ${args.url}\n\n` : `Source: ${args.url}\n\n`;
      return {
        content: `${header}${content}`,
        details: { url: args.url, title: title ?? "" },
      };
    },
  };

  return [webSearchTool as unknown as ToolDefinition, webFetchTool as unknown as ToolDefinition];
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
