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
} from "../src/plugins/deepseek-search.js";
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
    const homeDir = mkdtempSync(join(tmpdir(), "ateam-ds-home-"));
    const wsRoot = mkdtempSync(join(tmpdir(), "ateam-ds-ws-"));
    tempDirs.push(homeDir, wsRoot);

    // 1. Default runtime should NOT register web_search / web_fetch
    const defaultRuntime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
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
