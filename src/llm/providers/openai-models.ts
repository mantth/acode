import type { RemoteModelInfo } from "../types.js";

function parsePositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

interface RawOpenAIModelRecord {
  id?: unknown;
  name?: unknown;
  display_name?: unknown;
  context_length?: unknown;
  context_window?: unknown;
  max_model_len?: unknown;
  max_context_length?: unknown;
  max_input_tokens?: unknown;
  input_token_limit?: unknown;
  max_output_tokens?: unknown;
  max_completion_tokens?: unknown;
  output_token_limit?: unknown;
  top_provider?: {
    context_length?: unknown;
    max_completion_tokens?: unknown;
  };
  limits?: {
    context?: unknown;
    output?: unknown;
  };
  meta?: {
    context_length?: unknown;
  };
}

/**
 * Fetches and parses GET ${baseUrl}/models for OpenAI and OpenAI-compatible gateways
 * (OpenAI, OpenRouter, vLLM, LiteLLM, OneAPI/NewAPI, Ollama, DeepSeek, Groq, LM Studio, etc.).
 * Only populates contextWindow / maxOutputTokens when explicitly reported by the remote API.
 */
export async function fetchOpenAICompatModels(params: {
  providerName: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}): Promise<RemoteModelInfo[]> {
  const headers: Record<string, string> = { ...(params.headers ?? {}) };
  if (params.apiKey) {
    headers.Authorization = `Bearer ${params.apiKey}`;
  }

  const response = await params.fetchImpl(`${params.baseUrl}/models`, {
    method: "GET",
    headers,
    signal: params.signal,
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    throw new Error(
      `[${params.providerName}] GET /models failed (${response.status}): ${errorText.slice(0, 300)}`,
    );
  }

  const json = (await response.json()) as { data?: unknown; models?: unknown };
  const rawList = Array.isArray(json.data)
    ? json.data
    : Array.isArray(json.models)
      ? json.models
      : [];

  const results: RemoteModelInfo[] = [];
  for (const item of rawList) {
    if (typeof item !== "object" || item === null) continue;
    const m = item as RawOpenAIModelRecord;
    if (typeof m.id !== "string" || m.id.trim().length === 0) continue;

    const label =
      typeof m.name === "string" && m.name.trim()
        ? m.name.trim()
        : typeof m.display_name === "string" && m.display_name.trim()
          ? m.display_name.trim()
          : undefined;

    const contextWindow =
      parsePositiveInt(m.context_length) ??
      parsePositiveInt(m.context_window) ??
      parsePositiveInt(m.max_model_len) ??
      parsePositiveInt(m.max_context_length) ??
      parsePositiveInt(m.max_input_tokens) ??
      parsePositiveInt(m.input_token_limit) ??
      parsePositiveInt(m.top_provider?.context_length) ??
      parsePositiveInt(m.limits?.context) ??
      parsePositiveInt(m.meta?.context_length);

    const maxOutputTokens =
      parsePositiveInt(m.max_output_tokens) ??
      parsePositiveInt(m.max_completion_tokens) ??
      parsePositiveInt(m.output_token_limit) ??
      parsePositiveInt(m.top_provider?.max_completion_tokens) ??
      parsePositiveInt(m.limits?.output);

    results.push({
      id: m.id.trim(),
      ...(label ? { label } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    });
  }

  return results;
}
