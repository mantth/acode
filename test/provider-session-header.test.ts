import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { AgentConfigSchema } from "../src/config/types.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import { createUserMessage } from "../src/core/types.js";
import { DEFAULT_SESSION_ID_HEADER } from "../src/llm/providers/session-header.js";
import { LLMProviderRegistry } from "../src/llm/registry.js";
import type { LLMRequest } from "../src/llm/types.js";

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

function makeRequest(sessionId?: string): LLMRequest {
  return {
    model: "test-model",
    ...(sessionId ? { sessionId } : {}),
    messages: [createUserMessage("m1", "hello")],
  };
}

describe("provider session ID header configuration", () => {
  it("does not send any session header when sendSessionIdHeader is disabled or omitted", async () => {
    const captured: Array<Record<string, string>> = [];
    const config = AgentConfigSchema.parse({
      providers: {
        custom: {
          protocol: "openai-compat",
          baseUrl: "https://example.com/v1",
          apiKey: "test-key",
          sessionIdHeaderName: "x-opencode-session",
        },
      },
    });
    const registry = new LLMProviderRegistry(config, {}, async (_input, init) => {
      captured.push({ ...(init?.headers as Record<string, string>) });
      return createSseResponse(["data: [DONE]\n\n"]);
    });

    const provider = registry.get("custom");
    for await (const _event of provider.stream(makeRequest("sess_123"))) {
      // drain
    }

    expect(captured).toHaveLength(1);
    expect(captured[0]?.["x-opencode-session"]).toBeUndefined();
    expect(captured[0]?.[DEFAULT_SESSION_ID_HEADER]).toBeUndefined();
  });

  it("uses the default header name when enabled without a custom sessionIdHeaderName", async () => {
    const captured: Array<Record<string, string>> = [];
    const config = AgentConfigSchema.parse({
      providers: {
        custom: {
          protocol: "openai-compat",
          baseUrl: "https://example.com/v1",
          apiKey: "test-key",
          sendSessionIdHeader: true,
        },
      },
    });
    const registry = new LLMProviderRegistry(config, {}, async (_input, init) => {
      captured.push({ ...(init?.headers as Record<string, string>) });
      return createSseResponse(["data: [DONE]\n\n"]);
    });

    const provider = registry.get("custom");
    for await (const _event of provider.stream(makeRequest("sess_default:1"))) {
      // drain
    }

    expect(captured).toHaveLength(1);
    expect(captured[0]?.[DEFAULT_SESSION_ID_HEADER]).toBe("sess_default:1");
  });

  it("sends the custom session header name and sanitizes session ids on stream and /models", async () => {
    const streamHeaders: Array<Record<string, string>> = [];
    const modelsHeaders: Array<Record<string, string>> = [];

    const config = AgentConfigSchema.parse({
      providers: {
        opencode: {
          protocol: "openai-compat",
          baseUrl: "https://opencode.ai/inference/go/v1",
          apiKey: "test-key",
          sendSessionIdHeader: true,
          sessionIdHeaderName: "  x-opencode-session  ",
        },
      },
    });

    const registry = new LLMProviderRegistry(config, {}, async (input, init) => {
      const headers = { ...(init?.headers as Record<string, string>) };
      if (String(input).endsWith("/models")) {
        modelsHeaders.push(headers);
        return new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      streamHeaders.push(headers);
      return createSseResponse(["data: [DONE]\n\n"]);
    });

    const provider = registry.get("opencode");
    for await (const _event of provider.stream(makeRequest("sess abc/123"))) {
      // drain
    }
    for await (const _event of provider.stream(makeRequest())) {
      // drain
    }
    for await (const _event of provider.stream(makeRequest())) {
      // drain
    }
    const models = await provider.listModels?.();

    expect(streamHeaders).toHaveLength(3);
    expect(streamHeaders[0]?.["x-opencode-session"]).toBe("sess_abc_123");
    expect(streamHeaders[1]?.["x-opencode-session"]).toMatch(/^acode-/);
    expect(streamHeaders[2]?.["x-opencode-session"]).toBe(streamHeaders[1]?.["x-opencode-session"]);

    expect(modelsHeaders).toHaveLength(1);
    expect(modelsHeaders[0]?.["x-opencode-session"]).toBe(streamHeaders[1]?.["x-opencode-session"]);
    expect(models?.map((m) => m.id)).toEqual(["deepseek-v4.1-flash"]);
  });

  it("supports session ID header across openai-responses, anthropic, and gemini protocols", async () => {
    const capturedByProtocol: Record<string, Record<string, string>> = {};
    const config = AgentConfigSchema.parse({
      providers: {
        resp: {
          protocol: "openai-responses",
          baseUrl: "https://example.com/v1",
          apiKey: "k-resp",
          sendSessionIdHeader: true,
          sessionIdHeaderName: "x-resp-session",
        },
        anth: {
          protocol: "anthropic",
          baseUrl: "https://example.com",
          apiKey: "k-anth",
          sendSessionIdHeader: true,
          sessionIdHeaderName: "x-anth-session",
        },
        gem: {
          protocol: "gemini",
          baseUrl: "https://example.com/v1beta",
          apiKey: "k-gem",
          sendSessionIdHeader: true,
          sessionIdHeaderName: "x-gem-session",
        },
      },
    });

    const registry = new LLMProviderRegistry(config, {}, async (input, init) => {
      const url = String(input);
      const headers = { ...(init?.headers as Record<string, string>) };
      if (url.includes("/responses")) {
        capturedByProtocol["openai-responses"] = headers;
        return createSseResponse([
          `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed" } })}\n\n`,
        ]);
      }
      if (url.includes("/v1/messages")) {
        capturedByProtocol.anthropic = headers;
        return createSseResponse([
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ]);
      }
      capturedByProtocol.gemini = headers;
      return createSseResponse([
        `data: ${JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }] })}\n\n`,
      ]);
    });

    for (const name of ["resp", "anth", "gem"]) {
      const provider = registry.get(name);
      for await (const _event of provider.stream(makeRequest(`sid-${name}`))) {
        // drain
      }
    }

    expect(capturedByProtocol["openai-responses"]?.["x-resp-session"]).toBe("sid-resp");
    expect(capturedByProtocol.anthropic?.["x-anth-session"]).toBe("sid-anth");
    expect(capturedByProtocol.gemini?.["x-gem-session"]).toBe("sid-gem");
  });

  it("forwards the real acode session id during runtime prompts without any plugin", async () => {
    const wsRoot = mkdtempSync(join(tmpdir(), "acode-sh-ws-"));
    const homeDir = mkdtempSync(join(tmpdir(), "acode-sh-home-"));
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
            baseUrl: "https://opencode.ai/inference/go/v1",
            apiKey: "test-key",
            sendSessionIdHeader: true,
            sessionIdHeaderName: "x-opencode-session",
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
            ((init?.headers ?? {}) as Record<string, string>)["x-opencode-session"] ?? "",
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
