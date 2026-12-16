import { z } from "zod";
import type { ToolDefinition } from "../../core/types.js";
import type { AgentPlugin } from "../types.js";

export interface WebSearchRequest {
  query: string;
  count?: number;
  oriQuestion?: string;
  localization?: string;
  needContent?: boolean;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet?: string;
  summary?: string;
  content?: string;
  siteName?: string;
  date?: string;
  score?: number;
  authority?: number;
}

/**
 * Pluggable search backend contract used by the generic `web_search` tool.
 */
export interface WebSearchProvider {
  readonly name: string;
  search(request: WebSearchRequest, signal: AbortSignal): Promise<WebSearchResultItem[]>;
}

export interface WebFetchRequest {
  url: string;
  maxChars?: number;
}

export interface WebFetchResult {
  url: string;
  title?: string;
  content: string;
  contentType?: string;
  status?: number;
}

/**
 * Pluggable page-fetching backend contract used by the generic `web_fetch` tool.
 */
export interface WebFetchProvider {
  readonly name: string;
  fetch(request: WebFetchRequest, signal: AbortSignal): Promise<WebFetchResult>;
}

export const WebSearchParams = z.object({
  query: z
    .string()
    .trim()
    .min(1, "query cannot be blank")
    .max(512, "query must be at most 512 characters")
    .describe(
      'Search query. Supports operators when backed by a search engine (e.g. site:, -site:, "exact phrase").',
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
    .max(256)
    .optional()
    .describe("Optional original user question to help search intent"),
  localization: z.string().optional().describe("Optional region/IP hint for localized results"),
  need_content: z
    .boolean()
    .optional()
    .describe("Whether to include full page body when supported by the backend (default false)"),
});

export const WebFetchParams = z.object({
  url: z
    .string()
    .trim()
    .min(1)
    .max(8192, "url must be at most 8192 characters")
    .describe("HTTP/HTTPS URL to fetch (must have a valid host and no embedded credentials)"),
  max_chars: z
    .number()
    .int()
    .min(500)
    .max(200_000)
    .optional()
    .describe("Optional maximum character length of extracted page content (default 40000)"),
});

export function validateFetchUrl(rawUrl: string): string | null {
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

export function formatSearchResults(query: string, results: WebSearchResultItem[]): string {
  if (results.length === 0) {
    return `No search results found for query: "${query}"`;
  }

  const blocks = results.map((item, idx) => {
    const title = item.title?.trim() || "(untitled)";
    const url = item.url?.trim() || "";
    const metaParts: string[] = [];
    if (item.siteName) metaParts.push(item.siteName);
    if (item.date) metaParts.push(item.date);
    if (typeof item.score === "number") {
      metaParts.push(`score=${item.score.toFixed(2)}`);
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

export function formatFetchResult(result: WebFetchResult): string {
  const title = result.title?.trim();
  const content = result.content.trim() || "(empty page content)";
  const header = title ? `# ${title}\nSource: ${result.url}\n\n` : `Source: ${result.url}\n\n`;
  return `${header}${content}`;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

/**
 * Lightweight zero-dependency HTML-to-readable-text converter for generic `web_fetch`.
 */
export function htmlToReadableText(html: string): { title?: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1]
    ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim())
    : undefined;

  let body = html;
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch?.[1]) {
    body = bodyMatch[1];
  }

  // Strip non-content tags
  body = body
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe)[^>]*>[\s\S]*?<\/\1>/gi, "\n");

  // Preserve lightweight Markdown structure for headings, links, and list items
  body = body
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
      const hashes = "#".repeat(Math.min(6, Math.max(1, Number.parseInt(level, 10))));
      return `\n\n${hashes} ${inner}\n\n`;
    })
    .replace(
      /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
      (_m, href: string, inner: string) => {
        const cleanHref = href.trim();
        if (!cleanHref || cleanHref.startsWith("javascript:")) return inner;
        return `${inner} (${cleanHref})`;
      },
    )
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|header|footer|main|blockquote|pre|tr|ul|ol|li)>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ");

  const decoded = decodeHtmlEntities(body)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title: title || undefined, text: decoded };
}

export interface DirectHttpFetchProviderOptions {
  fetchImpl?: typeof fetch;
  /** Request timeout in ms (default: 20000) */
  timeoutMs?: number;
  /** Max response bytes to read (default: 2 MB) */
  maxBytes?: number;
  /** Default max extracted chars (default: 40000) */
  defaultMaxChars?: number;
  /** Optional custom User-Agent header */
  userAgent?: string;
}

const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 40_000;
const DEFAULT_USER_AGENT = "acode-web-fetch/0.1 (+https://github.com/mantth/acode)";

async function readResponseTextCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return (await response.text()).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

/**
 * Built-in generic HTTP/HTTPS `WebFetchProvider` requiring no third-party API keys.
 */
export function createDirectHttpFetchProvider(
  options: DirectHttpFetchProviderOptions = {},
): WebFetchProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const defaultMaxChars = options.defaultMaxChars ?? DEFAULT_MAX_CHARS;
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;

  return {
    name: "direct-http",
    async fetch(request, signal) {
      const timeoutController = new AbortController();
      const onOuterAbort = () => timeoutController.abort();
      if (signal.aborted) {
        throw new Error("Request aborted.");
      }
      signal.addEventListener("abort", onOuterAbort, { once: true });
      const timer = setTimeout(() => timeoutController.abort(), timeoutMs);

      try {
        const response = await fetchImpl(request.url, {
          method: "GET",
          redirect: "follow",
          headers: {
            "User-Agent": userAgent,
            Accept: "text/markdown, text/html;q=0.9, application/json;q=0.8, text/plain;q=0.7",
          },
          signal: timeoutController.signal,
        });

        if (!response.ok) {
          const snippet = (await response.text().catch(() => "")).slice(0, 300);
          throw new Error(`HTTP ${response.status} ${response.statusText}: ${snippet}`.trim());
        }

        const contentType = (response.headers.get("content-type") ?? "text/plain").toLowerCase();
        const raw = await readResponseTextCapped(response, maxBytes);
        const maxChars = request.maxChars ?? defaultMaxChars;

        let title: string | undefined;
        let content: string;

        if (contentType.includes("text/html") || contentType.includes("application/xhtml+xml")) {
          const extracted = htmlToReadableText(raw);
          title = extracted.title;
          content = extracted.text;
        } else if (contentType.includes("application/json")) {
          try {
            content = JSON.stringify(JSON.parse(raw), null, 2);
          } catch {
            content = raw;
          }
        } else {
          content = raw;
        }

        if (content.length > maxChars) {
          content = `${content.slice(0, maxChars)}\n\n[... truncated at ${maxChars} chars]`;
        }

        return {
          url: response.url || request.url,
          title,
          content,
          contentType,
          status: response.status,
        };
      } catch (err) {
        if (signal.aborted) {
          throw new Error("Request aborted.");
        }
        if (timeoutController.signal.aborted) {
          throw new Error(`Request timed out after ${timeoutMs}ms.`);
        }
        throw err;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onOuterAbort);
      }
    },
  };
}

/**
 * Creates a generic `web_search` tool backed by any `WebSearchProvider`.
 */
export function createWebSearchTool(
  provider: WebSearchProvider,
  description?: string,
): ToolDefinition {
  const tool: ToolDefinition<typeof WebSearchParams> = {
    name: "web_search",
    description:
      description ??
      `Search the live web using the configured search provider (${provider.name}). Returns ranked results with title, URL, summary, and optional full page content.`,
    category: "network",
    group: "web",
    parallelSafe: true,
    parameters: WebSearchParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof WebSearchParams>;
      try {
        const items = await provider.search(
          {
            query: args.query,
            count: args.count,
            oriQuestion: args.ori_question,
            localization: args.localization,
            needContent: args.need_content,
          },
          ctx.signal,
        );
        return {
          content: formatSearchResults(args.query, items),
          details: { provider: provider.name, resultCount: items.length },
        };
      } catch (err) {
        return {
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  };
  return tool as unknown as ToolDefinition;
}

/**
 * Creates a generic `web_fetch` tool backed by any `WebFetchProvider`.
 */
export function createWebFetchTool(
  provider: WebFetchProvider,
  description?: string,
): ToolDefinition {
  const tool: ToolDefinition<typeof WebFetchParams> = {
    name: "web_fetch",
    description:
      description ??
      `Fetch a web page as clean readable text/Markdown (${provider.name}). Useful for reading documentation, articles, or JSON endpoints.`,
    category: "network",
    group: "web",
    parallelSafe: true,
    parameters: WebFetchParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof WebFetchParams>;
      const urlError = validateFetchUrl(args.url);
      if (urlError) {
        return { content: `Invalid url: ${urlError}`, isError: true };
      }

      try {
        const result = await provider.fetch(
          {
            url: args.url,
            maxChars: args.max_chars,
          },
          ctx.signal,
        );
        return {
          content: formatFetchResult(result),
          details: {
            provider: provider.name,
            url: result.url,
            title: result.title ?? "",
            ...(result.status !== undefined ? { status: result.status } : {}),
          },
        };
      } catch (err) {
        return {
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  };
  return tool as unknown as ToolDefinition;
}

export interface WebFetchPluginOptions extends DirectHttpFetchProviderOptions {
  /** Optional custom `WebFetchProvider` to override the built-in direct HTTP fetcher */
  provider?: WebFetchProvider;
}

/**
 * Optional plugin providing the generic `web_fetch` tool (direct HTTP/HTML-to-text by default).
 * Enable via `plugins: ["web-fetch"]` in config.json or `--plugin web-fetch`.
 */
export function createWebFetchPlugin(options: WebFetchPluginOptions = {}): AgentPlugin {
  return {
    name: "web-fetch",
    version: "0.1.0",
    description: "Optional generic web_fetch plugin (HTTP/HTML-to-Markdown page fetcher)",
    setup(api) {
      const provider = options.provider ?? createDirectHttpFetchProvider(options);
      api.registerTool(createWebFetchTool(provider));
    },
  };
}

export const webFetchPlugin: AgentPlugin = createWebFetchPlugin();
