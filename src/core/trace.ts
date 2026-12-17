import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { TraceConfig } from "../config/types.js";
import { cacheHitRatioFrom, isAdditiveCacheConvention } from "../llm/usage.js";
import type { AgentEventBus } from "./event-bus.js";
import type { AgentEvent, TokenUsage, ToolDefinition } from "./types.js";

/**
 * Trace sink — the "measure" half of the self-iteration loop.
 *
 * The agent event bus is fire-and-forget: once a delta or tool result has been rendered
 * there is no record of what happened. Without a durable trace you cannot answer the
 * only question that matters when tuning a harness — "did this change make it better?"
 *
 * Design constraints:
 * - Delta events (text / thinking / tool-arg streams) are high frequency, so they are
 *   coalesced into one `delta_summary` record per message or tool call carrying chunk
 *   counts, character counts, and a content hash. That keeps files small while still
 *   letting you detect behavioural drift.
 * - Payloads (tool args, tool results, messages) are truncated and scrubbed of common
 *   credential shapes before they ever touch disk.
 * - Each session writes its own append-only JSONL file with size-based rotation, matching
 *   the repository's JSONL-as-source-of-truth convention.
 * - A listener must never break the agent loop, so every write path is defensive.
 */

export const TRACE_RECORD_VERSION = 1;

export interface TraceRecord {
  /** Trace format version, bumped when the record schema changes incompatibly */
  v?: number;
  seq: number;
  ts: string;
  sessionId: string;
  workspaceId: string;
  kind: string;
  data?: Record<string, unknown>;
}

export interface TraceSinkOptions {
  /** Directory receiving one `<sessionId>.jsonl` file per session */
  dir: string;
  workspaceId: string;
  /** Record the actual streamed text (default: false, only counts + hashes) */
  includeText?: boolean;
  /** Record coalesced delta summaries (default: true) */
  includeFingerprints?: boolean;
  /** Rotate the session file once it grows past this many bytes */
  maxBytes?: number;
  /** How many rotated copies to keep (`.1`, `.2`, ...) */
  maxFiles?: number;
  /** Max characters retained for any single string payload field */
  maxPayloadChars?: number;
  /** Scrub credential-shaped strings before writing (default: true) */
  redact?: boolean;
  now?: () => Date;
}

export interface TraceSinkStats {
  /** Records written over the sink's lifetime */
  records: number;
  /** Payload bytes appended over the sink's lifetime (excludes rotated copies) */
  bytes: number;
  sessions: number;
  rotations: number;
}

const DEFAULT_MAX_BYTES = 8_000_000;
const DEFAULT_MAX_FILES = 2;
const DEFAULT_MAX_PAYLOAD_CHARS = 2_000;
const FLUSH_THRESHOLD = 16;

/**
 * Record kinds that represent a meaningful boundary in a run.
 *
 * Batching alone leaves the on-disk trace up to FLUSH_THRESHOLD records behind, so reading a
 * trace mid-turn returns a stale snapshot — which is exactly when you want to ask "how is it
 * going?". Flushing at boundaries keeps the file current at the points that matter while the
 * high-frequency deltas stay coalesced.
 */
const BOUNDARY_KINDS = new Set([
  "tool_end",
  "message_end",
  "turn_end",
  "agent_end",
  "progress_checkpoint",
  "compaction_end",
  "subagent_end",
  "error",
]);

/**
 * Credential shapes scrubbed from traced payloads. Keep this list conservative: it should
 * catch obvious keys without mangling ordinary prose or file paths.
 */
const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bsk-[A-Za-z0-9_-]{12,}/g, replacement: "sk-***REDACTED***" },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, replacement: "gh*_***REDACTED***" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "AKIA***REDACTED***" },
  { pattern: /\b(Bearer)\s+[A-Za-z0-9._~+/-]{8,}=*/gi, replacement: "$1 ***REDACTED***" },
  {
    pattern:
      /((?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|secret|password|passwd|authorization|credential)s?["']?\s*[:=]\s*["']?)[^\s"',;}]{6,}/gi,
    replacement: "$1***REDACTED***",
  },
  {
    pattern: /(---BEGIN [A-Z ]*PRIVATE KEY---)[\s\S]*?(---END [A-Z ]*PRIVATE KEY---)/g,
    replacement: "$1***REDACTED***$2",
  },
];

/** Masks credential-shaped strings so traces can be shared or committed for analysis. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function truncateString(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const omitted = value.length - maxChars;
  return `${value.slice(0, maxChars)}…[+${omitted} chars]`;
}

interface SanitizeOptions {
  maxChars: number;
  redact: boolean;
  depth?: number;
}

/**
 * Recursively bounds and scrubs a payload so a single tool result can never bloat a trace.
 */
export function sanitizeTraceValue(value: unknown, options: SanitizeOptions): unknown {
  const depth = options.depth ?? 0;
  const clean = (text: string) => {
    const bounded = truncateString(text, options.maxChars);
    return options.redact ? redactSecrets(bounded) : bounded;
  };

  if (typeof value === "string") return clean(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= 4) return "[max depth]";

  if (Array.isArray(value)) {
    const items = value
      .slice(0, 20)
      .map((item) => sanitizeTraceValue(item, { ...options, depth: depth + 1 }));
    if (value.length > 20) items.push(`…[+${value.length - 20} items]`);
    return items;
  }

  const entries = Object.entries(value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [key, item] of entries.slice(0, 30)) {
    out[key] = sanitizeTraceValue(item, { ...options, depth: depth + 1 });
  }
  if (entries.length > 30) out.__truncatedKeys = entries.length - 30;
  return out;
}

function sanitizeSessionFileName(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  return safe || "session";
}

export function traceFilePath(dir: string, sessionId: string): string {
  return join(dir, `${sanitizeSessionFileName(sessionId)}.jsonl`);
}

/** Removes a session's trace file and any rotated copies (`<file>.1`, `<file>.2`, ...). */
export function deleteTraceFiles(dir: string, sessionId: string): void {
  const baseName = `${sanitizeSessionFileName(sessionId)}.jsonl`;
  try {
    rmSync(join(dir, baseName), { force: true });
  } catch {
    // Best-effort cleanup; ignore filesystem errors.
  }
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  const rotatedPrefix = `${baseName}.`;
  for (const name of entries) {
    if (!name.startsWith(rotatedPrefix)) continue;
    const suffix = name.slice(rotatedPrefix.length);
    if (!/^\d+$/.test(suffix)) continue;
    try {
      rmSync(join(dir, name), { force: true });
    } catch {
      // Best-effort cleanup; ignore filesystem errors.
    }
  }
}

type DeltaTarget = "message_text" | "message_thinking" | "tool_args" | "tool_output";

interface DeltaAccumulator {
  target: DeltaTarget;
  sessionId: string;
  workspaceId: string;
  messageId?: string;
  toolCallId?: string;
  toolName?: string;
  chunks: number;
  chars: number;
  hash: ReturnType<typeof createHash>;
  preview: string;
}

interface SessionWriter {
  sessionId: string;
  path: string;
  seq: number;
  bytes: number;
  buffer: string[];
  deltas: Map<string, DeltaAccumulator>;
  rotations: number;
}

function deltaKey(sessionId: string, target: DeltaTarget, id: string): string {
  return `${sessionId}|${target}|${id}`;
}

function eventTimestamp(event: AgentEvent, now: () => Date): string {
  const maybe = (event as { timestamp?: unknown }).timestamp;
  return typeof maybe === "string" ? maybe : now().toISOString();
}

/**
 * Append-only, rotating JSONL trace writer that observes an {@link AgentEventBus}.
 */
export class TraceSink {
  private readonly dir: string;
  private readonly workspaceId: string;
  private readonly includeText: boolean;
  private readonly includeFingerprints: boolean;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly maxPayloadChars: number;
  private readonly redact: boolean;
  private readonly now: () => Date;
  private readonly writers = new Map<string, SessionWriter>();
  private readonly unsubscribers = new Set<() => void>();
  private readonly seenSessions = new Set<string>();
  private closed = false;
  private totalRecords = 0;
  private totalBytes = 0;
  private totalRotations = 0;

  constructor(options: TraceSinkOptions) {
    this.dir = options.dir;
    this.workspaceId = options.workspaceId;
    this.includeText = options.includeText ?? false;
    this.includeFingerprints = options.includeFingerprints ?? true;
    this.maxBytes = Math.max(4_096, options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.maxFiles = Math.max(1, Math.min(20, options.maxFiles ?? DEFAULT_MAX_FILES));
    this.maxPayloadChars = Math.max(64, options.maxPayloadChars ?? DEFAULT_MAX_PAYLOAD_CHARS);
    this.redact = options.redact ?? true;
    this.now = options.now ?? (() => new Date());
    try {
      mkdirSync(this.dir, { recursive: true });
    } catch {
      // A read-only workspace should degrade tracing, not crash the session.
    }
  }

  /** Subscribes the sink to a bus and returns an unsubscribe handle. */
  attach(bus: AgentEventBus): () => void {
    const unsubscribe = bus.subscribe((event) => this.handle(event));
    this.unsubscribers.add(unsubscribe);
    return () => {
      this.unsubscribers.delete(unsubscribe);
      unsubscribe();
    };
  }

  /** Records one event. Never throws: tracing must not affect agent behaviour. */
  handle(event: AgentEvent): void {
    if (this.closed) return;
    try {
      this.recordEvent(event);
    } catch {
      // Swallow: a full disk or locked file must not break the loop.
    }
  }

  /** Flushes buffered records (and pending delta summaries) to disk. */
  flush(sessionId?: string): void {
    if (sessionId) {
      this.flushDeltas(sessionId);
      this.flushBuffer(sessionId);
      return;
    }
    for (const id of this.writers.keys()) {
      this.flushDeltas(id);
      this.flushBuffer(id);
    }
  }

  /** Discards any buffered records and pending delta summaries for a deleted session. */
  discardSession(sessionId: string): void {
    this.writers.delete(sessionId);
  }

  close(): void {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers.clear();
    this.writers.clear();
  }

  /** Cumulative sink statistics; remains readable after {@link close}. */
  stats(): TraceSinkStats {
    return {
      records: this.totalRecords,
      bytes: this.totalBytes,
      sessions: this.seenSessions.size,
      rotations: this.totalRotations,
    };
  }

  /** Absolute path of a session's trace file (may not exist yet). */
  filePathFor(sessionId: string): string {
    return traceFilePath(this.dir, sessionId);
  }

  private recordEvent(event: AgentEvent): void {
    const sessionId = event.sessionId;
    const ts = eventTimestamp(event, this.now);

    switch (event.type) {
      case "thinking_delta":
        this.accumulate(event, "message_thinking", event.messageId, event.delta);
        return;
      case "message_delta":
        this.accumulate(event, "message_text", event.messageId, event.delta);
        return;
      case "tool_call_delta":
        this.accumulate(event, "tool_args", event.toolCallId, event.argumentsDelta, event.toolName);
        return;
      case "tool_update":
        this.accumulate(event, "tool_output", event.toolCallId, event.chunk, event.toolName);
        return;
      case "message_end": {
        // Delta summaries close before the boundary record so ordering stays readable.
        this.flushDeltas(sessionId, (acc) => acc.messageId === event.message.id);
        const message = event.message;
        const textBlocks = message.content.filter((block) => block.type === "text");
        const thinkingBlocks = message.content.filter((block) => block.type === "thinking");
        const toolCallBlocks = message.content.filter((block) => block.type === "tool_call");
        const text = textBlocks
          .map((block) => (block.type === "text" ? block.text : ""))
          .join("\n");
        this.write(sessionId, "message_end", ts, {
          messageId: message.id,
          role: message.role,
          provider: message.provider,
          model: message.model,
          stopReason: message.stopReason,
          usage: message.usage,
          textChars: text.length,
          textHash: text ? hashText(text) : undefined,
          thinkingBlocks: thinkingBlocks.length,
          toolCallCount: toolCallBlocks.length,
          toolNames: toolCallBlocks
            .map((block) => (block.type === "tool_call" ? block.name : ""))
            .filter(Boolean),
          ...(this.includeText ? { text: this.clean(text) } : {}),
        });
        return;
      }
      case "tool_start":
        this.write(sessionId, "tool_start", ts, {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: this.sanitize(event.args),
        });
        return;
      case "tool_end":
        this.flushDeltas(sessionId, (acc) => acc.toolCallId === event.toolCallId);
        this.write(sessionId, "tool_end", ts, {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          durationMs: event.durationMs,
          isError: Boolean(event.result.isError),
          truncated: Boolean(event.result.truncated),
          resultChars: event.result.content.length,
          artifactPath: event.result.artifactPath,
          ...(this.includeText ? { result: this.clean(event.result.content) } : {}),
        });
        return;
      case "turn_start":
        this.write(sessionId, "turn_start", ts, {
          turnIndex: event.turnIndex,
          inputMessageId: event.input.id,
          inputRole: event.input.role,
        });
        return;
      case "turn_end":
        this.flushDeltas(sessionId);
        this.write(sessionId, "turn_end", ts, {
          turnIndex: event.turnIndex,
          stopReason: event.stopReason,
          usage: event.usage,
        });
        return;
      case "agent_start":
        this.write(sessionId, "agent_start", ts, {});
        return;
      case "agent_end":
        this.flushDeltas(sessionId);
        this.write(sessionId, "agent_end", ts, {
          totalTurns: event.totalTurns,
          stopReason: event.stopReason,
        });
        this.flushBuffer(sessionId);
        return;
      case "compaction_start":
        this.write(sessionId, "compaction_start", ts, { reason: event.reason });
        return;
      case "compaction_end":
        this.write(sessionId, "compaction_end", ts, {
          compactedEntryCount: event.compactedEntryCount,
          summaryLength: event.summaryLength,
          consolidatedMemoryCount: event.consolidatedMemoryCount,
        });
        return;
      case "progress_checkpoint":
        this.write(sessionId, "progress_checkpoint", ts, {
          reason: event.reason,
          limit: event.limit,
          steps: event.steps,
          toolCalls: event.toolCalls,
          toolErrors: event.toolErrors,
          completedCount: event.completedCount,
          pendingCount: event.pendingCount,
          bodyChars: event.message.length,
        });
        return;
      case "steering_injected":
        this.write(sessionId, "steering_injected", ts, {
          skippedToolCalls: event.skippedToolCalls,
          textChars: event.message.content.length,
        });
        return;
      case "runtime_notification":
        this.write(sessionId, "runtime_notification", ts, {
          count: event.count,
          delivery: event.delivery,
          textChars: event.message.content.length,
        });
        return;
      case "subagent_start":
        this.write(sessionId, "subagent_start", ts, {
          subSessionId: event.subSessionId,
          role: event.role,
          depth: event.depth,
          provider: event.provider,
          model: event.model,
          taskChars: event.task.length,
          worktreeBranch: event.worktreeBranch,
        });
        return;
      case "subagent_end":
        this.write(sessionId, "subagent_end", ts, {
          subSessionId: event.subSessionId,
          role: event.role,
          depth: event.depth,
          stopReason: event.stopReason,
          durationMs: event.durationMs,
          usage: event.usage,
          worktreeBranch: event.worktreeBranch,
        });
        return;
      case "todo_updated":
        this.write(sessionId, "todo_updated", ts, { items: event.items.length });
        return;
      case "info":
        this.write(sessionId, "info", ts, { message: this.clean(event.message) });
        return;
      case "error":
        this.write(sessionId, "error", ts, {
          error: this.clean(event.error),
          recoverable: event.recoverable,
        });
        return;
      case "message_start":
        this.write(sessionId, "message_start", ts, {
          messageId: event.messageId,
          provider: event.provider,
          model: event.model,
        });
        return;
      default:
        return;
    }
  }

  private accumulate(
    event: AgentEvent,
    target: DeltaTarget,
    id: string,
    delta: string | undefined,
    toolName?: string,
  ): void {
    if (!this.includeFingerprints) return;
    const sessionId = event.sessionId;
    const key = deltaKey(sessionId, target, id);
    const writer = this.writerFor(sessionId);
    let acc = writer.deltas.get(key);
    if (!acc) {
      acc = {
        target,
        sessionId,
        workspaceId: this.workspaceId,
        messageId: target.startsWith("message_") ? id : undefined,
        toolCallId: target.startsWith("tool_") ? id : undefined,
        toolName,
        chunks: 0,
        chars: 0,
        hash: createHash("sha256"),
        preview: "",
      };
      writer.deltas.set(key, acc);
    }
    const text = delta ?? "";
    acc.chunks += 1;
    acc.chars += text.length;
    acc.hash.update(text);
    if (this.includeText && acc.preview.length < 200) {
      acc.preview = truncateString(`${acc.preview}${text}`, 200);
    }
  }

  /**
   * Emits coalesced delta summaries for the accumulators matched by `selector`,
   * leaving unmatched accumulators in place for a later boundary.
   */
  private flushDeltas(sessionId: string, selector?: (acc: DeltaAccumulator) => boolean): void {
    const writer = this.writers.get(sessionId);
    if (!writer || writer.deltas.size === 0) return;
    // Snapshot entries: write() may re-enter and must not observe a mutating map.
    for (const [key, acc] of [...writer.deltas.entries()]) {
      if (selector && !selector(acc)) continue;
      writer.deltas.delete(key);
      this.write(sessionId, "delta_summary", this.now().toISOString(), {
        target: acc.target,
        messageId: acc.messageId,
        toolCallId: acc.toolCallId,
        toolName: acc.toolName,
        chunks: acc.chunks,
        chars: acc.chars,
        hash: acc.hash.digest("hex").slice(0, 16),
        ...(this.includeText && acc.preview ? { preview: this.clean(acc.preview) } : {}),
      });
    }
  }

  private clean(text: string): string {
    const bounded = truncateString(text, this.maxPayloadChars);
    return this.redact ? redactSecrets(bounded) : bounded;
  }

  private sanitize(value: unknown): unknown {
    return sanitizeTraceValue(value, { maxChars: this.maxPayloadChars, redact: this.redact });
  }

  private writerFor(sessionId: string): SessionWriter {
    const existing = this.writers.get(sessionId);
    if (existing) return existing;
    const writer: SessionWriter = {
      sessionId,
      path: traceFilePath(this.dir, sessionId),
      seq: 0,
      bytes: 0,
      buffer: [],
      deltas: new Map(),
      rotations: 0,
    };
    this.writers.set(sessionId, writer);
    this.seenSessions.add(sessionId);
    return writer;
  }

  private write(sessionId: string, kind: string, ts: string, data: Record<string, unknown>): void {
    const writer = this.writerFor(sessionId);
    const compact: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      compact[key] = value;
    }
    writer.seq += 1;
    this.totalRecords += 1;
    const record: TraceRecord = {
      v: TRACE_RECORD_VERSION,
      seq: writer.seq,
      ts,
      sessionId,
      workspaceId: this.workspaceId,
      kind,
      data: compact,
    };
    writer.buffer.push(`${JSON.stringify(record)}\n`);
    if (writer.buffer.length >= FLUSH_THRESHOLD || BOUNDARY_KINDS.has(kind)) {
      this.flushBuffer(sessionId);
    }
  }

  private flushBuffer(sessionId: string): void {
    const writer = this.writers.get(sessionId);
    if (!writer || writer.buffer.length === 0) return;
    const payload = writer.buffer.join("");
    writer.buffer = [];
    const payloadBytes = Buffer.byteLength(payload, "utf8");
    if (writer.bytes > 0 && writer.bytes + payloadBytes > this.maxBytes) {
      this.rotate(writer);
    }
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(writer.path, payload, "utf8");
      writer.bytes += payloadBytes;
      this.totalBytes += payloadBytes;
    } catch {
      // Best effort: drop the batch rather than interrupting the agent.
    }
  }

  private rotate(writer: SessionWriter): void {
    try {
      const oldest = `${writer.path}.${this.maxFiles}`;
      if (existsSync(oldest)) rmSync(oldest, { force: true });
      for (let i = this.maxFiles - 1; i >= 1; i--) {
        const from = `${writer.path}.${i}`;
        if (existsSync(from)) renameSync(from, `${writer.path}.${i + 1}`);
      }
      if (existsSync(writer.path)) renameSync(writer.path, `${writer.path}.1`);
      writer.rotations += 1;
      this.totalRotations += 1;
    } catch {
      // Rotation is opportunistic; keep appending to the current file if it fails.
    }
    writer.bytes = 0;
  }
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Builds a sink from workspace config, or null when tracing is disabled. */
export function createTraceSink(params: {
  dir: string;
  workspaceId: string;
  config: TraceConfig;
}): TraceSink | null {
  if (!params.config.enabled) return null;
  return new TraceSink({
    dir: params.dir,
    workspaceId: params.workspaceId,
    includeText: params.config.includeText,
    includeFingerprints: params.config.includeFingerprints,
    maxBytes: params.config.maxBytes,
    maxFiles: params.config.maxFiles,
    maxPayloadChars: params.config.maxPayloadChars,
    redact: params.config.redact,
  });
}

// --- Aggregation -----------------------------------------------------------

export interface TraceToolStats {
  calls: number;
  errors: number;
  totalMs: number;
  avgMs: number;
}

export interface TraceSummary {
  sessionId: string | null;
  path: string;
  records: number;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  turns: number;
  assistantMessages: number;
  toolCalls: number;
  toolErrors: number;
  /** toolErrors / toolCalls, 0 when no tool calls ran */
  toolErrorRate: number;
  tools: Record<string, TraceToolStats>;
  compactions: number;
  steeringInjections: number;
  /** Turns cut short by a configured limit (resumability interventions) */
  progressCheckpoints: number;
  /** Distribution of interruption reasons */
  progressCheckpointReasons: Record<string, number>;
  subAgents: number;
  errors: number;
  stopReasons: Record<string, number>;
  usage: TokenUsage;
  /**
   * cacheReadTokens / prompt tokens, 0 when unknown. The prompt denominator depends
   * on the provider's cache accounting; see `src/llm/usage.ts`.
   */
  cacheHitRatio: number;
  streamed: {
    messageChunks: number;
    messageChars: number;
    thinkingChars: number;
    toolArgChars: number;
    toolOutputChars: number;
  };
}

function emptySummary(): TraceSummary {
  return {
    sessionId: null,
    path: "",
    records: 0,
    turns: 0,
    assistantMessages: 0,
    toolCalls: 0,
    toolErrors: 0,
    toolErrorRate: 0,
    tools: {},
    compactions: 0,
    steeringInjections: 0,
    progressCheckpoints: 0,
    progressCheckpointReasons: {},
    subAgents: 0,
    errors: 0,
    stopReasons: {},
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
    },
    cacheHitRatio: 0,
    streamed: {
      messageChunks: 0,
      messageChars: 0,
      thinkingChars: 0,
      toolArgChars: 0,
      toolOutputChars: 0,
    },
  };
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Folds one record's usage into the running totals.
 *
 * Returns whether that record followed the additive (Anthropic-style) cache
 * accounting, because the caller has to know it later: `aggregateTrace` overwrites
 * `usage.totalTokens` with `input + output` for display, which erases the very
 * signal the convention is inferred from.
 */
function addUsage(target: TokenUsage, raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const usage = raw as Record<string, unknown>;
  const inputTokens = num(usage.inputTokens);
  const outputTokens = num(usage.outputTokens);
  const cacheReadTokens = num(usage.cacheReadTokens);
  const cacheWriteTokens = num(usage.cacheWriteTokens);

  target.inputTokens += inputTokens;
  target.outputTokens += outputTokens;
  target.cacheReadTokens = (target.cacheReadTokens ?? 0) + cacheReadTokens;
  target.cacheWriteTokens = (target.cacheWriteTokens ?? 0) + cacheWriteTokens;

  return isAdditiveCacheConvention({
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: num(usage.totalTokens),
  });
}

/** Folds raw trace records into the metrics used to compare harness versions. */
export function aggregateTrace(records: TraceRecord[], path = ""): TraceSummary {
  const summary = emptySummary();
  summary.path = path;
  summary.records = records.length;
  let sawAdditiveUsage = false;

  for (const record of records) {
    const data = (record.data ?? {}) as Record<string, unknown>;
    if (!summary.sessionId) summary.sessionId = record.sessionId;
    if (!summary.startedAt) summary.startedAt = record.ts;
    summary.endedAt = record.ts;

    switch (record.kind) {
      case "turn_end":
        summary.turns += 1;
        if (typeof data.stopReason === "string") {
          summary.stopReasons[data.stopReason] = (summary.stopReasons[data.stopReason] ?? 0) + 1;
        }
        break;
      case "message_end":
        summary.assistantMessages += 1;
        if (addUsage(summary.usage, data.usage)) sawAdditiveUsage = true;
        break;
      case "tool_start":
        summary.toolCalls += 1;
        break;
      case "tool_end": {
        const name = typeof data.toolName === "string" ? data.toolName : "unknown";
        const stats = summary.tools[name] ?? { calls: 0, errors: 0, totalMs: 0, avgMs: 0 };
        const durationMs = num(data.durationMs);
        stats.calls += 1;
        stats.totalMs += durationMs;
        if (data.isError === true) {
          stats.errors += 1;
          summary.toolErrors += 1;
        }
        summary.tools[name] = stats;
        break;
      }
      case "compaction_end":
        summary.compactions += 1;
        break;
      case "steering_injected":
        summary.steeringInjections += 1;
        break;
      case "progress_checkpoint": {
        summary.progressCheckpoints += 1;
        const reason = typeof data.reason === "string" ? data.reason : "unknown";
        summary.progressCheckpointReasons[reason] =
          (summary.progressCheckpointReasons[reason] ?? 0) + 1;
        break;
      }
      case "subagent_end":
        summary.subAgents += 1;
        break;
      case "error":
        summary.errors += 1;
        break;
      case "delta_summary": {
        const target = data.target;
        const chars = num(data.chars);
        const chunks = num(data.chunks);
        if (target === "message_text") {
          summary.streamed.messageChars += chars;
          summary.streamed.messageChunks += chunks;
        } else if (target === "message_thinking") {
          summary.streamed.thinkingChars += chars;
        } else if (target === "tool_args") {
          summary.streamed.toolArgChars += chars;
        } else if (target === "tool_output") {
          summary.streamed.toolOutputChars += chars;
        }
        break;
      }
      default:
        break;
    }
  }

  for (const stats of Object.values(summary.tools)) {
    stats.avgMs = stats.calls > 0 ? Math.round(stats.totalMs / stats.calls) : 0;
  }
  summary.toolErrorRate = summary.toolCalls > 0 ? summary.toolErrors / summary.toolCalls : 0;
  summary.usage.totalTokens = summary.usage.inputTokens + summary.usage.outputTokens;
  const cacheRead = summary.usage.cacheReadTokens ?? 0;
  const promptTokens = sawAdditiveUsage
    ? summary.usage.inputTokens + cacheRead + (summary.usage.cacheWriteTokens ?? 0)
    : summary.usage.inputTokens;
  summary.cacheHitRatio = cacheHitRatioFrom(promptTokens, cacheRead);
  if (summary.startedAt && summary.endedAt) {
    const start = Date.parse(summary.startedAt);
    const end = Date.parse(summary.endedAt);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      summary.durationMs = end - start;
    }
  }
  return summary;
}

/** Reads a trace file, skipping malformed lines (a truncated tail is expected after crashes). */
export function readTraceFile(path: string): TraceRecord[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8");
  const records: TraceRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as TraceRecord;
      if (parsed && typeof parsed === "object" && typeof parsed.kind === "string") {
        records.push(parsed);
      }
    } catch {
      // Skip the partial line written by a hard crash.
    }
  }
  return records;
}

/** Convenience: read + aggregate in one call. */
export function summarizeTraceFile(path: string): TraceSummary {
  return aggregateTrace(readTraceFile(path), path);
}

/** Compact one-line rendering used by the `trace_summary` tool. */
export function formatTraceSummary(summary: TraceSummary): string {
  const seconds =
    summary.durationMs === undefined ? "n/a" : `${(summary.durationMs / 1000).toFixed(1)}s`;
  const lines = [
    `Session ${summary.sessionId ?? "?"} — ${summary.records} records over ${seconds}`,
    `turns=${summary.turns} messages=${summary.assistantMessages} toolCalls=${summary.toolCalls} toolErrors=${summary.toolErrors} (${(summary.toolErrorRate * 100).toFixed(1)}%)`,
    `tokens: in=${summary.usage.inputTokens} out=${summary.usage.outputTokens} cacheRead=${summary.usage.cacheReadTokens ?? 0} cacheHit=${(summary.cacheHitRatio * 100).toFixed(1)}%`,
    `compactions=${summary.compactions} steering=${summary.steeringInjections} subAgents=${summary.subAgents} errors=${summary.errors}`,
  ];

  if (summary.progressCheckpoints > 0) {
    const reasons = Object.entries(summary.progressCheckpointReasons)
      .map(([reason, count]) => `${reason}=${count}`)
      .join(" ");
    lines.push(`interruptions=${summary.progressCheckpoints}${reasons ? ` (${reasons})` : ""}`);
  }

  const toolNames = Object.keys(summary.tools).sort();
  if (toolNames.length > 0) {
    lines.push("tools:");
    for (const name of toolNames) {
      const stats = summary.tools[name];
      if (!stats) continue;
      lines.push(`  - ${name}: calls=${stats.calls} errors=${stats.errors} avgMs=${stats.avgMs}`);
    }
  }

  const stopReasons = Object.entries(summary.stopReasons);
  if (stopReasons.length > 0) {
    lines.push(
      `stopReasons: ${stopReasons.map(([reason, count]) => `${reason}=${count}`).join(" ")}`,
    );
  }

  return lines.join("\n");
}

const TraceParams = z.object({
  session: z
    .string()
    .optional()
    .describe("Session id to summarize (defaults to the current session)"),
  all: z
    .boolean()
    .optional()
    .describe("Summarize every traced session in this workspace (useful for trend comparison)"),
});

/**
 * Registers the `trace_summary` tool so the agent can measure its own behaviour and
 * compare a harness change against the previous run instead of guessing.
 */
export function createTraceTools(params: { dir: string; config: TraceConfig }): ToolDefinition[] {
  const tool: ToolDefinition<typeof TraceParams> = {
    name: "trace_summary",
    description:
      "Read the recorded execution trace and return aggregated metrics for a session: turns, tool calls, tool error rate, token usage, cache hit ratio, compaction and steering counts, and per-tool latency. Use it to measure whether a change actually improved agent behaviour.",
    category: "read",
    group: "quality",
    parameters: TraceParams,
    async execute(rawArgs, ctx) {
      if (!params.config.enabled) {
        return { content: "Tracing is disabled (trace.enabled = false).", isError: true };
      }
      const args = rawArgs as z.infer<typeof TraceParams>;

      if (args.all) {
        let entries: string[] = [];
        try {
          entries = readdirSync(params.dir).filter(
            (name) => name.endsWith(".jsonl") && !/\.\d+\.jsonl$/.test(name),
          );
        } catch {
          entries = [];
        }
        if (entries.length === 0) {
          return { content: `No trace files found in ${params.dir}.` };
        }
        const summaries = entries
          .map((name) => summarizeTraceFile(join(params.dir, name)))
          .sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
        const lines = summaries.map((summary) => {
          const [head, body] = formatTraceSummary(summary).split("\n");
          return `${head}\n${body ?? ""}`;
        });
        return {
          content: `${summaries.length} traced session(s) in ${params.dir}:\n\n${lines.join("\n\n")}`,
          details: { sessions: summaries.length },
        };
      }

      const sessionId = args.session?.trim() || ctx.sessionId;
      const path = traceFilePath(params.dir, sessionId);
      const summary = summarizeTraceFile(path);
      if (summary.records === 0) {
        return {
          content: `No trace records found for session "${sessionId}" (expected ${path}).`,
          isError: true,
        };
      }
      return {
        content: formatTraceSummary(summary),
        details: {
          sessionId: summary.sessionId,
          records: summary.records,
          toolCalls: summary.toolCalls,
          toolErrorRate: summary.toolErrorRate,
        },
      };
    },
  };

  return [tool];
}
