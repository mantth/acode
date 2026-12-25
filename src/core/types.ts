import type { z } from "zod";

export const THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function thinkingLevelToBudgetTokens(level: ThinkingLevel): number | undefined {
  switch (level) {
    case "off":
      return undefined;
    case "low":
      return 2_048;
    case "medium":
      return 8_192;
    case "high":
      return 16_384;
    case "xhigh":
      return 32_768;
  }
}

export type MessageRole = "system" | "user" | "assistant" | "tool";

export type StopReason = "stop" | "tool_use" | "length" | "aborted" | "error";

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
  /** Base64-encoded image bytes (without data: URI prefix) */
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
  /** Optional inline images returned by the tool (e.g. builtin `read` on local image files). */
  images?: ImageContentBlock[];
  isError?: boolean;
  truncated?: boolean;
  artifactPath?: string;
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
  /** Optional prerequisite todo IDs that must be `completed` before this task can run in parallel */
  dependsOn?: string[];
  /** Optional linked child sub-agent session ID when executed via parallel todo runner */
  subSessionId?: string;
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
  role: MessageRole;
  content: ContentBlock[];
  createdAt: string;
  model?: string;
  provider?: string;
  usage?: TokenUsage;
  /** Elapsed LLM generation duration in milliseconds for this assistant message */
  durationMs?: number;
  stopReason?: StopReason;
  metadata?: Record<string, unknown>;
}

/** Canonical tool permission categories — governs authorization policy and execution safety. */
export const TOOL_CATEGORIES = [
  "read",
  "write",
  "execute",
  "network",
  "memory",
  "mcp",
  "custom",
] as const;
export type ToolCategory = (typeof TOOL_CATEGORIES)[number];

/** Canonical tool functional groups — governs UI presentation independently of permission category. */
export const TOOL_GROUPS = [
  "filesystem",
  "shell",
  "agent",
  "memory",
  "skills",
  "quality",
  "web",
  "interaction",
  "mcp",
  "plugin",
] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number];

export function resolveToolGroup(tool: { group?: ToolGroup; category: ToolCategory }): ToolGroup {
  if (tool.group) return tool.group;
  switch (tool.category) {
    case "mcp":
      return "mcp";
    case "network":
      return "web";
    case "memory":
      return "memory";
    default:
      return "plugin";
  }
}

/**
 * Resolves whether a tool call may run concurrently alongside other parallel-safe tool calls
 * within the same agent step. Honors an explicit `parallelSafe` flag on `ToolDefinition` first,
 * falling back to read-only category heuristics.
 */
export function isToolParallelSafe(tool: {
  name: string;
  category: ToolCategory;
  parallelSafe?: boolean;
}): boolean {
  if (typeof tool.parallelSafe === "boolean") return tool.parallelSafe;
  return (
    (tool.category === "read" && tool.name !== "ask_question") || tool.name === "memory_search"
  );
}

export type PermissionPolicy = "allow" | "ask" | "deny";

export const PERMISSION_MODES = ["default", "read-only", "auto-edit", "full-auto"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

const PERMISSION_MODE_ALIASES: Record<string, PermissionMode> = {
  default: "default",
  ask: "default",
  standard: "default",
  normal: "default",
  "read-only": "read-only",
  readonly: "read-only",
  ro: "read-only",
  plan: "read-only",
  "auto-edit": "auto-edit",
  autoedit: "auto-edit",
  edit: "auto-edit",
  "full-auto": "full-auto",
  fullauto: "full-auto",
  full: "full-auto",
  auto: "full-auto",
  "auto-approve": "full-auto",
  yolo: "full-auto",
};

export function normalizePermissionMode(raw?: string | null): PermissionMode | undefined {
  if (!raw) return undefined;
  const key = raw.trim().toLowerCase().replace(/_/g, "-");
  return PERMISSION_MODE_ALIASES[key];
}

export function nextPermissionMode(current: PermissionMode): PermissionMode {
  const idx = PERMISSION_MODES.indexOf(current);
  return PERMISSION_MODES[(idx + 1) % PERMISSION_MODES.length] ?? "default";
}

export interface ToolApprovalRequest {
  sessionId: string;
  workspaceId: string;
  toolCallId: string;
  toolName: string;
  category: ToolCategory;
  args: Record<string, unknown>;
  reason?: string;
  /** Optional unified diff preview for mutating file tools (write/edit) */
  previewDiff?: string;
}

export type ToolApprovalDecision = "allow" | "allow_session" | "deny";

/** One recommended answer offered to the user for an interactive question. */
export interface UserQuestionOption {
  /** Machine-readable value reported back to the tool (defaults to the label). */
  value: string;
  /** Human-readable label rendered by the frontend. */
  label: string;
  /** Optional one-line explanation shown under the label. */
  description?: string;
}

/**
 * An interactive question raised from inside a running tool.
 *
 * Frontends (TUI/GUI/...) render the question with its recommended options plus an
 * optional free-form input, then resolve the returned promise. When no interactive
 * frontend is attached the tool must degrade gracefully instead of blocking a turn.
 */
export interface UserQuestionRequest {
  sessionId: string;
  workspaceId: string;
  /** Tool call that raised the question (useful for frontend correlation). */
  toolCallId?: string;
  /** Short headline rendered above the question (e.g. "Deployment target"). */
  header?: string;
  /** The full question text. */
  question: string;
  /** Recommended options; may be empty when only free-form input is offered. */
  options: UserQuestionOption[];
  /** Whether the user may type an answer that is not one of `options`. */
  allowFreeform: boolean;
  /** Placeholder for the free-form input. */
  placeholder?: string;
  /** Aborted when the raising tool call is cancelled or times out; frontends should dismiss. */
  signal?: AbortSignal;
}

export interface UserQuestionResponse {
  /** Selected option values (empty when the user typed a free-form answer). */
  selected: string[];
  /** Raw free-form answer typed by the user, when any. */
  text?: string;
  /** True when the user dismissed the question without answering. */
  cancelled?: boolean;
}

/**
 * Frontend-provided interactive question resolver.
 *
 * Resolves to `null` when the frontend cannot prompt the user right now (headless run,
 * no UI attached, question channel unavailable), so tools degrade gracefully instead of
 * silently blocking a turn.
 */
export type UserQuestionHandler = (
  req: UserQuestionRequest,
) => Promise<UserQuestionResponse | null>;

export type InteractiveUIPlacement = "inline" | "panel";

/**
 * An interactive HTML/SVG/JS widget rendered by the active GUI frontend.
 *
 * When `waitForResponse` is false (default), the GUI renders the widget inline in the
 * conversation transcript (and optionally opens an enlarged view when `placement === "panel"`)
 * and resolves immediately. When `waitForResponse` is true, the tool call blocks until the
 * user calls `window.acodeUI.submit(data, text?)` or dismisses the widget.
 * When no GUI frontend is attached (TUI, headless, sub-agent), the handler is absent or
 * resolves to `null`, and the tool degrades gracefully to plain text.
 */
export interface InteractiveUIRequest {
  sessionId: string;
  workspaceId: string;
  /** Tool call that raised this widget (used for inline correlation and deduplication). */
  toolCallId?: string;
  /** Short title displayed in the widget header bar. */
  title: string;
  /** Optional concise caption/subtitle shown in the widget header. */
  description?: string;
  /** Self-contained HTML/CSS/SVG/JS content rendered inside a sandboxed iframe. */
  html: string;
  /** Preferred display mode: inline in transcript or auto-expanded modal/panel. */
  placement: InteractiveUIPlacement;
  /** Optional initial iframe height in pixels for inline display (auto-resized via ResizeObserver). */
  height?: number;
  /** When true, blocks the tool call until the user submits or cancels from the widget. */
  waitForResponse: boolean;
  /** Optional hint shown in the action bar while waiting for user submission. */
  submitHint?: string;
  /** Aborted when the raising tool call is cancelled or times out; frontends should dismiss. */
  signal?: AbortSignal;
}

export interface InteractiveUIResponse {
  /** Structured payload submitted by the widget via `window.acodeUI.submit(data, text?)`. */
  data?: unknown;
  /** Optional plain-text summary submitted alongside or instead of structured data. */
  text?: string;
  /** True when the user dismissed/cancelled the interactive UI without submitting. */
  cancelled?: boolean;
}

/**
 * Frontend-provided interactive UI channel.
 *
 * Resolves to `null` when the frontend cannot render interactive HTML widgets (TUI,
 * headless run, sub-agent), allowing tools to degrade gracefully instead of blocking.
 */
export type InteractiveUIHandler = (
  req: InteractiveUIRequest,
) => Promise<InteractiveUIResponse | null>;

/**
 * Result of running a tool call through `ToolAuthorizer`.
 * Kept structural (rather than importing the authorizer) so `core/types` stays free of
 * cycles; `ToolAuthorizationResult` in `core/tool-authorizer` is assignable to it.
 */
export interface ToolCallAuthorization {
  allowed: boolean;
  reason?: string;
  modifiedArgs?: Record<string, unknown>;
  allowOutsideWorkspace?: boolean;
}

/**
 * Authorizes a nested tool call made from inside another tool (e.g. a PTC-bridged
 * call). Returning `undefined` means "no authorizer wired" and the caller must fail
 * closed rather than execute unauthorised.
 */
export type ToolCallAuthorizer = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<ToolCallAuthorization | undefined>;

export interface ToolExecutionContext {
  sessionId: string;
  workspaceId: string;
  workspaceRoot: string;
  scratchDir: string;
  signal: AbortSignal;
  /** True ONLY when ToolAuthorizer explicitly authorized accessing a path outside workspaceRoot */
  allowOutsideWorkspace?: boolean;
  /** External directory whitelist (config allowedExternalRoots + session temporary paths) */
  allowedExternalPaths?: string[];
  /**
   * Authorizer for *nested* tool calls issued from inside a running tool (e.g. PTC).
   * Present only when the host wired one; tools must treat it as mandatory and fail
   * closed when it is missing, rather than executing a nested call unapproved.
   */
  authorizeToolCall?: ToolCallAuthorizer;
  emitUpdate?: (chunk: string) => void;
  /**
   * Interactive question channel provided by the active frontend. `undefined` when the
   * frontend cannot prompt the user (headless/ACP/sub-agent runs), so tools must degrade.
   */
  requestUserQuestion?: UserQuestionHandler;
  /**
   * Interactive HTML/SVG UI rendering channel provided by GUI frontends. `undefined` when
   * no interactive GUI frontend is attached (TUI/headless/sub-agent runs).
   */
  requestInteractiveUI?: InteractiveUIHandler;
}

export interface ToolExecutionResult {
  content: string;
  /** Optional inline images returned by the tool so vision-capable models can inspect them directly. */
  images?: ImageContentBlock[];
  isError?: boolean;
  details?: Record<string, unknown>;
  /** Optional persisted artifact path (for example a self-contained interactive UI HTML snapshot). */
  artifactPath?: string;
}

export interface ToolDefinition<TSchema extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  category: ToolCategory;
  /** Optional functional UI group (decoupled from permission category) */
  group?: ToolGroup;
  /** Whether this tool can safely run concurrently with other parallel-safe tools in one step */
  parallelSafe?: boolean;
  /** Optional Zod schema for runtime validation & JSON Schema generation */
  parameters?: TSchema;
  /** Raw JSON Schema fallback (used by MCP or dynamically bridged tools) */
  jsonSchema?: Record<string, unknown>;
  execute: (
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<ToolExecutionResult>;
}

export interface RuntimeNotification {
  id: string;
  source: string;
  eventType: string;
  content: string;
  metadata?: Record<string, unknown>;
}

export const RUNTIME_EVENT_MESSAGE_KIND = "runtime_event";

export function isRuntimeEventMessage(msg: Pick<AgentMessage, "role" | "metadata">): boolean {
  if (msg.role !== "user") return false;
  const kind = msg.metadata?.kind;
  return kind === RUNTIME_EVENT_MESSAGE_KIND || kind === "background_task_callback";
}

export interface QueuedInput {
  id: string;
  text: string;
  kind: "prompt" | "steer" | "follow_up";
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export type AgentEvent =
  | {
      type: "agent_start";
      sessionId: string;
      workspaceId: string;
      timestamp: string;
    }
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
  | {
      type: "thinking_delta";
      sessionId: string;
      messageId: string;
      delta: string;
    }
  | {
      type: "message_delta";
      sessionId: string;
      messageId: string;
      delta: string;
    }
  | {
      type: "tool_call_delta";
      sessionId: string;
      messageId: string;
      toolCallId: string;
      toolName: string;
      argumentsDelta: string;
    }
  | {
      type: "message_end";
      sessionId: string;
      message: AgentMessage;
      timestamp: string;
    }
  | {
      type: "tool_start";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
      timestamp: string;
    }
  | {
      type: "tool_update";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      chunk: string;
    }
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
  | {
      type: "compaction_start";
      sessionId: string;
      reason: "auto" | "manual";
      timestamp: string;
    }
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
      stopReason: StopReason;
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
      stopReason: StopReason;
      usage?: TokenUsage;
      timestamp: string;
    }
  | {
      type: "agent_end";
      sessionId: string;
      totalTurns: number;
      stopReason: StopReason;
      timestamp: string;
    }
  | {
      type: "todo_updated";
      sessionId: string;
      items: TodoItem[];
      timestamp: string;
    }
  | {
      type: "background_processes_updated";
      sessionId: string;
      processes: BackgroundProcessSummary[];
      timestamp: string;
    }
  | {
      /**
       * A turn was cut short by a configured limit and a resumable checkpoint was written
       * into the session. Emitted as its own type (rather than `info`) so traces can count
       * interruptions without string-matching a human-readable message.
       */
      type: "progress_checkpoint";
      sessionId: string;
      reason:
        | "max-inner-steps"
        | "max-tool-calls"
        | "tool-error-circuit-breaker"
        | "turn-timeout"
        | "llm-idle-timeout"
        | "repeated-tool-results"
        | "empty-model-response"
        | "output-truncated";
      limit: number;
      steps: number;
      toolCalls: number;
      toolErrors: number;
      completedCount: number;
      pendingCount: number;
      /** Rendered checkpoint body that was persisted into the session */
      message: string;
      timestamp: string;
    }
  | {
      type: "info";
      sessionId: string;
      message: string;
      timestamp: string;
    }
  | {
      type: "error";
      sessionId: string;
      error: string;
      recoverable: boolean;
      timestamp: string;
    };

export function extractTextFromBlocks(blocks: ContentBlock[]): string {
  return blocks
    .filter((b): b is TextContentBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

export function extractToolCallsFromBlocks(blocks: ContentBlock[]): ToolCallContentBlock[] {
  return blocks.filter((b): b is ToolCallContentBlock => b.type === "tool_call");
}

export function createUserMessage(
  id: string,
  text: string,
  metadata?: Record<string, unknown>,
  images?: ImageContentBlock[],
): AgentMessage {
  const content: ContentBlock[] = [];
  if (text.length > 0 || !images || images.length === 0) {
    content.push({ type: "text", text });
  }
  if (images && images.length > 0) {
    for (const img of images) {
      content.push(img);
    }
  }
  return {
    id,
    role: "user",
    content,
    createdAt: new Date().toISOString(),
    metadata,
  };
}
