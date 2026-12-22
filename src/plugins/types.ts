import type { AgentConfig, PermissionsConfig } from "../config/types.js";
import type { CheckpointSummary, UndoResult } from "../core/checkpoint.js";
import type { AgentEventBus } from "../core/event-bus.js";
import type {
  AgentMessage,
  ImageContentBlock,
  InteractiveUIHandler,
  PermissionMode,
  ThinkingLevel,
  TodoItem,
  ToolApprovalDecision,
  ToolApprovalRequest,
  ToolDefinition,
  ToolExecutionResult,
  ToolResultContentBlock,
  UserQuestionHandler,
} from "../core/types.js";
import type { Locale } from "../i18n/index.js";
import type { ListedModel, LLMProvider, LLMRequest } from "../llm/types.js";
import type { MemoryManager } from "../memory/manager.js";
import type { ReorganizeMemoriesResult } from "../memory/reorganizer.js";
import type { SkillManager } from "../skills/manager.js";
import type { MemoryScope, SessionRecord, WorkspaceRecord } from "../storage/sqlite-store.js";
import type { RunTodosParallelOptions, TodoParallelRunItemResult } from "../tools/todo.js";

export interface ContextSegment {
  text: string;
  cacheable?: boolean;
}

export interface BeforeToolCallHookResult {
  action?: "allow" | "deny";
  reason?: string;
  modifiedArgs?: Record<string, unknown>;
}

export interface PluginHooks {
  onSessionStart?: (ctx: { sessionId: string; workspaceId: string }) => void | Promise<void>;
  onSessionEnd?: (ctx: { sessionId: string; workspaceId: string }) => void | Promise<void>;
  onContextBuild?: (ctx: {
    sessionId: string;
    workspaceId: string;
    messages: AgentMessage[];
  }) => ContextSegment[] | undefined | Promise<ContextSegment[] | undefined>;
  beforeModelCall?: (
    request: LLMRequest,
    ctx: { sessionId: string; workspaceId: string },
  ) => LLMRequest | undefined | Promise<LLMRequest | undefined>;
  afterModelCall?: (
    message: AgentMessage,
    ctx: { sessionId: string; workspaceId: string },
  ) => void | Promise<void>;
  beforeToolCall?: (
    req: ToolApprovalRequest,
  ) => BeforeToolCallHookResult | undefined | Promise<BeforeToolCallHookResult | undefined>;
  afterToolCall?: (
    req: ToolApprovalRequest,
    result: ToolResultContentBlock,
  ) => ToolResultContentBlock | undefined | Promise<ToolResultContentBlock | undefined>;
}

export interface SlashCommandContext {
  controller: AgentController;
  args: string;
  print: (message: string) => void;
}

export interface SlashCommand {
  name: string;
  aliases?: string[];
  description: string;
  /** Optional localized descriptions keyed by Locale (e.g. { zh: "..." }) */
  descriptionI18n?: Partial<Record<Locale, string>>;
  usage?: string;
  execute: (ctx: SlashCommandContext) => Promise<void> | void;
}

export interface MCPServerStatus {
  name: string;
  transport: string;
  connected: boolean;
  toolCount: number;
  sessionId?: string;
  error?: string;
  lastCheckedAt?: string;
  /** True when the connected MCP server advertises `capabilities.resources.subscribe` */
  supportsResourceSubscribe?: boolean;
  /** Negotiated MCP protocol version (e.g. "2026-07-28", "2025-11-25") */
  protocolVersion?: string;
  /** Negotiated MCP protocol era ("modern" = 2026-07-28+ `subscriptions/listen`, "legacy" = 2025-era) */
  protocolEra?: "modern" | "legacy";
}

export interface MCPResourceInfo {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface MCPResourceReadResult {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

export interface MCPNotificationEvent {
  serverName: string;
  /** Sanitized identifier matching `mcp__<safeServerName>__*` tool prefixes */
  safeServerName: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface PluginAction {
  id: string;
  label: string;
  labelI18n?: Partial<Record<Locale, string>>;
  /** Action performed by the frontend when clicked */
  kind: "prompt" | "command" | "open_panel" | "dismiss";
  /** Prompt text, slash command, or panel ID depending on kind */
  payload?: string;
  variant?: "primary" | "secondary" | "danger";
}

export interface PluginNotification {
  /** Stable identifier; re-sending the same ID updates an existing notification in-place */
  id: string;
  plugin: string;
  level: "info" | "success" | "warning" | "error";
  title?: string;
  titleI18n?: Partial<Record<Locale, string>>;
  message: string;
  messageI18n?: Partial<Record<Locale, string>>;
  actions?: PluginAction[];
  /** Optional prompt automatically sent when the active session is idle */
  autoPrompt?: string;
  /**
   * Deferred variant of `autoPrompt`: resolved by the owning plugin at injection time so the
   * prompt is built from live state instead of a stale snapshot. Takes precedence when set.
   */
  autoPromptRef?: string;
  /** Whether to also show a native desktop notification when the GUI window is hidden */
  desktopNotify?: boolean;
  timestamp: string;
}

export interface PluginNotificationInput {
  id?: string;
  level?: "info" | "success" | "warning" | "error";
  title?: string;
  titleI18n?: Partial<Record<Locale, string>>;
  message: string;
  messageI18n?: Partial<Record<Locale, string>>;
  actions?: PluginAction[];
  autoPrompt?: string;
  /** Deferred variant of `autoPrompt`; see {@link PluginNotification.autoPromptRef} */
  autoPromptRef?: string;
  desktopNotify?: boolean;
  timestamp?: string;
}

export type PluginNotificationEvent =
  | { type: "upsert"; notification: PluginNotification }
  | { type: "dismiss"; id: string };

export interface PluginStatusItem {
  id: string;
  plugin: string;
  label: string;
  labelI18n?: Partial<Record<Locale, string>>;
  tooltip?: string;
  tooltipI18n?: Partial<Record<Locale, string>>;
  tone?: "neutral" | "accent" | "success" | "warning" | "danger";
  action?: {
    kind: "prompt" | "command" | "open_panel";
    payload: string;
  };
}

export interface PluginStatusItemInput {
  id: string;
  label: string;
  labelI18n?: Partial<Record<Locale, string>>;
  tooltip?: string;
  tooltipI18n?: Partial<Record<Locale, string>>;
  tone?: "neutral" | "accent" | "success" | "warning" | "danger";
  action?: {
    kind: "prompt" | "command" | "open_panel";
    payload: string;
  };
}

export interface PluginPanelActionRequest {
  action: string;
  payload?: Record<string, unknown>;
}

export interface PluginPanel {
  id: string;
  plugin: string;
  title: string;
  titleI18n?: Partial<Record<Locale, string>>;
  /** Optional icon name (e.g. "activity", "inbox", "puzzle", "wrench") or emoji glyph */
  icon?: string;
  /** Where the panel renders in GUI: left Sidebar bottom dock (default), right Inspector tab, or modal dialog */
  placement: "sidebar" | "inspector" | "modal";
  /** Optional compact badge (e.g. unread count "3") */
  badge?: string;
  /** Optional custom HTML rendered inside a sandboxed iframe (allow-scripts, opaque origin) */
  html?: string;
  /** Optional structured data hot-pushed into the iframe via `window.acodePanel.onData` without reloading `srcDoc` */
  data?: unknown;
  /** Optional Markdown rendered natively when custom HTML is not needed */
  markdown?: string;
  /** Optional declarative actions shown in the panel header */
  actions?: PluginAction[];
  updatedAt: string;
}

export interface PluginPanelInput {
  id: string;
  title: string;
  titleI18n?: Partial<Record<Locale, string>>;
  /** Optional icon name (e.g. "activity", "inbox", "puzzle", "wrench") or emoji glyph */
  icon?: string;
  placement?: "sidebar" | "inspector" | "modal";
  badge?: string;
  html?: string;
  /** Optional structured data hot-pushed into the iframe without reloading `srcDoc` */
  data?: unknown;
  markdown?: string;
  actions?: PluginAction[];
  /** Optional server-side callback triggered when the iframe calls window.acodePanel.invoke(action, payload) */
  onAction?: (req: PluginPanelActionRequest) => Promise<unknown> | unknown;
}

/**
 * Transport-agnostic controller contract shared by the default TUI plugin
 * and any future GUI / Web / RPC / Gateway frontend plugins.
 */
export interface AgentController {
  readonly config: AgentConfig;
  readonly eventBus: AgentEventBus;
  readonly memory: MemoryManager;
  readonly skills: SkillManager;

  getSessionInfo(): SessionRecord;
  getWorkspaceRoot(): string;
  listWorkspaces(limit?: number): WorkspaceRecord[];
  getActiveMessages(): AgentMessage[];
  getBranchMessages?(): AgentMessage[];
  isRunning(): boolean;

  /** Start or queue a user turn (runs Outer + Inner loop) */
  prompt(
    text: string,
    images?: ImageContentBlock[],
    metadata?: Record<string, unknown>,
  ): Promise<void>;
  /** Inject mid-turn steering input to redirect the running agent */
  steer(text: string): void;
  /** Queue a follow-up turn to execute automatically after current turn completes */
  followUp(text: string, metadata?: Record<string, unknown>): void;
  /** Abort the currently running turn */
  abort(): void;

  /** Session management */
  createNewSession(
    title?: string,
    options?: { useWorktree?: boolean; worktreeBranch?: string },
  ): SessionRecord;
  listSessions(limit?: number): SessionRecord[];
  listSubAgents(limit?: number): SessionRecord[];
  switchSession(sessionId: string): SessionRecord;
  deleteSession(sessionId: string): boolean;
  forkCurrentSession(title?: string): SessionRecord;
  compact(customInstructions?: string): Promise<{
    compacted: boolean;
    compactedEntryCount: number;
    summary: string;
    consolidatedMemoryCount?: number;
  }>;
  reorganizeMemories?(scopes?: MemoryScope[]): Promise<ReorganizeMemoriesResult>;

  /** Runtime model, provider, thinking level, permission mode & UI locale switching */
  setModel(provider: string, model: string): void;
  getThinkingLevel(): ThinkingLevel;
  setThinkingLevel(level: ThinkingLevel): void;
  getPermissionMode(): PermissionMode;
  setPermissionMode(mode: PermissionMode): void;
  getEffectivePermissions(): PermissionsConfig;
  listTemporaryExternalPaths?(): string[];
  addTemporaryExternalPath?(targetPath: string): string;
  removeTemporaryExternalPath?(targetPath: string): boolean;
  clearTemporaryExternalPaths?(): void;
  getLocale(): Locale;
  setLocale(locale: Locale): void;
  getProviderDisplayName(provider?: string): string;
  listProviders(): string[];
  listModels(options?: {
    provider?: string;
    fetchRemote?: boolean;
    allowImplicitRemote?: boolean;
    signal?: AbortSignal;
  }): Promise<ListedModel[]>;

  /** File checkpoints & rollback */
  listCheckpoints(): CheckpointSummary[];
  undoCheckpoint(checkpointId?: string): UndoResult;
  clearCheckpoints?(checkpointId?: string): void;

  /** Structured task list */
  getTodos(): TodoItem[];
  runTodosInParallel?(options?: RunTodosParallelOptions): Promise<TodoParallelRunItemResult[]>;

  /** Managed background shell processes */
  listBackgroundProcesses?(): import("../tools/background-process.js").BackgroundProcessSnapshot[];
  stopBackgroundProcess?(
    id: string,
  ): Promise<import("../tools/background-process.js").BackgroundProcessSnapshot>;
  readBackgroundProcessOutput?(
    id: string,
    options?: { fromStart?: boolean; maxChars?: number },
  ): Promise<{
    snapshot: import("../tools/background-process.js").BackgroundProcessSnapshot;
    output: string;
    truncated: boolean;
  }>;

  /** Commands, tools & MCP introspection */
  listCommands(): SlashCommand[];
  runCommand(rawLine: string, print: (msg: string) => void): Promise<boolean>;
  listTools(): ToolDefinition[];
  listMcpServers(): MCPServerStatus[];
  reconnectMcpServer?(name?: string): Promise<MCPServerStatus[]>;
  listPluginNotifications?(): PluginNotification[];
  dismissPluginNotification?(id: string): boolean;
  listPluginStatusItems?(): PluginStatusItem[];
  listPluginPanels?(): PluginPanel[];
  invokePluginPanelAction?(
    panelId: string,
    action: string,
    payload?: Record<string, unknown>,
  ): Promise<unknown>;

  /** Registers an interactive approval handler (provided by TUI/GUI/Web frontend) */
  setApprovalHandler(
    handler: ((req: ToolApprovalRequest) => Promise<ToolApprovalDecision>) | null,
  ): void;

  /**
   * Registers the interactive question handler used by tools such as `ask_question`.
   * When unset (or resolving to `null`) those tools degrade to a text answer instead
   * of blocking the turn.
   */
  setUserQuestionHandler?(handler: UserQuestionHandler | null): void;

  /**
   * Registers the interactive HTML/SVG UI handler used by tools such as `render_ui`.
   * When unset (or resolving to `null`) those tools degrade gracefully to plain text.
   */
  setInteractiveUIHandler?(handler: InteractiveUIHandler | null): void;

  dispose(): Promise<void>;
}

export interface FrontendAdapter {
  readonly name: string;
  readonly description: string;
  start(controller: AgentController): Promise<void>;
  stop?(): Promise<void>;
}

/**
 * Builds an auto-prompt lazily, right before it is injected into the agent.
 *
 * A notification may carry `autoPromptRef` instead of a frozen `autoPrompt` string. The
 * plugin resolves the ref against *current* state and returns the prompt text, or `null`
 * to skip the turn entirely. This prevents queueing stale snapshots: when several poller
 * ticks fire during one busy turn, later ticks must not replay work that has already been
 * acknowledged.
 */
export type AutoPromptResolver = (ref: string) => Promise<string | null> | string | null;

export interface PluginAPI {
  registerTool(tool: ToolDefinition): void;
  registerCommand(command: SlashCommand): void;
  registerHooks(hooks: PluginHooks): void;
  /** Register the resolver backing `autoPromptRef`, keyed by this plugin's name */
  registerAutoPromptResolver(resolver: AutoPromptResolver): void;
  registerFrontend(adapter: FrontendAdapter): void;
  registerProvider(name: string, provider: LLMProvider): void;
  /** Push a declarative notification (with optional action buttons) to active frontends */
  notify(notification: PluginNotificationInput): PluginNotification;
  /** Dismiss a previously pushed notification by ID */
  dismissNotification(id: string): boolean;
  /** Register or update a compact status pill shown in GUI/frontends */
  setStatusItem(item: PluginStatusItemInput): PluginStatusItem;
  /** Remove a previously registered status pill by ID */
  removeStatusItem(id: string): boolean;
  /** Register or update a declarative UI panel (sandboxed HTML iframe or native Markdown) */
  registerPanel(panel: PluginPanelInput): PluginPanel;
  /** Remove a previously registered UI panel by ID */
  removePanel(id: string): boolean;
  /** Inspect all currently registered tools (builtin, plugin, and bridged MCP tools) */
  listTools(): ToolDefinition[];
  /** Execute a registered tool directly (e.g. for background polling of MCP tools) */
  executeTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    contextOverrides?: Partial<
      Pick<
        import("../core/types.js").ToolExecutionContext,
        | "sessionId"
        | "workspaceId"
        | "workspaceRoot"
        | "scratchDir"
        | "allowOutsideWorkspace"
        | "allowedExternalPaths"
      >
    >,
  ): Promise<ToolExecutionResult>;
  /** Return current MCP server connection statuses */
  listMcpStatus(): MCPServerStatus[];
  /** Probe (and optionally auto-reconnect) one or all MCP servers */
  checkMcpConnection(
    serverName?: string,
    options?: { autoReconnect?: boolean },
  ): Promise<MCPServerStatus[]>;
  /** Subscribe to MCP server status changes (connect, disconnect, reconnect) */
  onMcpStatusChange(listener: (statuses: MCPServerStatus[]) => void): () => void;
  /** Subscribe to server-pushed MCP notifications (e.g. notifications/resources/updated) */
  onMcpNotification(listener: (event: MCPNotificationEvent) => void): () => void;
  /** List MCP resources exposed by a connected server */
  listMcpResources(serverName: string): Promise<MCPResourceInfo[]>;
  /** Read a single MCP resource URI from a connected server */
  readMcpResource(serverName: string, uri: string): Promise<MCPResourceReadResult[]>;
  /** Subscribe to live updates for an MCP resource URI (auto-resubscribed on reconnect) */
  subscribeMcpResource(serverName: string, uri: string): Promise<() => Promise<void>>;
}

export interface AgentPlugin {
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  setup(api: PluginAPI, config: AgentConfig): void | Promise<void>;
  teardown?(): void | Promise<void>;
}
