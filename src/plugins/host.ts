import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentConfig } from "../config/types.js";
import type {
  AgentMessage,
  ToolApprovalRequest,
  ToolDefinition,
  ToolResultContentBlock,
} from "../core/types.js";
import type { LLMProviderRegistry } from "../llm/registry.js";
import type { LLMRequest } from "../llm/types.js";
import type { ToolRegistry } from "../tools/registry.js";
import type {
  AgentPlugin,
  BeforeToolCallHookResult,
  ContextSegment,
  FrontendAdapter,
  PluginAPI,
  PluginHooks,
  SlashCommand,
} from "./types.js";

/**
 * Loads built-in and external plugins, manages registered hooks/commands/frontends,
 * and executes lifecycle hooks with error isolation.
 */
export class PluginHost {
  private readonly plugins: AgentPlugin[] = [];
  private readonly hooks: PluginHooks[] = [];
  private readonly commands = new Map<string, SlashCommand>();
  private readonly frontends = new Map<string, FrontendAdapter>();
  private readonly optionalFactories = new Map<string, () => AgentPlugin>();

  constructor(
    private readonly config: AgentConfig,
    private readonly toolRegistry: ToolRegistry,
    private readonly providerRegistry: LLMProviderRegistry,
  ) {}

  registerOptionalPluginFactory(name: string, factory: () => AgentPlugin): void {
    this.optionalFactories.set(name, factory);
  }

  listOptionalPlugins(): string[] {
    return [...this.optionalFactories.keys()];
  }

  private createApi(): PluginAPI {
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
      registerFrontend: (adapter: FrontendAdapter) => {
        this.frontends.set(adapter.name, adapter);
      },
      registerProvider: (name, provider) => {
        this.providerRegistry.registerProvider(name, provider);
      },
    };
  }

  async registerPlugin(plugin: AgentPlugin): Promise<void> {
    const api = this.createApi();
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
  }
}
