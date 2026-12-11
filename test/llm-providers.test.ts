import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { AgentConfigSchema } from "../src/config/types.js";
import { type AgentMessage, createUserMessage } from "../src/core/types.js";
import {
  detectProviderFromBaseUrl,
  resolveProviderDisplayName,
} from "../src/llm/provider-detect.js";
import { AnthropicProvider } from "../src/llm/providers/anthropic.js";
import { GeminiProvider } from "../src/llm/providers/gemini.js";
import { OpenAICompatProvider } from "../src/llm/providers/openai-compat.js";
import { OpenAIResponsesProvider } from "../src/llm/providers/openai-responses.js";
import { LLMProviderRegistry } from "../src/llm/registry.js";
import type { LLMStreamEvent } from "../src/llm/types.js";
import { ToolRegistry } from "../src/tools/registry.js";

function createSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("LLM Providers (native fetch + SSE)", () => {
  it("OpenAICompatProvider streams reasoning, text, chunked tool_calls, and usage", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const provider = new OpenAICompatProvider({
      name: "deepseek",
      baseUrl: "https://api.example.com/v1",
      apiKey: "test-key",
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return createSseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "Think..." } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Hi " } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: '{"pa' } }] } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] }, finish_reason: "tool_calls" }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 40 } } })}\n\n`,
          "data: [DONE]\n\n",
        ]);
      },
    });

    const events: LLMStreamEvent[] = [];
    for await (const ev of provider.stream({
      model: "deepseek-chat",
      systemPrompt: "You are helpful.",
      messages: [createUserMessage("m1", "Read a.ts")],
      tools: [
        {
          name: "read",
          description: "Read file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
    })) {
      events.push(ev);
    }

    expect(capturedUrl).toBe("https://api.example.com/v1/chat/completions");
    expect(capturedBody.model).toBe("deepseek-chat");
    expect(events.find((e) => e.type === "thinking_delta")).toEqual({
      type: "thinking_delta",
      delta: "Think...",
    });
    expect(events.find((e) => e.type === "text_delta")).toEqual({
      type: "text_delta",
      delta: "Hi ",
    });
    expect(events.find((e) => e.type === "tool_call_complete")).toEqual({
      type: "tool_call_complete",
      id: "call_1",
      name: "read",
      arguments: { path: "a.ts" },
    });
    const done = events.find((e) => e.type === "done");
    expect(done?.type === "done" && done.stopReason).toBe("tool_use");
    expect(done?.type === "done" && done.usage?.cacheReadTokens).toBe(40);
  });

  it("AnthropicProvider streams thinking, text, tool_use, and prompt cache usage", async () => {
    let capturedBody: Record<string, unknown> = {};

    const provider = new AnthropicProvider({
      apiKey: "ant-key",
      baseUrl: "https://anthropic.example.com",
      fetchImpl: async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return createSseResponse([
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 50, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 } } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hello!" } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu_1", name: "glob" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"pattern":"*.ts"}' } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 2 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 18 } })}\n\n`,
        ]);
      },
    });

    const events: LLMStreamEvent[] = [];
    for await (const ev of provider.stream({
      model: "claude-sonnet-4-20250514",
      systemPrompt: "Base prompt",
      systemSegments: [{ text: "AGENTS.md content", cacheable: true }],
      messages: [createUserMessage("m1", "Find ts files")],
    })) {
      events.push(ev);
    }

    expect(Array.isArray(capturedBody.system)).toBe(true);
    expect(events.find((e) => e.type === "thinking_delta")).toEqual({
      type: "thinking_delta",
      delta: "Step 1",
    });
    expect(events.find((e) => e.type === "tool_call_complete")).toEqual({
      type: "tool_call_complete",
      id: "tu_1",
      name: "glob",
      arguments: { pattern: "*.ts" },
    });
    const done = events.find((e) => e.type === "done");
    expect(done?.type === "done" && done.usage?.cacheReadTokens).toBe(30);
    expect(done?.type === "done" && done.usage?.cacheWriteTokens).toBe(10);
  });

  it("GeminiProvider streams thoughts, text, functionCall, and usageMetadata", async () => {
    const provider = new GeminiProvider({
      apiKey: "gem-key",
      baseUrl: "https://gemini.example.com/v1beta",
      fetchImpl: async () =>
        createSseResponse([
          `data: ${JSON.stringify({
            candidates: [
              { content: { parts: [{ text: "Reasoning", thought: true }, { text: "Answer" }] } },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            candidates: [
              {
                content: { parts: [{ functionCall: { name: "grep", args: { pattern: "TODO" } } }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 42, candidatesTokenCount: 11, totalTokenCount: 53 },
          })}\n\n`,
        ]),
    });

    const events: LLMStreamEvent[] = [];
    for await (const ev of provider.stream({
      model: "gemini-2.5-flash",
      messages: [createUserMessage("m1", "Search TODO")],
    })) {
      events.push(ev);
    }

    expect(events.find((e) => e.type === "thinking_delta")).toEqual({
      type: "thinking_delta",
      delta: "Reasoning",
    });
    expect(events.find((e) => e.type === "text_delta")).toEqual({
      type: "text_delta",
      delta: "Answer",
    });
    const toolEv = events.find((e) => e.type === "tool_call_complete");
    expect(toolEv?.type === "tool_call_complete" && toolEv.name).toBe("grep");
    const done = events.find((e) => e.type === "done");
    expect(done?.type === "done" && done.stopReason).toBe("tool_use");
    expect(done?.type === "done" && done.usage?.totalTokens).toBe(53);
  });

  it("OpenAIResponsesProvider streams reasoning summary, text, function_call items, and cached usage", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const config = loadConfig({
      env: { OPENAI_API_KEY: "resp-key", OPENAI_BASE_URL: "https://responses.example.com/v1" },
    });
    const registry = new LLMProviderRegistry(
      config,
      { OPENAI_API_KEY: "resp-key" },
      async (input, init) => {
        capturedUrl = String(input);
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return createSseResponse([
          `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", delta: "Planning file read..." })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "Checking file." })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { id: "fc_item_1", type: "function_call", call_id: "call_resp_1", name: "read", arguments: "" } })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_item_1", delta: '{"path":' })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_item_1", delta: '"README.md"}' })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 1, item: { id: "fc_item_1", type: "function_call", call_id: "call_resp_1", name: "read", arguments: '{"path":"README.md"}' } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 80, output_tokens: 25, total_tokens: 105, input_tokens_details: { cached_tokens: 32 } } } })}\n\n`,
        ]);
      },
    );

    const provider = registry.get("openai-responses");
    expect(provider).toBeInstanceOf(OpenAIResponsesProvider);

    const events: LLMStreamEvent[] = [];
    for await (const ev of provider.stream({
      model: "gpt-4o",
      systemPrompt: "You are acode.",
      messages: [
        createUserMessage("u1", "Inspect package.json"),
        {
          id: "a1",
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "call_prev",
              name: "read",
              arguments: { path: "package.json" },
            },
          ],
          createdAt: new Date().toISOString(),
        },
        {
          id: "t1",
          role: "tool",
          content: [
            {
              type: "tool_result",
              toolCallId: "call_prev",
              toolName: "read",
              content: '{"name":"acode"}',
            },
          ],
          createdAt: new Date().toISOString(),
        },
      ],
      tools: [
        {
          name: "read",
          description: "Read file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
      thinkingBudgetTokens: 4096,
    })) {
      events.push(ev);
    }

    expect(capturedUrl).toBe("https://responses.example.com/v1/responses");
    expect(capturedBody.instructions).toBe("You are acode.");
    expect(capturedBody.store).toBe(false);
    expect(capturedBody.reasoning).toEqual({ effort: "medium", summary: "auto" });
    // Verify flat Responses API tool format
    expect(capturedBody.tools).toEqual([
      {
        type: "function",
        name: "read",
        description: "Read file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    ]);
    // Verify prior tool_call and tool_result were converted to function_call / function_call_output
    const inputItems = capturedBody.input as Array<{ type: string; call_id?: string }>;
    expect(inputItems.some((i) => i.type === "function_call" && i.call_id === "call_prev")).toBe(
      true,
    );
    expect(
      inputItems.some((i) => i.type === "function_call_output" && i.call_id === "call_prev"),
    ).toBe(true);

    expect(events.find((e) => e.type === "thinking_delta")).toEqual({
      type: "thinking_delta",
      delta: "Planning file read...",
    });
    expect(events.find((e) => e.type === "text_delta")).toEqual({
      type: "text_delta",
      delta: "Checking file.",
    });
    expect(events.find((e) => e.type === "tool_call_complete")).toEqual({
      type: "tool_call_complete",
      id: "call_resp_1",
      name: "read",
      arguments: { path: "README.md" },
    });
    const done = events.find((e) => e.type === "done");
    expect(done?.type === "done" && done.stopReason).toBe("tool_use");
    expect(done?.type === "done" && done.usage?.cacheReadTokens).toBe(32);
    expect(done?.type === "done" && done.usage?.totalTokens).toBe(105);
  });

  it("LLMProviderRegistry lists configured models and merges remote /models API results", async () => {
    const config = loadConfig({
      overrides: {
        providers: {
          "custom-gw": {
            protocol: "openai-compat",
            baseUrl: "https://gw.example.com/v1",
            apiKey: "gw-key",
            defaultModel: "alpha-1",
            models: [
              "alpha-1",
              {
                id: "beta-2",
                label: "Beta 2 Pro",
                contextWindow: 256_000,
                maxOutputTokens: 16_384,
              },
            ],
          },
        },
      },
    });

    const registry = new LLMProviderRegistry(config, {}, async (input) => {
      if (String(input).endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "alpha-1", context_length: 65_536, max_output_tokens: 4_096 },
              { id: "gamma-remote-3", name: "Gamma 3" }, // no context_length reported by remote
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    // Config-only listing
    const cfgModels = await registry.listModels({ provider: "custom-gw" });
    expect(cfgModels.map((m) => m.id)).toEqual(["alpha-1", "beta-2"]);
    expect(cfgModels[0]?.contextWindow).toBeUndefined(); // plain string entry has no fake ctx
    expect(cfgModels[1]?.contextWindow).toBe(256_000);
    expect(cfgModels[1]?.label).toBe("Beta 2 Pro");

    // Merged config + remote listing (deduplicated)
    const merged = await registry.listModels({ provider: "custom-gw", fetchRemote: true });
    expect(merged.map((m) => ({ id: m.id, source: m.source }))).toEqual([
      { id: "alpha-1", source: "config" },
      { id: "beta-2", source: "config" },
      { id: "gamma-remote-3", source: "remote" },
    ]);
    // Remote context_length is used for alpha-1; gamma-remote-3 keeps undefined instead of fake provider default
    expect(merged[0]?.contextWindow).toBe(65_536);
    expect(merged[2]?.contextWindow).toBeUndefined();
    expect(registry.resolveModelLimits("custom-gw", "alpha-1")).toEqual({
      contextWindow: 65_536,
      maxOutputTokens: 4_096,
    });
  });

  it("auto-fetches remote models and overrides built-in config models when OPENAI_BASE_URL is set", async () => {
    const env = {
      OPENAI_API_KEY: "proxy-key",
      OPENAI_BASE_URL: "https://proxy.example.com/v1",
    };
    const config = loadConfig({ env });
    expect(config.providers.openai?.preferRemoteModels).toBe(true);
    expect(config.providers["openai-responses"]?.preferRemoteModels).toBe(true);

    const registry = new LLMProviderRegistry(config, env, async (input) => {
      expect(String(input)).toBe("https://proxy.example.com/v1/models");
      return new Response(
        JSON.stringify({
          data: [
            { id: "qwen-max", max_model_len: 32_768, max_output_tokens: 8_192 },
            {
              id: "claude-via-proxy",
              top_provider: { context_length: 200_000, max_completion_tokens: 16_384 },
            },
            { id: "unknown-ctx-model" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    // Plain listModels() (no fetchRemote flag needed) automatically fetches and overrides built-in gpt-4o list
    const models = await registry.listModels({ provider: "openai" });
    expect(models.map((m) => m.id)).toEqual(["qwen-max", "claude-via-proxy", "unknown-ctx-model"]);
    expect(models[0]?.contextWindow).toBe(32_768);
    expect(models[1]?.contextWindow).toBe(200_000);
    expect(models[2]?.contextWindow).toBeUndefined();

    // Config models were overridden in memory and resolveModelLimits uses remote values
    expect(registry.resolveModelLimits("openai", "qwen-max")).toEqual({
      contextWindow: 32_768,
      maxOutputTokens: 8_192,
    });

    // Graceful fallback returns empty list when remote fails and no models are configured (no hardcoded defaults)
    const offlineConfig = loadConfig({ env });
    const offlineRegistry = new LLMProviderRegistry(offlineConfig, env, async () => {
      throw new Error("ECONNREFUSED");
    });
    const fallbackModels = await offlineRegistry.listModels({ provider: "openai" });
    expect(fallbackModels).toEqual([]);

    // Falls back to user-configured models when remote fails
    const configuredOffline = loadConfig({
      env,
      overrides: { providers: { openai: { protocol: "openai-compat", models: ["my-fallback"] } } },
    });
    const configuredOfflineRegistry = new LLMProviderRegistry(configuredOffline, env, async () => {
      throw new Error("ECONNREFUSED");
    });
    const configuredFallback = await configuredOfflineRegistry.listModels({ provider: "openai" });
    expect(configuredFallback.map((m) => m.id)).toEqual(["my-fallback"]);
  });

  it("dedupes concurrent remote /models fetches and reuses the cached list", async () => {
    let fetchCalls = 0;
    const provider = new OpenAICompatProvider({
      name: "acme",
      baseUrl: "https://api.example.com/v1",
      fetchImpl: async () => {
        fetchCalls++;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return new Response(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const config = AgentConfigSchema.parse({
      providers: {
        acme: {
          protocol: "openai-compat",
          baseUrl: "https://api.example.com/v1",
          preferRemoteModels: true,
        },
      },
    });
    const registry = new LLMProviderRegistry(config);
    registry.registerProvider("acme", provider);

    const [first, second] = await Promise.all([
      registry.listModels({ provider: "acme" }),
      registry.listModels({ provider: "acme" }),
    ]);
    expect(first.map((m) => m.id)).toEqual(["model-a", "model-b"]);
    expect(second.map((m) => m.id)).toEqual(["model-a", "model-b"]);
    expect(fetchCalls).toBe(1);

    // Later implicit reads reuse the cached override instead of hitting /models again.
    const cached = await registry.listModels({ provider: "acme" });
    expect(cached.map((m) => m.id)).toEqual(["model-a", "model-b"]);
    expect(fetchCalls).toBe(1);

    // allowImplicitRemote: false never hits the network, even on a cold registry.
    const coldConfig = AgentConfigSchema.parse({
      providers: {
        acme: {
          protocol: "openai-compat",
          baseUrl: "https://api.example.com/v1",
          preferRemoteModels: true,
        },
      },
    });
    const offlineRegistry = new LLMProviderRegistry(coldConfig);
    offlineRegistry.registerProvider("acme", provider);
    expect(
      (await offlineRegistry.listModels({ provider: "acme", allowImplicitRemote: false })).map(
        (m) => m.id,
      ),
    ).toEqual([]);
    expect(fetchCalls).toBe(1);

    // Explicit refresh bypasses the cache.
    await registry.listModels({ provider: "acme", fetchRemote: true });
    expect(fetchCalls).toBe(2);
  });

  it("maps thinkingLevel across OpenAI-compat, OpenAI-responses, Anthropic, and Gemini providers", async () => {
    const capturedBodies: Record<string, Record<string, unknown>> = {};

    const openai = new OpenAICompatProvider({
      apiKey: "k",
      fetchImpl: async (_u, init) => {
        capturedBodies.openai = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return createSseResponse(["data: [DONE]\n\n"]);
      },
    });
    for await (const _ of openai.stream({
      model: "o3-mini",
      messages: [createUserMessage("m1", "hi")],
      thinkingLevel: "high",
      temperature: 0.7,
    })) {
      // drain
    }
    expect(capturedBodies.openai?.reasoning_effort).toBe("high");
    expect(capturedBodies.openai?.temperature).toBeUndefined();

    const responses = new OpenAIResponsesProvider({
      apiKey: "k",
      reasoningEffort: "medium",
      fetchImpl: async (_u, init) => {
        capturedBodies.responses = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        return createSseResponse(["data: [DONE]\n\n"]);
      },
    });
    // Explicit "off" overrides provider default reasoningEffort
    for await (const _ of responses.stream({
      model: "gpt-4o",
      messages: [createUserMessage("m1", "hi")],
      thinkingLevel: "off",
    })) {
      // drain
    }
    expect(capturedBodies.responses?.reasoning).toBeUndefined();

    const anthropic = new AnthropicProvider({
      apiKey: "k",
      fetchImpl: async (_u, init) => {
        capturedBodies.anthropic = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        return createSseResponse([]);
      },
    });
    for await (const _ of anthropic.stream({
      model: "claude-sonnet-4-20250514",
      messages: [createUserMessage("m1", "hi")],
      thinkingLevel: "high",
      maxTokens: 4096, // intentionally smaller than high budget (16384) to verify auto-bump
    })) {
      // drain
    }
    expect(capturedBodies.anthropic?.thinking).toEqual({
      type: "enabled",
      budget_tokens: 16_384,
    });
    expect(Number(capturedBodies.anthropic?.max_tokens)).toBeGreaterThan(16_384);

    const gemini = new GeminiProvider({
      apiKey: "k",
      fetchImpl: async (_u, init) => {
        capturedBodies.gemini = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return createSseResponse([]);
      },
    });
    for await (const _ of gemini.stream({
      model: "gemini-2.5-pro",
      messages: [createUserMessage("m1", "hi")],
      thinkingLevel: "low",
    })) {
      // drain
    }
    const genCfg = capturedBodies.gemini?.generationConfig as {
      thinkingConfig?: { thinkingBudget: number; includeThoughts: boolean };
    };
    expect(genCfg?.thinkingConfig).toEqual({ thinkingBudget: 2_048, includeThoughts: true });
  });

  it("auto-detects mainstream LLM provider display names from baseUrl instead of defaulting to openai", () => {
    expect(detectProviderFromBaseUrl("https://api.deepseek.com/v1")?.label).toBe("DeepSeek");
    expect(
      detectProviderFromBaseUrl("https://dashscope.aliyuncs.com/compatible-mode/v1")?.label,
    ).toBe("Alibaba DashScope");
    expect(detectProviderFromBaseUrl("https://open.bigmodel.cn/api/paas/v4")?.label).toBe(
      "Zhipu GLM",
    );
    expect(detectProviderFromBaseUrl("https://api.moonshot.cn/v1")?.label).toBe("Moonshot");
    expect(detectProviderFromBaseUrl("https://ark.cn-beijing.volces.com/api/v3")?.label).toBe(
      "Volcengine Ark",
    );
    expect(detectProviderFromBaseUrl("https://api.siliconflow.cn/v1")?.label).toBe("SiliconFlow");
    expect(detectProviderFromBaseUrl("https://openrouter.ai/api/v1")?.label).toBe("OpenRouter");
    expect(detectProviderFromBaseUrl("https://opencode.ai/inference/go/v1")?.label).toBe(
      "OpenCode Go",
    );
    expect(detectProviderFromBaseUrl("https://api.anthropic.com")?.label).toBe("Anthropic");
    expect(
      detectProviderFromBaseUrl("https://generativelanguage.googleapis.com/v1beta")?.label,
    ).toBe("Google Gemini");
    expect(detectProviderFromBaseUrl("http://127.0.0.1:11434/v1")?.label).toBe("Ollama");
    expect(detectProviderFromBaseUrl("http://localhost:1234/v1")?.label).toBe("LM Studio");
    expect(detectProviderFromBaseUrl("https://my-res.openai.azure.com/openai")?.label).toBe(
      "Azure OpenAI",
    );

    // Generic openai provider with third-party baseUrl resolves to vendor name or custom hostname
    expect(resolveProviderDisplayName("openai", "https://api.deepseek.com/v1")).toBe("DeepSeek");
    expect(resolveProviderDisplayName("openai", "https://dashscope.aliyuncs.com/v1")).toBe(
      "Alibaba DashScope",
    );
    expect(resolveProviderDisplayName("openai", "https://llm.my-company.internal:8080/v1")).toBe(
      "llm.my-company.internal:8080",
    );
    expect(resolveProviderDisplayName("openai", "https://api.openai.com/v1")).toBe("OpenAI");
    expect(resolveProviderDisplayName("custom-local", undefined)).toBe("custom-local");
  });

  it("keeps messages[0]/system prefix byte-stable by placing cacheable:false segments on the latest user message", async () => {
    const capturedOpenAI: Array<Record<string, unknown>> = [];
    const openai = new OpenAICompatProvider({
      name: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "k",
      fetchImpl: async (_u, init) => {
        capturedOpenAI.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return createSseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 10, prompt_cache_hit_tokens: 920 } })}\n\n`,
          "data: [DONE]\n\n",
        ]);
      },
    });

    const makeAssistant = (id: string, text: string): AgentMessage => ({
      id,
      role: "assistant",
      content: [{ type: "text", text }],
      createdAt: new Date().toISOString(),
    });

    const history: AgentMessage[] = [
      createUserMessage("u1", "First question"),
      makeAssistant("a1", "First answer"),
      createUserMessage("u2", "Second question"),
    ];

    const events1: LLMStreamEvent[] = [];
    for await (const ev of openai.stream({
      model: "deepseek-chat",
      systemPrompt: "Static system prompt",
      systemSegments: [
        { text: "AGENTS.md instructions", cacheable: true },
        { text: "Recalled memory A + ATeam inbox #1", cacheable: false },
      ],
      messages: history,
    })) {
      events1.push(ev);
    }

    // Turn 2 with DIFFERENT dynamic memory/inbox content: messages[0..2] must remain 100% identical!
    for await (const _ of openai.stream({
      model: "deepseek-chat",
      systemPrompt: "Static system prompt",
      systemSegments: [
        { text: "AGENTS.md instructions", cacheable: true },
        { text: "Recalled memory B (completely changed)", cacheable: false },
      ],
      messages: [
        ...history,
        makeAssistant("a2", "Second answer"),
        createUserMessage("u3", "Third question"),
      ],
    })) {
      // drain
    }

    const msgs1 = capturedOpenAI[0]?.messages as Array<{ role: string; content: string }>;
    const msgs2 = capturedOpenAI[1]?.messages as Array<{ role: string; content: string }>;
    // System message contains ONLY stable segments (no dynamic memory/ATeam text)
    expect(msgs1[0]).toEqual(msgs2[0]);
    expect(msgs1[0]?.content).toContain("AGENTS.md instructions");
    expect(msgs1[0]?.content).not.toContain("Recalled memory");
    // Prior conversation prefix (u1, a1) is byte-identical across turns
    expect(msgs1[1]).toEqual(msgs2[1]);
    expect(msgs1[2]).toEqual(msgs2[2]);
    // Dynamic segment is attached to the latest user message of each request
    expect(msgs1[3]?.content).toContain("Second question");
    expect(msgs1[3]?.content).toContain("<system-reminder>");
    expect(msgs1[3]?.content).toContain("Recalled memory A");
    expect(msgs2[5]?.content).toContain("Third question");
    expect(msgs2[5]?.content).toContain("Recalled memory B");
    // DeepSeek top-level prompt_cache_hit_tokens fallback is captured
    const done1 = events1.find((e) => e.type === "done");
    expect(done1?.type === "done" && done1.usage?.cacheReadTokens).toBe(920);

    // Anthropic: dynamic reminder stays out of `system`, history gets cache_control breakpoint
    let capturedAnthropic: Record<string, unknown> = {};
    const anthropic = new AnthropicProvider({
      apiKey: "k",
      fetchImpl: async (_u, init) => {
        capturedAnthropic = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return createSseResponse([]);
      },
    });
    for await (const _ of anthropic.stream({
      model: "claude-sonnet-4-20250514",
      systemPrompt: "Static base",
      systemSegments: [
        { text: "AGENTS.md", cacheable: true },
        { text: "Dynamic memory", cacheable: false },
      ],
      messages: history,
    })) {
      // drain
    }
    const antSys = capturedAnthropic.system as Array<{
      text: string;
      cache_control?: { type: string };
    }>;
    expect(antSys.map((b) => b.text)).toEqual(["Static base", "AGENTS.md"]);
    expect(antSys[0]?.cache_control).toBeUndefined();
    expect(antSys[1]?.cache_control).toEqual({ type: "ephemeral" });
    const antMsgs = capturedAnthropic.messages as Array<{
      role: string;
      content: Array<{ type: string; text?: string; cache_control?: { type: string } }>;
    }>;
    // Penultimate message (a1) gets ephemeral cache breakpoint
    expect(antMsgs[1]?.content[0]?.cache_control).toEqual({ type: "ephemeral" });
    // Latest user message carries the dynamic reminder block
    expect(antMsgs[2]?.content.some((b) => b.text?.includes("Dynamic memory"))).toBe(true);
  });

  it("ToolRegistry.toLLMSchemas keeps deterministic sorted order after MCP re-registration", () => {
    const reg = new ToolRegistry();
    const dummy = (name: string, category: "read" | "mcp" | "custom") => ({
      name,
      description: name,
      category,
      jsonSchema: { type: "object", properties: {} },
      execute: async () => ({ content: "ok" }),
    });

    reg.register(dummy("read", "read"));
    reg.register(dummy("mcp__z__tool", "mcp"));
    reg.register(dummy("mcp__a__tool", "mcp"));
    reg.register(dummy("spawn_subagent", "custom"));
    const orderBefore = reg.toLLMSchemas().map((t) => t.name);

    // Simulate MCP disconnect + reconnect registering tools in reverse order after spawn_subagent
    reg.unregister("mcp__z__tool");
    reg.unregister("mcp__a__tool");
    reg.register(dummy("mcp__a__tool", "mcp"));
    reg.register(dummy("mcp__z__tool", "mcp"));
    const orderAfter = reg.toLLMSchemas().map((t) => t.name);

    expect(orderBefore).toEqual(["mcp__a__tool", "mcp__z__tool", "read", "spawn_subagent"]);
    expect(orderAfter).toEqual(orderBefore);
  });
});
