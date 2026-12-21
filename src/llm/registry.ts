import { normalizeModelEntry, resolveProviderApiKey } from "../config/loader.js";
import type { AgentConfig, ProviderConfig } from "../config/types.js";
import { AnthropicProvider } from "./providers/anthropic.js";
import { GeminiProvider } from "./providers/gemini.js";
import { OpenAICompatProvider } from "./providers/openai-compat.js";
import { OpenAIResponsesProvider } from "./providers/openai-responses.js";
import type { ListedModel, LLMProvider } from "./types.js";

export type ProviderFactory = (name: string, config: ProviderConfig) => LLMProvider;

export interface ListModelsOptions {
  /** Filter to a specific provider name; omit to list across all configured providers */
  provider?: string;
  /** When true, also fetch live models from provider's remote /models API */
  fetchRemote?: boolean;
  /**
   * When false, `preferRemoteModels` providers use their last successful remote list
   * (or configured models) instead of hitting /models again. Explicit `fetchRemote: true`
   * still bypasses this.
   */
  allowImplicitRemote?: boolean;
  signal?: AbortSignal;
}

export class LLMProviderRegistry {
  private readonly customProviders = new Map<string, LLMProvider>();
  private readonly customFactories = new Map<string, ProviderFactory>();
  /** Caches remote model metadata keyed by `${providerName}/${modelId}` */
  private readonly remoteModelCache = new Map<string, ListedModel>();
  /** Stores remote-overridden model lists for providers with preferRemoteModels */
  private readonly remoteOverrides = new Map<string, ListedModel[]>();
  /** Shares one in-flight /models request between concurrent callers (GUI state + SSE refresh) */
  private readonly remoteFetchesInFlight = new Map<string, Promise<ListedModel[] | null>>();

  constructor(
    private readonly config: AgentConfig,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  registerProvider(name: string, provider: LLMProvider): void {
    this.customProviders.set(name, provider);
  }

  registerFactory(protocol: string, factory: ProviderFactory): void {
    this.customFactories.set(protocol, factory);
  }

  /** Clears cached remote /models metadata so updated provider settings take effect immediately. */
  invalidateRemoteCache(providerName?: string): void {
    if (!providerName) {
      this.remoteOverrides.clear();
      this.remoteModelCache.clear();
      return;
    }
    this.remoteOverrides.delete(providerName);
    const prefix = `${providerName}/`;
    for (const key of [...this.remoteModelCache.keys()]) {
      if (key.startsWith(prefix)) {
        this.remoteModelCache.delete(key);
      }
    }
  }

  listConfiguredProviders(): string[] {
    const names = new Set<string>([
      ...Object.keys(this.config.providers),
      ...this.customProviders.keys(),
    ]);
    return [...names];
  }

  /**
   * Resolves effective contextWindow & maxOutputTokens for a specific provider/model:
   * 1. Explicit per-model config in providers.<name>.models
   * 2. Remote model metadata reported by the API (if fetched)
   * 3. Provider-level default contextWindow / maxOutputTokens
   * 4. Global config.context fallback
   */
  resolveModelLimits(
    providerName: string,
    modelId: string,
  ): { contextWindow: number; maxOutputTokens: number } {
    const cfg = this.config.providers[providerName];
    const remoteMeta = this.remoteModelCache.get(`${providerName}/${modelId}`);
    const configModel = cfg?.models?.map(normalizeModelEntry).find((m) => m.id === modelId);

    return {
      contextWindow:
        configModel?.contextWindow ??
        remoteMeta?.contextWindow ??
        cfg?.contextWindow ??
        this.config.context.contextWindow,
      maxOutputTokens:
        configModel?.maxOutputTokens ??
        remoteMeta?.maxOutputTokens ??
        cfg?.maxOutputTokens ??
        this.config.context.maxOutputTokens,
    };
  }

  listConfiguredModels(providerName?: string): ListedModel[] {
    const targetProviders = providerName ? [providerName] : this.listConfiguredProviders();
    const out: ListedModel[] = [];

    for (const name of targetProviders) {
      const overridden = this.remoteOverrides.get(name);
      if (overridden) {
        out.push(...overridden);
        continue;
      }

      const cfg = this.config.providers[name];
      if (!cfg) continue;

      const seen = new Set<string>();
      const entries = (cfg.models ?? []).map(normalizeModelEntry);

      for (const entry of entries) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        out.push({
          provider: name,
          id: entry.id,
          label: entry.label,
          ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
          ...(entry.maxOutputTokens !== undefined
            ? { maxOutputTokens: entry.maxOutputTokens }
            : {}),
          source: "config",
          isDefault: entry.id === cfg.defaultModel,
        });
      }

      if (cfg.defaultModel && !seen.has(cfg.defaultModel)) {
        seen.add(cfg.defaultModel);
        out.unshift({
          provider: name,
          id: cfg.defaultModel,
          source: "config",
          isDefault: true,
        });
      }
    }

    return out;
  }

  /**
   * Attempts to fetch remote models for a provider and override its configured model list.
   * Returns true if remote models were fetched and applied, false on graceful fallback.
   */
  async syncRemoteModels(providerName: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const remote = await this.fetchRemoteModelsForProvider(providerName, true, signal);
      return remote !== null;
    } catch {
      return false;
    }
  }

  async listModels(options: ListModelsOptions = {}): Promise<ListedModel[]> {
    const targetProviders = options.provider ? [options.provider] : this.listConfiguredProviders();

    const results: ListedModel[] = [];

    for (const providerName of targetProviders) {
      const cfg = this.config.providers[providerName];
      const preferRemote = Boolean(cfg?.preferRemoteModels);
      const allowImplicitRemote = options.allowImplicitRemote !== false;
      const shouldFetch = Boolean(options.fetchRemote) || (preferRemote && allowImplicitRemote);

      if (!shouldFetch) {
        results.push(...this.listConfiguredModels(providerName));
        continue;
      }

      if (preferRemote) {
        // Remote-override mode (e.g. OPENAI_BASE_URL): remote models replace configured list.
        // Implicit refreshes reuse the last successful list; explicit fetches always refresh.
        if (!options.fetchRemote) {
          const cached = this.remoteOverrides.get(providerName);
          if (cached && cached.length > 0) {
            results.push(...cached);
            continue;
          }
        }
        // Fall back gracefully to config if implicit fetch fails; rethrow if caller passed fetchRemote: true.
        try {
          const remoteModels = await this.fetchRemoteModelsForProvider(
            providerName,
            true,
            options.signal,
          );
          if (remoteModels && remoteModels.length > 0) {
            results.push(...remoteModels);
            continue;
          }
        } catch (err) {
          if (options.fetchRemote) throw err;
        }
        results.push(...this.listConfiguredModels(providerName));
        continue;
      }

      // Explicit fetchRemote without preferRemoteModels: merge config + remote (deduplicated)
      const configured = this.listConfiguredModels(providerName);
      const merged = new Map<string, ListedModel>();
      for (const item of configured) {
        merged.set(item.id, item);
      }

      const remoteModels = await this.fetchRemoteModelsForProvider(
        providerName,
        false,
        options.signal,
      );
      if (remoteModels) {
        for (const remote of remoteModels) {
          const existing = merged.get(remote.id);
          if (existing) {
            merged.set(remote.id, {
              ...existing,
              label: remote.label ?? existing.label,
              contextWindow: remote.contextWindow ?? existing.contextWindow,
              maxOutputTokens: remote.maxOutputTokens ?? existing.maxOutputTokens,
            });
          } else {
            // Keep remote's actual contextWindow/maxOutputTokens (never fabricate from provider default)
            merged.set(remote.id, remote);
          }
        }
      }

      results.push(...merged.values());
    }

    return results;
  }

  private async fetchRemoteModelsForProvider(
    providerName: string,
    overrideConfig: boolean,
    signal?: AbortSignal,
  ): Promise<ListedModel[] | null> {
    const key = `${providerName}::${overrideConfig ? "override" : "merge"}`;
    const existing = this.remoteFetchesInFlight.get(key);
    if (existing) return await existing;

    const promise = this.performRemoteModelsFetch(providerName, overrideConfig, signal);
    this.remoteFetchesInFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.remoteFetchesInFlight.delete(key);
    }
  }

  private async performRemoteModelsFetch(
    providerName: string,
    overrideConfig: boolean,
    signal?: AbortSignal,
  ): Promise<ListedModel[] | null> {
    let provider: LLMProvider;
    try {
      provider = this.get(providerName);
    } catch {
      return null;
    }
    if (!provider.listModels) return null;

    const remoteList = await provider.listModels(signal);
    const cfg = this.config.providers[providerName];
    const configById = new Map(
      (cfg?.models ?? []).map(normalizeModelEntry).map((m) => [m.id, m] as const),
    );

    const listed: ListedModel[] = remoteList.map((remote) => {
      const cfgMatch = configById.get(remote.id);
      const item: ListedModel = {
        provider: providerName,
        id: remote.id,
        label: remote.label ?? cfgMatch?.label,
        // Use remote-reported limits first; fall back ONLY to explicit per-model config, never provider default
        contextWindow: remote.contextWindow ?? cfgMatch?.contextWindow,
        maxOutputTokens: remote.maxOutputTokens ?? cfgMatch?.maxOutputTokens,
        source: "remote",
        isDefault: remote.id === cfg?.defaultModel,
      };
      this.remoteModelCache.set(`${providerName}/${remote.id}`, item);
      return item;
    });

    if (overrideConfig && listed.length > 0) {
      this.remoteOverrides.set(providerName, listed);
      if (cfg) {
        cfg.models = listed.map((m) => ({
          id: m.id,
          ...(m.label ? { label: m.label } : {}),
          ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
          ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
        }));
      }
    }

    return listed;
  }

  get(providerName: string): LLMProvider {
    const direct = this.customProviders.get(providerName);
    if (direct) return direct;

    const providerCfg = this.config.providers[providerName];
    if (!providerCfg) {
      throw new Error(
        `Unknown LLM provider "${providerName}". Available: ${this.listConfiguredProviders().join(", ")}`,
      );
    }

    const customFactory = this.customFactories.get(providerCfg.protocol);
    if (customFactory) {
      return customFactory(providerName, providerCfg);
    }

    const apiKey = resolveProviderApiKey(providerCfg, this.env);

    switch (providerCfg.protocol) {
      case "openai-compat":
        return new OpenAICompatProvider({
          name: providerName,
          baseUrl: providerCfg.baseUrl,
          apiKey,
          headers: providerCfg.headers,
          sendSessionIdHeader: providerCfg.sendSessionIdHeader,
          sessionIdHeaderName: providerCfg.sessionIdHeaderName,
          fetchImpl: this.fetchImpl,
        });
      case "openai-responses":
        return new OpenAIResponsesProvider({
          name: providerName,
          baseUrl: providerCfg.baseUrl,
          apiKey,
          headers: providerCfg.headers,
          sendSessionIdHeader: providerCfg.sendSessionIdHeader,
          sessionIdHeaderName: providerCfg.sessionIdHeaderName,
          store: providerCfg.store,
          reasoningEffort: providerCfg.reasoningEffort,
          fetchImpl: this.fetchImpl,
        });
      case "anthropic":
        return new AnthropicProvider({
          name: providerName,
          baseUrl: providerCfg.baseUrl,
          apiKey,
          headers: providerCfg.headers,
          sendSessionIdHeader: providerCfg.sendSessionIdHeader,
          sessionIdHeaderName: providerCfg.sessionIdHeaderName,
          fetchImpl: this.fetchImpl,
        });
      case "gemini":
        return new GeminiProvider({
          name: providerName,
          baseUrl: providerCfg.baseUrl,
          apiKey,
          headers: providerCfg.headers,
          sendSessionIdHeader: providerCfg.sendSessionIdHeader,
          sessionIdHeaderName: providerCfg.sessionIdHeaderName,
          fetchImpl: this.fetchImpl,
        });
    }
  }
}
