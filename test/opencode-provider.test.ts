import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { type AgentConfig, AgentConfigSchema } from "../src/config/types.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import { createUserMessage } from "../src/core/types.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import {
  createOpencodeProviderPlugin,
  isOpencodeGoBaseUrl,
  isOpencodeProviderConfig,
  OPENCODE_GO_BASE_URL,
  OPENCODE_GO_SESSION_HEADER,
  OPENCODE_USER_AGENT,
} from "../src/plugins/opencode/index.js";
import type { PluginAPI } from "../src/plugins/types.js";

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

function makeConfig(): AgentConfig {
  return AgentConfigSchema.parse({
    defaultProvider: "opencode",
    defaultModel: "deepseek-v4.1-flash",
    providers: {
      opencode: {
        protocol: "openai-compat",
        baseUrl: OPENCODE_GO_BASE_URL,
        apiKey: "test-key",
      },
    },
  });
}

function registerProvider(
  config: AgentConfig,
  fetchImpl: typeof fetch,
  providerNames?: string[],
): LLMProvider {
  let registered: LLMProvider | undefined;
  const plugin = createOpencodeProviderPlugin({
    env: {},
    fetchImpl,
    ...(providerNames ? { providerNames } : {}),
  });
  plugin.setup(
    {
      registerProvider: (_name: string, provider: LLMProvider) => {
        registered = provider;
      },
    } as unknown as PluginAPI,
    config,
  );
  if (!registered) throw new Error("opencode-provider did not register a provider");
  return registered;
}

function makeRequest(sessionId?: string): LLMRequest {
  return {
    model: "deepseek-v4.1-flash",
    ...(sessionId ? { sessionId } : {}),
    messages: [createUserMessage("m1", "hello")],
  };
}

describe("opencode-provider plugin", () => {
  it("sends the acode session id and a stable user agent on streaming requests", async () => {
    const captured: Array<Record<string, string>> = [];
    const provider = registerProvider(makeConfig(), async (_input, init) => {
      captured.push({ ...(init?.headers as Record<string, string>) });
      return createSseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "pong" } }] })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    });

    const events: LLMStreamEvent[] = [];
    for await (const event of provider.stream(makeRequest("sess_abc:123"))) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "text_delta")).toBe(true);

    expect(captured).toHaveLength(1);
    expect(captured[0]?.[OPENCODE_GO_SESSION_HEADER]).toBe("sess_abc:123");
    expect(captured[0]?.["User-Agent"]).toBe(OPENCODE_USER_AGENT);
    expect(captured[0]?.Authorization).toBe("Bearer test-key");
  });

  it("keeps the auto-generated session id stable for requests without acode context", async () => {
    const captured: string[] = [];
    const provider = registerProvider(makeConfig(), async (_input, init) => {
      captured.push(
        ((init?.headers ?? {}) as Record<string, string>)[OPENCODE_GO_SESSION_HEADER] ?? "",
      );
      return createSseResponse(["data: [DONE]\n\n"]);
    });

    for await (const _event of provider.stream(makeRequest())) {
      // drain
    }
    for await (const _event of provider.stream(makeRequest())) {
      // drain
    }

    expect(captured).toHaveLength(2);
    expect(captured[0]).toMatch(/^acode-/);
    expect(captured[1]).toBe(captured[0]);
  });

  it("adds the routing headers to /models discovery", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    const provider = registerProvider(makeConfig(), async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = { ...(init?.headers as Record<string, string>) };
      return new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const models = await provider.listModels?.();

    expect(capturedUrl).toBe(`${OPENCODE_GO_BASE_URL}/models`);
    expect(capturedHeaders[OPENCODE_GO_SESSION_HEADER]).toMatch(/^acode-/);
    expect(capturedHeaders["User-Agent"]).toBe(OPENCODE_USER_AGENT);
    expect(models?.map((m) => m.id)).toEqual(["deepseek-v4.1-flash"]);
  });

  it("auto-detects custom names whose baseUrl targets OpenCode Go", () => {
    const config = AgentConfigSchema.parse({
      providers: {
        "my-go": {
          protocol: "openai-compat",
          baseUrl: "https://opencode.ai/inference/go/v1",
          apiKey: "k",
        },
        local: { baseUrl: "http://127.0.0.1:11434/v1" },
      },
    });

    let registeredName = "";
    createOpencodeProviderPlugin().setup(
      {
        registerProvider: (name: string) => {
          registeredName = name;
        },
      } as unknown as PluginAPI,
      config,
    );

    expect(isOpencodeProviderConfig(config)).toBe(true);
    expect(isOpencodeGoBaseUrl("https://opencode.ai/inference/go/v1")).toBe(true);
    expect(isOpencodeGoBaseUrl("https://opencode.ai/inference/go")).toBe(true);
    expect(isOpencodeGoBaseUrl("https://example.com/v1")).toBe(false);
    expect(registeredName).toBe("my-go");
  });

  it("auto-loads for runtime prompts and forwards the real acode session id", async () => {
    const wsRoot = mkdtempSync(join(tmpdir(), "acode-oc-ws-"));
    const homeDir = mkdtempSync(join(tmpdir(), "acode-oc-home-"));
    const captured: string[] = [];

    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      env: {},
      overrides: {
        defaultProvider: "opencode",
        defaultModel: "deepseek-v4.1-flash",
        providers: {
          opencode: {
            protocol: "openai-compat",
            baseUrl: OPENCODE_GO_BASE_URL,
            apiKey: "test-key",
          },
        },
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      fetchImpl: async (input, init) => {
        if (String(input).endsWith("/models")) {
          return new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (String(input).includes("/chat/completions")) {
          captured.push(
            ((init?.headers ?? {}) as Record<string, string>)[OPENCODE_GO_SESSION_HEADER] ?? "",
          );
        }
        return createSseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
          "data: [DONE]\n\n",
        ]);
      },
    });

    try {
      const sessionId = runtime.getSessionInfo().sessionId;
      await runtime.prompt("hi");
      expect(captured).toHaveLength(1);
      expect(captured[0]).toBe(sessionId);
    } finally {
      await runtime.dispose();
      rmSync(wsRoot, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
