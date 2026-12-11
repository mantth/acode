export interface DetectedProvider {
  id: string;
  label: string;
}

interface ProviderRule {
  id: string;
  label: string;
  match: (host: string, port: string, pathname: string) => boolean;
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

const PROVIDER_URL_RULES: ProviderRule[] = [
  // OpenAI & Azure OpenAI
  {
    id: "openai",
    label: "OpenAI",
    match: (host) => hostMatches(host, "openai.com"),
  },
  {
    id: "github-models",
    label: "GitHub Models",
    match: (host) =>
      host === "models.inference.ai.azure.com" ||
      host === "models.github.ai" ||
      hostMatches(host, "models.github.ai"),
  },
  {
    id: "azure-openai",
    label: "Azure OpenAI",
    match: (host) =>
      hostMatches(host, "openai.azure.com") ||
      hostMatches(host, "cognitiveservices.azure.com") ||
      hostMatches(host, "services.ai.azure.com"),
  },

  // Anthropic & Google Gemini
  {
    id: "anthropic",
    label: "Anthropic",
    match: (host) => hostMatches(host, "anthropic.com"),
  },
  {
    id: "gemini",
    label: "Google Gemini",
    match: (host) =>
      host === "generativelanguage.googleapis.com" ||
      hostMatches(host, "aiplatform.googleapis.com"),
  },

  // China mainstream LLM providers
  {
    id: "deepseek",
    label: "DeepSeek",
    match: (host) => hostMatches(host, "deepseek.com"),
  },
  {
    id: "dashscope",
    label: "Alibaba DashScope",
    match: (host) =>
      hostMatches(host, "dashscope.aliyuncs.com") ||
      hostMatches(host, "dashscope-intl.aliyuncs.com"),
  },
  {
    id: "zhipu",
    label: "Zhipu GLM",
    match: (host) => hostMatches(host, "bigmodel.cn") || host === "api.z.ai",
  },
  {
    id: "moonshot",
    label: "Moonshot",
    match: (host) => hostMatches(host, "moonshot.cn") || hostMatches(host, "moonshot.ai"),
  },
  {
    id: "volcengine",
    label: "Volcengine Ark",
    match: (host) => hostMatches(host, "volces.com") || hostMatches(host, "volcengineapi.com"),
  },
  {
    id: "siliconflow",
    label: "SiliconFlow",
    match: (host) => hostMatches(host, "siliconflow.cn") || hostMatches(host, "siliconflow.com"),
  },
  {
    id: "minimax",
    label: "MiniMax",
    match: (host) =>
      hostMatches(host, "minimax.chat") ||
      hostMatches(host, "minimaxi.com") ||
      hostMatches(host, "minimax.io"),
  },
  {
    id: "baichuan",
    label: "Baichuan",
    match: (host) => hostMatches(host, "baichuan-ai.com"),
  },
  {
    id: "yi",
    label: "01.AI (Yi)",
    match: (host) => hostMatches(host, "lingyiwanwu.com"),
  },
  {
    id: "baidu",
    label: "Baidu Qianfan",
    match: (host) => host === "qianfan.baidubce.com" || host === "aip.baidubce.com",
  },
  {
    id: "tencent",
    label: "Tencent Hunyuan",
    match: (host) =>
      host === "api.hunyuan.cloud.tencent.com" || host === "api.lkeap.cloud.tencent.com",
  },
  {
    id: "xfyun",
    label: "iFlytek Spark",
    match: (host) => hostMatches(host, "xf-yun.com"),
  },
  {
    id: "stepfun",
    label: "StepFun",
    match: (host) => hostMatches(host, "stepfun.com"),
  },
  {
    id: "sensenova",
    label: "SenseNova",
    match: (host) => hostMatches(host, "sensenova.cn"),
  },
  {
    id: "aihubmix",
    label: "AIHubMix",
    match: (host) => hostMatches(host, "aihubmix.com"),
  },

  // Global inference & routing platforms
  {
    id: "openrouter",
    label: "OpenRouter",
    match: (host) => hostMatches(host, "openrouter.ai"),
  },
  {
    id: "opencode",
    label: "OpenCode Go",
    match: (host, _port, pathname) =>
      hostMatches(host, "opencode.ai") && pathname.includes("/inference/go"),
  },
  {
    id: "xai",
    label: "xAI",
    match: (host) => host === "api.x.ai" || hostMatches(host, "x.ai"),
  },
  {
    id: "groq",
    label: "Groq",
    match: (host) => hostMatches(host, "groq.com"),
  },
  {
    id: "together",
    label: "Together AI",
    match: (host) => hostMatches(host, "together.xyz") || hostMatches(host, "together.ai"),
  },
  {
    id: "fireworks",
    label: "Fireworks AI",
    match: (host) => hostMatches(host, "fireworks.ai"),
  },
  {
    id: "mistral",
    label: "Mistral",
    match: (host) => hostMatches(host, "mistral.ai"),
  },
  {
    id: "perplexity",
    label: "Perplexity",
    match: (host) => hostMatches(host, "perplexity.ai"),
  },
  {
    id: "cohere",
    label: "Cohere",
    match: (host) => hostMatches(host, "cohere.com") || hostMatches(host, "cohere.ai"),
  },
  {
    id: "nvidia",
    label: "NVIDIA NIM",
    match: (host) => hostMatches(host, "api.nvidia.com"),
  },
  {
    id: "cerebras",
    label: "Cerebras",
    match: (host) => hostMatches(host, "cerebras.ai"),
  },
  {
    id: "sambanova",
    label: "SambaNova",
    match: (host) => hostMatches(host, "sambanova.ai"),
  },
  {
    id: "cloudflare",
    label: "Cloudflare AI Gateway",
    match: (host) => host === "gateway.ai.cloudflare.com",
  },
  {
    id: "huggingface",
    label: "Hugging Face",
    match: (host) => host === "router.huggingface.co" || host === "api-inference.huggingface.co",
  },
  {
    id: "replicate",
    label: "Replicate",
    match: (host) => hostMatches(host, "replicate.com"),
  },

  // Local runtimes
  {
    id: "ollama",
    label: "Ollama",
    match: (host, port) =>
      (host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1") &&
      port === "11434",
  },
  {
    id: "lmstudio",
    label: "LM Studio",
    match: (host, port) =>
      (host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1") &&
      port === "1234",
  },
];

const BUILTIN_PROVIDER_LABELS: Record<string, string> = {
  openai: "OpenAI",
  "openai-compat": "OpenAI-Compatible",
  "openai-responses": "OpenAI",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  ollama: "Ollama",
};

const GENERIC_OPENAI_PROVIDER_NAMES = new Set(["openai", "openai-compat", "openai-responses"]);

function parseBaseUrl(raw?: string): URL | null {
  if (!raw?.trim()) return null;
  const trimmed = raw.trim();
  try {
    return new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }
}

/**
 * Attempts to identify a mainstream LLM provider from its API base URL.
 */
export function detectProviderFromBaseUrl(baseUrl?: string): DetectedProvider | undefined {
  const parsed = parseBaseUrl(baseUrl);
  if (!parsed) return undefined;

  const host = parsed.hostname.toLowerCase();
  const port = parsed.port;
  const pathname = parsed.pathname.toLowerCase();

  for (const rule of PROVIDER_URL_RULES) {
    if (rule.match(host, port, pathname)) {
      return { id: rule.id, label: rule.label };
    }
  }
  return undefined;
}

/**
 * Resolves a human-friendly provider display name for UI & status reporting.
 * When a generic provider (`openai` / `openai-compat` / `openai-responses`) points to a
 * third-party baseUrl, returns the detected vendor name (or custom host) instead of "openai".
 */
export function resolveProviderDisplayName(providerName: string, baseUrl?: string): string {
  const detected = detectProviderFromBaseUrl(baseUrl);
  if (detected) {
    return detected.label;
  }

  const parsed = parseBaseUrl(baseUrl);
  if (parsed && GENERIC_OPENAI_PROVIDER_NAMES.has(providerName)) {
    const host = parsed.hostname.toLowerCase();
    return parsed.port ? `${host}:${parsed.port}` : host;
  }

  return BUILTIN_PROVIDER_LABELS[providerName] ?? providerName;
}
