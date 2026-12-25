export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type Locale = "en" | "zh";

export const THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const PERMISSION_MODES = ["default", "read-only", "auto-edit", "full-auto"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export type MemoryScope = "session" | "workspace" | "global";
export type ToolApprovalDecision = "allow" | "allow_session" | "deny";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
}

export interface TextContentBlock {
  type: "text";
  text: string;
}

export interface ImageContentBlock {
  type: "image";
  mediaType: string;
  data: string;
  filename?: string;
}

export interface ThinkingContentBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
}

export interface ToolCallContentBlock {
  type: "tool_call";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResultContentBlock {
  type: "tool_result";
  toolCallId: string;
  toolName: string;
  content: string;
  images?: ImageContentBlock[];
  isError?: boolean;
  truncated?: boolean;
  artifactPath?: string;
}

/** Per-tool-name call tally used by the tool group summary line. */
export interface ToolCallTally {
  name: string;
  count: number;
}

export type ContentBlock =
  | TextContentBlock
  | ImageContentBlock
  | ThinkingContentBlock
  | ToolCallContentBlock
  | ToolResultContentBlock;

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";
export type TodoPriority = "low" | "medium" | "high";

export interface TodoItem {
  id: string;
  content: string;
  status: TodoStatus;
  priority?: TodoPriority;
  dependsOn?: string[];
  subSessionId?: string;
}

export interface CheckpointSummary {
  id: string;
  sessionId: string;
  label: string;
  createdAt: string;
  files: string[];
}

export interface BackgroundProcessSummary {
  id: string;
  sessionId?: string;
  command: string;
  cwd: string;
  pid?: number;
  status: "running" | "exited";
  exitCode: number | null;
  exitSignal: string | null;
  startedAt: string;
  endedAt?: string;
  outputBytes: number;
  notifyOnExit: boolean;
}

export interface AgentMessage {
  id: string;
  role: "system" | "user" | "assistant" | "tool";
  content: ContentBlock[];
  createdAt: string;
  model?: string;
  provider?: string;
  usage?: TokenUsage;
  durationMs?: number;
  stopReason?: string;
  metadata?: Record<string, unknown>;
}

export interface SessionRecord {
  sessionId: string;
  workspaceId: string;
  title: string;
  jsonlPath: string;
  activeLeafId: string | null;
  provider: string;
  model: string;
  parentSessionId: string | null;
  depth: number;
  role: string;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  trashedAt?: string | null;
  messageCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  createdAt: string;
  updatedAt: string;
}

export interface ListedModel {
  provider: string;
  id: string;
  label?: string;
  source: "config" | "remote";
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface GuiSkillItem {
  name: string;
  description: string;
  scope: string;
  resourceFiles: string[];
  active: boolean;
}

export interface MemoryRecord {
  id: string;
  scope: MemoryScope;
  workspaceId: string | null;
  sessionId: string | null;
  category: string;
  tags: string[];
  content: string;
  importance: number;
  createdAt: string;
  updatedAt: string;
}

export interface MCPServerStatus {
  name: string;
  transport: string;
  connected: boolean;
  toolCount: number;
  sessionId?: string;
  error?: string;
}

export interface GuiToolSummary {
  name: string;
  category: string;
  group?: string;
  parallelSafe?: boolean;
  description: string;
}

export interface ToolApprovalRequest {
  sessionId: string;
  workspaceId: string;
  toolCallId: string;
  toolName: string;
  category: string;
  args: Record<string, unknown>;
  reason?: string;
  previewDiff?: string;
}

export interface PendingApprovalItem {
  id: string;
  request: ToolApprovalRequest;
  createdAt: string;
}

export interface UserQuestionOption {
  value: string;
  label: string;
  description?: string;
}

/** `ask_question` prompt raised by a running tool. */
export interface UserQuestionRequest {
  sessionId: string;
  workspaceId: string;
  toolCallId?: string;
  header?: string;
  question: string;
  options: UserQuestionOption[];
  allowFreeform: boolean;
  placeholder?: string;
}

export interface UserQuestionResponse {
  selected: string[];
  text?: string;
  cancelled?: boolean;
}

export interface PendingQuestionItem {
  id: string;
  request: UserQuestionRequest;
  createdAt: string;
}

export type InteractiveUIPlacement = "inline" | "panel";

export interface InteractiveUIRequest {
  sessionId: string;
  workspaceId: string;
  toolCallId?: string;
  title: string;
  description?: string;
  html: string;
  placement: InteractiveUIPlacement;
  height?: number;
  waitForResponse: boolean;
  submitHint?: string;
}

export interface InteractiveUIResponse {
  data?: unknown;
  text?: string;
  cancelled?: boolean;
}

export interface PendingInteractiveUIItem {
  id: string;
  request: InteractiveUIRequest;
  createdAt: string;
}

export interface SlashSuggestion {
  label: string;
  usage?: string;
  description: string;
  completion: string;
  requiresArg?: boolean;
}

export interface SlashSuggestionResult {
  items: SlashSuggestion[];
  totalMatched: number;
}

export interface FileMentionItem {
  path: string;
  kind: "file" | "directory";
  label: string;
  description: string;
}

export interface FileMentionResult {
  items: FileMentionItem[];
  totalMatched: number;
}

export interface PromptFileAttachment {
  name: string;
  mediaType: string;
  /** Base64-encoded file bytes */
  data: string;
  /** Original file size in bytes (for UI display) */
  size?: number;
}

export interface MessageFileAttachment {
  name: string;
  mediaType: string;
  size: number;
  path: string;
}

export interface WorkspaceRecord {
  workspaceId: string;
  workspaceRoot: string;
  createdAt: string;
  lastAccessedAt: string;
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

export type GuiSettingsScope = "global" | "project";

export interface GuiSettingsResponse {
  workspaceRoot: string;
  globalConfigPath: string;
  projectConfigPath: string;
  globalExists: boolean;
  projectExists: boolean;
  globalConfig: Record<string, unknown>;
  projectConfig: Record<string, unknown>;
  effectiveConfig: Record<string, unknown>;
  builtinProviders: string[];
  /** What the OS sandbox actually resolves to on this host */
  sandboxStatus?: {
    backend: "none" | "bwrap" | "seatbelt" | "docker" | "mxc";
    mxcAvailable: boolean;
    platform: string;
    error?: string;
  };
  /** Runtime plugin status for the active workspace */
  pluginStatus?: {
    loadedPlugins: string[];
    availableTools: string[];
    ripgrep?: {
      available: boolean;
      version?: string;
    };
  };
}

export interface WorktreeStatusSummary {
  path: string;
  branch: string | null;
  baseBranch: string | null;
  exists: boolean;
  dirtyCount: number;
  aheadCount: number;
  changedFiles: string[];
}

export interface DirectoryListing {
  currentPath: string;
  parentPath: string | null;
  dirs: Array<{ name: string; path: string }>;
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  relativePath: string;
  kind: "dir" | "file";
  size?: number;
}

export interface WorkspaceFileTreeResponse {
  root: string;
  relativePath: string;
  parentRelativePath: string | null;
  entries: WorkspaceFileEntry[];
}

export interface WorkspaceFileContentResponse {
  path: string;
  relativePath: string;
  content: string;
  size: number;
  truncated: boolean;
  isBinary: boolean;
}

export interface GitDiffFileEntry {
  path: string;
  status: string;
}

export interface GitDiffResponse {
  isGitRepo: boolean;
  branch: string | null;
  files: GitDiffFileEntry[];
  selectedPath: string | null;
  diff: string;
}

export interface TerminalExecResponse {
  command: string;
  cwd: string;
  output: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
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
  totalMessages?: number;
  hasMoreHistory?: boolean;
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
  backgroundProcesses?: BackgroundProcessSummary[];
  checkpoints?: CheckpointSummary[];
  pendingApprovals: PendingApprovalItem[];
  pendingQuestions?: PendingQuestionItem[];
  pendingInteractiveUIs?: PendingInteractiveUIItem[];
  isRunning: boolean;
  runningSessionIds: string[];
  activeWorktree: WorktreeStatusSummary | null;
  temporaryExternalPaths?: string[];
  contextUsage?: ContextUsageInfo | null;
  pluginNotifications?: PluginNotification[];
  pluginStatusItems?: PluginStatusItem[];
  pluginPanels?: PluginPanel[];
}

export interface LiveToolActivity {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: "running" | "done" | "error";
  output: string;
  durationMs?: number;
  truncated?: boolean;
  artifactPath?: string;
}

export interface LiveSubAgentActivity {
  subSessionId: string;
  role: string;
  depth: number;
  task: string;
  provider: string;
  model: string;
  status: "running" | "done";
  stopReason?: string;
  durationMs?: number;
  worktreePath?: string;
  worktreeBranch?: string;
}

export interface StreamingDraft {
  messageId: string;
  provider: string;
  model: string;
  thinking: string;
  text: string;
}

export interface CommandNotice {
  id: string;
  command: string;
  lines: string[];
  createdAt: string;
  status?: "running" | "done" | "error";
}

export interface PluginAction {
  id: string;
  label: string;
  labelI18n?: Partial<Record<Locale, string>>;
  kind: "prompt" | "command" | "open_panel" | "dismiss";
  payload?: string;
  variant?: "primary" | "secondary" | "danger";
}

export interface PluginNotification {
  id: string;
  plugin: string;
  level: "info" | "success" | "warning" | "error";
  title?: string;
  titleI18n?: Partial<Record<Locale, string>>;
  message: string;
  messageI18n?: Partial<Record<Locale, string>>;
  actions?: PluginAction[];
  autoPrompt?: string;
  desktopNotify?: boolean;
  timestamp: string;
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

export interface PluginPanel {
  id: string;
  plugin: string;
  title: string;
  titleI18n?: Partial<Record<Locale, string>>;
  icon?: string;
  placement: "sidebar" | "inspector" | "modal";
  badge?: string;
  html?: string;
  data?: unknown;
  markdown?: string;
  actions?: PluginAction[];
  updatedAt: string;
}

export type AgentEvent =
  | { type: "agent_start"; sessionId: string; workspaceId: string; timestamp: string }
  | {
      type: "turn_start";
      sessionId: string;
      turnIndex: number;
      input: AgentMessage;
      timestamp: string;
    }
  | {
      type: "message_start";
      sessionId: string;
      messageId: string;
      role: "assistant";
      model: string;
      provider: string;
      timestamp: string;
    }
  | { type: "thinking_delta"; sessionId: string; messageId: string; delta: string }
  | { type: "message_delta"; sessionId: string; messageId: string; delta: string }
  | {
      type: "tool_call_delta";
      sessionId: string;
      messageId: string;
      toolCallId: string;
      toolName: string;
      argumentsDelta: string;
    }
  | { type: "message_end"; sessionId: string; message: AgentMessage; timestamp: string }
  | {
      type: "tool_start";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
      timestamp: string;
    }
  | { type: "tool_update"; sessionId: string; toolCallId: string; toolName: string; chunk: string }
  | {
      type: "tool_end";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      result: ToolResultContentBlock;
      durationMs: number;
      timestamp: string;
    }
  | {
      type: "steering_injected";
      sessionId: string;
      message: AgentMessage;
      skippedToolCalls: number;
      timestamp: string;
    }
  | {
      type: "runtime_notification";
      sessionId: string;
      message: AgentMessage;
      count: number;
      delivery: "mid_turn" | "idle_wakeup";
      timestamp: string;
    }
  | { type: "compaction_start"; sessionId: string; reason: "auto" | "manual"; timestamp: string }
  | {
      type: "compaction_end";
      sessionId: string;
      compactedEntryCount: number;
      summaryLength: number;
      consolidatedMemoryCount?: number;
      timestamp: string;
    }
  | {
      type: "subagent_start";
      sessionId: string;
      subSessionId: string;
      role: string;
      depth: number;
      task: string;
      provider: string;
      model: string;
      worktreePath?: string;
      worktreeBranch?: string;
      timestamp: string;
    }
  | {
      type: "subagent_end";
      sessionId: string;
      subSessionId: string;
      role: string;
      depth: number;
      stopReason: string;
      durationMs: number;
      usage?: TokenUsage;
      worktreePath?: string;
      worktreeBranch?: string;
      timestamp: string;
    }
  | {
      type: "turn_end";
      sessionId: string;
      turnIndex: number;
      stopReason: string;
      usage?: TokenUsage;
      timestamp: string;
    }
  | {
      type: "agent_end";
      sessionId: string;
      totalTurns: number;
      stopReason: string;
      timestamp: string;
    }
  | { type: "todo_updated"; sessionId: string; items: TodoItem[]; timestamp: string }
  | {
      type: "background_processes_updated";
      sessionId: string;
      processes: BackgroundProcessSummary[];
      timestamp: string;
    }
  | {
      type: "progress_checkpoint";
      sessionId: string;
      reason: "max-inner-steps" | "max-tool-calls" | "tool-error-circuit-breaker";
      limit: number;
      steps: number;
      toolCalls: number;
      toolErrors: number;
      completedCount: number;
      pendingCount: number;
      message: string;
      timestamp: string;
    }
  | { type: "info"; sessionId: string; message: string; timestamp: string }
  | { type: "error"; sessionId: string; error: string; recoverable: boolean; timestamp: string };
