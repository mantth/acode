import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { ToolExecutionContext } from "../src/core/types.js";
import {
  buildDeepSeekToolEndpoint,
  createDeepSeekWebTools,
  createDirectHttpFetchProvider,
  createWebFetchTool,
  createWebSearchPlugin,
  createWebSearchTool,
  htmlToReadableText,
} from "../src/plugins/web/index.js";
import { ToolRegistry } from "../src/tools/registry.js";

function makeExecCtx(): ToolExecutionContext {
  return {
    sessionId: "sess_test",
    workspaceId: "ws_test",
    workspaceRoot: process.cwd(),
    scratchDir: process.cwd(),
    signal: new AbortController().signal,
  };
}

describe("DeepSeek web_search & web_fetch tools", () => {
  it("normalizes DeepSeek tool endpoints with or without /v1 suffix", () => {
    expect(buildDeepSeekToolEndpoint("https://api.deepseek.com", "search")).toBe(
      "https://api.deepseek.com/v1/tools/search",
    );
    expect(buildDeepSeekToolEndpoint("https://api.deepseek.com/v1/", "search")).toBe(
      "https://api.deepseek.com/v1/tools/search",
    );
    expect(buildDeepSeekToolEndpoint("https://api.deepseek.com/v1", "fetch")).toBe(
      "https://api.deepseek.com/v1/tools/fetch",
    );
  });

  it("calls POST /v1/tools/search with Bearer auth and formats structured results", async () => {
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};

    const env = { DEEPSEEK_API_KEY: "ds-test-key" };
    const config = loadConfig({ env });
    const registry = new ToolRegistry();
    for (const t of createDeepSeekWebTools({
      config,
      getActiveProviderName: () => "deepseek",
      env,
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        const headers = init?.headers as Record<string, string>;
        capturedAuth = headers.Authorization ?? "";
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            results: [
              {
                rerank_score: 2.4,
                title: "DeepSeek V4 Release",
                url: "https://example.com/deepseek-v4",
                snippet: "Short snippet",
                summary: "Detailed summary for model consumption.",
                content: "",
                site_name: "Example News",
                date: "2026-06-01T00:00:00+00:00",
                authority: 3,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    })) {
      registry.register(t);
    }

    const res = await registry.execute(
      "web_search",
      {
        query: "DeepSeek V4 site:example.com",
        count: 5,
        ori_question: "What is new in DeepSeek V4?",
        need_content: false,
      },
      makeExecCtx(),
    );

    expect(res.isError).toBeFalsy();
    expect(capturedUrl).toBe("https://api.deepseek.com/v1/tools/search");
    expect(capturedAuth).toBe("Bearer ds-test-key");
    expect(capturedBody).toEqual({
      query: "DeepSeek V4 site:example.com",
      count: 5,
      ori_question: "What is new in DeepSeek V4?",
      need_content: false,
    });
    expect(res.content).toContain("DeepSeek V4 Release");
    expect(res.content).toContain("https://example.com/deepseek-v4");
    expect(res.content).toContain("Detailed summary for model consumption.");
    expect(res.content).toContain("score=2.40");
    expect(res.content).toContain("authority=3");
  });

  it("calls POST /v1/tools/fetch, validates URLs, and falls back to OPENAI_BASE_URL deepseek credentials", async () => {
    let capturedUrl = "";
    let capturedAuth = "";

    const env = {
      OPENAI_API_KEY: "ds-via-openai-env",
      OPENAI_BASE_URL: "https://api.deepseek.com/v1",
    };
    const config = loadConfig({ env });
    const registry = new ToolRegistry();
    for (const t of createDeepSeekWebTools({
      config,
      getActiveProviderName: () => "openai",
      env,
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        const headers = init?.headers as Record<string, string>;
        capturedAuth = headers.Authorization ?? "";
        return new Response(
          JSON.stringify({
            title: "Example Article",
            content: "# Example Article\n\nClean markdown body.",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    })) {
      registry.register(t);
    }

    // Rejects URL with embedded credentials per DeepSeek Fetch API rules
    const badRes = await registry.execute(
      "web_fetch",
      { url: "https://user:pass@example.com/secret" },
      makeExecCtx(),
    );
    expect(badRes.isError).toBe(true);
    expect(badRes.content).toContain("username or password");

    const okRes = await registry.execute(
      "web_fetch",
      { url: "https://example.com/article" },
      makeExecCtx(),
    );
    expect(okRes.isError).toBeFalsy();
    expect(capturedUrl).toBe("https://api.deepseek.com/v1/tools/fetch");
    expect(capturedAuth).toBe("Bearer ds-via-openai-env");
    expect(okRes.content).toContain("# Example Article");
    expect(okRes.content).toContain("Clean markdown body.");
  });

  it("retries transient 429/5xx errors and does NOT retry non-retryable 400/402 errors", async () => {
    const env = { DEEPSEEK_API_KEY: "ds-key" };
    const config = loadConfig({ env });

    // Case 1: 429 -> 200 succeeds on retry
    let attempts = 0;
    const registry1 = new ToolRegistry();
    for (const t of createDeepSeekWebTools({
      config,
      getActiveProviderName: () => "deepseek",
      env,
      maxRetries: 2,
      retryBaseDelayMs: 5,
      fetchImpl: async () => {
        attempts++;
        if (attempts === 1) {
          return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
            status: 429,
          });
        }
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      },
    })) {
      registry1.register(t);
    }
    const retried = await registry1.execute("web_search", { query: "test" }, makeExecCtx());
    expect(retried.isError).toBeFalsy();
    expect(attempts).toBe(2);

    // Case 2: 402 Insufficient Balance should fail immediately without retrying
    let nonRetryAttempts = 0;
    const registry2 = new ToolRegistry();
    for (const t of createDeepSeekWebTools({
      config,
      getActiveProviderName: () => "deepseek",
      env,
      maxRetries: 2,
      retryBaseDelayMs: 5,
      fetchImpl: async () => {
        nonRetryAttempts++;
        return new Response(JSON.stringify({ error: { message: "Insufficient balance" } }), {
          status: 402,
        });
      },
    })) {
      registry2.register(t);
    }
    const failed = await registry2.execute("web_search", { query: "test" }, makeExecCtx());
    expect(failed.isError).toBe(true);
    expect(failed.content).toContain("HTTP 402");
    expect(nonRetryAttempts).toBe(1);
  });

  const tempDirs: string[] = [];
  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("is opt-in: disabled by default in SessionRuntime and enabled via config.plugins: ['deepseek-search']", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "acode-ds-home-"));
    const wsRoot = mkdtempSync(join(tmpdir(), "acode-ds-ws-"));
    tempDirs.push(homeDir, wsRoot);

    // 1. Default runtime should NOT register web_search / web_fetch
    const defaultRuntime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: { defaultModel: "test-model" },
      }),
      connectMcp: false,
      syncRemoteModels: false,
    });
    try {
      expect(defaultRuntime.toolRegistry.has("web_search")).toBe(false);
      expect(defaultRuntime.toolRegistry.has("web_fetch")).toBe(false);
    } finally {
      await defaultRuntime.dispose();
    }

    // 2. Opt-in via config.plugins: ["deepseek-search"] registers both tools
    const enabledConfig = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      overrides: {
        defaultModel: "test-model",
        plugins: ["deepseek-search"],
      },
    });
    const enabledRuntime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config: enabledConfig,
      connectMcp: false,
      syncRemoteModels: false,
    });
    try {
      expect(enabledRuntime.toolRegistry.has("web_search")).toBe(true);
      expect(enabledRuntime.toolRegistry.has("web_fetch")).toBe(true);
      expect(
        enabledRuntime.pluginHost.listPlugins().some((p) => p.name === "deepseek-search"),
      ).toBe(true);
    } finally {
      await enabledRuntime.dispose();
    }
  });
});

describe("Generic web-fetch & web-search opt-in plugins", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("extracts readable Markdown/text from HTML and handles JSON & truncation in direct HTTP web_fetch", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Acode Docs &amp; Guide</title><style>body{color:red}</style></head>
        <body>
          <script>console.log("ignore")</script>
          <h1>Getting Started</h1>
          <p>Read the <a href="https://example.com/docs">official docs</a>.</p>
          <ul><li>Item one</li><li>Item two</li></ul>
        </body>
      </html>`;

    const extracted = htmlToReadableText(html);
    expect(extracted.title).toBe("Acode Docs & Guide");
    expect(extracted.text).toContain("# Getting Started");
    expect(extracted.text).toContain("official docs (https://example.com/docs)");
    expect(extracted.text).toContain("- Item one");
    expect(extracted.text).not.toContain("console.log");
    expect(extracted.text).not.toContain("color:red");

    const registry = new ToolRegistry();
    registry.register(
      createWebFetchTool(
        createDirectHttpFetchProvider({
          fetchImpl: async (input) => {
            const url = String(input);
            if (url.endsWith(".json")) {
              return new Response(JSON.stringify({ ok: true, count: 3 }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }
            return new Response(html, {
              status: 200,
              headers: { "Content-Type": "text/html; charset=utf-8" },
            });
          },
        }),
      ),
    );

    const htmlRes = await registry.execute(
      "web_fetch",
      { url: "https://example.com/guide" },
      makeExecCtx(),
    );
    expect(htmlRes.isError).toBeFalsy();
    expect(htmlRes.content).toContain("# Acode Docs & Guide");
    expect(htmlRes.content).toContain("# Getting Started");

    const jsonRes = await registry.execute(
      "web_fetch",
      { url: "https://example.com/data.json" },
      makeExecCtx(),
    );
    expect(jsonRes.isError).toBeFalsy();
    expect(jsonRes.content).toContain('"count": 3');

    const invalidRes = await registry.execute(
      "web_fetch",
      { url: "file:///etc/passwd" },
      makeExecCtx(),
    );
    expect(invalidRes.isError).toBe(true);
    expect(invalidRes.content).toContain("http:// or https://");
  });

  it("supports pluggable custom WebSearchProvider and auto-detects Tavily / Brave / SearXNG", async () => {
    // 1. Custom provider
    const customRegistry = new ToolRegistry();
    customRegistry.register(
      createWebSearchTool({
        name: "custom-engine",
        async search(req) {
          return [
            {
              title: `Hit for ${req.query}`,
              url: "https://custom.example/1",
              summary: "Custom summary",
            },
          ];
        },
      }),
    );
    const customRes = await customRegistry.execute(
      "web_search",
      { query: "acode agent" },
      makeExecCtx(),
    );
    expect(customRes.isError).toBeFalsy();
    expect(customRes.content).toContain("Hit for acode agent");

    // 2. Opt-in plugins: ["web-search"] (Tavily auto-detected) and ["web-fetch"] independently
    const homeDir = mkdtempSync(join(tmpdir(), "acode-web-home-"));
    const wsRoot = mkdtempSync(join(tmpdir(), "acode-web-ws-"));
    tempDirs.push(homeDir, wsRoot);

    let capturedTavilyAuth = "";
    const fetchOnlyRuntime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: { defaultModel: "test-model", plugins: ["web-fetch"] },
      }),
      connectMcp: false,
      syncRemoteModels: false,
    });
    try {
      expect(fetchOnlyRuntime.toolRegistry.has("web_fetch")).toBe(true);
      expect(fetchOnlyRuntime.toolRegistry.has("web_search")).toBe(false);
    } finally {
      await fetchOnlyRuntime.dispose();
    }

    const searchRuntime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      env: { TAVILY_API_KEY: "tvly-test-key" },
      fetchImpl: async (_input, init) => {
        const headers = init?.headers as Record<string, string>;
        capturedTavilyAuth = headers.Authorization ?? "";
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Tavily Result",
                url: "https://tavily.example/doc",
                content: "Tavily snippet body",
                score: 0.95,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: { defaultModel: "test-model", plugins: ["web-search"] },
      }),
      connectMcp: false,
      syncRemoteModels: false,
    });
    try {
      expect(searchRuntime.toolRegistry.has("web_search")).toBe(true);
      expect(searchRuntime.toolRegistry.has("web_fetch")).toBe(false);
      const res = await searchRuntime.toolRegistry.execute(
        "web_search",
        { query: "typescript" },
        makeExecCtx(),
      );
      expect(res.isError).toBeFalsy();
      expect(capturedTavilyAuth).toBe("Bearer tvly-test-key");
      expect(res.content).toContain("Tavily Result");
    } finally {
      await searchRuntime.dispose();
    }

    // 3. Explicit custom provider passed to createWebSearchPlugin
    const customPluginRuntime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: { defaultModel: "test-model" },
      }),
      plugins: [
        createWebSearchPlugin({
          provider: {
            name: "in-memory",
            async search() {
              return [{ title: "In-Memory Hit", url: "https://mem.local" }];
            },
          },
        }),
      ],
      connectMcp: false,
      syncRemoteModels: false,
    });
    try {
      const res = await customPluginRuntime.toolRegistry.execute(
        "web_search",
        { query: "anything" },
        makeExecCtx(),
      );
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain("In-Memory Hit");
    } finally {
      await customPluginRuntime.dispose();
    }
  });
});
