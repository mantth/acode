import type { AgentConfig } from "../config/types.js";
import { createDeepSeekSearchProvider, hasDeepSeekCredentials } from "./deepseek-search.js";
import type { AgentPlugin } from "./types.js";
import {
  createWebSearchTool,
  type WebSearchProvider,
  type WebSearchResultItem,
} from "./web-tools.js";

export interface WebSearchBackendOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export interface WebSearchPluginOptions extends WebSearchBackendOptions {
  /** Optional explicit search provider implementation (overrides env auto-detection) */
  provider?: WebSearchProvider;
  /** Optional explicit backend name ("tavily" | "brave" | "searxng" | "deepseek") */
  backend?: "tavily" | "brave" | "searxng" | "deepseek";
  maxRetries?: number;
  retryBaseDelayMs?: number;
}

/**
 * Tavily Search API provider (https://api.tavily.com/search).
 * Configured via `TAVILY_API_KEY`.
 */
export function createTavilySearchProvider(
  apiKey: string,
  options: { fetchImpl?: typeof fetch; baseUrl?: string } = {},
): WebSearchProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = `${(options.baseUrl ?? "https://api.tavily.com").replace(/\/+$/, "")}/search`;

  return {
    name: "tavily",
    async search(request, signal) {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          query: request.query,
          max_results: request.count ?? 10,
          include_raw_content: request.needContent ?? false,
        }),
        signal,
      });

      if (!response.ok) {
        const text = (await response.text().catch(() => "")).slice(0, 300);
        throw new Error(`Tavily search failed (HTTP ${response.status}): ${text}`);
      }

      const data = (await response.json()) as {
        results?: Array<{
          title?: string;
          url?: string;
          content?: string;
          raw_content?: string;
          score?: number;
          published_date?: string;
        }>;
      };

      return (data.results ?? []).map(
        (item): WebSearchResultItem => ({
          title: item.title?.trim() || "(untitled)",
          url: item.url?.trim() || "",
          summary: item.content,
          content: request.needContent ? item.raw_content : undefined,
          score: item.score,
          date: item.published_date,
        }),
      );
    },
  };
}

/**
 * Brave Web Search API provider (https://api.search.brave.com/res/v1/web/search).
 * Configured via `BRAVE_API_KEY`.
 */
export function createBraveSearchProvider(
  apiKey: string,
  options: { fetchImpl?: typeof fetch; baseUrl?: string } = {},
): WebSearchProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = (options.baseUrl ?? "https://api.search.brave.com/res/v1/web/search").replace(
    /\/+$/,
    "",
  );

  return {
    name: "brave",
    async search(request, signal) {
      const url = new URL(baseUrl);
      url.searchParams.set("q", request.query);
      url.searchParams.set("count", String(Math.min(20, request.count ?? 10)));

      const response = await fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          Accept: "application/json",
          "X-Subscription-Token": apiKey,
        },
        signal,
      });

      if (!response.ok) {
        const text = (await response.text().catch(() => "")).slice(0, 300);
        throw new Error(`Brave search failed (HTTP ${response.status}): ${text}`);
      }

      const data = (await response.json()) as {
        web?: {
          results?: Array<{
            title?: string;
            url?: string;
            description?: string;
            age?: string;
            meta_url?: { hostname?: string };
          }>;
        };
      };

      return (data.web?.results ?? []).map(
        (item): WebSearchResultItem => ({
          title: item.title?.trim() || "(untitled)",
          url: item.url?.trim() || "",
          snippet: item.description,
          siteName: item.meta_url?.hostname,
          date: item.age,
        }),
      );
    },
  };
}

/**
 * Self-hosted SearXNG JSON API provider (`<SEARXNG_URL>/search?format=json`).
 * Configured via `SEARXNG_URL`.
 */
export function createSearXNGSearchProvider(
  baseUrl: string,
  options: { fetchImpl?: typeof fetch } = {},
): WebSearchProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const trimmed = baseUrl.replace(/\/+$/, "");

  return {
    name: "searxng",
    async search(request, signal) {
      const url = new URL(`${trimmed}/search`);
      url.searchParams.set("q", request.query);
      url.searchParams.set("format", "json");

      const response = await fetchImpl(url.toString(), {
        method: "GET",
        headers: { Accept: "application/json" },
        signal,
      });

      if (!response.ok) {
        const text = (await response.text().catch(() => "")).slice(0, 300);
        throw new Error(`SearXNG search failed (HTTP ${response.status}): ${text}`);
      }

      const data = (await response.json()) as {
        results?: Array<{
          title?: string;
          url?: string;
          content?: string;
          score?: number;
          publishedDate?: string;
          engine?: string;
        }>;
      };

      const limit = request.count ?? 10;
      return (data.results ?? []).slice(0, limit).map(
        (item): WebSearchResultItem => ({
          title: item.title?.trim() || "(untitled)",
          url: item.url?.trim() || "",
          snippet: item.content,
          siteName: item.engine,
          date: item.publishedDate,
          score: item.score,
        }),
      );
    },
  };
}

/**
 * Resolves a `WebSearchProvider` dynamically from explicit options or environment/config.
 * Priority: explicit `backend` / `ACODE_WEB_SEARCH_PROVIDER` -> `TAVILY_API_KEY` ->
 * `BRAVE_API_KEY` -> `SEARXNG_URL` -> DeepSeek credentials.
 */
export function createAutoWebSearchProvider(
  config: AgentConfig,
  options: WebSearchPluginOptions = {},
): WebSearchProvider {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;

  const resolveActive = (): WebSearchProvider | null => {
    const preferred = (options.backend ?? env.ACODE_WEB_SEARCH_PROVIDER ?? "").trim().toLowerCase();

    if (preferred === "tavily") {
      return env.TAVILY_API_KEY
        ? createTavilySearchProvider(env.TAVILY_API_KEY, { fetchImpl })
        : null;
    }
    if (preferred === "brave") {
      return env.BRAVE_API_KEY ? createBraveSearchProvider(env.BRAVE_API_KEY, { fetchImpl }) : null;
    }
    if (preferred === "searxng") {
      return env.SEARXNG_URL ? createSearXNGSearchProvider(env.SEARXNG_URL, { fetchImpl }) : null;
    }
    if (preferred === "deepseek") {
      return createDeepSeekSearchProvider({
        config,
        env,
        fetchImpl,
        maxRetries: options.maxRetries,
        retryBaseDelayMs: options.retryBaseDelayMs,
      });
    }

    if (env.TAVILY_API_KEY) {
      return createTavilySearchProvider(env.TAVILY_API_KEY, { fetchImpl });
    }
    if (env.BRAVE_API_KEY) {
      return createBraveSearchProvider(env.BRAVE_API_KEY, { fetchImpl });
    }
    if (env.SEARXNG_URL) {
      return createSearXNGSearchProvider(env.SEARXNG_URL, { fetchImpl });
    }
    if (hasDeepSeekCredentials(config, env)) {
      return createDeepSeekSearchProvider({
        config,
        env,
        fetchImpl,
        maxRetries: options.maxRetries,
        retryBaseDelayMs: options.retryBaseDelayMs,
      });
    }
    return null;
  };

  return {
    name: options.backend ?? "auto",
    async search(request, signal) {
      const provider = resolveActive();
      if (!provider) {
        throw new Error(
          "No web search backend configured. Set one of TAVILY_API_KEY, BRAVE_API_KEY, SEARXNG_URL, or DEEPSEEK_API_KEY (or pass a custom WebSearchProvider).",
        );
      }
      return provider.search(request, signal);
    },
  };
}

/**
 * Optional plugin providing the generic `web_search` tool backed by a pluggable `WebSearchProvider`
 * (auto-detects Tavily, Brave, SearXNG, or DeepSeek by default).
 * Enable via `plugins: ["web-search"]` in config.json or `--plugin web-search`.
 */
export function createWebSearchPlugin(options: WebSearchPluginOptions = {}): AgentPlugin {
  return {
    name: "web-search",
    version: "0.1.0",
    description:
      "Optional generic web_search plugin (supports Tavily, Brave, SearXNG, DeepSeek, or custom providers)",
    setup(api, config) {
      const provider = options.provider ?? createAutoWebSearchProvider(config, options);
      api.registerTool(createWebSearchTool(provider));
    },
  };
}

export const webSearchPlugin: AgentPlugin = createWebSearchPlugin();
