import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { type WebSocket, WebSocketServer } from "ws";
import {
  BUILTIN_PROVIDERS,
  loadConfig,
  resolveHomeDir,
  resolveModelLimits,
} from "../../config/loader.js";
import { type AgentConfig, AgentConfigSchema } from "../../config/types.js";
import { estimateMessageTokens } from "../../context/token-budget.js";
import type { CheckpointSummary } from "../../core/checkpoint.js";
import { runEvalGate } from "../../core/eval.js";
import { disposeRuntimeContainer, type RuntimeContainer } from "../../core/runtime-container.js";
import {
  cleanPowerShellClixml,
  closeFdSafely,
  mergeSandboxReadOnlyPaths,
  openSeccompFilterFd,
  resolveMxcExecForConfig,
  resolveSandboxBackend,
  wrapCommandWithSandbox,
} from "../../core/sandbox.js";
import { formatSelfCheckReport, runSelfCheck } from "../../core/selfcheck.js";
import { SessionRuntime } from "../../core/session-runtime.js";
import {
  type AgentEvent,
  type AgentMessage,
  type BackgroundProcessSummary,
  type ImageContentBlock,
  type InteractiveUIRequest,
  type InteractiveUIResponse,
  isToolParallelSafe,
  normalizePermissionMode,
  PERMISSION_MODES,
  type PermissionMode,
  resolveToolGroup,
  THINKING_LEVELS,
  type ThinkingLevel,
  type TodoItem,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type UserQuestionRequest,
  type UserQuestionResponse,
} from "../../core/types.js";
import {
  computeWorkspaceId,
  discoverWorkspaceManifests,
  getSessionScratchDir,
  resolveScopedPath,
  WORKSPACE_MANIFEST_FILE,
} from "../../core/workspace.js";
import {
  createGitWorktree,
  type GitRepoInfo,
  getWorktreeStatus,
  inspectGitRepo,
  listGitWorktrees,
  mergeGitWorktree,
  removeGitWorktree,
  type WorktreeListItem,
  type WorktreeStatusSummary,
} from "../../core/worktree.js";
import { LOCALES, type Locale, normalizeLocale } from "../../i18n/index.js";
import type { ListedModel } from "../../llm/types.js";
import { resolvePromptTokenAccounting } from "../../llm/usage.js";
import {
  INTERACTIVE_UI_TOOL_NAME,
  loadInteractiveUIHtmlFromFile,
} from "../../plugins/interactive-ui/index.js";
import { probeRipgrep } from "../../plugins/ripgrep/index.js";
import type {
  AgentController,
  MCPServerStatus,
  PluginNotification,
  PluginPanel,
  PluginStatusItem,
} from "../../plugins/types.js";
import type {
  MemoryRecord,
  MemoryScope,
  SessionRecord,
  SqliteStore,
  WorkspaceRecord,
} from "../../storage/sqlite-store.js";
import { searchWorkspaceMentions } from "../tui/file-hints.js";
import { getSlashSuggestions } from "../tui/slash-hints.js";
import { spawnTerminalPtySession, type TerminalPtySession } from "./terminal-pty.js";

export interface GuiServerOptions {
  /** Bind host (default: 127.0.0.1 for local-only security) */
  host?: string;
  /** Listen port (default: 3789; pass 0 for an ephemeral OS-assigned port) */
  port?: number;
  /** Directory containing built static frontend assets (default: dist/ui/gui/public) */
  staticDir?: string;
  /** Optional explicit bearer token; generated randomly per launch if omitted */
  authToken?: string;
  /** Require bearer token on /api/* endpoints (default: true) */
  requireAuth?: boolean;
  /** Base config used when starting in deferred-workspace (welcome/trust) mode without an initial controller */
  baseConfig?: AgentConfig;
  /** Optional SQLite store for listing previously trusted workspaces before a workspace is opened */
  sharedSqlite?: SqliteStore;
  /** Preferred factory to create a RuntimeContainer for an additional project workspace */
  createWorkspaceContainer?: (
    workspaceRoot: string,
    current: AgentController | null,
  ) => Promise<RuntimeContainer>;
  /** Legacy factory to create an AgentController when opening/switching workspaces in the GUI */
  onSwitchWorkspace?: (
    workspaceRoot: string,
    current: AgentController | null,
  ) => Promise<AgentController>;
}

export interface PendingApprovalItem {
  id: string;
  request: ToolApprovalRequest;
  createdAt: string;
}

/** An `ask_question` prompt waiting for the user's answer in the GUI. */
export interface PendingQuestionItem {
  id: string;
  request: UserQuestionRequest;
  createdAt: string;
}

/** A blocking `render_ui` widget waiting for user submission or dismissal in the GUI. */
export interface PendingInteractiveUIItem {
  id: string;
  request: Omit<InteractiveUIRequest, "signal">;
  createdAt: string;
}

export interface GuiSkillItem {
  name: string;
  description: string;
  scope: string;
  resourceFiles: string[];
  active: boolean;
}

export interface GuiToolSummary {
  name: string;
  category: string;
  group: string;
  parallelSafe: boolean;
  description: string;
}

export interface GuiProjectSummary {
  workspaceId: string;
  workspaceRoot: string;
  name: string;
  isGitRepo: boolean;
  gitBranch: string | null;
  lastAccessedAt: string;
  sessions: SessionRecord[];
  runningSessionIds: string[];
}

export interface ContextUsageInfo {
  usedTokens: number;
  contextWindow: number;
  maxOutputTokens: number;
  availableInputBudget: number;
  /** Ratio in [0, 1] of usedTokens / contextWindow */
  usageRatio: number;
}

export interface GuiStateSnapshot {
  workspaceReady: boolean;
  session: SessionRecord | null;
  workspaceRoot: string;
  workspaces: WorkspaceRecord[];
  projects: GuiProjectSummary[];
  canSwitchWorkspace: boolean;
  locale: Locale;
  messages: AgentMessage[];
  totalMessages: number;
  hasMoreHistory: boolean;
  sessions: SessionRecord[];
  subagents: SessionRecord[];
  thinkingLevel: ThinkingLevel;
  permissionMode: PermissionMode;
  providerDisplayName: string;
  providers: string[];
  models: ListedModel[];
  skills: GuiSkillItem[];
  memories: MemoryRecord[];
  mcpServers: MCPServerStatus[];
  tools: GuiToolSummary[];
  todos: TodoItem[];
  backgroundProcesses: BackgroundProcessSummary[];
  checkpoints: CheckpointSummary[];
  pendingApprovals: PendingApprovalItem[];
  pendingQuestions: PendingQuestionItem[];
  pendingInteractiveUIs: PendingInteractiveUIItem[];
  isRunning: boolean;
  runningSessionIds: string[];
  activeWorktree: WorktreeStatusSummary | null;
  temporaryExternalPaths: string[];
  contextUsage?: ContextUsageInfo | null;
  pluginNotifications: PluginNotification[];
  pluginStatusItems: PluginStatusItem[];
  pluginPanels: PluginPanel[];
}

interface PendingApprovalEntry {
  item: PendingApprovalItem;
  resolve: (decision: ToolApprovalDecision) => void;
}

interface PendingQuestionEntry {
  item: PendingQuestionItem;
  resolve: (response: UserQuestionResponse) => void;
}

interface PendingInteractiveUIEntry {
  item: PendingInteractiveUIItem;
  resolve: (response: InteractiveUIResponse) => void;
}

interface WorkspaceHostEntry {
  workspaceId: string;
  workspaceRoot: string;
  container: RuntimeContainer | null;
  fallbackController: AgentController | null;
  /** True when GuiServer created the container/controller and must dispose it on stop() */
  owned: boolean;
}

interface SessionSlot {
  sessionId: string;
  workspaceId: string;
  controller: AgentController;
  /** True when GuiServer created this SessionRuntime via fromContainer and must dispose it */
  owned: boolean;
  unsubscribeEventBus: () => void;
  runningPrompt: Promise<void> | null;
  /** Deferred autoPromptRef keys queued while the slot is busy, resolved lazily once idle */
  pendingAutoPromptRefs: Set<string>;
  drainingAutoPrompts: boolean;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const VALID_MEMORY_SCOPES: ReadonlySet<string> = new Set(["session", "workspace", "global"]);
const VALID_DECISIONS: ReadonlySet<string> = new Set(["allow", "allow_session", "deny"]);
const MAX_BODY_BYTES = 24 * 1024 * 1024;
const MAX_PROMPT_IMAGES = 6;
const MAX_PROMPT_FILES = 10;
const MAX_PROMPT_FILE_BYTES = 10 * 1024 * 1024;
const INLINE_TEXT_FILE_MAX_BYTES = 24 * 1024;
const INITIAL_HISTORY_LIMIT = 40;
const MAX_HISTORY_PAGE_LIMIT = 200;
const MAX_FILE_PREVIEW_BYTES = 512 * 1024;
const MAX_TERMINAL_OUTPUT_CHARS = 256 * 1024;
const IGNORED_TREE_NAMES = new Set([".git", "node_modules", ".DS_Store"]);

/**
 * A message counts toward GUI history paging only when it renders something
 * visible in the transcript: user turns, or assistant turns with real text
 * (thinking blocks are collapsed by default and tool_call-only steps are
 * folded into the collapsed tool group, so they must not consume page budget).
 * Tool-role result messages are attached to their calls and never rendered
 * directly, so they are skipped entirely.
 */
function hasVisibleConversationContent(msg: AgentMessage): boolean {
  if (msg.role === "user") return true;
  if (msg.role !== "assistant") return false;
  return msg.content.some(
    (b) =>
      (b.type === "text" && b.text.trim().length > 0) ||
      (b.type === "tool_call" && b.name === INTERACTIVE_UI_TOOL_NAME),
  );
}

function resolveDefaultStaticDir(): string {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const candidates = [
    ...(process.env.ACODE_GUI_STATIC_DIR ? [resolve(process.env.ACODE_GUI_STATIC_DIR)] : []),
    resolve(here, "public"),
    resolve(here, "ui/gui/public"),
    resolve(here, "../../../dist/ui/gui/public"),
    resolve(process.cwd(), "dist/ui/gui/public"),
  ];
  for (const dir of candidates) {
    if (existsSync(resolve(dir, "index.html"))) {
      return dir;
    }
  }
  return resolve(here, "../../../dist/ui/gui/public");
}

function safeTokenCompare(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, "Request payload too large");
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};

  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new HttpError(400, "JSON body must be an object");
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "Invalid JSON request body");
  }
}

/**
 * Validates a `POST /api/questions/:id` body against the pending question.
 *
 * Kept pure and exported so the answer contract (known option values, free-form text,
 * explicit cancellation) is testable without a live HTTP listener.
 */
export type UserQuestionAnswerParse =
  | { ok: true; response: UserQuestionResponse }
  | { ok: false; error: string };

export function parseUserQuestionAnswer(
  request: UserQuestionRequest,
  body: Record<string, unknown>,
): UserQuestionAnswerParse {
  if (body.cancelled === true) {
    return { ok: true, response: { selected: [], cancelled: true } };
  }
  const selected = Array.isArray(body.selected)
    ? body.selected.filter((value): value is string => typeof value === "string")
    : [];
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const allowed = new Set(request.options.map((option) => option.value));
  const knownSelected = selected.filter((value) => allowed.has(value));
  if (knownSelected.length === 0 && !text) {
    return { ok: false, error: "Answer must include a known option or non-empty text" };
  }
  if (!request.allowFreeform && knownSelected.length === 0) {
    return { ok: false, error: "This question only accepts one of the offered options" };
  }
  return {
    ok: true,
    response: { selected: knownSelected, ...(text ? { text } : {}) },
  };
}

export type InteractiveUIResponseParse =
  | { ok: true; response: InteractiveUIResponse }
  | { ok: false; error: string };

/**
 * Validates and normalizes the JSON body sent to `POST /api/interactive-ui/:id`.
 */
export function parseInteractiveUIResponse(
  body: Record<string, unknown>,
): InteractiveUIResponseParse {
  if (body.cancelled === true) {
    return { ok: true, response: { cancelled: true } };
  }
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const hasData = Object.hasOwn(body, "data") && body.data !== undefined;
  if (!hasData && !text) {
    return {
      ok: false,
      error: "Submission must include non-empty 'text', a 'data' payload, or cancelled: true",
    };
  }
  return {
    ok: true,
    response: {
      ...(hasData ? { data: body.data } : {}),
      ...(text ? { text } : {}),
    },
  };
}

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function isSessionRuntime(controller: AgentController): controller is SessionRuntime {
  return controller instanceof SessionRuntime;
}

function computeContextUsage(
  controller: AgentController,
  session: SessionRecord,
): ContextUsageInfo {
  const limits = isSessionRuntime(controller)
    ? controller.providerRegistry.resolveModelLimits(session.provider, session.model)
    : resolveModelLimits(
        controller.config.providers[session.provider],
        session.model,
        controller.config.context,
      );

  const contextWindow = Math.max(1, limits.contextWindow);
  const maxOutputTokens = Math.max(0, limits.maxOutputTokens);
  const availableInputBudget = Math.max(2048, contextWindow - maxOutputTokens);

  const activeMessages = controller.getActiveMessages();
  let lastUsageIdx = -1;
  for (let i = activeMessages.length - 1; i >= 0; i--) {
    const msg = activeMessages[i];
    if (msg?.role === "assistant" && msg.usage) {
      lastUsageIdx = i;
      break;
    }
  }

  let usedTokens = 0;
  if (lastUsageIdx >= 0) {
    const lastMsg = activeMessages[lastUsageIdx];
    const u = lastMsg?.usage;
    if (u) {
      const promptTokens = resolvePromptTokenAccounting(u, lastMsg.provider).promptTokens;
      const outputTokens = Math.max(0, u.outputTokens ?? 0);
      const tailTokens = activeMessages
        .slice(lastUsageIdx + 1)
        .reduce((sum, m) => sum + estimateMessageTokens(m), 0);
      usedTokens = promptTokens + outputTokens + tailTokens;
    }
  } else {
    usedTokens = activeMessages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  }

  return {
    usedTokens,
    contextWindow,
    maxOutputTokens,
    availableInputBudget,
    usageRatio: Math.min(1, Math.max(0, usedTokens / contextWindow)),
  };
}

/**
 * Local HTTP + SSE gateway hosting multiple project workspaces and concurrent sessions
 * (including git-worktree-isolated parallel agents) for the Web/Desktop GUI.
 */
export class GuiServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly staticDir: string;
  private readonly authToken: string;
  private readonly requireAuth: boolean;
  private readonly createWorkspaceContainer?: (
    workspaceRoot: string,
    current: AgentController | null,
  ) => Promise<RuntimeContainer>;
  private readonly onSwitchWorkspace?: (
    workspaceRoot: string,
    current: AgentController | null,
  ) => Promise<AgentController>;
  private baseConfig: AgentConfig | null;
  private readonly sharedSqlite: SqliteStore | null;
  private pendingLocale: Locale;

  private server: Server | null = null;
  private terminalWss: WebSocketServer | null = null;
  private boundPort: number | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;

  private readonly workspaceEntries = new Map<string, WorkspaceHostEntry>();
  private readonly sessionSlots = new Map<string, SessionSlot>();
  private readonly activeTerminalRuns = new Map<
    string,
    { child: ReturnType<typeof spawn>; kill: () => void }
  >();
  private readonly activeTerminalPtySessions = new Set<TerminalPtySession>();
  private activeWorkspaceId: string;
  private activeSessionId: string;

  private readonly sseClients = new Set<ServerResponse>();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly pendingQuestions = new Map<string, PendingQuestionEntry>();
  private readonly pendingInteractiveUIs = new Map<string, PendingInteractiveUIEntry>();
  private readonly guiModelCache = new Map<string, ListedModel[]>();
  private readonly gitRepoCache = new Map<string, { info: GitRepoInfo; expiresAt: number }>();
  private readonly initialRemoteAttempted = new Set<string>();
  private readonly sharedTemporaryExternalPaths = new Set<string>();

  constructor(
    private readonly initialController: AgentController | null,
    options: GuiServerOptions = {},
  ) {
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 3789;
    this.staticDir = options.staticDir ? resolve(options.staticDir) : resolveDefaultStaticDir();
    this.authToken = options.authToken ?? randomBytes(24).toString("hex");
    this.requireAuth = options.requireAuth ?? true;
    this.createWorkspaceContainer = options.createWorkspaceContainer;
    this.onSwitchWorkspace = options.onSwitchWorkspace;
    this.baseConfig = options.baseConfig ?? initialController?.config ?? null;
    this.sharedSqlite = options.sharedSqlite ?? null;
    this.pendingLocale = initialController?.getLocale() ?? options.baseConfig?.locale ?? "en";

    if (initialController) {
      const initialSession = initialController.getSessionInfo();
      this.activeWorkspaceId = initialSession.workspaceId;
      this.activeSessionId = initialSession.sessionId;
    } else {
      this.activeWorkspaceId = "";
      this.activeSessionId = "";
    }
  }

  get token(): string {
    return this.authToken;
  }

  get port(): number {
    return this.boundPort ?? this.requestedPort;
  }

  get url(): string {
    return `http://${this.host}:${this.port}`;
  }

  private getActiveSlot(): SessionSlot {
    const slot = this.sessionSlots.get(this.activeSessionId);
    if (slot) return slot;
    const first = this.sessionSlots.values().next().value;
    if (first) {
      this.activeSessionId = first.sessionId;
      this.activeWorkspaceId = first.workspaceId;
      return first;
    }
    throw new HttpError(500, "No active session runtime available");
  }

  private getActiveControllerOrNull(): AgentController | null {
    return this.sessionSlots.get(this.activeSessionId)?.controller ?? this.initialController;
  }

  private hasActiveWorkspace(): boolean {
    return this.getActiveControllerOrNull() !== null;
  }

  private getActiveController(): AgentController {
    const controller = this.getActiveControllerOrNull();
    if (!controller) {
      throw new HttpError(
        400,
        "No workspace initialized. Please trust and open a workspace directory first.",
      );
    }
    return controller;
  }

  private getSharedSqlite(): SqliteStore | null {
    for (const entry of this.workspaceEntries.values()) {
      if (entry.container) return entry.container.sqlite;
    }
    if (this.initialController && isSessionRuntime(this.initialController)) {
      return this.initialController.sqlite;
    }
    return this.sharedSqlite;
  }

  private getAllSqlites(): SqliteStore[] {
    const stores = new Set<SqliteStore>();
    for (const entry of this.workspaceEntries.values()) {
      if (entry.container) stores.add(entry.container.sqlite);
    }
    if (this.initialController && isSessionRuntime(this.initialController)) {
      stores.add(this.initialController.sqlite);
    }
    if (this.sharedSqlite) {
      stores.add(this.sharedSqlite);
    }
    return [...stores];
  }

  private async ensureActiveSessionNot(
    sessionId: string,
    entry: WorkspaceHostEntry,
  ): Promise<void> {
    if (this.activeSessionId !== sessionId) return;
    if (entry.container) {
      const remaining = entry.container.repo.listSessions(50);
      const next =
        remaining.find(
          (s) => s.sessionId !== sessionId && s.depth === 0 && s.role === "main" && !s.trashedAt,
        ) ??
        remaining.find((s) => s.sessionId !== sessionId && !s.trashedAt) ??
        entry.container.repo.createSession({
          provider: entry.container.config.defaultProvider,
          model: entry.container.config.defaultModel,
        });
      const nextSlot = await this.getOrCreateSessionSlot(next.sessionId, {
        workspaceId: entry.workspaceId,
      });
      this.activeWorkspaceId = nextSlot.workspaceId;
      this.activeSessionId = nextSlot.sessionId;
    } else if (entry.fallbackController) {
      this.activeSessionId = entry.fallbackController.getSessionInfo().sessionId;
    }
  }

  private async permanentlyDeleteSession(sessionId: string): Promise<boolean> {
    const loadedSlot = this.sessionSlots.get(sessionId);
    if (loadedSlot && this.isSlotRunning(loadedSlot)) {
      throw new HttpError(409, "Cannot delete a session while it is currently running");
    }

    let record: SessionRecord | null = null;
    for (const store of this.getAllSqlites()) {
      record = store.getSession(sessionId);
      if (record) break;
    }
    const targetWorkspaceId =
      loadedSlot?.workspaceId ?? record?.workspaceId ?? this.activeWorkspaceId;
    const entry = await this.resolveWorkspaceEntryByIdOrRoot({ workspaceId: targetWorkspaceId });

    if (loadedSlot?.owned) {
      await this.disposeSessionSlot(sessionId);
    }

    let deleted = false;
    if (entry.container) {
      const existing = entry.container.repo.getSession(sessionId);
      deleted = entry.container.repo.deleteSession(sessionId);
      if (deleted && existing?.worktreePath) {
        try {
          removeGitWorktree(entry.workspaceRoot, existing.worktreePath, {
            branch: existing.worktreeBranch,
            deleteBranch: false,
          });
        } catch {
          // ignore worktree removal error
        }
      }
    } else if (entry.fallbackController) {
      deleted = entry.fallbackController.deleteSession(sessionId);
    }

    if (!deleted) {
      return false;
    }

    for (const slot of this.sessionSlots.values()) {
      if (slot.workspaceId === entry.workspaceId && isSessionRuntime(slot.controller)) {
        slot.controller.traceSink?.discardSession(sessionId);
      }
    }

    await this.ensureActiveSessionNot(sessionId, entry);
    return true;
  }

  private canOpenWorkspaces(): boolean {
    return Boolean(this.createWorkspaceContainer || this.onSwitchWorkspace);
  }

  private registerSessionSlot(controller: AgentController, owned: boolean): SessionSlot {
    const info = controller.getSessionInfo();
    const existing = this.sessionSlots.get(info.sessionId);
    if (existing) {
      return existing;
    }

    controller.setApprovalHandler((req) => this.handleApprovalRequest(req));
    controller.setUserQuestionHandler?.((req) => this.handleUserQuestionRequest(req));
    controller.setInteractiveUIHandler?.((req) => this.handleInteractiveUIRequest(req));
    for (const extPath of this.sharedTemporaryExternalPaths) {
      controller.addTemporaryExternalPath?.(extPath);
    }
    const unsubscribeEventBus = controller.eventBus.subscribe((event) => {
      this.broadcastSse("agent_event", event);
      if (event.type === "agent_end" && slot.pendingAutoPromptRefs.size > 0) {
        queueMicrotask(() => {
          void this.drainPendingAutoPrompts(slot);
        });
      }
    });
    const unsubscribeMcp = isSessionRuntime(controller)
      ? controller.mcpManager.subscribe(() => {
          this.broadcastSse("state_changed", {
            reason: "mcp_status_changed",
            sessionId: info.sessionId,
          });
        })
      : () => {};
    const unsubscribePluginNotifications = isSessionRuntime(controller)
      ? controller.pluginHost.subscribeNotifications((event) => {
          // Only broadcast & auto-consume once from the active session slot to avoid duplicates
          if (this.activeSessionId !== info.sessionId) return;
          this.broadcastSse("plugin_notification", event);
          if (event.type !== "upsert") return;
          const notification = event.notification;
          if (!notification.autoPrompt && !notification.autoPromptRef) return;

          if (notification.autoPromptRef) {
            // Defer resolution until the slot is actually idle so multiple poll ticks during a
            // busy turn coalesce into one live check instead of queueing stale followUp snapshots.
            slot.pendingAutoPromptRefs.add(notification.autoPromptRef);
            if (!this.isSlotRunning(slot)) {
              void this.drainPendingAutoPrompts(slot);
            }
            return;
          }

          if (notification.autoPrompt) {
            const promptText = notification.autoPrompt;
            if (this.isSlotRunning(slot)) {
              slot.controller.followUp(promptText);
              return;
            }
            slot.runningPrompt = slot.controller
              .prompt(promptText)
              .catch(() => {})
              .finally(() => {
                slot.runningPrompt = null;
                this.broadcastSse("state_changed", {
                  reason: "plugin_auto_prompt",
                  sessionId: slot.sessionId,
                });
                void this.drainPendingAutoPrompts(slot);
              });
          }
        })
      : () => {};
    const unsubscribePluginStatus = isSessionRuntime(controller)
      ? controller.pluginHost.subscribeStatusItems(() => {
          if (this.activeSessionId !== info.sessionId) return;
          this.broadcastSse("state_changed", {
            reason: "plugin_status_changed",
            sessionId: info.sessionId,
          });
        })
      : () => {};
    const unsubscribePluginPanels = isSessionRuntime(controller)
      ? controller.pluginHost.subscribePanels(() => {
          if (this.activeSessionId !== info.sessionId) return;
          this.broadcastSse("state_changed", {
            reason: "plugin_panels_changed",
            sessionId: info.sessionId,
          });
        })
      : () => {};

    const slot: SessionSlot = {
      sessionId: info.sessionId,
      workspaceId: info.workspaceId,
      controller,
      owned,
      unsubscribeEventBus: () => {
        unsubscribeEventBus();
        unsubscribeMcp();
        unsubscribePluginNotifications();
        unsubscribePluginStatus();
        unsubscribePluginPanels();
      },
      runningPrompt: null,
      pendingAutoPromptRefs: new Set(),
      drainingAutoPrompts: false,
    };
    this.sessionSlots.set(info.sessionId, slot);
    return slot;
  }

  /**
   * Resolves queued `autoPromptRef` keys against live plugin state once a slot becomes idle.
   * If the session becomes busy while resolving (e.g. user submits a prompt), the ref is
   * re-queued instead of freezing into a stale `followUp` string.
   */
  private async drainPendingAutoPrompts(slot: SessionSlot): Promise<void> {
    if (
      slot.drainingAutoPrompts ||
      this.isSlotRunning(slot) ||
      this.activeSessionId !== slot.sessionId ||
      slot.pendingAutoPromptRefs.size === 0 ||
      !isSessionRuntime(slot.controller)
    ) {
      return;
    }

    slot.drainingAutoPrompts = true;
    try {
      while (
        slot.pendingAutoPromptRefs.size > 0 &&
        !this.isSlotRunning(slot) &&
        this.activeSessionId === slot.sessionId &&
        this.sessionSlots.get(slot.sessionId) === slot
      ) {
        const nextRef = slot.pendingAutoPromptRefs.values().next().value;
        if (!nextRef) break;
        slot.pendingAutoPromptRefs.delete(nextRef);

        const resolved = await slot.controller.pluginHost
          .resolveAutoPrompt(nextRef)
          .catch(() => null);
        if (!resolved) continue;

        if (
          this.activeSessionId !== slot.sessionId ||
          this.sessionSlots.get(slot.sessionId) !== slot
        ) {
          break;
        }
        if (this.isSlotRunning(slot)) {
          // Session became busy while resolving; re-queue so it resolves freshly once idle again
          slot.pendingAutoPromptRefs.add(nextRef);
          break;
        }

        slot.runningPrompt = slot.controller
          .prompt(resolved)
          .catch(() => {})
          .finally(() => {
            slot.runningPrompt = null;
            this.broadcastSse("state_changed", {
              reason: "plugin_auto_prompt",
              sessionId: slot.sessionId,
            });
            void this.drainPendingAutoPrompts(slot);
          });
        break;
      }
    } finally {
      slot.drainingAutoPrompts = false;
    }
  }

  private async disposeSessionSlot(sessionId: string): Promise<void> {
    const slot = this.sessionSlots.get(sessionId);
    if (!slot) return;
    this.sessionSlots.delete(sessionId);
    slot.pendingAutoPromptRefs.clear();
    slot.unsubscribeEventBus();
    slot.controller.setApprovalHandler(null);
    slot.controller.setUserQuestionHandler?.(null);
    slot.controller.setInteractiveUIHandler?.(null);

    this.denyPendingApprovals(sessionId);
    this.cancelPendingQuestions(sessionId);
    this.cancelPendingInteractiveUIs(sessionId);

    if (slot.owned) {
      await slot.controller.dispose();
    }
  }

  private isSlotRunning(slot: SessionSlot): boolean {
    return slot.controller.isRunning() || slot.runningPrompt !== null;
  }

  private listRunningSessionIds(): string[] {
    const ids: string[] = [];
    for (const slot of this.sessionSlots.values()) {
      if (this.isSlotRunning(slot)) {
        ids.push(slot.sessionId);
      }
    }
    return ids;
  }

  async start(): Promise<{ url: string; host: string; port: number }> {
    if (this.server) {
      return { url: this.url, host: this.host, port: this.port };
    }

    if (this.initialController) {
      const initialInfo = this.initialController.getSessionInfo();
      const initialRoot = resolve(this.initialController.getWorkspaceRoot());
      const initialEntry: WorkspaceHostEntry = {
        workspaceId: initialInfo.workspaceId,
        workspaceRoot: initialRoot,
        container: isSessionRuntime(this.initialController)
          ? this.initialController.container
          : null,
        fallbackController: isSessionRuntime(this.initialController)
          ? null
          : this.initialController,
        owned: false,
      };
      this.workspaceEntries.set(initialInfo.workspaceId, initialEntry);
      this.registerSessionSlot(this.initialController, false);
      this.activeWorkspaceId = initialInfo.workspaceId;
      this.activeSessionId = initialInfo.sessionId;
    }

    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (res.headersSent) {
          res.end();
          return;
        }
        if (err instanceof HttpError) {
          sendJson(res, err.statusCode, { error: err.message });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 500, { error: message });
      });
    });

    const terminalWss = new WebSocketServer({ noServer: true });
    this.terminalWss = terminalWss;

    server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", `http://${this.host}:${this.port}`);
      if (url.pathname !== "/api/terminal/ws") {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (!this.isAuthorized(req, url)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      terminalWss.handleUpgrade(req, socket, head, (ws) => {
        void this.handleTerminalWebSocket(ws, url);
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.requestedPort, this.host);
    });

    this.server = server;
    const addr = server.address() as AddressInfo | null;
    this.boundPort = addr?.port ?? this.requestedPort;

    this.keepaliveTimer = setInterval(() => {
      for (const client of this.sseClients) {
        try {
          client.write(": keepalive\n\n");
        } catch {
          this.sseClients.delete(client);
        }
      }
    }, 20_000);
    this.keepaliveTimer.unref?.();

    return { url: this.url, host: this.host, port: this.port };
  }

  private async handleTerminalWebSocket(ws: WebSocket, url: URL): Promise<void> {
    const requestedSessionId = url.searchParams.get("sessionId")?.trim() || undefined;
    const controller =
      (requestedSessionId ? this.sessionSlots.get(requestedSessionId)?.controller : undefined) ??
      this.getActiveControllerOrNull();
    const defaultCwd = controller?.getWorkspaceRoot() || homedir();
    const requestedCwd = url.searchParams.get("cwd")?.trim();
    const cwd =
      requestedCwd && existsSync(requestedCwd)
        ? resolve(requestedCwd)
        : existsSync(defaultCwd)
          ? resolve(defaultCwd)
          : homedir();

    const colsRaw = Number.parseInt(url.searchParams.get("cols") ?? "80", 10);
    const rowsRaw = Number.parseInt(url.searchParams.get("rows") ?? "24", 10);
    const cols = Number.isFinite(colsRaw) ? colsRaw : 80;
    const rows = Number.isFinite(rowsRaw) ? rowsRaw : 24;

    const sendFrame = (payload: Record<string, unknown>) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    };

    let pty: TerminalPtySession;
    try {
      pty = await spawnTerminalPtySession({ cwd, cols, rows });
    } catch (err) {
      sendFrame({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
      ws.close(1011, "Failed to spawn terminal");
      return;
    }

    this.activeTerminalPtySessions.add(pty);
    sendFrame({
      type: "ready",
      backend: pty.backend,
      shell: pty.shell,
      cwd: pty.cwd,
    });

    const unsubData = pty.onData((data) => {
      sendFrame({ type: "output", data });
    });

    const unsubExit = pty.onExit(({ exitCode, signal }) => {
      this.activeTerminalPtySessions.delete(pty);
      sendFrame({ type: "exit", exitCode, signal });
      if (ws.readyState === ws.OPEN) {
        ws.close(1000, "Terminal process exited");
      }
    });

    const cleanup = () => {
      unsubData();
      unsubExit();
      this.activeTerminalPtySessions.delete(pty);
      try {
        pty.kill();
      } catch {
        // ignore cleanup kill errors
      }
    };

    ws.on("message", (raw) => {
      try {
        const text = typeof raw === "string" ? raw : raw.toString("utf8");
        const parsed = JSON.parse(text) as {
          type?: string;
          data?: unknown;
          cols?: unknown;
          rows?: unknown;
        };
        if (parsed.type === "input" && typeof parsed.data === "string") {
          pty.write(parsed.data);
        } else if (
          parsed.type === "resize" &&
          typeof parsed.cols === "number" &&
          typeof parsed.rows === "number"
        ) {
          pty.resize(parsed.cols, parsed.rows);
        }
      } catch {
        // ignore malformed client frames
      }
    });

    ws.on("close", cleanup);
    ws.on("error", cleanup);
  }

  async stop(): Promise<void> {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }

    // Fail-safe deny any unresolved interactive approvals
    for (const id of [...this.pendingApprovals.keys()]) {
      this.resolvePendingApproval(id, "deny");
    }

    // Fail-safe dismiss any unanswered interactive questions
    for (const id of [...this.pendingQuestions.keys()]) {
      this.resolvePendingQuestion(id, { selected: [], cancelled: true });
    }

    // Fail-safe dismiss any unanswered blocking interactive UIs
    for (const id of [...this.pendingInteractiveUIs.keys()]) {
      this.resolvePendingInteractiveUI(id, { cancelled: true });
    }

    for (const [runId, run] of this.activeTerminalRuns) {
      try {
        run.kill();
      } catch {
        // ignore kill error during shutdown
      }
      this.activeTerminalRuns.delete(runId);
    }

    for (const pty of this.activeTerminalPtySessions) {
      try {
        pty.kill();
      } catch {
        // ignore kill error during shutdown
      }
    }
    this.activeTerminalPtySessions.clear();

    if (this.terminalWss) {
      for (const client of this.terminalWss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      this.terminalWss.close();
      this.terminalWss = null;
    }

    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // Ignore closed streams
      }
    }
    this.sseClients.clear();

    const server = this.server;
    this.server = null;
    this.boundPort = null;

    if (server) {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      });
    }

    // Dispose all owned session slots first, then owned workspace containers
    const slotIds = [...this.sessionSlots.keys()];
    for (const sid of slotIds) {
      await this.disposeSessionSlot(sid);
    }

    for (const entry of this.workspaceEntries.values()) {
      if (!entry.owned) continue;
      if (entry.container) {
        await disposeRuntimeContainer(entry.container);
      } else if (entry.fallbackController) {
        await entry.fallbackController.dispose();
      }
    }
    this.workspaceEntries.clear();
  }

  private handleApprovalRequest(req: ToolApprovalRequest): Promise<ToolApprovalDecision> {
    const id = randomUUID();
    const item: PendingApprovalItem = {
      id,
      request: req,
      createdAt: new Date().toISOString(),
    };

    return new Promise<ToolApprovalDecision>((resolveDecision) => {
      this.pendingApprovals.set(id, {
        item,
        resolve: resolveDecision,
      });
      this.broadcastSse("approval_required", item);
    });
  }

  /**
   * Surfaces an `ask_question` prompt over SSE and resolves it once the user answers
   * (or the raising tool call is aborted). The stored item drops the abort signal so it
   * can be serialized into the GUI snapshot.
   */
  private handleUserQuestionRequest(
    req: UserQuestionRequest,
  ): Promise<UserQuestionResponse | null> {
    const id = randomUUID();
    const { signal, ...serializable } = req;
    const item: PendingQuestionItem = {
      id,
      request: serializable,
      createdAt: new Date().toISOString(),
    };

    return new Promise<UserQuestionResponse | null>((resolveQuestion) => {
      const onAbort = () => {
        this.resolvePendingQuestion(id, { selected: [], cancelled: true });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingQuestions.set(id, {
        item,
        resolve: (response) => {
          signal?.removeEventListener("abort", onAbort);
          resolveQuestion(response);
        },
      });
      this.broadcastSse("question_required", item);
    });
  }

  private resolvePendingQuestion(id: string, response: UserQuestionResponse): boolean {
    const entry = this.pendingQuestions.get(id);
    if (!entry) return false;
    this.pendingQuestions.delete(id);
    entry.resolve(response);
    this.broadcastSse("question_resolved", { id, response });
    return true;
  }

  private cancelPendingQuestions(sessionId?: string): void {
    for (const [id, entry] of this.pendingQuestions) {
      if (sessionId !== undefined && entry.item.request.sessionId !== sessionId) continue;
      this.resolvePendingQuestion(id, { selected: [], cancelled: true });
    }
  }

  /**
   * Handles a `render_ui` request from a running tool.
   *
   * - Non-blocking (`waitForResponse === false`): resolves immediately to confirm the GUI
   *   frontend is active and will render the inline widget from the persisted tool call.
   * - Blocking (`waitForResponse === true`): broadcasts `ui_required` over SSE and waits
   *   until `POST /api/interactive-ui/:id` submits or dismisses (or the tool signal aborts).
   */
  private handleInteractiveUIRequest(
    req: InteractiveUIRequest,
  ): Promise<InteractiveUIResponse | null> {
    if (!req.waitForResponse) {
      return Promise.resolve({ data: { rendered: true } });
    }

    const id = randomUUID();
    const { signal, ...serializable } = req;
    const item: PendingInteractiveUIItem = {
      id,
      request: serializable,
      createdAt: new Date().toISOString(),
    };

    return new Promise<InteractiveUIResponse | null>((resolveUI) => {
      const onAbort = () => {
        this.resolvePendingInteractiveUI(id, { cancelled: true });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingInteractiveUIs.set(id, {
        item,
        resolve: (response) => {
          signal?.removeEventListener("abort", onAbort);
          resolveUI(response);
        },
      });
      this.broadcastSse("ui_required", item);
    });
  }

  private resolvePendingInteractiveUI(id: string, response: InteractiveUIResponse): boolean {
    const entry = this.pendingInteractiveUIs.get(id);
    if (!entry) return false;
    this.pendingInteractiveUIs.delete(id);
    entry.resolve(response);
    this.broadcastSse("ui_resolved", { id, response });
    return true;
  }

  private cancelPendingInteractiveUIs(sessionId?: string): void {
    for (const [id, entry] of this.pendingInteractiveUIs) {
      if (sessionId !== undefined && entry.item.request.sessionId !== sessionId) continue;
      this.resolvePendingInteractiveUI(id, { cancelled: true });
    }
  }

  private resolvePendingApproval(id: string, decision: ToolApprovalDecision): boolean {
    const entry = this.pendingApprovals.get(id);
    if (!entry) return false;
    this.pendingApprovals.delete(id);
    entry.resolve(decision);
    this.broadcastSse("approval_resolved", { id, decision });
    return true;
  }

  private denyPendingApprovals(sessionId?: string): void {
    for (const [id, entry] of this.pendingApprovals) {
      if (sessionId !== undefined && entry.item.request.sessionId !== sessionId) continue;
      this.resolvePendingApproval(id, "deny");
    }
  }

  private broadcastSse(eventName: string, payload: unknown): void {
    if (this.sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(frame);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private isAuthorized(req: IncomingMessage, url: URL): boolean {
    if (!this.requireAuth) return true;

    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      const candidate = authHeader.slice("Bearer ".length).trim();
      if (safeTokenCompare(this.authToken, candidate)) {
        return true;
      }
    }

    const queryToken = url.searchParams.get("token");
    if (queryToken && safeTokenCompare(this.authToken, queryToken)) {
      return true;
    }

    return false;
  }

  private modelCacheKey(workspaceId: string, providerName: string): string {
    return `${workspaceId}::${providerName}`;
  }

  private async listGuiModelsForProvider(
    controller: AgentController,
    workspaceId: string,
    providerName: string,
    fetchRemote: boolean,
    isActiveProvider: boolean,
    allowRemoteFetch = true,
  ): Promise<ListedModel[]> {
    const cacheKey = this.modelCacheKey(workspaceId, providerName);
    const providerCfg = controller.config.providers[providerName];
    const hasUserConfiguredModels = Boolean(providerCfg?.modelsConfigured);

    if (fetchRemote) {
      const fetched = await controller.listModels({
        provider: providerName,
        fetchRemote: true,
      });
      const filtered = hasUserConfiguredModels
        ? fetched
        : fetched.filter((m) => m.source === "remote");
      this.guiModelCache.set(cacheKey, filtered);
      this.initialRemoteAttempted.add(cacheKey);
      return filtered;
    }

    const cached = this.guiModelCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    if (allowRemoteFetch && isActiveProvider && !this.initialRemoteAttempted.has(cacheKey)) {
      this.initialRemoteAttempted.add(cacheKey);
      try {
        const existing = await controller.listModels({
          provider: providerName,
          fetchRemote: false,
        });
        if (existing.some((m) => m.source === "remote")) {
          const filtered = hasUserConfiguredModels
            ? existing
            : existing.filter((m) => m.source === "remote");
          this.guiModelCache.set(cacheKey, filtered);
          return filtered;
        }
      } catch {
        // Ignore and try explicit remote fetch below
      }

      try {
        const fetched = await controller.listModels({
          provider: providerName,
          fetchRemote: true,
        });
        if (fetched.some((m) => m.source === "remote")) {
          const filtered = hasUserConfiguredModels
            ? fetched
            : fetched.filter((m) => m.source === "remote");
          this.guiModelCache.set(cacheKey, filtered);
          return filtered;
        }
      } catch {
        // Fall through to user-configured models (if any) when implicit /models fetch fails
      }
    }

    // State snapshots must stay off the network: reuse the last synced remote list,
    // configured models, or an empty list. Explicit /api/models?remote=true refreshes.
    return await controller.listModels({
      provider: providerName,
      fetchRemote: false,
      allowImplicitRemote: allowRemoteFetch,
    });
  }

  private async listGuiModels(
    controller: AgentController,
    options: {
      provider?: string;
      fetchRemote?: boolean;
      allowRemoteFetch?: boolean;
    },
  ): Promise<ListedModel[]> {
    const info = controller.getSessionInfo();
    const activeProvider = info.provider;
    const allowRemoteFetch = options.allowRemoteFetch !== false;
    const targetProvider = options.provider ?? activeProvider;

    return await this.listGuiModelsForProvider(
      controller,
      info.workspaceId,
      targetProvider,
      Boolean(options.fetchRemote),
      targetProvider === activeProvider,
      allowRemoteFetch,
    );
  }

  private listAvailableWorkspaces(): WorkspaceRecord[] {
    const controller = this.getActiveControllerOrNull();
    const fromDb = controller
      ? controller.listWorkspaces(50)
      : (this.getSharedSqlite()?.listWorkspaces(50) ?? []);
    const byId = new Map<string, WorkspaceRecord>();
    for (const ws of fromDb) {
      try {
        if (existsSync(ws.workspaceRoot) && statSync(ws.workspaceRoot).isDirectory()) {
          byId.set(ws.workspaceId, ws);
        }
      } catch {
        // ignore inaccessible dirs
      }
    }
    // With `storage.dbScope: "workspace"` a workspace lives in its own index, so the shared
    // database cannot enumerate the others. Fall back to the on-disk manifests written into
    // each workspace data dir.
    const homeDir = resolveHomeDir(
      this.initialController?.config.homeDir ?? this.baseConfig?.homeDir,
    );
    if (homeDir) {
      for (const manifest of discoverWorkspaceManifests(homeDir)) {
        if (byId.has(manifest.workspaceId)) continue;
        try {
          if (!existsSync(manifest.workspaceRoot)) continue;
          if (!statSync(manifest.workspaceRoot).isDirectory()) continue;
        } catch {
          continue;
        }
        byId.set(manifest.workspaceId, {
          workspaceId: manifest.workspaceId,
          workspaceRoot: manifest.workspaceRoot,
          createdAt: manifest.createdAt,
          lastAccessedAt: manifest.createdAt,
        });
      }
    }

    for (const entry of this.workspaceEntries.values()) {
      if (!byId.has(entry.workspaceId)) {
        const now = new Date().toISOString();
        byId.set(entry.workspaceId, {
          workspaceId: entry.workspaceId,
          workspaceRoot: entry.workspaceRoot,
          createdAt: now,
          lastAccessedAt: now,
        });
      }
    }
    return [...byId.values()];
  }

  private getCachedGitRepoInfo(dir: string, forceRefresh = false): GitRepoInfo {
    const key = resolve(dir);
    const now = Date.now();
    if (!forceRefresh) {
      const cached = this.gitRepoCache.get(key);
      if (cached && cached.expiresAt > now) {
        return cached.info;
      }
    }
    const info = inspectGitRepo(key);
    this.gitRepoCache.set(key, { info, expiresAt: now + 15_000 });
    return info;
  }

  private buildProjectsSummary(workspaces: WorkspaceRecord[]): GuiProjectSummary[] {
    const sqlite = this.getSharedSqlite();
    const runningSet = new Set(this.listRunningSessionIds());

    return workspaces.map((ws) => {
      const entry = this.workspaceEntries.get(ws.workspaceId);
      let sessions: SessionRecord[] = [];
      if (entry?.container) {
        sessions = entry.container.repo.listSessions(50);
      } else if (sqlite) {
        sessions = sqlite.listSessions(ws.workspaceId, 50);
      } else if (entry?.fallbackController) {
        sessions = entry.fallbackController.listSessions(50);
      }

      const gitInfo = this.getCachedGitRepoInfo(ws.workspaceRoot);
      const runningSessionIds = sessions
        .filter((s) => runningSet.has(s.sessionId))
        .map((s) => s.sessionId);

      return {
        workspaceId: ws.workspaceId,
        workspaceRoot: ws.workspaceRoot,
        name: basename(ws.workspaceRoot) || ws.workspaceRoot,
        isGitRepo: gitInfo.isGitRepo,
        gitBranch: gitInfo.branch,
        lastAccessedAt: ws.lastAccessedAt,
        sessions,
        runningSessionIds,
      };
    });
  }

  private async ensureWorkspaceEntry(workspaceRootInput: string): Promise<WorkspaceHostEntry> {
    const targetDir = this.expandUserPath(workspaceRootInput);
    if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
      throw new HttpError(400, `Directory does not exist: ${targetDir}`);
    }

    const workspaceId = computeWorkspaceId(targetDir);
    const existing = this.workspaceEntries.get(workspaceId);
    if (existing) {
      return existing;
    }

    if (!this.canOpenWorkspaces()) {
      throw new HttpError(501, "Multi-workspace opening is not enabled in this server instance");
    }

    const current = this.getActiveControllerOrNull();
    if (this.createWorkspaceContainer) {
      const container = await this.createWorkspaceContainer(targetDir, current);
      const entry: WorkspaceHostEntry = {
        workspaceId: container.workspace.workspaceId,
        workspaceRoot: container.workspace.workspaceRoot,
        container,
        fallbackController: null,
        owned: true,
      };
      this.workspaceEntries.set(entry.workspaceId, entry);
      return entry;
    }

    if (this.onSwitchWorkspace) {
      const nextController = await this.onSwitchWorkspace(targetDir, current);
      const info = nextController.getSessionInfo();
      const entry: WorkspaceHostEntry = {
        workspaceId: info.workspaceId,
        workspaceRoot: resolve(nextController.getWorkspaceRoot()),
        container: isSessionRuntime(nextController) ? nextController.container : null,
        fallbackController: isSessionRuntime(nextController) ? null : nextController,
        owned: true,
      };
      this.workspaceEntries.set(entry.workspaceId, entry);
      // Register the controller's initial session as an owned slot (we own its container via entry.owned)
      this.registerSessionSlot(nextController, false);
      return entry;
    }

    throw new HttpError(501, "Workspace switching is not enabled in this server instance");
  }

  private async resolveWorkspaceEntryByIdOrRoot(params: {
    workspaceId?: string;
    workspaceRoot?: string;
  }): Promise<WorkspaceHostEntry> {
    if (params.workspaceRoot?.trim()) {
      return await this.ensureWorkspaceEntry(params.workspaceRoot);
    }
    if (params.workspaceId?.trim()) {
      const existing = this.workspaceEntries.get(params.workspaceId);
      if (existing) return existing;
      const ws = this.listAvailableWorkspaces().find((w) => w.workspaceId === params.workspaceId);
      if (ws) {
        return await this.ensureWorkspaceEntry(ws.workspaceRoot);
      }
      throw new HttpError(404, `Workspace "${params.workspaceId}" not found`);
    }
    const active = this.workspaceEntries.get(this.activeWorkspaceId);
    if (!active) {
      throw new HttpError(500, "Active workspace entry is missing");
    }
    return active;
  }

  private async getOrCreateSessionSlot(
    sessionId: string,
    workspaceHint?: { workspaceId?: string; workspaceRoot?: string },
  ): Promise<SessionSlot> {
    const existing = this.sessionSlots.get(sessionId);
    if (existing) return existing;

    // Locate which workspace owns this session
    let targetWorkspaceId = workspaceHint?.workspaceId;
    const targetWorkspaceRoot = workspaceHint?.workspaceRoot;

    if (!targetWorkspaceId && !targetWorkspaceRoot) {
      const sqlite = this.getSharedSqlite();
      const record = sqlite?.getSession(sessionId) ?? null;
      if (record) {
        targetWorkspaceId = record.workspaceId;
      }
    }

    const entry = await this.resolveWorkspaceEntryByIdOrRoot({
      workspaceId: targetWorkspaceId,
      workspaceRoot: targetWorkspaceRoot,
    });

    if (entry.container) {
      const existsInRepo = entry.container.repo.getSession(sessionId);
      if (!existsInRepo) {
        throw new HttpError(404, `Session "${sessionId}" not found`);
      }

      const active = this.getActiveController();
      const runtime = await SessionRuntime.fromContainer(entry.container, {
        sessionId,
        ownsContainer: false,
      });
      runtime.setLocale(active.getLocale());
      runtime.setPermissionMode(active.getPermissionMode());
      runtime.setThinkingLevel(active.getThinkingLevel());
      return this.registerSessionSlot(runtime, true);
    }

    if (entry.fallbackController) {
      const previousId = entry.fallbackController.getSessionInfo().sessionId;
      const switched = entry.fallbackController.switchSession(sessionId);
      const oldSlot = this.sessionSlots.get(previousId);
      if (oldSlot && previousId !== switched.sessionId) {
        this.sessionSlots.delete(previousId);
        oldSlot.sessionId = switched.sessionId;
        this.sessionSlots.set(switched.sessionId, oldSlot);
        return oldSlot;
      }
      return this.registerSessionSlot(entry.fallbackController, false);
    }

    throw new HttpError(404, `Session "${sessionId}" not found`);
  }

  private async resolveTargetSlot(explicitSessionId?: string | null): Promise<SessionSlot> {
    const sid = explicitSessionId?.trim();
    if (!sid || sid === this.activeSessionId) {
      return this.getActiveSlot();
    }
    return await this.getOrCreateSessionSlot(sid);
  }

  private async buildStateSnapshot(targetSessionId?: string | null): Promise<GuiStateSnapshot> {
    if (!this.hasActiveWorkspace()) {
      const workspaces = this.listAvailableWorkspaces();
      const projects = this.buildProjectsSummary(workspaces);
      return {
        workspaceReady: false,
        session: null,
        workspaceRoot: "",
        workspaces,
        projects,
        canSwitchWorkspace: this.canOpenWorkspaces(),
        locale: this.pendingLocale,
        messages: [],
        totalMessages: 0,
        hasMoreHistory: false,
        sessions: [],
        subagents: [],
        thinkingLevel: this.baseConfig?.thinkingLevel ?? "off",
        permissionMode: this.baseConfig?.permissionMode ?? "default",
        providerDisplayName: "",
        providers: Object.keys(this.baseConfig?.providers ?? BUILTIN_PROVIDERS),
        models: [],
        skills: [],
        memories: [],
        mcpServers: [],
        tools: [],
        todos: [],
        backgroundProcesses: [],
        checkpoints: [],
        pendingApprovals: [],
        pendingQuestions: [],
        pendingInteractiveUIs: [],
        isRunning: false,
        runningSessionIds: [],
        activeWorktree: null,
        temporaryExternalPaths: [],
        contextUsage: null,
        pluginNotifications: [],
        pluginStatusItems: [],
        pluginPanels: [],
      };
    }

    const slot = await this.resolveTargetSlot(targetSessionId);
    const controller = slot.controller;
    const session = controller.getSessionInfo();
    const activeSkills = new Set(controller.skills.listActiveForSession(session.sessionId));
    const skills: GuiSkillItem[] = controller.skills.list().map((s) => ({
      name: s.name,
      description: s.description,
      scope: s.scope,
      resourceFiles: s.resourceFiles,
      active: activeSkills.has(s.name),
    }));

    const models = await this.listGuiModels(controller, {
      fetchRemote: false,
      allowRemoteFetch: false,
    });

    const memories = controller.memory.list(
      { workspaceId: session.workspaceId, sessionId: session.sessionId },
      { limit: 50 },
    );

    const tools: GuiToolSummary[] = controller.listTools().map((t) => ({
      name: t.name,
      category: t.category,
      group: resolveToolGroup(t),
      parallelSafe: isToolParallelSafe(t),
      description: t.description,
    }));

    const workspaces = this.listAvailableWorkspaces();
    const projects = this.buildProjectsSummary(workspaces);
    const runningSessionIds = this.listRunningSessionIds();

    let activeWorktree: WorktreeStatusSummary | null = null;
    if (session.worktreePath) {
      const mainGit = inspectGitRepo(controller.getWorkspaceRoot());
      activeWorktree = getWorktreeStatus(session.worktreePath, mainGit.branch);
    }

    const allMessages = controller.getBranchMessages?.() ?? controller.getActiveMessages();
    // Initial window pages by visible conversation turns (see
    // hasVisibleConversationContent) so collapsed tool/thinking traffic does
    // not crowd out readable history.
    let initialEnd = allMessages.length;
    let visibleSeen = 0;
    while (initialEnd > 0 && visibleSeen < INITIAL_HISTORY_LIMIT) {
      initialEnd--;
      const candidate = allMessages[initialEnd];
      if (candidate && hasVisibleConversationContent(candidate)) {
        visibleSeen++;
      }
    }
    const messages = allMessages.slice(initialEnd);

    return {
      workspaceReady: true,
      session,
      workspaceRoot: controller.getWorkspaceRoot(),
      workspaces,
      projects,
      canSwitchWorkspace: this.canOpenWorkspaces(),
      locale: controller.getLocale(),
      messages,
      totalMessages: allMessages.length,
      hasMoreHistory: initialEnd > 0,
      sessions: controller.listSessions(50),
      subagents: controller.listSubAgents(30),
      thinkingLevel: controller.getThinkingLevel(),
      permissionMode: controller.getPermissionMode(),
      providerDisplayName: controller.getProviderDisplayName(session.provider),
      providers: controller.listProviders(),
      models,
      skills,
      memories,
      mcpServers: controller.listMcpServers(),
      tools,
      todos: controller.getTodos(),
      backgroundProcesses: controller.listBackgroundProcesses?.() ?? [],
      checkpoints: controller.listCheckpoints(),
      pendingApprovals: [...this.pendingApprovals.values()].map((e) => e.item),
      pendingQuestions: [...this.pendingQuestions.values()].map((e) => e.item),
      pendingInteractiveUIs: [...this.pendingInteractiveUIs.values()].map((e) => e.item),
      isRunning: this.isSlotRunning(slot),
      runningSessionIds,
      activeWorktree,
      temporaryExternalPaths: this.listTemporaryExternalPaths(controller),
      contextUsage: computeContextUsage(controller, session),
      pluginNotifications: controller.listPluginNotifications?.() ?? [],
      pluginStatusItems: controller.listPluginStatusItems?.() ?? [],
      pluginPanels: controller.listPluginPanels?.() ?? [],
    };
  }

  private listTemporaryExternalPaths(controller?: AgentController): string[] {
    const merged = new Set<string>(this.sharedTemporaryExternalPaths);
    const target = controller ?? this.getActiveController();
    for (const p of target.listTemporaryExternalPaths?.() ?? []) {
      merged.add(p);
    }
    return [...merged].sort((a, b) => a.localeCompare(b));
  }

  private addTemporaryExternalPathAll(rawPath: string): string {
    const active = this.getActiveController();
    const canonical = active.addTemporaryExternalPath?.(rawPath) ?? this.expandUserPath(rawPath);
    this.sharedTemporaryExternalPaths.add(canonical);
    for (const slot of this.sessionSlots.values()) {
      slot.controller.addTemporaryExternalPath?.(canonical);
    }
    return canonical;
  }

  private removeTemporaryExternalPathAll(rawPath: string): boolean {
    let removed = this.sharedTemporaryExternalPaths.delete(rawPath.trim());
    for (const slot of this.sessionSlots.values()) {
      if (slot.controller.removeTemporaryExternalPath?.(rawPath)) {
        removed = true;
      }
    }
    // Also remove canonical form if present
    try {
      const expanded = this.expandUserPath(rawPath);
      if (this.sharedTemporaryExternalPaths.delete(expanded)) {
        removed = true;
      }
    } catch {
      // ignore
    }
    return removed;
  }

  private parsePromptImages(raw: unknown): ImageContentBlock[] | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (!Array.isArray(raw)) {
      throw new HttpError(400, "'images' must be an array");
    }
    if (raw.length === 0) return undefined;
    if (raw.length > MAX_PROMPT_IMAGES) {
      throw new HttpError(400, `At most ${MAX_PROMPT_IMAGES} images are allowed per prompt`);
    }
    const parsed: ImageContentBlock[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") {
        throw new HttpError(400, "Each image must be an object");
      }
      const item = entry as Record<string, unknown>;
      const mediaType = typeof item.mediaType === "string" ? item.mediaType.trim() : "";
      const data = typeof item.data === "string" ? item.data.trim() : "";
      const filename =
        typeof item.filename === "string"
          ? item.filename.trim()
          : typeof item.name === "string"
            ? item.name.trim()
            : undefined;
      if (!mediaType.startsWith("image/") || !data) {
        throw new HttpError(400, "Each image must include valid 'mediaType' (image/*) and 'data'");
      }
      parsed.push({
        type: "image",
        mediaType,
        data,
        ...(filename ? { filename } : {}),
      });
    }
    return parsed;
  }

  private parsePromptFiles(
    raw: unknown,
  ): Array<{ name: string; mediaType: string; bytes: Buffer }> | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (!Array.isArray(raw)) {
      throw new HttpError(400, "'files' must be an array");
    }
    if (raw.length === 0) return undefined;
    if (raw.length > MAX_PROMPT_FILES) {
      throw new HttpError(400, `At most ${MAX_PROMPT_FILES} files are allowed per prompt`);
    }
    const parsed: Array<{ name: string; mediaType: string; bytes: Buffer }> = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") {
        throw new HttpError(400, "Each file must be an object");
      }
      const item = entry as Record<string, unknown>;
      const rawName =
        typeof item.name === "string"
          ? item.name.trim()
          : typeof item.filename === "string"
            ? item.filename.trim()
            : "";
      if (!rawName) {
        throw new HttpError(400, "Each file must include a non-empty 'name'");
      }
      if (typeof item.data !== "string") {
        throw new HttpError(400, `File "${rawName}" must include base64 'data'`);
      }
      const mediaType =
        typeof item.mediaType === "string" && item.mediaType.trim()
          ? item.mediaType.trim()
          : "application/octet-stream";
      const bytes = Buffer.from(item.data, "base64");
      if (bytes.byteLength > MAX_PROMPT_FILE_BYTES) {
        throw new HttpError(
          413,
          `File "${rawName}" exceeds the ${Math.round(MAX_PROMPT_FILE_BYTES / (1024 * 1024))} MB per-file limit`,
        );
      }
      parsed.push({ name: basename(rawName), mediaType, bytes });
    }
    return parsed;
  }

  private stagePromptFiles(
    slot: SessionSlot,
    files: Array<{ name: string; mediaType: string; bytes: Buffer }>,
  ): Array<{
    name: string;
    mediaType: string;
    size: number;
    path: string;
    inlineText?: string;
  }> {
    const baseScratchDir = isSessionRuntime(slot.controller)
      ? getSessionScratchDir(slot.controller.workspace, slot.sessionId)
      : join(
          this.getEffectiveRootForController(slot.controller),
          ".acode",
          "uploads",
          slot.sessionId,
        );
    const uploadsDir = join(baseScratchDir, "uploads");
    mkdirSync(uploadsDir, { recursive: true });

    const decoder = new TextDecoder("utf-8", { fatal: true });
    const binaryMimeRe =
      /^(?:image|audio|video|font)\/|^application\/(?:pdf|zip|gzip|x-gzip|x-tar|x-7z-compressed|x-rar-compressed|vnd\.)/i;

    return files.map((file) => {
      const safeName =
        file.name
          .replace(/[^\p{L}\p{N}._+-]+/gu, "_")
          .replace(/^\.+/, "")
          .slice(0, 120) || "attachment";
      const storedName = `${randomBytes(4).toString("hex")}-${safeName}`;
      const storedPath = join(uploadsDir, storedName);
      writeFileSync(storedPath, file.bytes);

      let inlineText: string | undefined;
      if (
        file.bytes.byteLength <= INLINE_TEXT_FILE_MAX_BYTES &&
        !binaryMimeRe.test(file.mediaType) &&
        !file.bytes.includes(0)
      ) {
        try {
          inlineText = decoder.decode(file.bytes);
        } catch {
          inlineText = undefined;
        }
      }

      return {
        name: file.name,
        mediaType: file.mediaType,
        size: file.bytes.byteLength,
        path: storedPath,
        ...(inlineText !== undefined ? { inlineText } : {}),
      };
    });
  }

  private buildPromptWithFiles(
    userText: string,
    stagedFiles: Array<{
      name: string;
      mediaType: string;
      size: number;
      path: string;
      inlineText?: string;
    }>,
  ): string {
    const sections = stagedFiles.map((file) => {
      const header = `- ${file.name} (${file.mediaType}, ${file.size} bytes)\n  Saved path: ${file.path}`;
      if (file.inlineText === undefined) {
        return `${header}\n  (Binary or large file — use tools to inspect the saved path if needed.)`;
      }
      const longestTicks = Math.max(
        3,
        ...Array.from(file.inlineText.matchAll(/`+/g), (m) => m[0].length + 1),
      );
      const fence = "`".repeat(longestTicks);
      return `${header}\n${fence}\n${file.inlineText}\n${fence}`;
    });

    const attachmentBlock = `<attached-files>\n${sections.join("\n\n")}\n</attached-files>`;
    return userText ? `${userText}\n\n${attachmentBlock}` : attachmentBlock;
  }

  private expandUserPath(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (trimmed === "~") return homedir();
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      return join(homedir(), trimmed.slice(2));
    }
    const baseRoot = this.getActiveControllerOrNull()?.getWorkspaceRoot() ?? homedir();
    return resolve(baseRoot, trimmed);
  }

  private async openOrSwitchWorkspace(
    rawPath: string,
    switchTo = true,
  ): Promise<{
    workspaceRoot: string;
    workspaceId: string;
    session: SessionRecord;
    switched: boolean;
  }> {
    const targetDir = this.expandUserPath(rawPath);
    const alreadyActiveRoot = this.getActiveControllerOrNull()?.getWorkspaceRoot() ?? "";
    const entry = await this.ensureWorkspaceEntry(targetDir);

    // Pick an existing slot in this workspace, or latest main session, or create a new one
    let targetSlot: SessionSlot | undefined;
    for (const slot of this.sessionSlots.values()) {
      if (slot.workspaceId === entry.workspaceId) {
        targetSlot = slot;
        break;
      }
    }

    if (!targetSlot) {
      if (entry.container) {
        const latest = entry.container.repo
          .listSessions(50)
          .find((s) => s.depth === 0 && s.role === "main");
        const active = this.getActiveControllerOrNull();
        const runtime = await SessionRuntime.fromContainer(entry.container, {
          sessionId: latest?.sessionId,
          reuseLatestSession: !latest,
          ownsContainer: false,
        });
        runtime.setLocale(active?.getLocale() ?? this.pendingLocale);
        runtime.setPermissionMode(
          active?.getPermissionMode() ?? this.baseConfig?.permissionMode ?? "default",
        );
        runtime.setThinkingLevel(
          active?.getThinkingLevel() ?? this.baseConfig?.thinkingLevel ?? "off",
        );
        targetSlot = this.registerSessionSlot(runtime, true);
      } else if (entry.fallbackController) {
        targetSlot = this.registerSessionSlot(entry.fallbackController, false);
      }
    }

    if (!targetSlot) {
      throw new HttpError(500, "Failed to initialize session for workspace");
    }

    const switched = targetDir !== alreadyActiveRoot;
    if (switchTo) {
      this.activeWorkspaceId = entry.workspaceId;
      this.activeSessionId = targetSlot.sessionId;
    }

    this.broadcastSse("state_changed", {
      reason: switched ? "workspace_switched" : "workspace_opened",
      workspaceRoot: entry.workspaceRoot,
      workspaceId: entry.workspaceId,
      sessionId: targetSlot.sessionId,
    });

    return {
      workspaceRoot: entry.workspaceRoot,
      workspaceId: entry.workspaceId,
      session: targetSlot.controller.getSessionInfo(),
      switched,
    };
  }

  private getEffectiveRootForController(controller: AgentController): string {
    return isSessionRuntime(controller)
      ? controller.getEffectiveWorkspaceRoot()
      : controller.getWorkspaceRoot();
  }

  private tryGit(cwd: string, args: string[]): string | null {
    try {
      return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      return null;
    }
  }

  private async runWorkspaceTerminalCommand(params: {
    controller: AgentController;
    command: string;
    cwd: string;
    timeoutMs: number;
  }): Promise<{
    command: string;
    cwd: string;
    output: string;
    exitCode: number;
    durationMs: number;
    timedOut: boolean;
  }> {
    const startedAt = Date.now();
    const externalWhitelist = [
      ...(params.controller.config.permissions.allowedExternalRoots ?? []),
      ...this.listTemporaryExternalPaths(params.controller),
    ];
    const effectiveSandbox = mergeSandboxReadOnlyPaths(
      params.controller.config.sandbox,
      externalWhitelist,
    );
    const spec = wrapCommandWithSandbox(params.command, params.cwd, effectiveSandbox);
    const seccompFd = spec.seccompBpf ? openSeccompFilterFd(spec.seccompBpf) : undefined;

    return await new Promise((resolvePromise) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(spec.file, spec.args, {
          cwd: spec.cwd ?? params.cwd,
          env: spec.env ?? { ...process.env, PAGER: "cat" },
          stdio:
            seccompFd !== undefined
              ? ["ignore", "pipe", "pipe", seccompFd]
              : ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        spec.cleanup?.();
        throw err;
      } finally {
        closeFdSafely(seccompFd);
      }

      let output = "";
      let truncated = false;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, params.timeoutMs);

      const appendChunk = (chunk: Buffer) => {
        if (truncated) return;
        const text = chunk.toString("utf8");
        if (output.length + text.length > MAX_TERMINAL_OUTPUT_CHARS) {
          output += text.slice(0, MAX_TERMINAL_OUTPUT_CHARS - output.length);
          output += "\n[output truncated]";
          truncated = true;
        } else {
          output += text;
        }
      };

      child.stdout?.on("data", appendChunk);
      child.stderr?.on("data", appendChunk);

      child.on("close", (code) => {
        clearTimeout(timer);
        spec.cleanup?.();
        resolvePromise({
          command: params.command,
          cwd: params.cwd,
          output: cleanPowerShellClixml(output),
          exitCode: code ?? (timedOut ? 124 : 1),
          durationMs: Date.now() - startedAt,
          timedOut,
        });
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        resolvePromise({
          command: params.command,
          cwd: params.cwd,
          output: err.message,
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          timedOut: false,
        });
      });
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${this.host}:${this.port}`);
    const pathname = url.pathname;

    if (pathname === "/api/health" && method === "GET") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname.startsWith("/api/")) {
      if (!this.isAuthorized(req, url)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      await this.handleApiRequest(method, pathname, url, req, res);
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    this.serveStaticAsset(pathname, method === "HEAD", res);
  }

  private async handleApiRequest(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (pathname === "/api/events" && method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      this.sseClients.add(res);
      req.on("close", () => {
        this.sseClients.delete(res);
      });
      return;
    }

    if (pathname === "/api/state" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId");
      const snapshot = await this.buildStateSnapshot(sessionId);
      sendJson(res, 200, snapshot);
      return;
    }

    if (pathname === "/api/messages" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId");
      const beforeId = url.searchParams.get("beforeId")?.trim() || undefined;
      const limitRaw = Number.parseInt(
        url.searchParams.get("limit") ?? String(INITIAL_HISTORY_LIMIT),
        10,
      );
      const limit =
        Number.isFinite(limitRaw) && limitRaw > 0
          ? Math.min(limitRaw, MAX_HISTORY_PAGE_LIMIT)
          : INITIAL_HISTORY_LIMIT;

      const slot = await this.resolveTargetSlot(sessionId);
      const allMessages =
        slot.controller.getBranchMessages?.() ?? slot.controller.getActiveMessages();
      // Page by visible conversation turns only (see hasVisibleConversationContent):
      // tool/thinking-only messages render collapsed and must not consume the
      // page budget, otherwise the user has to click "load older" repeatedly
      // while seeing almost no new content.
      const visibleIds = new Set(
        allMessages.filter(hasVisibleConversationContent).map((m) => m.id),
      );
      // `beforeId` is the oldest message currently in the UI (any role).
      // The next page contains `limit` visible turns older than that point,
      // plus every tool/thinking-only message interleaved between them so the
      // collapsed tool groups stay attached to their surrounding turns.
      let boundaryIdx = 0;
      if (beforeId) {
        const found = allMessages.findIndex((m) => m.id === beforeId);
        if (found >= 0) boundaryIdx = found;
      }
      let visibleBudget = limit;
      let startIndex = boundaryIdx;
      while (startIndex > 0 && visibleBudget > 0) {
        startIndex--;
        if (visibleIds.has(allMessages[startIndex]?.id ?? "")) visibleBudget--;
      }
      const endIndex = boundaryIdx;
      const messages = allMessages.slice(startIndex, endIndex);
      sendJson(res, 200, {
        messages,
        hasMore: startIndex > 0,
        totalMessages: allMessages.length,
      });
      return;
    }

    if (pathname === "/api/workspaces" && method === "GET") {
      const workspaces = this.listAvailableWorkspaces();
      sendJson(res, 200, {
        workspaceRoot: this.getActiveController().getWorkspaceRoot(),
        workspaces,
        projects: this.buildProjectsSummary(workspaces),
      });
      return;
    }

    if ((pathname === "/api/workspace" || pathname === "/api/projects") && method === "POST") {
      const body = await readJsonBody(req);
      const workspaceRoot = typeof body.workspaceRoot === "string" ? body.workspaceRoot.trim() : "";
      if (!workspaceRoot) {
        throw new HttpError(400, "Missing 'workspaceRoot'");
      }
      const switchTo = body.switchTo !== false;
      const result = await this.openOrSwitchWorkspace(workspaceRoot, switchTo);
      sendJson(res, 200, result);
      return;
    }

    const workspaceDeleteMatch = pathname.match(/^\/api\/(?:workspaces|projects)\/([^/]+)$/);
    if (workspaceDeleteMatch?.[1] && method === "DELETE") {
      const targetWorkspaceId = decodeURIComponent(workspaceDeleteMatch[1]);
      for (const slot of this.sessionSlots.values()) {
        if (slot.workspaceId === targetWorkspaceId && this.isSlotRunning(slot)) {
          throw new HttpError(
            409,
            "Cannot delete a project while one of its sessions is currently running",
          );
        }
      }

      const available = this.listAvailableWorkspaces();
      const targetRecord = available.find((w) => w.workspaceId === targetWorkspaceId);
      const existingEntry = this.workspaceEntries.get(targetWorkspaceId);
      if (!targetRecord && !existingEntry) {
        throw new HttpError(404, `Project "${targetWorkspaceId}" not found`);
      }

      const remainingWorkspaces = available.filter((w) => w.workspaceId !== targetWorkspaceId);
      if (remainingWorkspaces.length === 0) {
        throw new HttpError(400, "Cannot delete the only remaining project");
      }

      // Dispose all loaded session slots belonging to this workspace
      const slotsToDispose = [...this.sessionSlots.entries()]
        .filter(([, slot]) => slot.workspaceId === targetWorkspaceId)
        .map(([sid]) => sid);
      for (const sid of slotsToDispose) {
        await this.disposeSessionSlot(sid);
      }

      // Grab sqlite handle before disposing workspace entry
      const sqlite = this.getSharedSqlite();
      const targetWorkspaceRoot = targetRecord?.workspaceRoot ?? existingEntry?.workspaceRoot ?? "";

      if (existingEntry) {
        this.workspaceEntries.delete(targetWorkspaceId);
        if (existingEntry.owned && existingEntry.container) {
          await disposeRuntimeContainer(existingEntry.container);
        }
      }

      let deletedSessions: SessionRecord[] = [];
      if (sqlite) {
        const resDel = sqlite.deleteWorkspace(targetWorkspaceId);
        deletedSessions = resDel.deletedSessions;
      }

      for (const sess of deletedSessions) {
        if (sess.jsonlPath && existsSync(sess.jsonlPath)) {
          try {
            rmSync(sess.jsonlPath, { force: true });
          } catch {
            // ignore file deletion errors
          }
        }
        if (sess.worktreePath && targetWorkspaceRoot) {
          try {
            removeGitWorktree(targetWorkspaceRoot, sess.worktreePath, {
              branch: sess.worktreeBranch,
              deleteBranch: false,
            });
          } catch {
            // ignore worktree cleanup errors
          }
        }
      }

      // Workspaces are also discovered from their on-disk manifest, so a deleted workspace must
      // lose its data dir — otherwise it reappears on the next scan (and, with
      // `storage.dbScope: "workspace"`, its index would be resurrected wholesale).
      if (targetWorkspaceRoot) {
        const dataDir = join(
          resolveHomeDir(this.initialController?.config.homeDir ?? this.baseConfig?.homeDir),
          "workspaces",
          computeWorkspaceId(targetWorkspaceRoot),
        );
        // Remove the manifest first: it is a small standalone file, so it succeeds even while
        // an open SQLite handle blocks deletion of the rest of the directory.
        try {
          rmSync(join(dataDir, WORKSPACE_MANIFEST_FILE), { force: true });
        } catch {
          // ignore
        }
        try {
          rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        } catch {
          // Best effort: a locked file must not block workspace deletion.
        }
      }

      if (this.activeWorkspaceId === targetWorkspaceId) {
        const fallback = remainingWorkspaces[0];
        if (fallback) {
          await this.openOrSwitchWorkspace(fallback.workspaceRoot, true);
        }
      }

      const deletedSessionIds = deletedSessions.map((s) => s.sessionId);
      this.broadcastSse("state_changed", {
        reason: "workspace_deleted",
        workspaceId: targetWorkspaceId,
        deletedSessionIds,
      });
      sendJson(res, 200, {
        deleted: true,
        workspaceId: targetWorkspaceId,
        deletedSessionCount: deletedSessionIds.length,
        deletedSessionIds,
        activeWorkspaceId: this.activeWorkspaceId,
        activeSessionId: this.activeSessionId,
      });
      return;
    }

    if (pathname === "/api/settings" && method === "GET") {
      const controller = this.getActiveControllerOrNull();
      const workspaceRoot = controller?.getWorkspaceRoot() ?? "";
      const homeDir = resolveHomeDir(controller?.config.homeDir ?? this.baseConfig?.homeDir);
      const globalConfigPath = join(homeDir, "config.json");
      const projectConfigPath = workspaceRoot ? join(workspaceRoot, ".acode", "config.json") : "";

      const readRawConfig = (
        filePath: string,
      ): { exists: boolean; config: Record<string, unknown> } => {
        if (!filePath || !existsSync(filePath)) return { exists: false, config: {} };
        try {
          const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return { exists: true, config: parsed as Record<string, unknown> };
          }
        } catch {
          // fall back to empty object if malformed
        }
        return { exists: true, config: {} };
      };

      const globalFile = readRawConfig(globalConfigPath);
      const projectFile = readRawConfig(projectConfigPath);

      const effectiveConfig = controller?.config ?? this.baseConfig ?? loadConfig({ homeDir });

      // Report what the OS sandbox actually resolves to, so the settings UI can tell the user
      // whether a chosen backend (notably the optional Windows MXC) is really available
      // instead of silently degrading.
      const sandboxStatus = (() => {
        try {
          const backend = resolveSandboxBackend(effectiveConfig.sandbox, { homeDir });
          return {
            backend,
            mxcAvailable: Boolean(resolveMxcExecForConfig(effectiveConfig.sandbox, { homeDir })),
            platform: process.platform,
          };
        } catch (err) {
          return {
            backend: "none" as const,
            mxcAvailable: Boolean(resolveMxcExecForConfig(effectiveConfig.sandbox, { homeDir })),
            platform: process.platform,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })();

      const rgProbe = probeRipgrep();
      const pluginStatus = {
        loadedPlugins:
          controller && isSessionRuntime(controller)
            ? controller.pluginHost.listPlugins().map((p) => p.name)
            : [],
        availableTools: controller ? controller.listTools().map((t) => t.name) : [],
        ripgrep: {
          available: rgProbe.available,
          ...(rgProbe.version ? { version: rgProbe.version } : {}),
        },
      };

      sendJson(res, 200, {
        workspaceRoot,
        globalConfigPath,
        projectConfigPath,
        globalExists: globalFile.exists,
        projectExists: projectFile.exists,
        globalConfig: globalFile.config,
        projectConfig: projectFile.config,
        effectiveConfig,
        builtinProviders: Object.keys(BUILTIN_PROVIDERS),
        sandboxStatus,
        pluginStatus,
      });
      return;
    }

    if (pathname === "/api/settings" && method === "PUT") {
      const body = await readJsonBody(req);
      const scope = body.scope === "project" ? "project" : "global";
      const rawConfig = body.config;
      if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
        throw new HttpError(400, "Missing or invalid 'config' JSON object");
      }

      const controller = this.getActiveControllerOrNull();
      const workspaceRoot = controller?.getWorkspaceRoot() ?? "";
      if (scope === "project" && !workspaceRoot) {
        throw new HttpError(400, "No active project workspace. Save to Global settings instead.");
      }
      const homeDir = resolveHomeDir(controller?.config.homeDir ?? this.baseConfig?.homeDir);
      const targetPath =
        scope === "project"
          ? join(workspaceRoot, ".acode", "config.json")
          : join(homeDir, "config.json");

      // Validate the candidate config against AgentConfigSchema before writing
      try {
        AgentConfigSchema.parse({
          homeDir,
          providers: BUILTIN_PROVIDERS,
          ...(rawConfig as Record<string, unknown>),
        });
      } catch (err) {
        throw new HttpError(
          400,
          `Invalid configuration: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, `${JSON.stringify(rawConfig, null, 2)}\n`, "utf8");

      // Reload merged config and apply live updates to active (or all) loaded workspaces
      const reloaded = loadConfig({ workspaceRoot: workspaceRoot || homedir(), homeDir });
      this.baseConfig = reloaded;

      const targets: WorkspaceHostEntry[] = [];
      if (scope === "global") {
        for (const entry of this.workspaceEntries.values()) {
          targets.push(entry);
        }
      } else {
        const activeEntry = this.workspaceEntries.get(this.activeWorkspaceId);
        if (activeEntry) targets.push(activeEntry);
      }

      const prevActiveProvidersJson = controller
        ? JSON.stringify(controller.config.providers)
        : null;
      const prevActiveMcpJson = controller ? JSON.stringify(controller.config.mcpServers) : null;

      for (const entry of targets) {
        const nextForEntry =
          entry.workspaceId === this.activeWorkspaceId
            ? reloaded
            : loadConfig({ workspaceRoot: entry.workspaceRoot, homeDir });
        if (entry.container) {
          const prevEntryProviders =
            entry.workspaceId === this.activeWorkspaceId && prevActiveProvidersJson !== null
              ? prevActiveProvidersJson
              : JSON.stringify(entry.container.config.providers);
          const prevEntryMcp =
            entry.workspaceId === this.activeWorkspaceId && prevActiveMcpJson !== null
              ? prevActiveMcpJson
              : JSON.stringify(entry.container.config.mcpServers);
          Object.assign(entry.container.config, nextForEntry);

          if (prevEntryProviders !== JSON.stringify(nextForEntry.providers)) {
            entry.container.providerRegistry.invalidateRemoteCache();
          }

          if (prevEntryMcp !== JSON.stringify(nextForEntry.mcpServers)) {
            const nextMcp = nextForEntry.mcpServers;
            const currentStatuses = entry.container.mcpManager.listStatus();
            const prevNames = new Set(currentStatuses.map((s) => s.name));
            // Disconnect servers removed or disabled in the updated config (leave ACP-prefixed servers untouched)
            for (const name of prevNames) {
              if (name.startsWith("acp-mcp-")) continue;
              const nextCfg = nextMcp[name];
              if (!nextCfg || !nextCfg.enabled) {
                await entry.container.mcpManager.disconnectServer(name).catch(() => {});
              }
            }
            // Connect or reconnect enabled servers
            const toConnect: Record<string, (typeof nextMcp)[string]> = {};
            for (const [name, cfg] of Object.entries(nextMcp)) {
              if (cfg.enabled) {
                toConnect[name] = cfg;
              }
            }
            if (Object.keys(toConnect).length > 0) {
              await entry.container.mcpManager.connectAll(toConnect).catch(() => {});
              entry.container.mcpManager.startHealthCheck();
            }
          }

          // Hot-load any newly enabled plugins so tools/panels appear immediately
          const loadedNames = new Set(entry.container.pluginHost.listPlugins().map((p) => p.name));
          for (const specifier of nextForEntry.plugins) {
            if (!specifier || loadedNames.has(specifier)) continue;
            try {
              const loaded = await entry.container.pluginHost.loadExternalPlugin(
                specifier,
                entry.workspaceRoot,
              );
              loadedNames.add(loaded.name);
            } catch {
              // Keep saving settings even if an optional/external plugin fails to load
            }
          }
        }
      }

      if (controller) {
        Object.assign(controller.config, reloaded);
        // Standalone fallback runtime (not in workspaceEntries)
        if (
          targets.length === 0 &&
          isSessionRuntime(controller) &&
          prevActiveProvidersJson !== JSON.stringify(reloaded.providers)
        ) {
          controller.providerRegistry.invalidateRemoteCache();
        }
      }

      // Sync AgentLoop limits/timeouts/retries into every loaded SessionRuntime slot immediately
      for (const slot of this.sessionSlots.values()) {
        if (isSessionRuntime(slot.controller)) {
          slot.controller.syncConfigFromContainer();
        }
      }

      // Apply live session-level preferences when present in the saved scope
      const savedObj = rawConfig as Record<string, unknown>;
      if (typeof savedObj.locale === "string") {
        const nextLocale = normalizeLocale(savedObj.locale);
        if (nextLocale) {
          this.pendingLocale = nextLocale;
          for (const slot of this.sessionSlots.values()) {
            slot.controller.setLocale(nextLocale);
          }
        }
      }
      if (controller) {
        if (typeof savedObj.permissionMode === "string") {
          const nextMode = normalizePermissionMode(savedObj.permissionMode);
          if (nextMode) {
            controller.setPermissionMode(nextMode);
          }
        }
        if (
          typeof savedObj.thinkingLevel === "string" &&
          THINKING_LEVELS.includes(savedObj.thinkingLevel as ThinkingLevel)
        ) {
          controller.setThinkingLevel(savedObj.thinkingLevel as ThinkingLevel);
        }
        if (
          (typeof savedObj.defaultProvider === "string" ||
            typeof savedObj.defaultModel === "string") &&
          reloaded.defaultProvider &&
          reloaded.defaultModel
        ) {
          try {
            controller.setModel(reloaded.defaultProvider, reloaded.defaultModel);
          } catch {
            // ignore if custom provider requires restart
          }
        }
      }

      this.broadcastSse("state_changed", {
        reason: "settings_updated",
        scope,
        filePath: targetPath,
      });

      sendJson(res, 200, {
        ok: true,
        scope,
        filePath: targetPath,
        effectiveConfig: reloaded,
      });
      return;
    }

    if (pathname === "/api/files/tree" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId");
      const relPath = url.searchParams.get("path")?.trim() || ".";
      const showHidden = url.searchParams.get("hidden") === "true";
      const slot = await this.resolveTargetSlot(sessionId);
      const root = this.getEffectiveRootForController(slot.controller);
      let targetDir: string;
      try {
        targetDir = resolveScopedPath(relPath, root);
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
        throw new HttpError(400, `Directory does not exist: ${relPath}`);
      }

      const rawEntries = readdirSync(targetDir, { withFileTypes: true });
      const entries = rawEntries
        .filter(
          (e) =>
            !IGNORED_TREE_NAMES.has(e.name) &&
            (showHidden || !e.name.startsWith(".")) &&
            (e.isDirectory() || e.isFile()),
        )
        .map((e) => {
          const full = join(targetDir, e.name);
          const rel = relative(root, full).replace(/\\/g, "/");
          let size: number | undefined;
          if (e.isFile()) {
            try {
              size = statSync(full).size;
            } catch {
              size = undefined;
            }
          }
          return {
            name: e.name,
            path: full,
            relativePath: rel,
            kind: e.isDirectory() ? ("dir" as const) : ("file" as const),
            size,
          };
        })
        .sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
          return a.name.localeCompare(b.name);
        });

      const currentRel = relative(root, targetDir).replace(/\\/g, "/");
      const parentRel =
        currentRel && currentRel !== "."
          ? dirname(currentRel) === "."
            ? ""
            : dirname(currentRel).replace(/\\/g, "/")
          : null;

      sendJson(res, 200, {
        root,
        relativePath: currentRel === "." ? "" : currentRel,
        parentRelativePath: parentRel,
        entries,
      });
      return;
    }

    if (pathname === "/api/files/content" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId");
      const relPath = url.searchParams.get("path")?.trim() || "";
      if (!relPath) {
        throw new HttpError(400, "Missing 'path' query parameter");
      }
      const slot = await this.resolveTargetSlot(sessionId);
      const root = this.getEffectiveRootForController(slot.controller);
      let filePath: string;
      try {
        filePath = resolveScopedPath(relPath, root);
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      if (!existsSync(filePath) || !statSync(filePath).isFile()) {
        throw new HttpError(404, `File not found: ${relPath}`);
      }

      const st = statSync(filePath);
      const buf = readFileSync(filePath);
      const slice =
        buf.length > MAX_FILE_PREVIEW_BYTES ? buf.subarray(0, MAX_FILE_PREVIEW_BYTES) : buf;
      const isBinary = slice.includes(0);
      const content = isBinary ? "" : slice.toString("utf8");

      sendJson(res, 200, {
        path: filePath,
        relativePath: relative(root, filePath).replace(/\\/g, "/"),
        content,
        size: st.size,
        truncated: buf.length > MAX_FILE_PREVIEW_BYTES,
        isBinary,
      });
      return;
    }

    if (pathname === "/api/git/diff" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId");
      const targetPath = url.searchParams.get("path")?.trim() || undefined;
      const slot = await this.resolveTargetSlot(sessionId);
      const root = this.getEffectiveRootForController(slot.controller);
      const repoInfo = inspectGitRepo(root);

      if (!repoInfo.isGitRepo) {
        sendJson(res, 200, {
          isGitRepo: false,
          branch: null,
          files: [],
          selectedPath: null,
          diff: "",
        });
        return;
      }

      const porcelain = this.tryGit(root, ["status", "--porcelain=v1", "-z", "-uall"]) ?? "";
      const files: Array<{ path: string; status: string }> = [];
      const tokens = porcelain.split("\0");
      for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (!token || token.length < 4) continue;
        const xy = token.slice(0, 2);
        const status = xy.trim() || "M";
        const filePath = token.slice(3);
        // Rename/copy entries in `-z` format carry an extra NUL-terminated original path token.
        if (xy.includes("R") || xy.includes("C")) {
          i++;
        }
        if (!filePath || filePath.endsWith("/")) continue;
        try {
          const abs = resolveScopedPath(filePath, root);
          if (existsSync(abs) && statSync(abs).isDirectory()) continue;
        } catch {
          // Deleted or outside-scope path: keep if non-directory
        }
        files.push({ path: filePath, status });
      }

      const selectedPath = targetPath ?? files[0]?.path ?? null;
      let diff = "";
      if (selectedPath) {
        const entry = files.find((f) => f.path === selectedPath);
        if (entry?.status === "??") {
          try {
            const abs = resolveScopedPath(selectedPath, root);
            if (existsSync(abs) && statSync(abs).isFile()) {
              const raw = readFileSync(abs);
              if (raw.includes(0)) {
                diff = `--- /dev/null\n+++ b/${selectedPath}\n@@ -0,0 +1 @@\n+[binary file: ${raw.length} bytes]`;
              } else {
                const lines = raw
                  .subarray(0, MAX_FILE_PREVIEW_BYTES)
                  .toString("utf8")
                  .split(/\r?\n/);
                diff = [
                  "--- /dev/null",
                  `+++ b/${selectedPath}`,
                  `@@ -0,0 +1,${lines.length} @@`,
                  ...lines.map((l) => `+${l}`),
                ].join("\n");
              }
            }
          } catch {
            diff = "";
          }
        } else {
          diff =
            this.tryGit(root, ["diff", "HEAD", "--", selectedPath]) ??
            this.tryGit(root, ["diff", "--", selectedPath]) ??
            "";
        }
      }

      sendJson(res, 200, {
        isGitRepo: true,
        branch: repoInfo.branch,
        files,
        selectedPath,
        diff,
      });
      return;
    }

    if (pathname === "/api/terminal/exec" && method === "POST") {
      const body = await readJsonBody(req);
      const command = typeof body.command === "string" ? body.command.trim() : "";
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      const timeoutRaw = typeof body.timeoutMs === "number" ? body.timeoutMs : 30_000;
      const timeoutMs = Math.max(1000, Math.min(120_000, Math.round(timeoutRaw)));
      if (!command) {
        throw new HttpError(400, "Missing non-empty 'command'");
      }

      const slot = await this.resolveTargetSlot(sessionId);
      const root = this.getEffectiveRootForController(slot.controller);
      const result = await this.runWorkspaceTerminalCommand({
        controller: slot.controller,
        command,
        cwd: root,
        timeoutMs,
      });
      sendJson(res, 200, result);
      return;
    }

    if (pathname === "/api/terminal/stream" && method === "POST") {
      const body = await readJsonBody(req);
      const command = typeof body.command === "string" ? body.command.trim() : "";
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      const timeoutRaw = typeof body.timeoutMs === "number" ? body.timeoutMs : 300_000;
      const timeoutMs = Math.max(1000, Math.min(600_000, Math.round(timeoutRaw)));
      if (!command) {
        throw new HttpError(400, "Missing non-empty 'command'");
      }

      const slot = await this.resolveTargetSlot(sessionId);
      const cwd = this.getEffectiveRootForController(slot.controller);
      const externalWhitelist = [
        ...(slot.controller.config.permissions.allowedExternalRoots ?? []),
        ...this.listTemporaryExternalPaths(slot.controller),
      ];
      const effectiveSandbox = mergeSandboxReadOnlyPaths(
        slot.controller.config.sandbox,
        externalWhitelist,
      );
      const spec = wrapCommandWithSandbox(command, cwd, effectiveSandbox);
      const seccompFd = spec.seccompBpf ? openSeccompFilterFd(spec.seccompBpf) : undefined;

      const runId = `term_${randomUUID().slice(0, 8)}`;
      const startedAt = Date.now();

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });

      const writeEvent = (eventName: string, payload: unknown) => {
        if (res.writableEnded || res.destroyed) return;
        try {
          res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
        } catch {
          // ignore broken pipe
        }
      };

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(spec.file, spec.args, {
          cwd: spec.cwd ?? cwd,
          env: spec.env ?? { ...process.env, PAGER: "cat" },
          stdio:
            seccompFd !== undefined
              ? ["pipe", "pipe", "pipe", seccompFd]
              : ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        closeFdSafely(seccompFd);
        spec.cleanup?.();
        writeEvent("exit", {
          runId,
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          timedOut: false,
          truncated: false,
          error: err instanceof Error ? err.message : String(err),
        });
        res.end();
        return;
      } finally {
        closeFdSafely(seccompFd);
      }

      let finished = false;
      let timedOut = false;
      let truncated = false;
      let totalChars = 0;

      const killChild = () => {
        if (finished) return;
        if (process.platform === "win32" && child.pid) {
          try {
            spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
            });
          } catch {
            child.kill();
          }
        } else {
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
      };

      this.activeTerminalRuns.set(runId, { child, kill: killChild });
      writeEvent("start", { runId, command, cwd });

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutMs);

      const handleChunk = (stream: "stdout" | "stderr", chunk: Buffer) => {
        if (truncated) return;
        const text =
          stream === "stderr"
            ? cleanPowerShellClixml(chunk.toString("utf8"))
            : chunk.toString("utf8");
        if (!text) return;
        if (totalChars + text.length > MAX_TERMINAL_OUTPUT_CHARS) {
          const slice = text.slice(0, Math.max(0, MAX_TERMINAL_OUTPUT_CHARS - totalChars));
          if (slice) writeEvent("chunk", { runId, stream, data: slice });
          writeEvent("chunk", { runId, stream, data: "\n[output truncated]" });
          truncated = true;
          return;
        }
        totalChars += text.length;
        writeEvent("chunk", { runId, stream, data: text });
      };

      child.stdout?.on("data", (chunk: Buffer) => handleChunk("stdout", chunk));
      child.stderr?.on("data", (chunk: Buffer) => handleChunk("stderr", chunk));

      const finalize = (exitCode: number, error?: string) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        spec.cleanup?.();
        this.activeTerminalRuns.delete(runId);
        writeEvent("exit", {
          runId,
          exitCode,
          durationMs: Date.now() - startedAt,
          timedOut,
          truncated,
          ...(error ? { error } : {}),
        });
        if (!res.writableEnded) {
          res.end();
        }
      };

      child.on("close", (code) => {
        finalize(code ?? (timedOut ? 124 : 1));
      });

      child.on("error", (err) => {
        finalize(1, err.message);
      });

      res.on("close", () => {
        if (!finished) {
          killChild();
          this.activeTerminalRuns.delete(runId);
          clearTimeout(timer);
          finished = true;
        }
      });

      return;
    }

    if (pathname === "/api/terminal/kill" && method === "POST") {
      const body = await readJsonBody(req);
      const runId = typeof body.runId === "string" ? body.runId.trim() : "";
      if (!runId) {
        throw new HttpError(400, "Missing 'runId'");
      }
      const run = this.activeTerminalRuns.get(runId);
      if (run) {
        run.kill();
        sendJson(res, 200, { ok: true, killed: true });
      } else {
        sendJson(res, 200, { ok: true, killed: false });
      }
      return;
    }

    if (pathname === "/api/terminal/stdin" && method === "POST") {
      const body = await readJsonBody(req);
      const runId = typeof body.runId === "string" ? body.runId.trim() : "";
      const data = typeof body.data === "string" ? body.data : "";
      if (!runId) {
        throw new HttpError(400, "Missing 'runId'");
      }
      const run = this.activeTerminalRuns.get(runId);
      if (!run || !run.child.stdin || run.child.stdin.destroyed) {
        throw new HttpError(404, `Active terminal process "${runId}" not found`);
      }
      run.child.stdin.write(data);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/api/fs/dirs" && method === "GET") {
      const rawPath =
        url.searchParams.get("path")?.trim() ||
        this.getActiveControllerOrNull()?.getWorkspaceRoot() ||
        homedir();
      const showHidden = url.searchParams.get("hidden") === "true";
      const targetDir = this.expandUserPath(rawPath);
      if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
        throw new HttpError(400, `Directory does not exist: ${targetDir}`);
      }
      const entries = readdirSync(targetDir, { withFileTypes: true });
      const dirs = entries
        .filter((e) => e.isDirectory() && (showHidden || !e.name.startsWith(".")))
        .map((e) => ({ name: e.name, path: join(targetDir, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const parent = dirname(targetDir);
      sendJson(res, 200, {
        currentPath: targetDir,
        parentPath: parent !== targetDir ? parent : null,
        dirs,
      });
      return;
    }

    if (pathname === "/api/slash-hints" && method === "GET") {
      const controller = this.getActiveController();
      const q = url.searchParams.get("q") ?? "/";
      const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "12", 10);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 30) : 12;
      const hintLocale =
        normalizeLocale(url.searchParams.get("lang") ?? url.searchParams.get("locale")) ??
        controller.getLocale();
      const result = getSlashSuggestions(
        q,
        controller.listCommands(),
        controller.listProviders(),
        limit,
        hintLocale,
      );
      const items = result.items.filter((item) => item.label !== "/exit");
      sendJson(res, 200, {
        items,
        totalMatched:
          items.length < result.items.length ? result.totalMatched - 1 : result.totalMatched,
      });
      return;
    }

    if (pathname === "/api/file-hints" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId");
      const slot = await this.resolveTargetSlot(sessionId);
      const root = this.getEffectiveRootForController(slot.controller);
      const q = url.searchParams.get("q") ?? "";
      const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "15", 10);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 50) : 15;
      const hintLocale =
        normalizeLocale(url.searchParams.get("lang") ?? url.searchParams.get("locale")) ??
        slot.controller.getLocale();
      const result = searchWorkspaceMentions(q, root, limit, hintLocale);
      sendJson(res, 200, result);
      return;
    }

    if (pathname === "/api/prompt" && method === "POST") {
      const body = await readJsonBody(req);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      const images = this.parsePromptImages(body.images);
      const files = this.parsePromptFiles(body.files);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      if (!text && (!images || images.length === 0) && (!files || files.length === 0)) {
        throw new HttpError(400, "Missing non-empty 'text', 'images', or 'files'");
      }

      const slot = await this.resolveTargetSlot(sessionId);

      let promptText = text;
      let metadata: Record<string, unknown> | undefined;
      if (files && files.length > 0) {
        const staged = this.stagePromptFiles(slot, files);
        promptText = this.buildPromptWithFiles(text, staged);
        metadata = {
          displayText: text,
          attachments: staged.map(({ name, mediaType, size, path }) => ({
            name,
            mediaType,
            size,
            path,
          })),
        };
      }

      if (this.isSlotRunning(slot)) {
        slot.controller.followUp(
          promptText || (images && images.length > 0 ? "[image attached]" : "[file attached]"),
          metadata,
        );
        sendJson(res, 202, { ok: true, queued: "follow_up", sessionId: slot.sessionId });
        return;
      }

      const run = slot.controller
        .prompt(promptText, images, metadata)
        .catch((err) => {
          const errorEvent: AgentEvent = {
            type: "error",
            sessionId: slot.sessionId,
            error: err instanceof Error ? err.message : String(err),
            recoverable: true,
            timestamp: new Date().toISOString(),
          };
          this.broadcastSse("agent_event", errorEvent);
        })
        .finally(() => {
          slot.runningPrompt = null;
          this.broadcastSse("state_changed", {
            reason: "prompt_finished",
            sessionId: slot.sessionId,
          });
          void this.drainPendingAutoPrompts(slot);
        });

      slot.runningPrompt = run;
      sendJson(res, 202, { ok: true, queued: "prompt", sessionId: slot.sessionId });
      return;
    }

    if (pathname === "/api/steer" && method === "POST") {
      const body = await readJsonBody(req);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      if (!text) throw new HttpError(400, "Missing non-empty 'text'");
      const slot = await this.resolveTargetSlot(sessionId);
      slot.controller.steer(text);
      sendJson(res, 200, { ok: true, sessionId: slot.sessionId });
      return;
    }

    if (pathname === "/api/follow-up" && method === "POST") {
      const body = await readJsonBody(req);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      if (!text) throw new HttpError(400, "Missing non-empty 'text'");
      const slot = await this.resolveTargetSlot(sessionId);
      slot.controller.followUp(text);
      sendJson(res, 200, { ok: true, sessionId: slot.sessionId });
      return;
    }

    if (pathname === "/api/abort" && method === "POST") {
      const body = await readJsonBody(req);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      const slot = await this.resolveTargetSlot(sessionId);
      this.denyPendingApprovals(slot.sessionId);
      this.cancelPendingQuestions(slot.sessionId);
      this.cancelPendingInteractiveUIs(slot.sessionId);
      slot.controller.abort();
      sendJson(res, 200, { ok: true, sessionId: slot.sessionId });
      return;
    }

    if (pathname === "/api/command" && method === "POST") {
      const body = await readJsonBody(req);
      const line = typeof body.line === "string" ? body.line.trim() : "";
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      if (!line.startsWith("/")) {
        throw new HttpError(400, "Command must start with '/'");
      }
      const slot = await this.resolveTargetSlot(sessionId);
      const output: string[] = [];
      const handled = await slot.controller.runCommand(line, (msg) => {
        output.push(msg);
      });
      this.broadcastSse("state_changed", { reason: "command", line, sessionId: slot.sessionId });
      sendJson(res, 200, { handled, output });
      return;
    }

    if (pathname === "/api/sessions" && method === "POST") {
      const body = await readJsonBody(req);
      const title =
        typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined;
      const workspaceId =
        typeof body.workspaceId === "string" && body.workspaceId.trim()
          ? body.workspaceId.trim()
          : undefined;
      const workspaceRoot =
        typeof body.workspaceRoot === "string" && body.workspaceRoot.trim()
          ? body.workspaceRoot.trim()
          : undefined;
      const useWorktree = Boolean(body.useWorktree);
      const worktreeBranch =
        typeof body.worktreeBranch === "string" && body.worktreeBranch.trim()
          ? body.worktreeBranch.trim()
          : undefined;
      const switchTo = body.switchTo !== false;

      const entry = await this.resolveWorkspaceEntryByIdOrRoot({ workspaceId, workspaceRoot });
      let session: SessionRecord;

      if (entry.container) {
        let wtPath: string | null = null;
        let wtBranch: string | null = null;
        if (useWorktree) {
          const wt = createGitWorktree({
            repoRoot: entry.workspaceRoot,
            worktreesBaseDir: join(entry.container.workspace.workspaceDataDir, "worktrees"),
            label: title || "session",
            branch: worktreeBranch,
          });
          wtPath = wt.path;
          wtBranch = wt.branch;
        }

        const activeCtrl = this.getActiveController();
        const activeInfo = activeCtrl.getSessionInfo();
        const sameWorkspace = activeInfo.workspaceId === entry.workspaceId;
        const provider = sameWorkspace
          ? activeInfo.provider
          : entry.container.config.defaultProvider;
        const model = sameWorkspace ? activeInfo.model : entry.container.config.defaultModel;

        session = entry.container.repo.createSession({
          title,
          provider,
          model,
          worktreePath: wtPath,
          worktreeBranch: wtBranch,
        });

        const runtime = await SessionRuntime.fromContainer(entry.container, {
          sessionId: session.sessionId,
          ownsContainer: false,
        });
        runtime.setLocale(activeCtrl.getLocale());
        runtime.setPermissionMode(activeCtrl.getPermissionMode());
        runtime.setThinkingLevel(activeCtrl.getThinkingLevel());
        this.registerSessionSlot(runtime, true);
      } else if (entry.fallbackController) {
        session = entry.fallbackController.createNewSession(title, {
          useWorktree,
          worktreeBranch,
        });
        this.registerSessionSlot(entry.fallbackController, false);
      } else {
        throw new HttpError(500, "Workspace entry has no controller or container");
      }

      if (switchTo) {
        this.activeWorkspaceId = entry.workspaceId;
        this.activeSessionId = session.sessionId;
      }

      this.broadcastSse("state_changed", {
        reason: "session_created",
        sessionId: session.sessionId,
        workspaceId: entry.workspaceId,
      });
      sendJson(res, 201, { session });
      return;
    }

    if (pathname === "/api/sessions/switch" && method === "POST") {
      const body = await readJsonBody(req);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
      const workspaceId =
        typeof body.workspaceId === "string" && body.workspaceId.trim()
          ? body.workspaceId.trim()
          : undefined;
      const workspaceRoot =
        typeof body.workspaceRoot === "string" && body.workspaceRoot.trim()
          ? body.workspaceRoot.trim()
          : undefined;
      if (!sessionId) throw new HttpError(400, "Missing 'sessionId'");

      const wasCached = this.sessionSlots.has(sessionId);
      const slot = await this.getOrCreateSessionSlot(sessionId, { workspaceId, workspaceRoot });
      this.activeWorkspaceId = slot.workspaceId;
      this.activeSessionId = slot.sessionId;
      const session = slot.controller.getSessionInfo();
      if (wasCached && isSessionRuntime(slot.controller)) {
        await slot.controller.pluginHost.emitSessionStart({
          sessionId: session.sessionId,
          workspaceId: session.workspaceId,
        });
      }
      const state = await this.buildStateSnapshot(slot.sessionId);

      this.broadcastSse("state_changed", {
        reason: "session_switched",
        sessionId: session.sessionId,
        workspaceId: session.workspaceId,
      });
      sendJson(res, 200, { session, state });
      return;
    }

    if (pathname === "/api/sessions/fork" && method === "POST") {
      const body = await readJsonBody(req);
      const title =
        typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined;
      const sourceSessionId =
        typeof body.sessionId === "string" && body.sessionId.trim()
          ? body.sessionId.trim()
          : undefined;
      const slot = await this.resolveTargetSlot(sourceSessionId);
      const entry = this.workspaceEntries.get(slot.workspaceId);

      let forked: SessionRecord;
      if (entry?.container) {
        const info = slot.controller.getSessionInfo();
        forked = entry.container.repo.forkSession({
          sourceSessionId: info.sessionId,
          title,
          provider: info.provider,
          model: info.model,
        });
        const runtime = await SessionRuntime.fromContainer(entry.container, {
          sessionId: forked.sessionId,
          ownsContainer: false,
        });
        runtime.setLocale(slot.controller.getLocale());
        runtime.setPermissionMode(slot.controller.getPermissionMode());
        runtime.setThinkingLevel(slot.controller.getThinkingLevel());
        this.registerSessionSlot(runtime, true);
      } else {
        forked = slot.controller.forkCurrentSession(title);
      }

      this.activeWorkspaceId = forked.workspaceId;
      this.activeSessionId = forked.sessionId;

      this.broadcastSse("state_changed", {
        reason: "session_forked",
        sessionId: forked.sessionId,
        workspaceId: forked.workspaceId,
      });
      sendJson(res, 201, { session: forked });
      return;
    }

    if (pathname === "/api/sessions/trash/restore-all" && method === "POST") {
      let restoredCount = 0;
      for (const store of this.getAllSqlites()) {
        restoredCount += store.restoreAllTrashedSessions();
      }
      this.broadcastSse("state_changed", {
        reason: "trash_restored",
        restoredCount,
      });
      sendJson(res, 200, { restoredCount });
      return;
    }

    if (pathname === "/api/sessions/trash" && method === "DELETE") {
      const seen = new Set<string>();
      const trashedSessions: SessionRecord[] = [];
      for (const store of this.getAllSqlites()) {
        for (const s of store.listTrashedSessions(undefined, 10_000)) {
          if (!seen.has(s.sessionId)) {
            seen.add(s.sessionId);
            trashedSessions.push(s);
          }
        }
      }

      const deletedSessionIds: string[] = [];
      const skippedSessionIds: string[] = [];
      for (const s of trashedSessions) {
        const loadedSlot = this.sessionSlots.get(s.sessionId);
        if (loadedSlot && this.isSlotRunning(loadedSlot)) {
          skippedSessionIds.push(s.sessionId);
          continue;
        }
        try {
          const deleted = await this.permanentlyDeleteSession(s.sessionId);
          if (deleted) {
            deletedSessionIds.push(s.sessionId);
          }
        } catch {
          skippedSessionIds.push(s.sessionId);
        }
      }

      this.broadcastSse("state_changed", {
        reason: "trash_emptied",
        deletedSessionIds,
      });
      sendJson(res, 200, {
        deletedSessionIds,
        skippedSessionIds,
        activeSession: this.getActiveControllerOrNull()?.getSessionInfo() ?? null,
      });
      return;
    }

    const sessionTrashMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/trash$/);
    if (sessionTrashMatch?.[1] && method === "POST") {
      const sessionId = decodeURIComponent(sessionTrashMatch[1]);
      let record: SessionRecord | null = null;
      let updated = false;
      for (const store of this.getAllSqlites()) {
        const found = store.getSession(sessionId);
        if (found) {
          record = found;
          updated = store.setSessionTrashed(sessionId, true, found.workspaceId);
          break;
        }
      }
      if (!updated || !record) {
        throw new HttpError(404, `Session "${sessionId}" not found`);
      }

      if (this.activeSessionId === sessionId) {
        const entry = await this.resolveWorkspaceEntryByIdOrRoot({
          workspaceId: record.workspaceId,
        });
        await this.ensureActiveSessionNot(sessionId, entry);
      }

      this.broadcastSse("state_changed", {
        reason: "session_trashed",
        sessionId,
      });
      sendJson(res, 200, {
        trashed: true,
        sessionId,
        activeSession: this.getActiveControllerOrNull()?.getSessionInfo() ?? null,
      });
      return;
    }

    const sessionRestoreMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/restore$/);
    if (sessionRestoreMatch?.[1] && method === "POST") {
      const sessionId = decodeURIComponent(sessionRestoreMatch[1]);
      let updated = false;
      for (const store of this.getAllSqlites()) {
        const found = store.getSession(sessionId);
        if (found) {
          updated = store.setSessionTrashed(sessionId, false, found.workspaceId);
          break;
        }
      }
      if (!updated) {
        throw new HttpError(404, `Session "${sessionId}" not found`);
      }

      this.broadcastSse("state_changed", {
        reason: "session_restored",
        sessionId,
      });
      sendJson(res, 200, {
        restored: true,
        sessionId,
      });
      return;
    }

    const sessionDeleteMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (sessionDeleteMatch?.[1] && method === "DELETE") {
      const sessionId = decodeURIComponent(sessionDeleteMatch[1]);
      const deleted = await this.permanentlyDeleteSession(sessionId);
      if (!deleted) {
        throw new HttpError(404, `Session "${sessionId}" not found`);
      }

      this.broadcastSse("state_changed", {
        reason: "session_deleted",
        sessionId,
      });
      sendJson(res, 200, {
        deleted: true,
        sessionId,
        activeSession: this.getActiveController().getSessionInfo(),
      });
      return;
    }

    // --- Git Worktree Management APIs ---

    if (pathname === "/api/worktrees" && method === "GET") {
      const workspaceId = url.searchParams.get("workspaceId") || this.activeWorkspaceId;
      const entry = await this.resolveWorkspaceEntryByIdOrRoot({ workspaceId });
      const repoInfo = inspectGitRepo(entry.workspaceRoot);
      const worktrees: WorktreeListItem[] = listGitWorktrees(entry.workspaceRoot);
      const sessions = entry.container
        ? entry.container.repo.listSessions(50)
        : (this.getSharedSqlite()?.listSessions(entry.workspaceId, 50) ?? []);
      const sessionWorktrees = sessions
        .filter((s) => Boolean(s.worktreePath))
        .map((s) => ({
          sessionId: s.sessionId,
          title: s.title,
          role: s.role,
          branch: s.worktreeBranch ?? null,
          status: s.worktreePath ? getWorktreeStatus(s.worktreePath, repoInfo.branch) : null,
        }));
      sendJson(res, 200, {
        workspaceId: entry.workspaceId,
        workspaceRoot: entry.workspaceRoot,
        repoInfo,
        worktrees,
        sessionWorktrees,
      });
      return;
    }

    if (pathname === "/api/worktrees/merge" && method === "POST") {
      const body = await readJsonBody(req);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
      const removeAfterMerge = Boolean(body.removeAfterMerge);
      const deleteBranch = Boolean(body.deleteBranch);
      if (!sessionId) throw new HttpError(400, "Missing 'sessionId'");

      const loadedSlot = this.sessionSlots.get(sessionId);
      if (loadedSlot && this.isSlotRunning(loadedSlot)) {
        throw new HttpError(409, "Cannot merge worktree while its session is running");
      }

      const sqlite = this.getSharedSqlite();
      const record = sqlite?.getSession(sessionId) ?? null;
      if (!record?.worktreeBranch || !record.worktreePath) {
        throw new HttpError(404, `Session "${sessionId}" does not have an active git worktree`);
      }

      const entry = await this.resolveWorkspaceEntryByIdOrRoot({ workspaceId: record.workspaceId });

      // Self-check merge gate: refuse to merge a branch that does not pass the
      // workspace verification suite, so "isolated to a worktree" also means "verified".
      const selfCheckConfig = entry.container?.config.selfCheck;
      const skipVerify = Boolean(body.skipVerify) || url.searchParams.get("skipVerify") === "true";
      const gateEnabled =
        !skipVerify &&
        Boolean(selfCheckConfig?.enabled) &&
        Boolean(selfCheckConfig?.requireForMerge);

      // The gate has two tiers: a cheap deterministic self-check (build/lint/test), and an
      // optional behavioural eval suite. The self-check runs first so a broken build fails fast
      // without spending tokens on tasks that cannot pass anyway.
      const evalsConfig = entry.container?.config.evals;
      const evalGateEnabled =
        !skipVerify &&
        Boolean(evalsConfig?.enabled) &&
        Boolean(evalsConfig?.requireForMerge) &&
        (evalsConfig?.suites.length ?? 0) > 0;
      const anyGate = gateEnabled || evalGateEnabled;

      let gateSummary: string | undefined;
      let gateReport: Record<string, unknown> | undefined;
      let evalGateReport: Record<string, unknown> | undefined;
      let gateRefused = false;

      const result = await mergeGitWorktree(entry.workspaceRoot, record.worktreeBranch, {
        verify: anyGate
          ? async (ctx) => {
              const checkRoot = ctx.worktreePath ?? entry.workspaceRoot;
              const sections: string[] = [];

              if (gateEnabled && selfCheckConfig) {
                const report = await runSelfCheck({
                  workspaceRoot: checkRoot,
                  commands: selfCheckConfig.commands,
                  timeoutMs: selfCheckConfig.timeoutMs,
                  autoInstall: selfCheckConfig.autoInstall,
                  stopOnFirstFailure: selfCheckConfig.stopOnFirstFailure,
                  failOnMissingChecks: selfCheckConfig.failOnMissingChecks,
                });
                const summary = formatSelfCheckReport(report);
                sections.push(summary);
                gateSummary = summary;
                gateReport = {
                  passed: report.passed,
                  reason: report.reason,
                  failedStepIds: report.failedStepIds,
                  durationMs: report.durationMs,
                  steps: report.steps.map((step) => ({
                    id: step.id,
                    passed: step.passed,
                    exitCode: step.exitCode,
                    durationMs: step.durationMs,
                    timedOut: step.timedOut,
                  })),
                };
                if (!report.passed) {
                  gateRefused = true;
                  // Stop here: fail the gate before spending tokens on the eval suite.
                  return { ok: false, summary: sections.join("\n\n") };
                }
              }

              if (evalGateEnabled && evalsConfig && entry.container) {
                let provider: ReturnType<typeof entry.container.providerRegistry.get> | null = null;
                try {
                  provider = entry.container.providerRegistry.get(
                    entry.container.config.defaultProvider,
                  );
                } catch {
                  provider = null;
                }
                if (!provider) {
                  gateRefused = true;
                  return {
                    ok: false,
                    summary: [
                      ...sections,
                      `Eval gate could not run: provider "${entry.container.config.defaultProvider}" is not available.`,
                    ].join("\n\n"),
                  };
                }

                const evalGate = await runEvalGate({
                  root: checkRoot,
                  suites: evalsConfig.suites,
                  provider,
                  providerName: entry.container.config.defaultProvider,
                  model: entry.container.config.defaultModel || undefined,
                  config: entry.container.config,
                  minPassRate: evalsConfig.minPassRate,
                  outputDir: evalsConfig.outputDir
                    ? resolve(checkRoot, evalsConfig.outputDir)
                    : undefined,
                });
                sections.push(evalGate.summary);
                evalGateReport = {
                  ok: evalGate.ok,
                  passRate: evalGate.passRate,
                  minPassRate: evalGate.minPassRate,
                  suites: evalGate.suites.map((suite) => ({
                    suite: suite.suite,
                    passRate: suite.passRate,
                    passed: suite.passed,
                    failed: suite.failed,
                    skipped: suite.skipped,
                    failedTaskIds: suite.failedTaskIds,
                    error: suite.error,
                  })),
                };
                if (!evalGate.ok) {
                  gateRefused = true;
                  return { ok: false, summary: sections.join("\n\n") };
                }
              }

              return {
                ok: true,
                summary: sections.length > 0 ? sections.join("\n\n") : "gate passed",
              };
            }
          : undefined,
      }).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        // A refused gate is a conflict, not a server fault.
        if (gateRefused) {
          throw new HttpError(409, message);
        }
        throw err;
      });

      if (removeAfterMerge) {
        removeGitWorktree(entry.workspaceRoot, record.worktreePath, {
          branch: record.worktreeBranch,
          deleteBranch,
        });
        entry.container?.repo.updateSessionWorktree(sessionId, null, null);
      }

      this.broadcastSse("state_changed", {
        reason: "worktree_merged",
        sessionId,
        branch: record.worktreeBranch,
      });
      sendJson(res, 200, {
        ...result,
        removed: removeAfterMerge,
        gate: gateReport,
        evalGate: evalGateReport,
        gateSummary,
      });
      return;
    }

    const worktreeDeleteMatch = pathname.match(/^\/api\/worktrees\/([^/]+)$/);
    if (worktreeDeleteMatch?.[1] && method === "DELETE") {
      const sessionId = decodeURIComponent(worktreeDeleteMatch[1]);
      const deleteBranch = url.searchParams.get("deleteBranch") === "true";

      const loadedSlot = this.sessionSlots.get(sessionId);
      if (loadedSlot && this.isSlotRunning(loadedSlot)) {
        throw new HttpError(409, "Cannot remove worktree while its session is running");
      }

      const sqlite = this.getSharedSqlite();
      const record = sqlite?.getSession(sessionId) ?? null;
      if (!record?.worktreePath) {
        throw new HttpError(404, `Session "${sessionId}" does not have an active git worktree`);
      }

      const entry = await this.resolveWorkspaceEntryByIdOrRoot({ workspaceId: record.workspaceId });
      removeGitWorktree(entry.workspaceRoot, record.worktreePath, {
        branch: record.worktreeBranch,
        deleteBranch,
      });
      entry.container?.repo.updateSessionWorktree(sessionId, null, null);

      this.broadcastSse("state_changed", {
        reason: "worktree_removed",
        sessionId,
      });
      sendJson(res, 200, { ok: true, sessionId });
      return;
    }

    if (pathname === "/api/compact" && method === "POST") {
      const body = await readJsonBody(req);
      const instructions =
        typeof body.instructions === "string" && body.instructions.trim()
          ? body.instructions.trim()
          : undefined;
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      const slot = await this.resolveTargetSlot(sessionId);
      const result = await slot.controller.compact(instructions);
      this.broadcastSse("state_changed", { reason: "compacted", sessionId: slot.sessionId });
      sendJson(res, 200, result);
      return;
    }

    if (pathname === "/api/checkpoints/undo" && method === "POST") {
      const body = await readJsonBody(req);
      const checkpointId =
        typeof body.checkpointId === "string" && body.checkpointId.trim()
          ? body.checkpointId.trim()
          : undefined;
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      const slot = await this.resolveTargetSlot(sessionId);
      try {
        const result = slot.controller.undoCheckpoint(checkpointId);
        this.broadcastSse("state_changed", {
          reason: "checkpoint_undone",
          sessionId: slot.sessionId,
        });
        sendJson(res, 200, {
          ok: true,
          result,
          checkpoints: slot.controller.listCheckpoints(),
        });
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (pathname === "/api/checkpoints/clear" && method === "POST") {
      const body = await readJsonBody(req);
      const checkpointId =
        typeof body.checkpointId === "string" && body.checkpointId.trim()
          ? body.checkpointId.trim()
          : undefined;
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      const slot = await this.resolveTargetSlot(sessionId);
      slot.controller.clearCheckpoints?.(checkpointId);
      this.broadcastSse("state_changed", {
        reason: "checkpoints_cleared",
        sessionId: slot.sessionId,
      });
      sendJson(res, 200, {
        ok: true,
        checkpoints: slot.controller.listCheckpoints(),
      });
      return;
    }

    if (pathname === "/api/background-processes/output" && method === "GET") {
      const id = url.searchParams.get("id")?.trim();
      if (!id) {
        throw new HttpError(400, "Missing background process id");
      }
      const sessionId = url.searchParams.get("sessionId")?.trim() || undefined;
      const slot = await this.resolveTargetSlot(sessionId);
      if (!slot.controller.readBackgroundProcessOutput) {
        throw new HttpError(400, "Background process inspection is not supported");
      }
      try {
        const result = await slot.controller.readBackgroundProcessOutput(id, { fromStart: true });
        sendJson(res, 200, result);
      } catch (err) {
        throw new HttpError(404, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (pathname === "/api/background-processes/stop" && method === "POST") {
      const body = await readJsonBody(req);
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) {
        throw new HttpError(400, "Missing background process id");
      }
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      const slot = await this.resolveTargetSlot(sessionId);
      if (!slot.controller.stopBackgroundProcess) {
        throw new HttpError(400, "Background process stop is not supported");
      }
      try {
        const snapshot = await slot.controller.stopBackgroundProcess(id);
        sendJson(res, 200, {
          ok: true,
          snapshot,
          backgroundProcesses: slot.controller.listBackgroundProcesses?.() ?? [],
        });
      } catch (err) {
        throw new HttpError(404, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (pathname === "/api/models" && method === "GET") {
      const controller = this.getActiveController();
      const provider = url.searchParams.get("provider") || undefined;
      const fetchRemote = url.searchParams.get("remote") === "true";
      const models = await this.listGuiModels(controller, {
        provider,
        fetchRemote,
      });
      sendJson(res, 200, { models });
      return;
    }

    if (pathname === "/api/model" && method === "POST") {
      const body = await readJsonBody(req);
      const provider = typeof body.provider === "string" ? body.provider.trim() : "";
      const model = typeof body.model === "string" ? body.model.trim() : "";
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      if (!provider || !model) {
        throw new HttpError(400, "Both 'provider' and 'model' are required");
      }
      const slot = await this.resolveTargetSlot(sessionId);
      slot.controller.setModel(provider, model);
      this.broadcastSse("state_changed", {
        reason: "model_changed",
        provider,
        model,
        sessionId: slot.sessionId,
      });
      sendJson(res, 200, { provider, model });
      return;
    }

    if (pathname === "/api/thinking" && method === "POST") {
      const body = await readJsonBody(req);
      const level = typeof body.level === "string" ? body.level.trim().toLowerCase() : "";
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      if (!THINKING_LEVELS.includes(level as ThinkingLevel)) {
        throw new HttpError(
          400,
          `Invalid thinking level "${level}". Expected one of: ${THINKING_LEVELS.join(", ")}`,
        );
      }
      const slot = await this.resolveTargetSlot(sessionId);
      slot.controller.setThinkingLevel(level as ThinkingLevel);
      this.broadcastSse("state_changed", {
        reason: "thinking_changed",
        level,
        sessionId: slot.sessionId,
      });
      sendJson(res, 200, { level });
      return;
    }

    if (pathname === "/api/permission-mode" && method === "POST") {
      const body = await readJsonBody(req);
      const raw = typeof body.mode === "string" ? body.mode : "";
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      const mode = normalizePermissionMode(raw);
      if (!mode) {
        throw new HttpError(
          400,
          `Invalid permission mode "${raw}". Expected one of: ${PERMISSION_MODES.join(", ")}`,
        );
      }
      const slot = await this.resolveTargetSlot(sessionId);
      slot.controller.setPermissionMode(mode);
      this.broadcastSse("state_changed", {
        reason: "permission_mode_changed",
        mode,
        sessionId: slot.sessionId,
      });
      sendJson(res, 200, { mode, permissions: slot.controller.getEffectivePermissions() });
      return;
    }

    if (pathname === "/api/locale" && method === "POST") {
      const body = await readJsonBody(req);
      const raw = typeof body.locale === "string" ? body.locale : "";
      const locale = normalizeLocale(raw);
      if (!locale) {
        throw new HttpError(400, `Invalid locale "${raw}". Expected one of: ${LOCALES.join(", ")}`);
      }
      this.pendingLocale = locale;
      for (const slot of this.sessionSlots.values()) {
        slot.controller.setLocale(locale);
      }
      this.broadcastSse("state_changed", { reason: "locale_changed", locale });
      sendJson(res, 200, { locale });
      return;
    }

    if (pathname === "/api/skills/toggle" && method === "POST") {
      const body = await readJsonBody(req);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const active = Boolean(body.active);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      if (!name) throw new HttpError(400, "Missing skill 'name'");
      const slot = await this.resolveTargetSlot(sessionId);
      const sid = slot.controller.getSessionInfo().sessionId;
      if (active) {
        slot.controller.skills.activateForSession(sid, name);
      } else {
        slot.controller.skills.deactivateForSession(sid, name);
      }
      this.broadcastSse("state_changed", { reason: "skill_toggled", name, active });
      sendJson(res, 200, { name, active });
      return;
    }

    if (pathname.startsWith("/api/plugin-notifications/") && method === "DELETE") {
      const id = decodeURIComponent(pathname.slice("/api/plugin-notifications/".length));
      if (!id) throw new HttpError(400, "Missing notification id");
      const controller = this.getActiveController();
      const dismissed = controller.dismissPluginNotification?.(id) ?? false;
      sendJson(res, 200, { ok: true, id, dismissed });
      return;
    }

    if (
      pathname.startsWith("/api/plugin-panels/") &&
      pathname.endsWith("/action") &&
      method === "POST"
    ) {
      const panelId = decodeURIComponent(
        pathname.slice("/api/plugin-panels/".length, -"/action".length),
      );
      if (!panelId) throw new HttpError(400, "Missing plugin panel id");
      const body = await readJsonBody(req);
      const action = typeof body.action === "string" ? body.action.trim() : "";
      if (!action) throw new HttpError(400, "Panel 'action' is required");
      const payload =
        body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
          ? (body.payload as Record<string, unknown>)
          : undefined;
      const controller = this.getActiveController();
      if (!controller.invokePluginPanelAction) {
        throw new HttpError(400, "Plugin panel actions are not supported by this runtime");
      }
      try {
        const data = await controller.invokePluginPanelAction(panelId, action, payload);
        this.broadcastSse("state_changed", { reason: "plugin_panel_action", panelId, action });
        sendJson(res, 200, { ok: true, data });
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (pathname === "/api/mcp/reconnect" && method === "POST") {
      const body = await readJsonBody(req);
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined;
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      const slot = await this.resolveTargetSlot(sessionId);
      const controller = slot.controller;
      if (!controller.reconnectMcpServer) {
        throw new HttpError(400, "MCP reconnect is not supported by this runtime");
      }
      try {
        const mcpServers = await controller.reconnectMcpServer(name);
        this.broadcastSse("state_changed", {
          reason: "mcp_reconnected",
          name: name ?? null,
          sessionId: slot.sessionId,
        });
        sendJson(res, 200, { mcpServers });
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (pathname === "/api/skills/reload" && method === "POST") {
      const controller = this.getActiveController();
      const skills = controller.skills.reload();
      this.broadcastSse("state_changed", { reason: "skills_reloaded" });
      sendJson(res, 200, { count: skills.length });
      return;
    }

    if (pathname === "/api/session-messages" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId")?.trim() || undefined;
      const slot = await this.resolveTargetSlot(sessionId);
      const controller = slot.controller;
      if (!isSessionRuntime(controller)) {
        sendJson(res, 200, { messages: [] });
        return;
      }
      const session = controller.getSessionInfo();
      const unreadOnly = url.searchParams.get("unreadOnly") === "true";
      const fromSessionId = url.searchParams.get("fromSessionId")?.trim() || undefined;
      const topic = url.searchParams.get("topic")?.trim() || undefined;
      const limitRaw = Number(url.searchParams.get("limit"));
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 50;
      const messages = controller.messenger.listInbox({
        workspaceId: session.workspaceId,
        sessionId: session.sessionId,
        unreadOnly,
        fromSessionId,
        topic,
        limit,
      });
      sendJson(res, 200, { messages });
      return;
    }

    if (pathname === "/api/session-messages" && method === "POST") {
      const body = await readJsonBody(req);
      const fromSessionId =
        typeof body.fromSessionId === "string" ? body.fromSessionId.trim() : undefined;
      const toSessionId =
        typeof body.toSessionId === "string" ? body.toSessionId.trim() : undefined;
      const broadcast = Boolean(body.broadcast);
      const topic = typeof body.topic === "string" ? body.topic.trim() : undefined;
      const content = typeof body.content === "string" ? body.content.trim() : "";
      if (!content) {
        throw new HttpError(400, "Message 'content' cannot be empty");
      }
      if (!broadcast && !toSessionId) {
        throw new HttpError(400, "Either 'toSessionId' or 'broadcast: true' is required");
      }
      const slot = await this.resolveTargetSlot(fromSessionId);
      const controller = slot.controller;
      if (!isSessionRuntime(controller)) {
        throw new HttpError(400, "Cross-session messaging requires a SessionRuntime");
      }
      const session = controller.getSessionInfo();
      try {
        const message = controller.messenger.send({
          workspaceId: session.workspaceId,
          fromSessionId: session.sessionId,
          toSessionId: broadcast ? null : toSessionId,
          broadcast,
          topic,
          content,
        });
        this.broadcastSse("state_changed", {
          reason: "session_message",
          messageId: message.id,
          fromSessionId: message.fromSessionId,
          toSessionId: message.toSessionId,
        });
        sendJson(res, 201, { message });
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (pathname === "/api/memories/reorganize" && method === "POST") {
      const body = await readJsonBody(req);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
      const slot = await this.resolveTargetSlot(sessionId);
      const controller = slot.controller;
      if (!controller.reorganizeMemories) {
        throw new HttpError(400, "Memory reorganization is not supported by this runtime");
      }
      const result = await controller.reorganizeMemories();
      this.broadcastSse("state_changed", {
        reason: "memories_reorganized",
        sessionId: slot.sessionId,
      });
      sendJson(res, 200, result);
      return;
    }

    if (pathname === "/api/memories" && method === "GET") {
      const controller = this.getActiveController();
      const session = controller.getSessionInfo();
      const q = (url.searchParams.get("q") ?? "").trim();
      const scopeCtx = { workspaceId: session.workspaceId, sessionId: session.sessionId };
      const memories = q
        ? controller.memory.search(q, scopeCtx, { limit: 50 })
        : controller.memory.list(scopeCtx, { limit: 50 });
      sendJson(res, 200, { memories });
      return;
    }

    if (pathname === "/api/memories" && method === "POST") {
      const controller = this.getActiveController();
      const body = await readJsonBody(req);
      const scope = typeof body.scope === "string" ? body.scope.trim() : "workspace";
      const content = typeof body.content === "string" ? body.content.trim() : "";
      if (!VALID_MEMORY_SCOPES.has(scope)) {
        throw new HttpError(400, "Invalid memory scope. Expected: session, workspace, global");
      }
      if (!content) {
        throw new HttpError(400, "Memory content cannot be empty");
      }
      const category = typeof body.category === "string" ? body.category.trim() : "general";
      const importance =
        typeof body.importance === "number" && Number.isFinite(body.importance)
          ? Math.max(1, Math.min(5, Math.round(body.importance)))
          : 3;
      const tags = Array.isArray(body.tags)
        ? body.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        : [];
      const session = controller.getSessionInfo();
      const record = controller.memory.save(
        {
          scope: scope as MemoryScope,
          content,
          category,
          tags,
          importance,
        },
        { workspaceId: session.workspaceId, sessionId: session.sessionId },
      );
      this.broadcastSse("state_changed", { reason: "memory_saved", id: record.id });
      sendJson(res, 201, { memory: record });
      return;
    }

    if (pathname.startsWith("/api/memories/") && method === "DELETE") {
      const controller = this.getActiveController();
      const id = decodeURIComponent(pathname.slice("/api/memories/".length));
      if (!id) throw new HttpError(400, "Missing memory id");
      const session = controller.getSessionInfo();
      const deleted = controller.memory.delete(id, {
        workspaceId: session.workspaceId,
        sessionId: session.sessionId,
      });
      if (!deleted) {
        throw new HttpError(404, `Memory "${id}" not found`);
      }
      this.broadcastSse("state_changed", { reason: "memory_deleted", id });
      sendJson(res, 200, { ok: true, id });
      return;
    }

    if (pathname === "/api/external-paths" && method === "GET") {
      sendJson(res, 200, { paths: this.listTemporaryExternalPaths() });
      return;
    }

    if (pathname === "/api/external-paths" && method === "POST") {
      const body = await readJsonBody(req);
      const targetPath = typeof body.path === "string" ? body.path.trim() : "";
      if (!targetPath) {
        throw new HttpError(400, "Missing non-empty 'path'");
      }
      const canonical = this.addTemporaryExternalPathAll(targetPath);
      const paths = this.listTemporaryExternalPaths();
      this.broadcastSse("state_changed", { reason: "external_path_added", path: canonical });
      sendJson(res, 201, { path: canonical, paths });
      return;
    }

    if (pathname === "/api/external-paths" && method === "DELETE") {
      const targetPath = url.searchParams.get("path")?.trim() ?? "";
      if (!targetPath) {
        throw new HttpError(400, "Missing 'path' query parameter");
      }
      const removed = this.removeTemporaryExternalPathAll(targetPath);
      const paths = this.listTemporaryExternalPaths();
      this.broadcastSse("state_changed", { reason: "external_path_removed", path: targetPath });
      sendJson(res, 200, { removed, paths });
      return;
    }

    if (pathname.startsWith("/api/questions/") && method === "POST") {
      const id = decodeURIComponent(pathname.slice("/api/questions/".length));
      const entry = this.pendingQuestions.get(id);
      if (!entry) {
        throw new HttpError(404, `Pending question "${id}" not found`);
      }
      const body = await readJsonBody(req);
      const parsedAnswer = parseUserQuestionAnswer(entry.item.request, body);
      if (!parsedAnswer.ok) {
        throw new HttpError(400, parsedAnswer.error);
      }
      const response: UserQuestionResponse = parsedAnswer.response;
      this.resolvePendingQuestion(id, response);
      sendJson(res, 200, { ok: true, id, response });
      return;
    }

    if (pathname === "/api/interactive-ui/content" && method === "GET") {
      const targetPath = url.searchParams.get("path")?.trim() ?? "";
      if (!targetPath) {
        throw new HttpError(400, "Missing 'path' query parameter");
      }
      const sessionId = url.searchParams.get("sessionId");
      const slot = await this.resolveTargetSlot(sessionId);
      const root = this.getEffectiveRootForController(slot.controller);
      const extraRoots: string[] = [];
      if (isSessionRuntime(slot.controller)) {
        extraRoots.push(slot.controller.workspace.scratchRootDir);
        extraRoots.push(slot.controller.getWorkspaceRoot());
      }
      try {
        const loaded = loadInteractiveUIHtmlFromFile(targetPath, {
          workspaceRoot: root,
          extraAllowedRoots: extraRoots,
        });
        sendJson(res, 200, {
          html: loaded.html,
          resolvedPath: loaded.resolvedPath,
          inlinedAssets: loaded.inlinedAssets,
          skippedAssets: loaded.skippedAssets,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/escapes|outside|not allowed/i.test(message)) {
          throw new HttpError(403, message);
        }
        if (/ENOENT|no such file/i.test(message)) {
          throw new HttpError(404, message);
        }
        throw new HttpError(400, message);
      }
      return;
    }

    if (pathname.startsWith("/api/interactive-ui/") && method === "POST") {
      const id = decodeURIComponent(pathname.slice("/api/interactive-ui/".length));
      const entry = this.pendingInteractiveUIs.get(id);
      if (!entry) {
        throw new HttpError(404, `Pending interactive UI "${id}" not found`);
      }
      const body = await readJsonBody(req);
      const parsed = parseInteractiveUIResponse(body);
      if (!parsed.ok) {
        throw new HttpError(400, parsed.error);
      }
      const response: InteractiveUIResponse = parsed.response;
      this.resolvePendingInteractiveUI(id, response);
      sendJson(res, 200, { ok: true, id, response });
      return;
    }

    if (pathname.startsWith("/api/approvals/") && method === "POST") {
      const id = decodeURIComponent(pathname.slice("/api/approvals/".length));
      const entry = this.pendingApprovals.get(id);
      if (!entry) {
        throw new HttpError(404, `Pending approval "${id}" not found`);
      }
      const body = await readJsonBody(req);
      const decision = typeof body.decision === "string" ? body.decision.trim() : "";
      const whitelistPath =
        typeof body.whitelistPath === "string" && body.whitelistPath.trim()
          ? body.whitelistPath.trim()
          : undefined;
      if (!VALID_DECISIONS.has(decision)) {
        throw new HttpError(400, "Invalid decision. Expected: allow, allow_session, deny");
      }
      if (whitelistPath && decision !== "deny") {
        this.addTemporaryExternalPathAll(whitelistPath);
        this.broadcastSse("state_changed", {
          reason: "external_path_added",
          path: whitelistPath,
        });
      }
      this.resolvePendingApproval(id, decision as ToolApprovalDecision);
      sendJson(res, 200, { ok: true, id, decision });
      return;
    }

    sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
  }

  private serveStaticAsset(pathname: string, headOnly: boolean, res: ServerResponse): void {
    const indexPath = resolve(this.staticDir, "index.html");
    if (!existsSync(indexPath)) {
      const fallback = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>acode GUI — Assets Not Built</title></head>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:64px auto;padding:0 20px;line-height:1.6;">
  <h1>acode GUI assets not found</h1>
  <p>Run <code>pnpm build:gui</code> (or <code>pnpm build</code>) to compile the Web UI into <code>dist/ui/gui/public/</code>, then refresh this page.</p>
</body>
</html>`;
      res.writeHead(503, { "Content-Type": "text/html; charset=utf-8" });
      res.end(headOnly ? undefined : fallback);
      return;
    }

    const decodedPath = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
    const relativePath = decodedPath.replace(/^\/+/, "");
    const candidate = resolve(this.staticDir, relativePath);

    const normalizedRoot = this.staticDir.endsWith(sep)
      ? this.staticDir
      : `${this.staticDir}${sep}`;
    let filePath = indexPath;
    if (
      (candidate === this.staticDir || candidate.startsWith(normalizedRoot)) &&
      existsSync(candidate) &&
      statSync(candidate).isFile()
    ) {
      filePath = candidate;
    }

    const ext = extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";

    if (filePath === indexPath) {
      let html = readFileSync(indexPath, "utf8");
      if (this.requireAuth) {
        const metaTag = `<meta name="acode-token" content="${escapeHtmlAttr(this.authToken)}" />`;
        html = html.includes("</head>")
          ? html.replace("</head>", `  ${metaTag}\n  </head>`)
          : `${metaTag}\n${html}`;
      }
      res.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
      });
      res.end(headOnly ? undefined : html);
      return;
    }

    const content = readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": filePath.includes(`${sep}assets${sep}`)
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    });
    res.end(headOnly ? undefined : content);
  }
}

export function createGuiServer(
  controller: AgentController | null,
  options?: GuiServerOptions,
): GuiServer {
  return new GuiServer(controller, options);
}
