import type { ToolCallContentBlock, ToolResultContentBlock } from "./types.js";

/**
 * Progress checkpoints — resumability for limit-interrupted turns.
 *
 * `maxInnerSteps` and `maxToolCallsPerTurn` are safety rails, but when one fires the turn
 * simply returns. The next turn starts with no idea what was already attempted, so the model
 * either redoes completed work (wasting tokens) or silently drops the remainder of the task.
 *
 * A checkpoint is persisted into the session as a message before the loop returns, so the very
 * next turn sees a plain-language account of: why it stopped, what was finished, and what is
 * still pending. It lives in the session (JSONL + SQLite) rather than memory because it is
 * turn-scoped working state, not a durable fact about the project.
 */

/** Why the turn was interrupted. */
export type ProgressCheckpointReason =
  | "max-inner-steps"
  | "max-tool-calls"
  | "tool-error-circuit-breaker"
  | "turn-timeout"
  | "llm-idle-timeout"
  | "repeated-tool-results"
  | "empty-model-response"
  | "output-truncated";

/** Value stored in `AgentMessage.metadata.kind` so checkpoints are greppable. */
export const PROGRESS_CHECKPOINT_KIND = "progress_checkpoint";

export type ProgressToolStatus = "ok" | "error" | "skipped";

export interface ProgressToolCall {
  toolName: string;
  status: ProgressToolStatus;
  /** Compact one-line argument digest */
  argsBrief: string;
  /** Size of the tool result, when one was produced */
  resultChars?: number;
  /** Short result excerpt or skip reason */
  note?: string;
}

export interface ProgressCheckpoint {
  reason: ProgressCheckpointReason;
  /** The configured limit that fired (steps, tool calls, or consecutive errors) */
  limit: number;
  /** User request this turn was working on */
  task: string;
  turnIndex?: number;
  /** LLM steps consumed in this inner loop */
  steps: number;
  /** Tool calls actually executed */
  toolCalls: number;
  /** Executed tool calls that returned an error */
  toolErrors: number;
  /** Executed tool calls, oldest first */
  completed: ProgressToolCall[];
  /** Tool calls the model requested that never ran */
  pending: ProgressToolCall[];
  createdAt: string;
}

export interface FormatProgressOptions {
  /** Max characters of the original task echoed back (default: 400) */
  maxTaskChars?: number;
  /** How many completed calls to list, keeping the most recent (default: 12) */
  maxCompletedItems?: number;
  /** How many pending calls to list (default: 12) */
  maxPendingItems?: number;
  /** Max characters of a single argument digest (default: 120) */
  maxArgsChars?: number;
  /** Hard cap on the rendered message length (default: 4_000) */
  maxTotalChars?: number;
}

const DEFAULT_MAX_TASK_CHARS = 400;
const DEFAULT_MAX_COMPLETED_ITEMS = 12;
const DEFAULT_MAX_PENDING_ITEMS = 12;
const DEFAULT_MAX_ARGS_CHARS = 120;
const DEFAULT_MAX_TOTAL_CHARS = 4_000;

/** Argument keys that best describe a call, in priority order. */
const ARG_SUMMARY_KEYS = [
  "command",
  "query",
  "url",
  "pattern",
  "path",
  "task",
  "session",
  "tool",
  "content",
] as const;

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…[+${text.length - maxChars}]`;
}

function firstLine(text: string, maxChars: number): string {
  const line = text.split("\n", 1)[0]?.trim() ?? "";
  return truncate(line, maxChars);
}

/**
 * Builds a compact one-line digest of tool arguments (e.g. `src/core/trace.ts`,
 * `"pnpm test"`) so the checkpoint reads like a work log instead of raw JSON.
 */
export function summarizeToolArgs(
  args: Record<string, unknown> | undefined,
  maxChars = DEFAULT_MAX_ARGS_CHARS,
): string {
  if (!args) return "";

  // Search-style calls are clearest as "<pattern> in <path>".
  const pattern = args.pattern;
  const target = args.path;
  if (typeof pattern === "string" && pattern.trim()) {
    const combined =
      typeof target === "string" && target.trim() ? `${pattern} in ${target}` : pattern;
    return truncate(combined.replace(/\s+/g, " ").trim(), maxChars);
  }

  for (const key of ARG_SUMMARY_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) {
      const cleaned = value.replace(/\s+/g, " ").trim();
      return truncate(cleaned, maxChars);
    }
  }

  // Fall back to a flattened JSON object, bounded so a huge args blob cannot dominate.
  try {
    const json = JSON.stringify(args);
    return truncate(json, maxChars);
  } catch {
    return "(unserializable args)";
  }
}

/** Condenses a tool result into a status + short note suitable for a progress log. */
export function summarizeToolResult(result: ToolResultContentBlock): ProgressToolCall["note"] {
  const text = result.content.trim();
  if (!text) return undefined;
  return firstLine(text, 160);
}

export function toProgressToolCall(
  call: ToolCallContentBlock,
  result: ToolResultContentBlock | undefined,
  options: { maxArgsChars?: number; skipReason?: string } = {},
): ProgressToolCall {
  const argsBrief = summarizeToolArgs(call.arguments, options.maxArgsChars);
  if (!result) {
    return {
      toolName: call.name,
      status: "skipped",
      argsBrief,
      ...(options.skipReason ? { note: options.skipReason } : {}),
    };
  }
  return {
    toolName: call.name,
    status: result.isError ? "error" : "ok",
    argsBrief,
    resultChars: result.content.length,
    note: summarizeToolResult(result),
  };
}

function describeReason(checkpoint: ProgressCheckpoint): string {
  switch (checkpoint.reason) {
    case "max-inner-steps":
      return `reached the maximum inner loop steps for one turn (${checkpoint.limit})`;
    case "max-tool-calls":
      return `reached the maximum tool calls per turn (${checkpoint.limit})`;
    case "tool-error-circuit-breaker":
      return `the circuit breaker tripped after ${checkpoint.limit} consecutive tool errors`;
    case "turn-timeout":
      return "the turn wall-clock deadline was exceeded";
    case "llm-idle-timeout":
      return "the LLM stream stopped producing events before completing";
    case "repeated-tool-results":
      return "an identical read-only call repeatedly returned the same result";
    case "empty-model-response":
      return "the model repeatedly returned no usable response";
    case "output-truncated":
      return "successive model responses exceeded the output token limit";
  }
}

function renderCall(call: ProgressToolCall, index: number): string {
  const args = call.argsBrief ? `(${call.argsBrief})` : "";
  const status = call.status === "ok" ? "ok" : call.status === "error" ? "ERROR" : "not started";
  const note = call.note ? ` — ${call.note}` : "";
  return `${index}. ${call.toolName}${args} → ${status}${note}`;
}

/**
 * Renders the checkpoint as a message body.
 *
 * The wording is deliberately explicit about "do not redo completed work" because that is the
 * failure mode this feature exists to prevent.
 */
export function formatProgressCheckpoint(
  checkpoint: ProgressCheckpoint,
  options: FormatProgressOptions = {},
): string {
  const maxTaskChars = options.maxTaskChars ?? DEFAULT_MAX_TASK_CHARS;
  const maxCompleted = options.maxCompletedItems ?? DEFAULT_MAX_COMPLETED_ITEMS;
  const maxPending = options.maxPendingItems ?? DEFAULT_MAX_PENDING_ITEMS;
  const maxTotal = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;

  const lines: string[] = [
    "[Progress checkpoint — this turn was interrupted by a configured limit]",
    "",
    `Reason: ${describeReason(checkpoint)}.`,
  ];

  if (checkpoint.task.trim()) {
    lines.push(`Original request: ${truncate(checkpoint.task.trim(), maxTaskChars)}`);
  }

  lines.push(
    `Progress: ${checkpoint.steps} LLM step(s), ${checkpoint.toolCalls} tool call(s) executed` +
      (checkpoint.toolErrors > 0 ? ` (${checkpoint.toolErrors} returned an error)` : "") +
      ".",
  );

  if (checkpoint.completed.length > 0) {
    const shown = checkpoint.completed.slice(-maxCompleted);
    const omitted = checkpoint.completed.length - shown.length;
    lines.push("", "Completed tool calls (oldest first):");
    if (omitted > 0) lines.push(`(${omitted} earlier call(s) omitted)`);
    for (let index = 0; index < shown.length; index++) {
      const call = shown[index];
      if (call) lines.push(renderCall(call, index + 1));
    }
  } else {
    lines.push("", "No tool calls were executed before the limit fired.");
  }

  if (checkpoint.pending.length > 0) {
    const shownPending = checkpoint.pending.slice(0, maxPending);
    const omittedPending = checkpoint.pending.length - shownPending.length;
    lines.push("", "Requested but not executed:");
    for (const call of shownPending) {
      const args = call.argsBrief ? `(${call.argsBrief})` : "";
      lines.push(`- ${call.toolName}${args}`);
    }
    if (omittedPending > 0) lines.push(`- …and ${omittedPending} more`);
  } else {
    lines.push("", "No further tool calls were pending when the limit fired.");
  }

  lines.push(
    "",
    "Resume guidance:",
    "- Continue from this point. Do NOT repeat the completed calls above unless their results are needed again.",
    "- Handle the pending calls first, then finish the original request.",
    "- If the work is actually complete, say so briefly and stop.",
  );

  return truncate(lines.join("\n"), maxTotal);
}

/** True when a message is a persisted progress checkpoint. */
export function isProgressCheckpoint(metadata: Record<string, unknown> | undefined): boolean {
  return metadata?.kind === PROGRESS_CHECKPOINT_KIND;
}
