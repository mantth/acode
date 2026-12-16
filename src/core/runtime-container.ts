import { join } from "node:path";
import { loadConfig, resolveHomeDir } from "../config/loader.js";
import type { AgentConfig } from "../config/types.js";
import { ContextBuilder } from "../context/builder.js";
import { ContextCompactor } from "../context/compactor.js";
import { LLMProviderRegistry } from "../llm/registry.js";
import { MCPManager } from "../mcp/manager.js";
import { MemoryManager } from "../memory/manager.js";
import { createMemoryTools } from "../memory/tools.js";
import { createArborInboxPlugin } from "../plugins/arbor-inbox/index.js";
import { createAskQuestionPlugin } from "../plugins/ask-question/index.js";
import { PluginHost } from "../plugins/host.js";
import {
  createOpencodeProviderPlugin,
  isOpencodeProviderConfig,
} from "../plugins/opencode/index.js";
import { createPtcPlugin } from "../plugins/ptc/index.js";
import { createRipgrepPlugin } from "../plugins/ripgrep/index.js";
import { createTraceInspectorPlugin } from "../plugins/trace-inspector/index.js";
import type { AgentPlugin } from "../plugins/types.js";
import {
  createDeepSeekSearchPlugin,
  createWebFetchPlugin,
  createWebSearchPlugin,
} from "../plugins/web/index.js";
import { SkillManager } from "../skills/manager.js";
import { createSkillTools } from "../skills/tools.js";
import { SessionRepository } from "../storage/session-repo.js";
import { SqliteStore } from "../storage/sqlite-store.js";
import {
  BackgroundProcessManager,
  createBackgroundProcessTools,
} from "../tools/background-process.js";
import { createBuiltinTools } from "../tools/builtin/index.js";
import { ToolRegistry } from "../tools/registry.js";
import { createTodoTools, TodoManager } from "../tools/todo.js";
import { createEvalTools } from "./eval.js";
import { LLMRequestPipeline } from "./request-pipeline.js";
import { createSelfCheckTools } from "./selfcheck.js";
import { createSessionMessagingTools, SessionMessenger } from "./session-messenger.js";
import { createTraceTools } from "./trace.js";
import { createWorkspaceContext, type WorkspaceContext } from "./workspace.js";

export interface CreateRuntimeContainerOptions {
  workspaceRoot?: string;
  config?: AgentConfig;
  configPath?: string;
  homeDir?: string;
  plugins?: AgentPlugin[];
  connectMcp?: boolean;
  /**
   * When true (and `connectMcp` is not false), connect MCP servers in the background
   * instead of blocking container creation until all MCP servers finish handshaking.
   */
  connectMcpInBackground?: boolean;
  /** Auto-sync remote models at startup for providers with preferRemoteModels (default: true) */
  syncRemoteModels?: boolean;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

/**
 * Shared dependency container assembled once per workspace (or shared across multiple
 * SessionRuntime instances in future Web/GUI multi-session hosts).
 */
export interface RuntimeContainer {
  readonly config: AgentConfig;
  readonly workspace: WorkspaceContext;
  readonly sqlite: SqliteStore;
  readonly repo: SessionRepository;
  readonly memory: MemoryManager;
  readonly messenger: SessionMessenger;
  readonly skills: SkillManager;
  readonly toolRegistry: ToolRegistry;
  readonly backgroundProcesses: BackgroundProcessManager;
  readonly todos: TodoManager;
  readonly providerRegistry: LLMProviderRegistry;
  readonly pluginHost: PluginHost;
  readonly mcpManager: MCPManager;
  readonly contextBuilder: ContextBuilder;
  readonly compactor: ContextCompactor;
  readonly requestPipeline: LLMRequestPipeline;
}

function initStorageLayer(workspace: WorkspaceContext): {
  sqlite: SqliteStore;
  repo: SessionRepository;
  memory: MemoryManager;
  messenger: SessionMessenger;
} {
  const sqlite = new SqliteStore(workspace.dbPath);
  const repo = new SessionRepository(workspace, sqlite);
  const memory = new MemoryManager(sqlite);
  const messenger = new SessionMessenger(sqlite);
  return { sqlite, repo, memory, messenger };
}

function initCapabilitiesLayer(params: {
  config: AgentConfig;
  workspace: WorkspaceContext;
  memory: MemoryManager;
  messenger: SessionMessenger;
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): {
  skills: SkillManager;
  toolRegistry: ToolRegistry;
  backgroundProcesses: BackgroundProcessManager;
  todos: TodoManager;
  providerRegistry: LLMProviderRegistry;
  pluginHost: PluginHost;
  mcpManager: MCPManager;
} {
  const skills = new SkillManager({
    workspaceRoot: params.workspace.workspaceRoot,
    homeDir: params.workspace.homeDir,
    extraDirs: params.config.skills.dirs,
  });
  const toolRegistry = new ToolRegistry();
  const backgroundProcesses = new BackgroundProcessManager(() => params.config.sandbox);
  const todos = new TodoManager();
  const providerRegistry = new LLMProviderRegistry(params.config, params.env, params.fetchImpl);
  const mcpManager = new MCPManager(toolRegistry);
  const pluginHost = new PluginHost(params.config, toolRegistry, providerRegistry, {
    mcpManager,
    workspaceId: params.workspace.workspaceId,
    workspaceRoot: params.workspace.workspaceRoot,
    scratchDir: join(params.workspace.workspaceDataDir, "scratch"),
  });

  // Register optional bundled plugins (loaded when listed in config.plugins, CLI --plugin, or auto-detected)
  pluginHost.registerOptionalPluginFactory("web-search", () =>
    createWebSearchPlugin({ env: params.env, fetchImpl: params.fetchImpl }),
  );
  pluginHost.registerOptionalPluginFactory("web-fetch", () =>
    createWebFetchPlugin({ fetchImpl: params.fetchImpl }),
  );
  pluginHost.registerOptionalPluginFactory("deepseek-search", () =>
    createDeepSeekSearchPlugin({ env: params.env, fetchImpl: params.fetchImpl }),
  );
  pluginHost.registerOptionalPluginFactory("ask-question", () => createAskQuestionPlugin());
  pluginHost.registerOptionalPluginFactory("arbor-inbox", () => createArborInboxPlugin());
  pluginHost.registerOptionalPluginFactory("opencode-provider", () =>
    createOpencodeProviderPlugin({ env: params.env, fetchImpl: params.fetchImpl }),
  );
  pluginHost.registerOptionalPluginFactory("ptc", () => createPtcPlugin(() => params.config.ptc));
  pluginHost.registerOptionalPluginFactory("ripgrep", () => createRipgrepPlugin());
  pluginHost.registerOptionalPluginFactory("trace-inspector", () =>
    createTraceInspectorPlugin({
      tracesDir: join(params.workspace.workspaceDataDir, "traces"),
    }),
  );

  // Register core workspace tools, background process tools, todo tools, multi-layer memory tools & progressive skill tools
  for (const tool of createBuiltinTools({ getSandbox: () => params.config.sandbox })) {
    toolRegistry.register(tool);
  }
  for (const tool of createBackgroundProcessTools(backgroundProcesses)) {
    toolRegistry.register(tool);
  }
  for (const tool of createTodoTools(todos)) {
    toolRegistry.register(tool);
  }
  for (const tool of createSessionMessagingTools(params.messenger)) {
    toolRegistry.register(tool);
  }
  if (params.config.memory.enabled) {
    for (const tool of createMemoryTools(params.memory)) {
      toolRegistry.register(tool);
    }
  }
  if (params.config.skills.enabled) {
    for (const tool of createSkillTools(skills)) {
      toolRegistry.register(tool);
    }
  }
  // Self-verification: lets the agent check its own changes instead of guessing
  if (params.config.selfCheck.enabled) {
    for (const tool of createSelfCheckTools(params.config.selfCheck)) {
      toolRegistry.register(tool);
    }
  }
  // Offline eval suites: opt-in because a run spends real tokens
  if (params.config.evals.enabled) {
    for (const tool of createEvalTools({
      workspaceRoot: params.workspace.workspaceRoot,
      config: params.config,
      resolveProvider: (name) => providerRegistry.get(name),
      env: params.env,
    })) {
      toolRegistry.register(tool);
    }
  }
  // Self-measurement: aggregated metrics over the recorded event trace
  if (params.config.trace.enabled) {
    for (const tool of createTraceTools({
      dir: join(params.workspace.workspaceDataDir, "traces"),
      config: params.config.trace,
    })) {
      toolRegistry.register(tool);
    }
  }

  return {
    skills,
    toolRegistry,
    backgroundProcesses,
    todos,
    providerRegistry,
    pluginHost,
    mcpManager,
  };
}

async function initExtensionsLayer(params: {
  config: AgentConfig;
  workspace: WorkspaceContext;
  toolRegistry: ToolRegistry;
  pluginHost: PluginHost;
  mcpManager: MCPManager;
  providerRegistry: LLMProviderRegistry;
  inlinePlugins?: AgentPlugin[];
  connectMcp?: boolean;
  connectMcpInBackground?: boolean;
  syncRemoteModels?: boolean;
}): Promise<void> {
  if (params.inlinePlugins) {
    for (const plugin of params.inlinePlugins) {
      await params.pluginHost.registerPlugin(plugin);
    }
  }

  for (const specifier of params.config.plugins) {
    await params.pluginHost.loadExternalPlugin(specifier, params.workspace.workspaceRoot);
  }

  // OpenCode Go rejects chat requests without x-opencode-session. Auto-wrap matching
  // providers so an existing config works without explicitly listing the plugin.
  if (
    !params.config.plugins.includes("opencode-provider") &&
    isOpencodeProviderConfig(params.config)
  ) {
    await params.pluginHost.loadExternalPlugin("opencode-provider", params.workspace.workspaceRoot);
  }

  if (params.connectMcp !== false && Object.keys(params.config.mcpServers).length > 0) {
    const connectMcpTask = async () => {
      await params.mcpManager.connectAll(params.config.mcpServers);
      params.mcpManager.startHealthCheck();

      // Auto-enable the bundled arbor-inbox plugin when any connected MCP server exposes `poll_inbox`
      const explicitlyLoaded = params.config.plugins.includes("arbor-inbox");
      const disabledByEnv = process.env.ACODE_ARBOR_PLUGIN === "0";
      if (!explicitlyLoaded && !disabledByEnv) {
        const hasPollInboxTool = params.toolRegistry
          .list()
          .some((t) => t.category === "mcp" && /^mcp__.+__poll_inbox$/.test(t.name));
        if (hasPollInboxTool) {
          await params.pluginHost.loadExternalPlugin("arbor-inbox", params.workspace.workspaceRoot);
        }
      }
    };

    if (params.connectMcpInBackground) {
      void connectMcpTask().catch(() => {
        // Individual server failures are tracked on mcpManager and surfaced to subscribers.
      });
    } else {
      await connectMcpTask();
    }
  }

  const initialProviderCfg = params.config.providers[params.config.defaultProvider];
  if (
    params.syncRemoteModels !== false &&
    (initialProviderCfg?.preferRemoteModels || !params.config.defaultModel.trim())
  ) {
    const syncPromise = params.providerRegistry.syncRemoteModels(
      params.config.defaultProvider,
      AbortSignal.timeout(5000),
    );
    // With an explicit default model, workspace/session switches must not wait on a
    // remote /models round-trip. Model lists can arrive after the UI is ready.
    if (params.config.defaultModel.trim()) {
      void syncPromise;
    } else {
      await syncPromise;
    }
  }

  if (!params.config.defaultModel.trim()) {
    const available = params.providerRegistry.listConfiguredModels(params.config.defaultProvider);
    if (available.length > 0 && available[0]?.id) {
      params.config.defaultModel = available[0].id;
    }
  }

  if (!params.config.defaultModel.trim()) {
    const provider = params.config.defaultProvider;
    const msg =
      params.config.locale === "zh"
        ? `未配置可用模型，且无法从提供商 "${provider}" 的 /models 接口拉取到模型。请在 ~/.acode/config.json（或 .acode/config.json）中配置 defaultModel / providers.${provider}.models，或通过 --model / ACODE_MODEL 指定模型，或检查 API Key 与 /models 接口是否可用。`
        : `No model is configured for provider "${provider}", and fetching remote /models failed or returned no models. Configure defaultModel or providers.${provider}.models in ~/.acode/config.json (or .acode/config.json), pass --model / ACODE_MODEL, or verify your API key and /models endpoint.`;
    throw new Error(msg);
  }
}

/**
 * Composes all infrastructure layers in clean stages:
 * 1. Config & Workspace boundary
 * 2. Storage layer (SQLite + JSONL repo + Memory)
 * 3. Capabilities layer (Skills + Tools + LLM Providers + PluginHost + MCP)
 * 4. Extensions & Network layer (Plugins + MCP servers + optional remote model sync)
 * 5. Pipelines (ContextBuilder + Compactor + LLMRequestPipeline + ToolAuthorizer)
 */
export async function createRuntimeContainer(
  options: CreateRuntimeContainerOptions = {},
): Promise<RuntimeContainer> {
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const env = options.env ?? process.env;
  const config =
    options.config ??
    loadConfig({
      workspaceRoot,
      configPath: options.configPath,
      homeDir: options.homeDir,
      env,
    });

  const homeDir = resolveHomeDir(options.homeDir ?? config.homeDir, env);
  const workspace = createWorkspaceContext(workspaceRoot, homeDir, {
    dbScope: config.storage.dbScope,
  });

  const { sqlite, repo, memory, messenger } = initStorageLayer(workspace);
  const {
    skills,
    toolRegistry,
    backgroundProcesses,
    todos,
    providerRegistry,
    pluginHost,
    mcpManager,
  } = initCapabilitiesLayer({
    config,
    workspace,
    memory,
    messenger,
    env,
    fetchImpl: options.fetchImpl,
  });

  try {
    await initExtensionsLayer({
      config,
      workspace,
      toolRegistry,
      pluginHost,
      mcpManager,
      providerRegistry,
      inlinePlugins: options.plugins,
      connectMcp: options.connectMcp,
      connectMcpInBackground: options.connectMcpInBackground,
      syncRemoteModels: options.syncRemoteModels,
    });
  } catch (err) {
    sqlite.close();
    throw err;
  }

  const contextBuilder = new ContextBuilder();
  const compactor = new ContextCompactor(repo);
  const requestPipeline = new LLMRequestPipeline({
    config,
    workspace,
    repo,
    memory,
    messenger,
    skills,
    providerRegistry,
    pluginHost,
    contextBuilder,
    compactor,
  });

  return {
    config,
    workspace,
    sqlite,
    repo,
    memory,
    messenger,
    skills,
    toolRegistry,
    backgroundProcesses,
    todos,
    providerRegistry,
    pluginHost,
    mcpManager,
    contextBuilder,
    compactor,
    requestPipeline,
  };
}

export async function disposeRuntimeContainer(container: RuntimeContainer): Promise<void> {
  await container.backgroundProcesses.stopAll();
  await container.mcpManager.disconnectAll();
  await container.pluginHost.teardownAll();
  container.sqlite.close();
}
