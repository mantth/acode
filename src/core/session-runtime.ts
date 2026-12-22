import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentConfig, PermissionsConfig } from "../config/types.js";
import type { ContextBuilder } from "../context/builder.js";
import type { ContextCompactor } from "../context/compactor.js";
import { LOCALES, type Locale, pickText } from "../i18n/index.js";
import { resolveProviderDisplayName } from "../llm/provider-detect.js";
import type { LLMProviderRegistry } from "../llm/registry.js";
import type { ListedModel } from "../llm/types.js";
import { resolvePromptTokenAccounting } from "../llm/usage.js";
import type { MCPManager } from "../mcp/manager.js";
import type { MemoryManager } from "../memory/manager.js";
import {
  MemoryReorganizer,
  type ReorganizeMemoriesResult,
  shouldAutoReorganize,
} from "../memory/reorganizer.js";
import type { PluginHost } from "../plugins/host.js";
import type {
  AgentController,
  FrontendAdapter,
  MCPServerStatus,
  PluginNotification,
  PluginPanel,
  PluginStatusItem,
  SlashCommand,
} from "../plugins/types.js";
import type { SkillManager } from "../skills/manager.js";
import type { SessionRepository } from "../storage/session-repo.js";
import type {
  MemoryScope,
  SessionRecord,
  SqliteStore,
  WorkspaceRecord,
} from "../storage/sqlite-store.js";
import {
  type BackgroundProcessSnapshot,
  formatBackgroundExitNotification,
  shouldNotifyProcessExit,
} from "../tools/background-process.js";
import { ToolRegistry } from "../tools/registry.js";
import {
  createTodoParallelRunnerTool,
  partitionReadyTodos,
  type RunTodosParallelOptions,
  type TodoParallelRunItemResult,
} from "../tools/todo.js";
import { AgentLoop } from "./agent-loop.js";
import { CheckpointManager, type CheckpointSummary, type UndoResult } from "./checkpoint.js";
import { AgentEventBus } from "./event-bus.js";
import type { LLMRequestPipeline } from "./request-pipeline.js";
import {
  type CreateRuntimeContainerOptions,
  createRuntimeContainer,
  disposeRuntimeContainer,
  type RuntimeContainer,
} from "./runtime-container.js";
import type { SessionMessenger } from "./session-messenger.js";
import {
  createSubAgentTools,
  SubAgentManager,
  type SubAgentRunOptions,
  type SubAgentRunResult,
} from "./subagent.js";
import { type ToolApprovalHandler, ToolAuthorizer } from "./tool-authorizer.js";
import { createTraceSink, type TraceSink } from "./trace.js";
import {
  type AgentMessage,
  type ImageContentBlock,
  type InteractiveUIHandler,
  type PermissionMode,
  type RuntimeNotification,
  THINKING_LEVELS,
  type ThinkingLevel,
  type TodoItem,
  type ToolDefinition,
  type UserQuestionHandler,
} from "./types.js";
import { getSessionScratchDir, type WorkspaceContext } from "./workspace.js";
import { createGitWorktree, removeGitWorktree } from "./worktree.js";

export interface CreateSessionRuntimeOptions extends CreateRuntimeContainerOptions {
  sessionId?: string;
  /** Reuse the most recently updated main session in this workspace instead of creating a new one */
  reuseLatestSession?: boolean;
}

export interface FromContainerOptions {
  sessionId?: string;
  /** Reuse the most recently updated main session in this workspace instead of creating a new one */
  reuseLatestSession?: boolean;
  /** Whether dispose() should also tear down the underlying RuntimeContainer (default: false) */
  ownsContainer?: boolean;
}

const inFlightReorganizeWorkspaces = new Set<string>();

/**
 * Slim per-session state machine & AgentController facade backed by a modular RuntimeContainer.
 * Supports standalone creation (`SessionRuntime.create`) as well as multi-session hosts sharing
 * one RuntimeContainer (`SessionRuntime.fromContainer`).
 */
export class SessionRuntime implements AgentController {
  readonly container: RuntimeContainer;
  readonly config: AgentConfig;
  readonly workspace: WorkspaceContext;
  readonly eventBus: AgentEventBus;
  readonly sqlite: SqliteStore;
  readonly repo: SessionRepository;
  readonly memory: MemoryManager;
  readonly messenger: SessionMessenger;
  readonly skills: SkillManager;
  readonly toolRegistry: ToolRegistry;
  readonly providerRegistry: LLMProviderRegistry;
  readonly pluginHost: PluginHost;
  readonly mcpManager: MCPManager;
  readonly contextBuilder: ContextBuilder;
  readonly compactor: ContextCompactor;
  readonly requestPipeline: LLMRequestPipeline;
  readonly authorizer: ToolAuthorizer;
  readonly checkpoints: CheckpointManager;
  readonly subAgentManager: SubAgentManager;
  private readonly memoryReorganizer = new MemoryReorganizer();
  /** Durable event trace for measuring agent behaviour (null when tracing is disabled) */
  readonly traceSink: TraceSink | null;

  private readonly ownsContainer: boolean;
  private activeSession: SessionRecord;
  private activeProviderName: string;
  private activeModel: string;
  private activeThinkingLevel: ThinkingLevel;
  private activeLocale: Locale;
  private activeLoop: AgentLoop;
  private lastObservedInputTokens?: number;
  private readonly unsubscribeTodos: () => void;
  private readonly unsubscribeBackgroundProcesses: () => void;
  private readonly unsubscribeMcp: () => void;
  private readonly unsubscribePluginNotifications: () => void;
  private disposed = false;
  private bgWakeupTimer: ReturnType<typeof setTimeout> | null = null;
  /** Frontend-provided interactive question channel (null when no UI can prompt) */
  private userQuestionHandler: UserQuestionHandler | null = null;
  /** Frontend-provided interactive HTML/SVG UI channel (null when no GUI is attached) */
  private interactiveUIHandler: InteractiveUIHandler | null = null;

  private constructor(container: RuntimeContainer, session: SessionRecord, ownsContainer: boolean) {
    this.container = container;
    this.ownsContainer = ownsContainer;
    this.config = container.config;
    this.workspace = container.workspace;
    this.checkpoints = new CheckpointManager({
      storageDir: join(container.workspace.workspaceDataDir, "checkpoints"),
    });
    this.eventBus = new AgentEventBus();
    this.traceSink = createTraceSink({
      dir: join(container.workspace.workspaceDataDir, "traces"),
      workspaceId: container.workspace.workspaceId,
      config: container.config.trace,
    });
    this.traceSink?.attach(this.eventBus);
    this.sqlite = container.sqlite;
    this.repo = container.repo;
    this.memory = container.memory;
    this.messenger = container.messenger;
    this.skills = container.skills;
    // Clone toolRegistry per SessionRuntime so concurrent sessions sharing a RuntimeContainer
    // have isolated session-bound subagent tool closures.
    this.toolRegistry = new ToolRegistry();
    for (const tool of container.toolRegistry.list()) {
      this.toolRegistry.register(tool);
    }
    this.providerRegistry = container.providerRegistry;
    this.pluginHost = container.pluginHost;
    this.mcpManager = container.mcpManager;
    this.unsubscribeMcp = this.mcpManager.subscribe(() => {
      this.syncMcpToolsFromContainer();
    });
    this.unsubscribePluginNotifications = container.pluginHost.subscribeNotifications((ev) => {
      if (this.disposed || ev.type !== "upsert") return;
      const n = ev.notification;
      const localized = n.messageI18n?.[this.activeLocale] ?? n.message;
      this.eventBus.emit({
        type: "info",
        sessionId: this.activeSession.sessionId,
        message: localized,
        timestamp: n.timestamp,
      });
    });
    this.contextBuilder = container.contextBuilder;
    this.compactor = container.compactor;
    this.requestPipeline = container.requestPipeline;

    const initialEffectiveRoot =
      session.worktreePath && existsSync(session.worktreePath)
        ? session.worktreePath
        : container.workspace.workspaceRoot;

    this.authorizer = new ToolAuthorizer(container.config, container.pluginHost, {
      ...container.workspace,
      workspaceRoot: initialEffectiveRoot,
    });

    this.activeSession = session;
    this.activeProviderName = session.provider;
    this.activeModel = session.model;
    this.activeThinkingLevel = container.config.thinkingLevel;
    this.activeLocale = container.config.locale;

    this.unsubscribeTodos = container.todos.subscribe((sessionId, items) => {
      if (sessionId === this.activeSession.sessionId) {
        this.eventBus.emit({
          type: "todo_updated",
          sessionId,
          items,
          timestamp: new Date().toISOString(),
        });
      }
    });

    this.unsubscribeBackgroundProcesses = container.backgroundProcesses.subscribe((event) => {
      if (this.disposed) return;
      const activeSid = this.activeSession.sessionId;
      if (event.snapshot.sessionId && event.snapshot.sessionId !== activeSid) return;

      this.eventBus.emit({
        type: "background_processes_updated",
        sessionId: activeSid,
        processes: this.listBackgroundProcesses(),
        timestamp: new Date().toISOString(),
      });

      const policy =
        event.snapshot.notifyPolicy ?? (event.snapshot.notifyOnExit ? "always" : "never");
      if (
        event.type === "exited" &&
        !event.stoppedManually &&
        !event.exitedDuringStart &&
        shouldNotifyProcessExit(policy, event.snapshot.exitCode, event.snapshot.exitSignal)
      ) {
        // When a turn is already running, AgentLoop's inner loop will pull & coalesce any
        // unacknowledged exits via drainRuntimeNotifications() — no synthetic followUp needed.
        // Only schedule a debounced idle wakeup when the session is currently idle.
        if (!this.isRunning()) {
          this.scheduleBackgroundWakeup();
        }
      }
    });

    this.subAgentManager = new SubAgentManager({
      config: this.config,
      workspace: this.workspace,
      repo: this.repo,
      parentEventBus: this.eventBus,
      parentToolRegistry: this.toolRegistry,
      providerRegistry: this.providerRegistry,
      pluginHost: this.pluginHost,
      requestPipeline: this.requestPipeline,
      authorizer: this.authorizer,
    });

    if (this.config.subAgents.enabled && this.config.subAgents.maxDepth > 0) {
      for (const tool of createSubAgentTools(this.subAgentManager, () => ({
        parentSessionId: this.activeSession.sessionId,
        parentDepth: this.activeSession.depth,
        defaultProvider: this.activeProviderName,
        defaultModel: this.activeModel,
        defaultThinkingLevel: this.activeThinkingLevel,
      }))) {
        this.toolRegistry.register(tool);
      }
      this.toolRegistry.register(
        createTodoParallelRunnerTool((opts) => this.runTodosInParallel(opts)),
      );
    }

    this.activeLoop = this.createLoopForSession(session);
  }

  static async create(options: CreateSessionRuntimeOptions = {}): Promise<SessionRuntime> {
    const container = await createRuntimeContainer(options);
    return await SessionRuntime.fromContainer(container, {
      sessionId: options.sessionId,
      reuseLatestSession: options.reuseLatestSession,
      ownsContainer: true,
    });
  }

  static async fromContainer(
    container: RuntimeContainer,
    options: FromContainerOptions = {},
  ): Promise<SessionRuntime> {
    let session: SessionRecord | null = null;
    if (options.sessionId) {
      session =
        container.repo.getSession(options.sessionId) ??
        container.repo.createSession({
          sessionId: options.sessionId,
          provider: container.config.defaultProvider,
          model: container.config.defaultModel,
        });
    } else if (options.reuseLatestSession) {
      const latest = container.repo
        .listSessions(50)
        .find((s) => s.depth === 0 && s.role === "main" && !s.trashedAt);
      session =
        latest ??
        container.repo.createSession({
          provider: container.config.defaultProvider,
          model: container.config.defaultModel,
        });
    } else {
      session = container.repo.createSession({
        provider: container.config.defaultProvider,
        model: container.config.defaultModel,
      });
    }

    const runtime = new SessionRuntime(container, session, options.ownsContainer ?? false);
    await container.pluginHost.emitSessionStart({
      sessionId: session.sessionId,
      workspaceId: container.workspace.workspaceId,
    });
    return runtime;
  }

  getSessionInfo(): SessionRecord {
    return this.repo.getSession(this.activeSession.sessionId) ?? this.activeSession;
  }

  getWorkspaceRoot(): string {
    return this.workspace.workspaceRoot;
  }

  getEffectiveWorkspaceRoot(): string {
    const wt = this.activeSession.worktreePath;
    if (wt && existsSync(wt)) {
      return wt;
    }
    return this.workspace.workspaceRoot;
  }

  listWorkspaces(limit = 30): WorkspaceRecord[] {
    return this.sqlite.listWorkspaces(limit);
  }

  getActiveMessages(): AgentMessage[] {
    return this.repo.getActiveWindow(this.activeSession.sessionId).messages;
  }

  getBranchMessages(): AgentMessage[] {
    return this.repo.getBranchMessages(this.activeSession.sessionId);
  }

  isRunning(): boolean {
    return this.activeLoop.isRunning();
  }

  async prompt(
    text: string,
    images?: ImageContentBlock[],
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    this.clearBackgroundWakeup();
    const sid = this.activeSession.sessionId;
    this.checkpoints.beginTurn(sid, text);
    try {
      await this.activeLoop.run(text, images, metadata);
    } finally {
      this.checkpoints.endTurn(sid);
      this.activeSession = this.getSessionInfo();
      this.maybeAutoReorganizeMemories();
      if (
        !this.disposed &&
        this.container.backgroundProcesses.hasUnacknowledgedExits(this.activeSession.sessionId)
      ) {
        this.scheduleBackgroundWakeup();
      }
    }
  }

  steer(text: string): void {
    this.activeLoop.steer(text);
  }

  followUp(text: string, metadata?: Record<string, unknown>): void {
    this.activeLoop.followUp(text, metadata);
  }

  abort(): void {
    this.clearBackgroundWakeup();
    this.container.backgroundProcesses.acknowledgeAllExits(this.activeSession.sessionId);
    this.activeLoop.abort();
    this.subAgentManager.abortAll();
  }

  async spawnSubAgent(options: SubAgentRunOptions): Promise<SubAgentRunResult> {
    return await this.subAgentManager.spawn(options, {
      parentSessionId: this.activeSession.sessionId,
      parentDepth: this.activeSession.depth,
      defaultProvider: this.activeProviderName,
      defaultModel: this.activeModel,
      defaultThinkingLevel: this.activeThinkingLevel,
    });
  }

  async spawnSubAgentsParallel(tasks: SubAgentRunOptions[]): Promise<SubAgentRunResult[]> {
    return await this.subAgentManager.spawnParallel(tasks, {
      parentSessionId: this.activeSession.sessionId,
      parentDepth: this.activeSession.depth,
      defaultProvider: this.activeProviderName,
      defaultModel: this.activeModel,
      defaultThinkingLevel: this.activeThinkingLevel,
    });
  }

  listSubAgents(limit = 50): SessionRecord[] {
    return this.subAgentManager.listChildSessions(this.activeSession.sessionId, limit);
  }

  createNewSession(
    title?: string,
    options?: { useWorktree?: boolean; worktreeBranch?: string },
  ): SessionRecord {
    this.assertNotRunning("create a new session");
    let worktreePath: string | null = null;
    let worktreeBranch: string | null = null;
    if (options?.useWorktree) {
      const wt = createGitWorktree({
        repoRoot: this.workspace.workspaceRoot,
        worktreesBaseDir: join(this.workspace.workspaceDataDir, "worktrees"),
        label: title || "session",
        branch: options.worktreeBranch,
      });
      worktreePath = wt.path;
      worktreeBranch = wt.branch;
    }
    const session = this.repo.createSession({
      title,
      provider: this.activeProviderName,
      model: this.activeModel,
      worktreePath,
      worktreeBranch,
    });
    this.switchActiveSessionInternal(session);
    return session;
  }

  listSessions(limit = 30): SessionRecord[] {
    return this.repo.listSessions(limit);
  }

  switchSession(sessionId: string): SessionRecord {
    this.assertNotRunning("switch sessions");
    const session = this.repo.getSession(sessionId);
    if (!session) {
      throw new Error(
        `Session "${sessionId}" not found in workspace "${this.workspace.workspaceRoot}"`,
      );
    }
    this.switchActiveSessionInternal(session);
    return session;
  }

  deleteSession(sessionId: string): boolean {
    if (sessionId === this.activeSession.sessionId) {
      this.assertNotRunning("delete the active session");
    }
    const existing = this.repo.getSession(sessionId);
    const deleted = this.repo.deleteSession(sessionId);
    if (!deleted) return false;
    this.traceSink?.discardSession(sessionId);

    if (existing?.worktreePath) {
      try {
        removeGitWorktree(this.workspace.workspaceRoot, existing.worktreePath, {
          branch: existing.worktreeBranch,
          deleteBranch: false,
        });
      } catch {
        // Ignore worktree cleanup errors during session delete
      }
    }

    if (sessionId === this.activeSession.sessionId) {
      const remaining = this.repo.listSessions(50);
      const next =
        remaining.find((s) => s.depth === 0 && s.role === "main") ??
        remaining[0] ??
        this.repo.createSession({
          provider: this.activeProviderName,
          model: this.activeModel,
        });
      this.switchActiveSessionInternal(next);
    }
    return true;
  }

  forkCurrentSession(title?: string): SessionRecord {
    this.assertNotRunning("fork session");
    const forked = this.repo.forkSession({
      sourceSessionId: this.activeSession.sessionId,
      title,
      provider: this.activeProviderName,
      model: this.activeModel,
    });
    this.switchActiveSessionInternal(forked);
    return forked;
  }

  async compact(customInstructions?: string): Promise<{
    compacted: boolean;
    compactedEntryCount: number;
    summary: string;
    consolidatedMemoryCount: number;
  }> {
    const sessionId = this.activeSession.sessionId;
    this.eventBus.emit({
      type: "compaction_start",
      sessionId,
      reason: "manual",
      timestamp: new Date().toISOString(),
    });

    const provider = this.providerRegistry.get(this.activeProviderName);
    const shouldConsolidate =
      this.config.memory.enabled &&
      this.config.memory.autoConsolidate &&
      this.config.memory.maxConsolidateItems > 0;
    const result = await this.compactor.compact({
      sessionId,
      provider,
      model: this.activeModel,
      keepRecentEntries: this.config.context.keepRecentEntries,
      customInstructions,
      consolidation: shouldConsolidate
        ? {
            memoryManager: this.memory,
            workspaceId: this.workspace.workspaceId,
            maxItems: this.config.memory.maxConsolidateItems,
          }
        : undefined,
    });

    this.lastObservedInputTokens = undefined;
    this.activeSession = this.getSessionInfo();

    this.eventBus.emit({
      type: "compaction_end",
      sessionId,
      compactedEntryCount: result.compactedEntryCount,
      summaryLength: result.summary.length,
      consolidatedMemoryCount: result.consolidatedMemories.length,
      timestamp: new Date().toISOString(),
    });

    this.maybeAutoReorganizeMemories();

    return {
      compacted: result.compacted,
      compactedEntryCount: result.compactedEntryCount,
      summary: result.summary,
      consolidatedMemoryCount: result.consolidatedMemories.length,
    };
  }

  async reorganizeMemories(scopes?: MemoryScope[]): Promise<ReorganizeMemoriesResult> {
    const workspaceId = this.workspace.workspaceId;
    const sessionId = this.activeSession.sessionId;
    const provider = this.providerRegistry.get(this.activeProviderName);
    inFlightReorganizeWorkspaces.add(workspaceId);
    try {
      return await this.memoryReorganizer.reorganize({
        provider,
        model: this.activeModel,
        memoryManager: this.memory,
        scopeCtx: { workspaceId, sessionId },
        scopes,
      });
    } finally {
      inFlightReorganizeWorkspaces.delete(workspaceId);
    }
  }

  private maybeAutoReorganizeMemories(): void {
    if (this.disposed) return;
    const workspaceId = this.workspace.workspaceId;
    if (inFlightReorganizeWorkspaces.has(workspaceId)) return;
    const scopeCtx = { workspaceId, sessionId: this.activeSession.sessionId };
    if (
      !shouldAutoReorganize({
        memoryConfig: this.config.memory,
        memoryManager: this.memory,
        scopeCtx,
      })
    ) {
      return;
    }
    inFlightReorganizeWorkspaces.add(workspaceId);
    void this.reorganizeMemories(["session", "workspace"])
      .then((res) => {
        if (this.disposed) return;
        if (res.mergedCount > 0 || res.updatedCount > 0 || res.deletedCount > 0) {
          this.eventBus.emit({
            type: "info",
            sessionId: this.activeSession.sessionId,
            message: pickText(
              this.activeLocale,
              `Auto-reorganized memories: ${res.mergedCount} merged, ${res.updatedCount} updated, ${res.deletedCount} removed.`,
              `已自动重整记忆：合并 ${res.mergedCount} 组，更新 ${res.updatedCount} 条，清理 ${res.deletedCount} 条。`,
            ),
            timestamp: new Date().toISOString(),
          });
        }
      })
      .catch(() => {
        // Background maintenance is strictly best-effort
      });
  }

  setModel(provider: string, model: string): void {
    this.providerRegistry.get(provider);
    this.activeProviderName = provider;
    this.activeModel = model;
    this.sqlite.updateSessionState(this.activeSession.sessionId, {
      provider,
      model,
    });
    this.activeSession = this.getSessionInfo();
  }

  getThinkingLevel(): ThinkingLevel {
    return this.activeThinkingLevel;
  }

  setThinkingLevel(level: ThinkingLevel): void {
    if (!THINKING_LEVELS.includes(level)) {
      throw new Error(
        `Invalid thinking level "${level}". Expected one of: ${THINKING_LEVELS.join(", ")}`,
      );
    }
    this.activeThinkingLevel = level;
  }

  getPermissionMode(): PermissionMode {
    return this.authorizer.getMode();
  }

  setPermissionMode(mode: PermissionMode): void {
    this.authorizer.setMode(mode);
  }

  getEffectivePermissions(): PermissionsConfig {
    return this.authorizer.getEffectivePermissions();
  }

  listTemporaryExternalPaths(): string[] {
    return this.authorizer.listTemporaryExternalPaths();
  }

  addTemporaryExternalPath(targetPath: string): string {
    return this.authorizer.addTemporaryExternalPath(targetPath);
  }

  removeTemporaryExternalPath(targetPath: string): boolean {
    return this.authorizer.removeTemporaryExternalPath(targetPath);
  }

  clearTemporaryExternalPaths(): void {
    this.authorizer.clearTemporaryExternalPaths();
  }

  getLocale(): Locale {
    return this.activeLocale;
  }

  setLocale(locale: Locale): void {
    if (!LOCALES.includes(locale)) {
      throw new Error(`Invalid locale "${locale}". Expected one of: ${LOCALES.join(", ")}`);
    }
    this.activeLocale = locale;
  }

  getProviderDisplayName(provider?: string): string {
    const target = provider ?? this.activeProviderName;
    const baseUrl = this.config.providers[target]?.baseUrl;
    return resolveProviderDisplayName(target, baseUrl);
  }

  listProviders(): string[] {
    return this.providerRegistry.listConfiguredProviders();
  }

  async listModels(options?: {
    provider?: string;
    fetchRemote?: boolean;
    allowImplicitRemote?: boolean;
    signal?: AbortSignal;
  }): Promise<ListedModel[]> {
    return await this.providerRegistry.listModels(options);
  }

  listCheckpoints(): CheckpointSummary[] {
    this.checkpoints.pruneCommitted(this.activeSession.sessionId, this.getEffectiveWorkspaceRoot());
    return this.checkpoints.list(this.activeSession.sessionId);
  }

  undoCheckpoint(checkpointId?: string): UndoResult {
    this.assertNotRunning("undo file checkpoints");
    return this.checkpoints.undo(this.activeSession.sessionId, checkpointId);
  }

  clearCheckpoints(checkpointId?: string): void {
    const sid = this.activeSession.sessionId;
    if (checkpointId) {
      this.checkpoints.remove(sid, checkpointId);
    } else {
      this.checkpoints.clear(sid);
    }
  }

  getTodos(): TodoItem[] {
    return this.container.todos.get(this.activeSession.sessionId);
  }

  listBackgroundProcesses(): BackgroundProcessSnapshot[] {
    return this.container.backgroundProcesses.list(this.activeSession.sessionId);
  }

  async stopBackgroundProcess(id: string): Promise<BackgroundProcessSnapshot> {
    return await this.container.backgroundProcesses.stop(id);
  }

  async readBackgroundProcessOutput(
    id: string,
    options?: { fromStart?: boolean; maxChars?: number },
  ): Promise<{ snapshot: BackgroundProcessSnapshot; output: string; truncated: boolean }> {
    return await this.container.backgroundProcesses.readOutput(id, options);
  }

  async runTodosInParallel(
    options: RunTodosParallelOptions = {},
  ): Promise<TodoParallelRunItemResult[]> {
    const sessionId = this.activeSession.sessionId;
    const allTodos = this.container.todos.get(sessionId);
    const { ready: targets, blocked } = partitionReadyTodos(allTodos, options.todoIds);

    if (targets.length === 0) {
      if (options.todoIds && options.todoIds.length > 0 && blocked.length > 0) {
        const details = blocked
          .map((b) => `${b.item.id} (waiting on: ${b.unmetDependencies.join(", ")})`)
          .join("; ");
        throw new Error(`Requested todo items have unmet dependencies: ${details}`);
      }
      return [];
    }

    const targetIds = new Set(targets.map((t) => t.id));
    this.container.todos.patchItems(sessionId, (item) =>
      targetIds.has(item.id) ? { ...item, status: "in_progress" } : item,
    );

    const role = options.role ?? "general";
    const subTasks: SubAgentRunOptions[] = targets.map((todo) => ({
      role,
      task: `Complete todo task [${todo.id}]: ${todo.content}`,
      context: options.context,
      useWorktree: options.useWorktree,
    }));

    let runResults: SubAgentRunResult[];
    try {
      runResults = await this.spawnSubAgentsParallel(subTasks);
    } catch (err) {
      this.container.todos.patchItems(sessionId, (item) =>
        targetIds.has(item.id) && item.status === "in_progress"
          ? { ...item, status: "pending" }
          : item,
      );
      throw err;
    }

    const resultByTodoId = new Map<string, SubAgentRunResult>();
    const combined: TodoParallelRunItemResult[] = [];

    for (let i = 0; i < targets.length; i++) {
      const todo = targets[i];
      const res = runResults[i];
      if (!todo || !res) continue;
      resultByTodoId.set(todo.id, res);
      combined.push({
        todoId: todo.id,
        content: todo.content,
        subSessionId: res.subSessionId,
        stopReason: res.stopReason,
        finalText: res.output,
        worktreeBranch: res.worktreeBranch,
      });
    }

    this.container.todos.patchItems(sessionId, (item) => {
      const res = resultByTodoId.get(item.id);
      if (!res) return item;
      const succeeded = res.stopReason !== "error" && res.stopReason !== "aborted";
      return {
        ...item,
        status: succeeded ? "completed" : "pending",
        subSessionId: res.subSessionId,
      };
    });

    return combined;
  }

  listCommands(): SlashCommand[] {
    return this.pluginHost.listCommands();
  }

  async runCommand(rawLine: string, print: (msg: string) => void): Promise<boolean> {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("/")) return false;

    const withoutSlash = trimmed.slice(1);
    const firstSpace = withoutSlash.indexOf(" ");
    const name = (
      firstSpace === -1 ? withoutSlash : withoutSlash.slice(0, firstSpace)
    ).toLowerCase();
    const args = firstSpace === -1 ? "" : withoutSlash.slice(firstSpace + 1).trim();

    const cmd = this.pluginHost.getCommand(name);
    if (!cmd) {
      print(
        pickText(
          this.activeLocale,
          `Unknown command "/${name}". Type /help to see available commands.`,
          `未知命令 "/${name}"。输入 /help 查看可用命令。`,
        ),
      );
      return true;
    }

    await cmd.execute({
      controller: this,
      args,
      print,
    });
    return true;
  }

  listTools(): ToolDefinition[] {
    return this.toolRegistry.list();
  }

  listMcpServers(): MCPServerStatus[] {
    return this.mcpManager.listStatus();
  }

  async reconnectMcpServer(name?: string): Promise<MCPServerStatus[]> {
    const trimmed = name?.trim();
    if (trimmed) {
      await this.mcpManager.reconnectServer(trimmed);
      return this.mcpManager.listStatus();
    }
    return await this.mcpManager.reconnectAll();
  }

  listPluginNotifications(): PluginNotification[] {
    return this.pluginHost.listNotifications();
  }

  dismissPluginNotification(id: string): boolean {
    return this.pluginHost.dismissNotification(id);
  }

  listPluginStatusItems(): PluginStatusItem[] {
    return this.pluginHost.listStatusItems();
  }

  listPluginPanels(): PluginPanel[] {
    return this.pluginHost.listPanels();
  }

  async invokePluginPanelAction(
    panelId: string,
    action: string,
    payload?: Record<string, unknown>,
  ): Promise<unknown> {
    return await this.pluginHost.invokePanelAction(panelId, action, payload);
  }

  private syncMcpToolsFromContainer(): void {
    for (const existing of this.toolRegistry.list()) {
      if (existing.category === "mcp") {
        this.toolRegistry.unregister(existing.name);
      }
    }
    for (const tool of this.container.toolRegistry.list()) {
      if (tool.category === "mcp") {
        this.toolRegistry.register(tool);
      }
    }
  }

  /** Pushes updated container.config limits/timeouts/retries into the active AgentLoop immediately. */
  syncConfigFromContainer(): void {
    this.activeLoop.updateConfig({
      maxInnerSteps: this.config.maxInnerSteps,
      maxToolCallsPerTurn: this.config.maxToolCallsPerTurn,
      maxConsecutiveToolErrors: this.config.maxConsecutiveToolErrors,
      maxRepeatedToolResults: this.config.maxRepeatedToolResults,
      maxConsecutiveLengthResponses: this.config.maxConsecutiveLengthResponses,
      maxEmptyResponseRetries: this.config.maxEmptyResponseRetries,
      turnTimeoutMs: this.config.turnTimeoutMs,
      llmIdleTimeoutMs: this.config.llmIdleTimeoutMs,
      toolExecutionTimeoutMs: this.config.toolExecutionTimeoutMs,
      toolTimeoutGraceMs: this.config.toolTimeoutGraceMs,
      maxParallelTools: this.config.maxParallelTools,
      llmMaxRetries: this.config.llmRetry.maxRetries,
      llmRetryBaseDelayMs: this.config.llmRetry.baseDelayMs,
      llmRetryMaxDelayMs: this.config.llmRetry.maxDelayMs,
      toolOutputMaxBytes: this.config.context.toolOutputMaxBytes,
      toolOutputMaxLines: this.config.context.toolOutputMaxLines,
      progressCheckpoint: this.config.context.progressCheckpoint,
    });
  }

  getFrontend(name?: string): FrontendAdapter | undefined {
    return this.pluginHost.getFrontend(name ?? this.config.frontend);
  }

  setApprovalHandler(handler: ToolApprovalHandler | null): void {
    this.authorizer.setApprovalHandler(handler);
  }

  /**
   * Registers the frontend handler used by tools that need an interactive answer
   * (e.g. the bundled `ask_question` tool). Passing `null` disables the channel so
   * such tools fall back to asking in plain text instead of blocking.
   */
  setUserQuestionHandler(handler: UserQuestionHandler | null): void {
    this.userQuestionHandler = handler;
  }

  /**
   * Registers the frontend handler used by tools that render interactive HTML/SVG UI widgets
   * (e.g. the bundled `interactive-ui` plugin's `render_ui` tool). Passing `null` disables the
   * channel so such tools fall back to plain text instead of blocking.
   */
  setInteractiveUIHandler(handler: InteractiveUIHandler | null): void {
    this.interactiveUIHandler = handler;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.abort();
    await this.pluginHost.emitSessionEnd({
      sessionId: this.activeSession.sessionId,
      workspaceId: this.workspace.workspaceId,
    });
    this.unsubscribeTodos();
    this.unsubscribeBackgroundProcesses();
    this.unsubscribeMcp();
    this.unsubscribePluginNotifications();
    this.traceSink?.close();
    this.eventBus.clear();
    if (this.ownsContainer) {
      await disposeRuntimeContainer(this.container);
    }
  }

  private assertNotRunning(action: string): void {
    if (this.activeLoop.isRunning()) {
      throw new Error(`Cannot ${action} while a turn is currently running. Abort first.`);
    }
  }

  private switchActiveSessionInternal(session: SessionRecord): void {
    this.clearBackgroundWakeup();
    this.activeSession = session;
    this.activeProviderName = session.provider;
    this.activeModel = session.model;
    this.lastObservedInputTokens = undefined;
    this.authorizer.setWorkspaceRootOverride(this.getEffectiveWorkspaceRoot());
    this.authorizer.resetSessionApprovals();
    this.activeLoop = this.createLoopForSession(session);
    void this.pluginHost.emitSessionStart({
      sessionId: session.sessionId,
      workspaceId: session.workspaceId,
    });
  }

  private clearBackgroundWakeup(): void {
    if (this.bgWakeupTimer) {
      clearTimeout(this.bgWakeupTimer);
      this.bgWakeupTimer = null;
    }
  }

  private scheduleBackgroundWakeup(): void {
    if (this.disposed || this.bgWakeupTimer) return;
    // Coalesce multiple background tasks exiting close together into one idle wakeup turn.
    this.bgWakeupTimer = setTimeout(() => {
      this.bgWakeupTimer = null;
      void this.wakeForRuntimeEvents().catch(() => {
        // Errors during runtime event turns are already surfaced via eventBus
      });
    }, 60);
    this.bgWakeupTimer.unref?.();
  }

  private async wakeForRuntimeEvents(): Promise<void> {
    if (this.disposed || this.isRunning()) return;
    const ran = await this.activeLoop.runRuntimeEvent();
    if (!ran) return;
    this.activeSession = this.getSessionInfo();
    if (
      !this.disposed &&
      this.container.backgroundProcesses.hasUnacknowledgedExits(this.activeSession.sessionId)
    ) {
      this.scheduleBackgroundWakeup();
    }
  }

  private drainBackgroundTaskNotifications(sessionId: string): RuntimeNotification[] {
    const events = this.container.backgroundProcesses.drainUnacknowledgedExits(sessionId);
    return events.map((event) => {
      const succeeded = event.snapshot.exitCode === 0 && !event.snapshot.exitSignal;
      return {
        id: event.snapshot.id,
        source: "background_process",
        eventType: "background_task_exit",
        content: formatBackgroundExitNotification(event),
        metadata: {
          taskId: event.snapshot.id,
          command: event.snapshot.command,
          succeeded,
          exitCode: event.snapshot.exitCode,
          exitSignal: event.snapshot.exitSignal,
          startedAt: event.snapshot.startedAt,
          endedAt: event.snapshot.endedAt,
        },
      };
    });
  }

  private createLoopForSession(session: SessionRecord): AgentLoop {
    const sessionId = session.sessionId;
    const workspaceId = this.workspace.workspaceId;
    const effectiveRoot =
      session.worktreePath && existsSync(session.worktreePath)
        ? session.worktreePath
        : this.workspace.workspaceRoot;
    const scratchDir = getSessionScratchDir(this.workspace, sessionId);

    return new AgentLoop({
      sessionId,
      workspaceId,
      workspaceRoot: effectiveRoot,
      scratchDir,
      getAllowedExternalPaths: () => [
        ...new Set([
          ...(this.config.permissions.allowedExternalRoots ?? []),
          ...this.authorizer.listTemporaryExternalPaths(),
        ]),
      ],
      drainRuntimeNotifications: () => this.drainBackgroundTaskNotifications(sessionId),
      maxInnerSteps: this.config.maxInnerSteps,
      maxToolCallsPerTurn: this.config.maxToolCallsPerTurn,
      maxConsecutiveToolErrors: this.config.maxConsecutiveToolErrors,
      maxRepeatedToolResults: this.config.maxRepeatedToolResults,
      maxConsecutiveLengthResponses: this.config.maxConsecutiveLengthResponses,
      maxEmptyResponseRetries: this.config.maxEmptyResponseRetries,
      turnTimeoutMs: this.config.turnTimeoutMs,
      llmIdleTimeoutMs: this.config.llmIdleTimeoutMs,
      toolExecutionTimeoutMs: this.config.toolExecutionTimeoutMs,
      toolTimeoutGraceMs: this.config.toolTimeoutGraceMs,
      maxParallelTools: this.config.maxParallelTools,
      llmMaxRetries: this.config.llmRetry.maxRetries,
      llmRetryBaseDelayMs: this.config.llmRetry.baseDelayMs,
      llmRetryMaxDelayMs: this.config.llmRetry.maxDelayMs,
      toolOutputMaxBytes: this.config.context.toolOutputMaxBytes,
      toolOutputMaxLines: this.config.context.toolOutputMaxLines,
      progressCheckpoint: this.config.context.progressCheckpoint,
      eventBus: this.eventBus,
      toolRegistry: this.toolRegistry,
      getProvider: () => ({
        provider: this.providerRegistry.get(this.activeProviderName),
        providerName: this.activeProviderName,
        model: this.activeModel,
      }),
      buildLLMRequest: (signal: AbortSignal) =>
        this.requestPipeline.prepare({
          sessionId,
          providerName: this.activeProviderName,
          model: this.activeModel,
          thinkingLevel: this.activeThinkingLevel,
          tools: this.toolRegistry.toLLMSchemas(),
          signal,
          lastObservedInputTokens: this.lastObservedInputTokens,
          onCompacted: () => {
            this.lastObservedInputTokens = undefined;
          },
          eventBus: this.eventBus,
        }),
      onPersistMessage: (message: AgentMessage) => {
        const current = this.repo.getSession(sessionId);
        this.repo.appendMessage(sessionId, current?.activeLeafId ?? null, message);
        if (message.role === "assistant" && message.usage?.inputTokens) {
          this.lastObservedInputTokens = resolvePromptTokenAccounting(
            message.usage,
            message.provider,
          ).promptTokens;
        }
      },
      onAfterModelCall: async (message: AgentMessage) => {
        await this.pluginHost.runAfterModelCall(message, { sessionId, workspaceId });
      },
      onBeforeToolCall: async (req) => {
        const auth = await this.authorizer.authorize(req);
        if (auth.allowed && (req.toolName === "write" || req.toolName === "edit")) {
          const effectiveArgs = auth.modifiedArgs ?? req.args;
          if (typeof effectiveArgs.path === "string" && effectiveArgs.path.trim()) {
            this.checkpoints.captureBeforeWrite({
              sessionId,
              workspaceRoot: effectiveRoot,
              targetPath: effectiveArgs.path,
              toolName: req.toolName,
            });
          }
        }
        return auth;
      },
      onAfterToolCall: async (req, result) => {
        if (
          !result.isError &&
          req.toolName === "bash" &&
          /\bgit\b[\s\S]*\bcommit\b/.test(String(req.args.command ?? ""))
        ) {
          this.checkpoints.pruneCommitted(sessionId, effectiveRoot, { forceCheck: true });
        }
        return await this.pluginHost.runAfterToolCall(req, result);
      },
      // Resolved lazily so a frontend that attaches after runtime creation still
      // receives questions; `null` tells the tool no interactive UI is available.
      requestUserQuestion: (question) => {
        const handler = this.userQuestionHandler;
        if (!handler) return Promise.resolve(null);
        return handler({
          ...question,
          sessionId,
          workspaceId,
        });
      },
      requestInteractiveUI: (uiReq) => {
        const handler = this.interactiveUIHandler;
        if (!handler) return Promise.resolve(null);
        return handler({
          ...uiReq,
          sessionId,
          workspaceId,
        });
      },
    });
  }
}
