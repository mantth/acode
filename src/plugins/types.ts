import type { AgentConfig, PermissionsConfig } from "../config/types.js";
import type { CheckpointSummary, UndoResult } from "../core/checkpoint.js";
import type { AgentEventBus } from "../core/event-bus.js";
import type {
  AgentMessage,
  ImageContentBlock,
  PermissionMode,
  ThinkingLevel,
  TodoItem,
  ToolApprovalDecision,
  ToolApprovalRequest,
  ToolDefinition,
  ToolResultContentBlock,
} from "../core/types.js";
import type { Locale } from "../i18n/index.js";
import type { ListedModel, LLMProvider, LLMRequest } from "../llm/types.js";
import type { MemoryManager } from "../memory/manager.js";
import type { ReorganizeMemoriesResult } from "../memory/reorganizer.js";
import type { SkillManager } from "../skills/manager.js";
import type { MemoryScope, SessionRecord, WorkspaceRecord } from "../storage/sqlite-store.js";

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
  prompt(text: string, images?: ImageContentBlock[]): Promise<void>;
  /** Inject mid-turn steering input to redirect the running agent */
  steer(text: string): void;
  /** Queue a follow-up turn to execute automatically after current turn completes */
  followUp(text: string): void;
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
    signal?: AbortSignal;
  }): Promise<ListedModel[]>;

  /** File checkpoints & rollback */
  listCheckpoints(): CheckpointSummary[];
  undoCheckpoint(checkpointId?: string): UndoResult;

  /** Structured task list */
  getTodos(): TodoItem[];

  /** Commands, tools & MCP introspection */
  listCommands(): SlashCommand[];
  runCommand(rawLine: string, print: (msg: string) => void): Promise<boolean>;
  listTools(): ToolDefinition[];
  listMcpServers(): MCPServerStatus[];
  reconnectMcpServer?(name?: string): Promise<MCPServerStatus[]>;

  /** Registers an interactive approval handler (provided by TUI/GUI/Web frontend) */
  setApprovalHandler(
    handler: ((req: ToolApprovalRequest) => Promise<ToolApprovalDecision>) | null,
  ): void;

  dispose(): Promise<void>;
}

export interface FrontendAdapter {
  readonly name: string;
  readonly description: string;
  start(controller: AgentController): Promise<void>;
  stop?(): Promise<void>;
}

export interface PluginAPI {
  registerTool(tool: ToolDefinition): void;
  registerCommand(command: SlashCommand): void;
  registerHooks(hooks: PluginHooks): void;
  registerFrontend(adapter: FrontendAdapter): void;
  registerProvider(name: string, provider: LLMProvider): void;
}

export interface AgentPlugin {
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  setup(api: PluginAPI, config: AgentConfig): void | Promise<void>;
  teardown?(): void | Promise<void>;
}
