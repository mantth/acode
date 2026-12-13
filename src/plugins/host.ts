import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentConfig } from "../config/types.js";
import type {
  AgentMessage,
  ToolApprovalRequest,
  ToolDefinition,
  ToolExecutionContext,
  ToolResultContentBlock,
} from "../core/types.js";
import type { LLMProviderRegistry } from "../llm/registry.js";
import type { LLMRequest } from "../llm/types.js";
import type { MCPManager } from "../mcp/manager.js";
import type { ToolRegistry } from "../tools/registry.js";
import type {
  AgentPlugin,
  AutoPromptResolver,
  BeforeToolCallHookResult,
  ContextSegment,
  FrontendAdapter,
  MCPServerStatus,
  PluginAPI,
  PluginHooks,
  PluginNotification,
  PluginNotificationEvent,
  PluginNotificationInput,
  PluginPanel,
  PluginPanelActionRequest,
  PluginPanelInput,
  PluginStatusItem,
  PluginStatusItemInput,
  SlashCommand,
} from "./types.js";

export interface PluginHostRuntimeContext {
  mcpManager?: MCPManager;
  workspaceId?: string;
  workspaceRoot?: string;
  scratchDir?: string;
}

const MAX_ACTIVE_NOTIFICATIONS = 20;

/**
 * Loads built-in and external plugins, manages registered hooks/commands/frontends/notifications/status items,
 * and executes lifecycle hooks with error isolation.
 */
export class PluginHost {
  private readonly plugins: AgentPlugin[] = [];
  private readonly hooks: PluginHooks[] = [];
  private readonly commands = new Map<string, SlashCommand>();
  private readonly frontends = new Map<string, FrontendAdapter>();
  private readonly optionalFactories = new Map<string, () => AgentPlugin>();
  private readonly notifications = new Map<string, PluginNotification>();
  private readonly statusItems = new Map<string, PluginStatusItem>();
  private readonly panels = new Map<
    string,
    { panel: PluginPanel; onAction?: (req: PluginPanelActionRequest) => Promise<unknown> | unknown }
  >();
  private readonly notificationListeners = new Set<(event: PluginNotificationEvent) => void>();
  private readonly statusItemListeners = new Set<(items: PluginStatusItem[]) => void>();
  private readonly panelListeners = new Set<(panels: PluginPanel[]) => void>();
  /** Deferred auto-prompt resolvers, keyed by plugin name (see `AutoPromptResolver`) */
  private readonly autoPromptResolvers = new Map<string, AutoPromptResolver>();

  constructor(
    private readonly config: AgentConfig,
    private readonly toolRegistry: ToolRegistry,
    private readonly providerRegistry: LLMProviderRegistry,
    private readonly runtimeCtx: PluginHostRuntimeContext = {},
  ) {}

  registerOptionalPluginFactory(name: string, factory: () => AgentPlugin): void {
    this.optionalFactories.set(name, factory);
  }

  listOptionalPlugins(): string[] {
    return [...this.optionalFactories.keys()];
  }

  subscribeNotifications(listener: (event: PluginNotificationEvent) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  subscribeStatusItems(listener: (items: PluginStatusItem[]) => void): () => void {
    this.statusItemListeners.add(listener);
    return () => {
      this.statusItemListeners.delete(listener);
    };
  }

  subscribePanels(listener: (panels: PluginPanel[]) => void): () => void {
    this.panelListeners.add(listener);
    return () => {
      this.panelListeners.delete(listener);
    };
  }

  listNotifications(): PluginNotification[] {
    return [...this.notifications.values()];
  }

  listStatusItems(): PluginStatusItem[] {
    return [...this.statusItems.values()];
  }

  listPanels(): PluginPanel[] {
    return [...this.panels.values()].map((entry) => entry.panel);
  }

  async invokePanelAction(
    panelId: string,
    action: string,
    payload?: Record<string, unknown>,
  ): Promise<unknown> {
    const entry = this.panels.get(panelId);
    if (!entry) {
      throw new Error(`Plugin panel "${panelId}" not found.`);
    }
    if (!entry.onAction) {
      throw new Error(`Plugin panel "${panelId}" does not handle interactive actions.`);
    }
    return await entry.onAction({ action, payload });
  }

  dismissNotification(id: string): boolean {
    if (!this.notifications.delete(id)) return false;
    this.emitNotificationEvent({ type: "dismiss", id });
    return true;
  }

  private emitNotificationEvent(event: PluginNotificationEvent): void {
    for (const listener of this.notificationListeners) {
      try {
        listener(event);
      } catch {
        // Isolate notification subscriber errors
      }
    }
  }

  private emitStatusItemsChanged(): void {
    const items = this.listStatusItems();
    for (const listener of this.statusItemListeners) {
      try {
        listener(items);
      } catch {
        // Isolate status subscriber errors
      }
    }
  }

  private emitPanelsChanged(): void {
    const panels = this.listPanels();
    for (const listener of this.panelListeners) {
      try {
        listener(panels);
      } catch {
        // Isolate panel subscriber errors
      }
    }
  }

  private createApi(pluginName: string): PluginAPI {
    return {
      registerTool: (tool: ToolDefinition) => {
        this.toolRegistry.register(tool);
      },
      registerCommand: (command: SlashCommand) => {
        const normalized = command.name.replace(/^\//, "").toLowerCase();
        this.commands.set(normalized, { ...command, name: normalized });
        if (command.aliases) {
          for (const alias of command.aliases) {
            this.commands.set(alias.replace(/^\//, "").toLowerCase(), {
              ...command,
              name: normalized,
            });
          }
        }
      },
      registerHooks: (hooks: PluginHooks) => {
        this.hooks.push(hooks);
      },
      registerAutoPromptResolver: (resolver: AutoPromptResolver) => {
        this.autoPromptResolvers.set(pluginName, resolver);
      },
      registerFrontend: (adapter: FrontendAdapter) => {
        this.frontends.set(adapter.name, adapter);
      },
      registerProvider: (name, provider) => {
        this.providerRegistry.registerProvider(name, provider);
      },
      notify: (input: PluginNotificationInput): PluginNotification => {
        const notification: PluginNotification = {
          id: input.id?.trim() || `pnotif_${randomUUID().slice(0, 10)}`,
          plugin: pluginName,
          level: input.level ?? "info",
          ...(input.title ? { title: input.title } : {}),
          ...(input.titleI18n ? { titleI18n: input.titleI18n } : {}),
          message: input.message,
          ...(input.messageI18n ? { messageI18n: input.messageI18n } : {}),
          ...(input.actions && input.actions.length > 0 ? { actions: input.actions } : {}),
          ...(input.autoPrompt ? { autoPrompt: input.autoPrompt } : {}),
          ...(input.autoPromptRef ? { autoPromptRef: input.autoPromptRef } : {}),
          ...(input.desktopNotify ? { desktopNotify: input.desktopNotify } : {}),
          timestamp: input.timestamp ?? new Date().toISOString(),
        };
        // Re-insert so updated notification moves to latest position and respects cap
        this.notifications.delete(notification.id);
        this.notifications.set(notification.id, notification);
        while (this.notifications.size > MAX_ACTIVE_NOTIFICATIONS) {
          const oldest = this.notifications.keys().next().value;
          if (!oldest) break;
          this.notifications.delete(oldest);
        }
        this.emitNotificationEvent({ type: "upsert", notification });
        return notification;
      },
      dismissNotification: (id: string) => this.dismissNotification(id),
      setStatusItem: (input: PluginStatusItemInput): PluginStatusItem => {
        const item: PluginStatusItem = {
          ...input,
          plugin: pluginName,
        };
        this.statusItems.set(item.id, item);
        this.emitStatusItemsChanged();
        return item;
      },
      removeStatusItem: (id: string): boolean => {
        if (!this.statusItems.delete(id)) return false;
        this.emitStatusItemsChanged();
        return true;
      },
      registerPanel: (input: PluginPanelInput): PluginPanel => {
        const panel: PluginPanel = {
          id: input.id.trim(),
          plugin: pluginName,
          title: input.title,
          ...(input.titleI18n ? { titleI18n: input.titleI18n } : {}),
          ...(input.icon ? { icon: input.icon.trim() } : {}),
          placement: input.placement ?? "sidebar",
          ...(input.badge !== undefined ? { badge: input.badge } : {}),
          ...(input.html !== undefined ? { html: input.html } : {}),
          ...(input.data !== undefined ? { data: input.data } : {}),
          ...(input.markdown !== undefined ? { markdown: input.markdown } : {}),
          ...(input.actions && input.actions.length > 0 ? { actions: input.actions } : {}),
          updatedAt: new Date().toISOString(),
        };
        this.panels.set(panel.id, { panel, onAction: input.onAction });
        this.emitPanelsChanged();
        return panel;
      },
      removePanel: (id: string): boolean => {
        if (!this.panels.delete(id)) return false;
        this.emitPanelsChanged();
        return true;
      },
      listTools: () => this.toolRegistry.list(),
      executeTool: async (
        name: string,
        args: Record<string, unknown>,
        signal?: AbortSignal,
        contextOverrides?: Partial<
          Pick<
            ToolExecutionContext,
            | "sessionId"
            | "workspaceId"
            | "workspaceRoot"
            | "scratchDir"
            | "allowOutsideWorkspace"
            | "allowedExternalPaths"
          >
        >,
      ) => {
        const ctx: ToolExecutionContext = {
          sessionId: contextOverrides?.sessionId ?? `plugin:${pluginName}`,
          workspaceId: contextOverrides?.workspaceId ?? this.runtimeCtx.workspaceId ?? "default",
          workspaceRoot: contextOverrides?.workspaceRoot ?? this.runtimeCtx.workspaceRoot ?? process.cwd(),
          scratchDir: contextOverrides?.scratchDir ?? this.runtimeCtx.scratchDir ?? process.cwd(),
          signal: signal ?? AbortSignal.timeout(15_000),
          ...(contextOverrides?.allowOutsideWorkspace !== undefined
            ? { allowOutsideWorkspace: contextOverrides.allowOutsideWorkspace }
            : {}),
          ...(contextOverrides?.allowedExternalPaths
            ? { allowedExternalPaths: contextOverrides.allowedExternalPaths }
            : {}),
        };
        const rawResult = await this.toolRegistry.execute(name, args, ctx);
        if (!contextOverrides?.sessionId) {
          return rawResult;
        }
        const toolDef = this.toolRegistry.get(name);
        const toolCallId = `${contextOverrides.sessionId}:${name}:${Date.now()}`;
        const afterBlock = await this.runAfterToolCall(
          {
            sessionId: ctx.sessionId,
            workspaceId: ctx.workspaceId,
            toolCallId,
            toolName: name,
            category: toolDef?.category ?? "custom",
            args,
          },
          {
            type: "tool_result",
            toolCallId,
            toolName: name,
            content: rawResult.content,
            isError: rawResult.isError,
          },
        );
        return {
          ...rawResult,
          content: afterBlock.content,
          isError: afterBlock.isError,
        };
      },
      listMcpStatus: () => this.runtimeCtx.mcpManager?.listStatus() ?? [],
      checkMcpConnection: async (
        serverName?: string,
        options?: { autoReconnect?: boolean },
      ): Promise<MCPServerStatus[]> => {
        const mcp = this.runtimeCtx.mcpManager;
        if (!mcp) return [];
        const autoReconnect = options?.autoReconnect ?? true;
        if (!serverName) {
          return await mcp.probeAll({ autoReconnect });
        }
        const statuses = mcp.listStatus();
        const target = statuses.find(
          (s) => s.name === serverName || s.name.replace(/[^a-zA-Z0-9_-]/g, "_") === serverName,
        );
        if (!target) {
          return statuses;
        }
        await mcp.probeServer(target.name, { autoReconnect });
        return mcp.listStatus();
      },
      onMcpStatusChange: (listener: (statuses: MCPServerStatus[]) => void) => {
        if (!this.runtimeCtx.mcpManager) return () => {};
        return this.runtimeCtx.mcpManager.subscribe(listener);
      },
      onMcpNotification: (listener) => {
        if (!this.runtimeCtx.mcpManager) return () => {};
        return this.runtimeCtx.mcpManager.subscribeNotifications(listener);
      },
      listMcpResources: async (serverName: string) => {
        if (!this.runtimeCtx.mcpManager) return [];
        return await this.runtimeCtx.mcpManager.listResources(serverName);
      },
      readMcpResource: async (serverName: string, uri: string) => {
        if (!this.runtimeCtx.mcpManager) return [];
        return await this.runtimeCtx.mcpManager.readResource(serverName, uri);
      },
      subscribeMcpResource: async (serverName: string, uri: string) => {
        if (!this.runtimeCtx.mcpManager) return async () => {};
        return await this.runtimeCtx.mcpManager.subscribeResource(serverName, uri);
      },
    };
  }

  async registerPlugin(plugin: AgentPlugin): Promise<void> {
    const api = this.createApi(plugin.name);
    await plugin.setup(api, this.config);
    this.plugins.push(plugin);
  }

  /**
   * Loads an optional named plugin (e.g. "deepseek-search") or dynamically imports an external ESM plugin module.
   */
  async loadExternalPlugin(specifier: string, baseDir: string): Promise<AgentPlugin> {
    const optionalFactory = this.optionalFactories.get(specifier);
    if (optionalFactory) {
      const plugin = optionalFactory();
      await this.registerPlugin(plugin);
      return plugin;
    }

    const targetUrl =
      specifier.startsWith(".") || specifier.startsWith("/")
        ? pathToFileURL(resolve(baseDir, specifier)).href
        : specifier;

    const mod = (await import(targetUrl)) as {
      default?: AgentPlugin | (() => AgentPlugin);
      plugin?: AgentPlugin | (() => AgentPlugin);
    };

    const candidate = mod.default ?? mod.plugin;
    const plugin = typeof candidate === "function" ? candidate() : candidate;

    if (!plugin || typeof plugin.name !== "string" || typeof plugin.setup !== "function") {
      throw new Error(
        `Invalid plugin module "${specifier}": expected default or named export implementing AgentPlugin`,
      );
    }

    await this.registerPlugin(plugin);
    return plugin;
  }

  getFrontend(name: string): FrontendAdapter | undefined {
    return this.frontends.get(name);
  }

  listFrontends(): FrontendAdapter[] {
    return [...this.frontends.values()];
  }

  getCommand(name: string): SlashCommand | undefined {
    return this.commands.get(name.replace(/^\//, "").toLowerCase());
  }

  listCommands(): SlashCommand[] {
    const unique = new Map<string, SlashCommand>();
    for (const cmd of this.commands.values()) {
      unique.set(cmd.name, cmd);
    }
    return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  listPlugins(): AgentPlugin[] {
    return [...this.plugins];
  }

  // --- Lifecycle Hook Dispatchers ---

  async emitSessionStart(ctx: { sessionId: string; workspaceId: string }): Promise<void> {
    for (const hook of this.hooks) {
      if (!hook.onSessionStart) continue;
      try {
        await hook.onSessionStart(ctx);
      } catch {
        // Isolate plugin hook failures
      }
    }
  }

  async emitSessionEnd(ctx: { sessionId: string; workspaceId: string }): Promise<void> {
    for (const hook of this.hooks) {
      if (!hook.onSessionEnd) continue;
      try {
        await hook.onSessionEnd(ctx);
      } catch {
        // Isolate plugin hook failures
      }
    }
  }

  async collectContextSegments(ctx: {
    sessionId: string;
    workspaceId: string;
    messages: AgentMessage[];
  }): Promise<ContextSegment[]> {
    const segments: ContextSegment[] = [];
    for (const hook of this.hooks) {
      if (!hook.onContextBuild) continue;
      try {
        const res = await hook.onContextBuild(ctx);
        if (res && res.length > 0) {
          segments.push(...res);
        }
      } catch {
        // Isolate plugin hook failures
      }
    }
    return segments;
  }

  async runBeforeModelCall(
    request: LLMRequest,
    ctx: { sessionId: string; workspaceId: string },
  ): Promise<LLMRequest> {
    let current = request;
    for (const hook of this.hooks) {
      if (!hook.beforeModelCall) continue;
      try {
        const updated = await hook.beforeModelCall(current, ctx);
        if (updated) current = updated;
      } catch {
        // Isolate plugin hook failures
      }
    }
    return current;
  }

  async runAfterModelCall(
    message: AgentMessage,
    ctx: { sessionId: string; workspaceId: string },
  ): Promise<void> {
    for (const hook of this.hooks) {
      if (!hook.afterModelCall) continue;
      try {
        await hook.afterModelCall(message, ctx);
      } catch {
        // Isolate plugin hook failures
      }
    }
  }

  async runBeforeToolCall(req: ToolApprovalRequest): Promise<BeforeToolCallHookResult> {
    let currentArgs = req.args;
    for (const hook of this.hooks) {
      if (!hook.beforeToolCall) continue;
      try {
        const res = await hook.beforeToolCall({ ...req, args: currentArgs });
        if (!res) continue;
        if (res.modifiedArgs) currentArgs = res.modifiedArgs;
        if (res.action === "deny") {
          return { action: "deny", reason: res.reason, modifiedArgs: currentArgs };
        }
        if (res.action === "allow") {
          return { action: "allow", modifiedArgs: currentArgs };
        }
      } catch {
        // Isolate plugin hook failures
      }
    }
    return { modifiedArgs: currentArgs };
  }

  /**
   * Resolves a deferred auto-prompt against live plugin state.
   *
   * Returns `null` when the owning plugin is gone, no resolver is registered, or the plugin
   * reports the work is already done — in which case the caller must skip the turn entirely.
   * Errors are swallowed so a misbehaving plugin can never block the agent loop.
   */
  async resolveAutoPrompt(ref: string): Promise<string | null> {
    const separator = ref.indexOf(":");
    const pluginName = separator === -1 ? ref : ref.slice(0, separator);
    const resolver = this.autoPromptResolvers.get(pluginName);
    if (!resolver) return null;
    try {
      const text = await resolver(ref);
      return typeof text === "string" && text.trim() ? text : null;
    } catch {
      return null;
    }
  }

  async runAfterToolCall(
    req: ToolApprovalRequest,
    result: ToolResultContentBlock,
  ): Promise<ToolResultContentBlock> {
    let current = result;
    for (const hook of this.hooks) {
      if (!hook.afterToolCall) continue;
      try {
        const updated = await hook.afterToolCall(req, current);
        if (updated) current = updated;
      } catch {
        // Isolate plugin hook failures
      }
    }
    return current;
  }

  async teardownAll(): Promise<void> {
    for (const plugin of [...this.plugins].reverse()) {
      if (!plugin.teardown) continue;
      try {
        await plugin.teardown();
      } catch {
        // Continue tearing down remaining plugins
      }
    }
    this.notifications.clear();
    this.statusItems.clear();
    this.panels.clear();
    this.autoPromptResolvers.clear();
  }
}
