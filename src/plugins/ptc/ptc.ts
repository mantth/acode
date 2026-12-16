import quickjsVariant from "@jitl/quickjs-singlefile-mjs-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
  shouldInterruptAfterDeadline,
} from "quickjs-emscripten-core";
import { z } from "zod";
import type {
  ToolCallAuthorizer,
  ToolCategory,
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutionResult,
} from "../../core/types.js";
import type { AgentPlugin, PluginAPI } from "../types.js";

/**
 * Programmatic Tool Calling (PTC) plugin.
 *
 * Lets the model compose multiple tool calls as a single JavaScript program
 * instead of the ReAct-style call-wait-observe loop. The generated script runs
 * inside a QuickJS (WebAssembly) interpreter — a genuinely separate JS engine
 * with its own heap and intrinsics and no host bindings — and the only
 * capabilities it has are pure computation plus calls to explicitly allowlisted
 * tools via the injected `tools` namespace (e.g. `await tools.web_search({...})`).
 *
 * Why QuickJS instead of `node:vm`:
 *   `node:vm` creates a new *context* but shares the host *realm*. Any host
 *   function handed to the context leaks the host realm through
 *   `fn.constructor`, which is the real host `Function` — so
 *   `tools.someTool.constructor("return process")()` reaches `process`,
 *   `require`, `fs` and everything else the agent process can do. QuickJS is a
 *   separate interpreter: functions injected from the host become guest-realm
 *   function objects, and `process` / `require` / `fetch` / `WebAssembly` /
 *   timers simply do not exist on the guest global object.
 *
 * Benefits (see "Deploying Programmatic Tool Calling for Large-Scale Agentic
 * Systems", EMNLP 2026 industry track): intermediate tool results stay inside
 * the interpreter and never enter the model context, loops/retries/branching
 * happen without extra model turns, cutting input tokens and latency on
 * multi-step tool workflows.
 *
 * Security boundaries (mirrors the LangChain DeepAgents PTC guidance):
 *   - Only tools in allowlisted categories are bridged (default: read/network).
 *     Mutating/exec tools (write/edit/bash/...) stay OUT of the sandbox so the
 *     normal per-call permission approval path is never bypassed.
 *   - Wall-clock timeout (QuickJS interrupt handler + deadline polling) and a
 *     hard cap on bridged tool calls per program.
 *   - Heap cap per run; each execution gets a fresh WASM module + runtime +
 *     context, torn down afterwards, so nothing survives between programs.
 */

export type PtcOutputFormat = "json" | "text";

export type PtcErrorKind =
  | "config"
  | "syntax"
  | "runtime"
  | "timeout"
  | "aborted"
  | "stalled"
  | "sandbox";

export interface PtcToolCallRecord {
  name: string;
  ok: boolean;
  durationMs: number;
}

export interface PtcStructuredResult {
  ok: boolean;
  result?: unknown;
  error?: {
    kind: PtcErrorKind;
    message: string;
  };
  toolCalls?: PtcToolCallRecord[];
  logs?: string[];
  logsTruncated?: boolean;
  warnings?: string[];
}

export interface PtcPluginOptions {
  /**
   * Explicit allowlist of tool names the sandbox program may call.
   * Takes precedence over `allowedCategories` when non-empty. Names that do not
   * match a registered tool are reported back to the model rather than silently
   * dropped, so a typo is visible instead of looking like a missing capability.
   */
  allowedTools?: string[];
  /**
   * Tool categories the sandbox program may call when `allowedTools` is empty.
   * Default: ["read"]. Opting into "write"/"execute" is possible but note that
   * PTC bridges tools *outside* the normal per-call approval path.
   */
  allowedCategories?: ToolCategory[];
  /** Output format of `ptc_execute` results returned to the model (default "json"). */
  outputFormat?: PtcOutputFormat;
  /** Max tool calls issued from inside one program (default 24). */
  maxToolCalls?: number;
  /** Program wall-clock limit in ms (default 60_000, hard cap 300_000). */
  timeoutMs?: number;
  /** Heap limit for the QuickJS runtime, in MB (default 64, hard cap 512). */
  memoryLimitMb?: number;
}

const DEFAULT_ALLOWED_CATEGORIES: ToolCategory[] = ["read"];
const DEFAULT_OUTPUT_FORMAT: PtcOutputFormat = "json";
const DEFAULT_MAX_TOOL_CALLS = 24;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;
const DEFAULT_MEMORY_LIMIT_MB = 64;
const MAX_MEMORY_LIMIT_MB = 512;
/** Max delay the guest may request via `sleep(ms)`. */
const MAX_SLEEP_MS = 2_000;
/** Pump iterations in a row with no progress at all before declaring a stall. */
const MAX_STALLED_ITERATIONS = 64;
/** Host-side caps on captured console/tool logs so guest loops cannot OOM the host. */
const MAX_LOG_ENTRIES = 200;
const MAX_LOG_CHARS = 32_768;
const MAX_SINGLE_LOG_CHARS = 4_096;
/** Tool name of PTC itself — always excluded from bridging to prevent recursion. */
const PTC_TOOL_NAME = "ptc_execute";

const PtcExecuteParams = z.object({
  program: z
    .string()
    .min(1)
    .describe(
      "JavaScript source of an async function body. Call allowlisted tools with " +
        "`await tools.<tool_name>(args)` — loops, batching, filtering and retries are plain code. " +
        "Tool results resolve to parsed values: JSON payloads come back as real objects/arrays, " +
        "plain text as a string. Use `await tools.<name>.raw(args)` for the unparsed string. " +
        "Only tools configured in ptc.allowedTools / ptc.allowedCategories are bridged; " +
        "calling any other name throws. " +
        "Return the final value with `return`; intermediate results never reach the model. " +
        "Available globals: tools, console.log, sleep, JSON, Math, Date.",
    ),
});

/** Gateways installed on the guest global object, then deleted by the prelude. */
const BRIDGE_CALL = "__ptc$call";
const BRIDGE_LOG = "__ptc$log";
const BRIDGE_SLEEP = "__ptc$sleep";

function stringifySafe(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(toJsonSafeValue(value)) ?? String(value);
  } catch {
    return String(value);
  }
}

function toJsonSafeValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "undefined") {
    return undefined;
  }
  if (typeof value === "function" || typeof value === "symbol") {
    return String(value);
  }
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => {
        const normalized = toJsonSafeValue(item, seen);
        return normalized === undefined ? null : normalized;
      });
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const normalized = toJsonSafeValue(entry, seen);
      if (normalized !== undefined) out[key] = normalized;
    }
    return out;
  }
  return String(value);
}

function formatPtcError(
  outputFormat: PtcOutputFormat,
  kind: PtcErrorKind,
  message: string,
  textContent = message,
  extra?: {
    toolCalls?: PtcToolCallRecord[];
    logs?: string[];
    logsTruncated?: boolean;
    warnings?: string[];
  },
): ToolExecutionResult {
  const structured: PtcStructuredResult = {
    ok: false,
    error: { kind, message },
  };
  if (extra?.toolCalls && extra.toolCalls.length > 0) {
    structured.toolCalls = extra.toolCalls;
  }
  if (extra?.logs && extra.logs.length > 0) {
    structured.logs = extra.logs;
  }
  if (extra?.logsTruncated) {
    structured.logsTruncated = true;
  }
  if (extra?.warnings && extra.warnings.length > 0) {
    structured.warnings = extra.warnings;
  }
  return {
    content: outputFormat === "json" ? JSON.stringify(structured) : textContent,
    isError: true,
    details: structured as unknown as Record<string, unknown>,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Guest-side prelude: captures the host gateways, deletes them from the global
 * object (so guest code can neither find nor replace them), then installs the
 * frozen `tools`, `console` and `sleep` helpers.
 */
function buildPrelude(toolNames: string[]): string {
  const callKey = JSON.stringify(BRIDGE_CALL);
  const logKey = JSON.stringify(BRIDGE_LOG);
  const sleepKey = JSON.stringify(BRIDGE_SLEEP);
  return `
(function () {
  "use strict";
  const call = globalThis[${callKey}];
  const log = globalThis[${logKey}];
  const sleepHost = globalThis[${sleepKey}];
  const names = ${JSON.stringify(toolNames)};
  delete globalThis[${callKey}];
  delete globalThis[${logKey}];
  delete globalThis[${sleepKey}];

  const describe = (value) => {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.stack || value.name + ": " + value.message;
    try {
      const json = JSON.stringify(value);
      return json === undefined ? String(value) : json;
    } catch {
      return String(value);
    }
  };
  const emit = (level, args) => {
    let text;
    try {
      text = args.map(describe).join(" ");
    } catch {
      text = "<unserializable console arguments>";
    }
    log(level, text);
  };

  // Tool content arrives as a string. Only JSON objects and arrays are decoded:
  // scalars are deliberately left alone, because a file whose whole content is
  // a bare number (or true / null / a quoted word) must stay a string. The read
  // tool is bridged here, and coercing that text would drop .length and friends.
  const isStructuredPayload = (text) => {
    const trimmed = text.trim();
    return trimmed.charAt(0) === "{" || trimmed.charAt(0) === "[";
  };
  const toStructured = (content) => {
    if (typeof content !== "string") return content;
    if (!isStructuredPayload(content)) return content;
    try {
      return JSON.parse(content);
    } catch {
      return content;
    }
  };

  const invoke = async (name, args) => {
    let payload = "{}";
    if (args !== undefined) {
      payload = JSON.stringify(args);
      if (payload === undefined) payload = "{}";
    }
    const raw = await call(name, payload);
    const res = JSON.parse(raw);
    if (res && res.ok) return res.content;
    throw new Error((res && res.error) || name + " failed");
  };

  const tools = Object.create(null);
  for (const name of names) {
    const structured = async function (args) {
      return toStructured(await invoke(name, args));
    };
    // Escape hatch for callers that need the untouched string payload.
    Object.defineProperty(structured, "raw", {
      enumerable: false,
      configurable: false,
      writable: false,
      value: async function (args) {
        return invoke(name, args);
      },
    });
    Object.defineProperty(tools, name, {
      enumerable: true,
      configurable: false,
      writable: false,
      value: structured,
    });
  }
  Object.freeze(tools);

  const consoleObj = Object.freeze({
    log: function () { emit("log", Array.prototype.slice.call(arguments)); },
    info: function () { emit("log", Array.prototype.slice.call(arguments)); },
    debug: function () { emit("log", Array.prototype.slice.call(arguments)); },
    warn: function () { emit("warn", Array.prototype.slice.call(arguments)); },
    error: function () { emit("error", Array.prototype.slice.call(arguments)); },
  });

  const sleep = function (ms) {
    return sleepHost(typeof ms === "number" && isFinite(ms) ? ms : 0);
  };

  const lockDown = (name, value) => {
    Object.defineProperty(globalThis, name, {
      value: value,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  };
  lockDown("tools", tools);
  lockDown("console", consoleObj);
  lockDown("sleep", sleep);
})();
`;
}

interface PendingSettlement {
  deferred: QuickJSDeferredPromise;
  /** Timer backing a `sleep()` call, if any. */
  timer?: ReturnType<typeof setTimeout>;
  /** Tool call trace entry & start timestamp for bridged tool calls. */
  toolCallRecord?: PtcToolCallRecord;
  startedAt?: number;
}

type SettledOutcome =
  | { kind: "fulfilled"; value: unknown }
  | { kind: "rejected"; errorKind: PtcErrorKind; message: string };

/**
 * Per-execution host state. Everything crossing into the guest is a plain JSON
 * string, so no host object reference ever reaches guest code.
 */
class PtcExecution {
  private disposed = false;
  private readonly inflight = new Set<PendingSettlement>();
  private readonly deferredCleanup = new Set<QuickJSDeferredPromise>();
  private wake: (() => void) | null = null;
  private callsIssued = 0;
  private readonly log: string[] = [];
  private logChars = 0;
  private logTruncated = false;
  private readonly consoleLogs: string[] = [];
  private consoleLogChars = 0;
  private consoleLogsTruncated = false;
  private readonly toolCalls: PtcToolCallRecord[] = [];
  private readonly abort = new AbortController();
  private readonly deadline: number;
  private interrupted = false;

  constructor(
    private readonly api: PluginAPI,
    private readonly vm: QuickJSContext,
    private readonly runtime: QuickJSRuntime,
    private readonly toolNames: string[],
    private readonly maxToolCalls: number,
    private readonly timeoutMs: number,
    private readonly outputFormat: PtcOutputFormat,
    private readonly warnings: string[],
    private readonly authorizeToolCall: ToolCallAuthorizer,
    private readonly outerCtx: ToolExecutionContext,
  ) {
    this.deadline = Date.now() + timeoutMs;
    const outerSignal = outerCtx.signal;
    if (outerSignal.aborted) this.abortAll();
    else outerSignal.addEventListener("abort", () => this.abortAll(), { once: true });
  }

  private appendLog(line: string): void {
    if (this.logTruncated) return;
    if (this.log.length >= MAX_LOG_ENTRIES || this.logChars >= MAX_LOG_CHARS) {
      this.logTruncated = true;
      this.log.push("... (log truncated)");
      return;
    }
    const clipped =
      line.length > MAX_SINGLE_LOG_CHARS ? `${line.slice(0, MAX_SINGLE_LOG_CHARS)}…` : line;
    const remaining = MAX_LOG_CHARS - this.logChars;
    const finalLine = clipped.length > remaining ? `${clipped.slice(0, remaining)}…` : clipped;
    this.log.push(finalLine);
    this.logChars += finalLine.length;
  }

  private appendConsoleLog(line: string): void {
    this.appendLog(line);
    if (this.consoleLogsTruncated) return;
    if (this.consoleLogs.length >= MAX_LOG_ENTRIES || this.consoleLogChars >= MAX_LOG_CHARS) {
      this.consoleLogsTruncated = true;
      return;
    }
    const clipped =
      line.length > MAX_SINGLE_LOG_CHARS ? `${line.slice(0, MAX_SINGLE_LOG_CHARS)}…` : line;
    const remaining = MAX_LOG_CHARS - this.consoleLogChars;
    const finalLine = clipped.length > remaining ? `${clipped.slice(0, remaining)}…` : clipped;
    this.consoleLogs.push(finalLine);
    this.consoleLogChars += finalLine.length;
  }

  /** Installs the three host gateways on the guest global object. */
  installBridge(): void {
    const { vm } = this;

    const callHandle = vm.newFunction(BRIDGE_CALL, (nameHandle, payloadHandle) => {
      const name = vm.getString(nameHandle);
      const payload = vm.getString(payloadHandle);
      return this.beginToolCall(name, payload).handle;
    });
    vm.setProp(vm.global, BRIDGE_CALL, callHandle);
    callHandle.dispose();

    const logHandle = vm.newFunction(BRIDGE_LOG, (levelHandle, textHandle) => {
      const level = vm.getString(levelHandle);
      const text = vm.getString(textHandle);
      const prefix = level === "log" ? "" : `[${level}] `;
      this.appendConsoleLog(`${prefix}${text}`);
    });
    vm.setProp(vm.global, BRIDGE_LOG, logHandle);
    logHandle.dispose();

    const sleepHandle = vm.newFunction(BRIDGE_SLEEP, (msHandle) => {
      const requested = vm.getNumber(msHandle);
      const ms = Math.max(0, Math.min(Number.isFinite(requested) ? requested : 0, MAX_SLEEP_MS));
      const deferred = vm.newPromise();
      if (this.disposed || this.abort.signal.aborted) return deferred.handle;
      const entry: PendingSettlement = { deferred };
      entry.timer = setTimeout(() => {
        this.settleResolve(entry, JSON.stringify({ ok: true, content: "" }));
      }, ms);
      entry.timer.unref?.();
      this.inflight.add(entry);
      return deferred.handle;
    });
    vm.setProp(vm.global, BRIDGE_SLEEP, sleepHandle);
    sleepHandle.dispose();
  }

  /** Runs the guest program to completion and returns the tool result. */
  async execute(program: string): Promise<ToolExecutionResult> {
    const { vm } = this;

    const prelude = vm.evalCode(buildPrelude(this.toolNames));
    if (prelude.error) {
      const message = this.describeError(prelude.error);
      if (prelude.error.alive) prelude.error.dispose();
      const fullMessage = `PTC sandbox bootstrap failed: ${message}`;
      return formatPtcError(this.outputFormat, "sandbox", fullMessage, fullMessage, {
        warnings: this.warnings,
      });
    }
    if (prelude.value.alive) prelude.value.dispose();

    // Wrap the user program in an async IIFE so top-level `await` works.
    const evaluated = vm.evalCode(`(async () => {\n${program}\n})()`, "ptc-program.js", {
      type: "global",
    });
    if (evaluated.error) {
      const name = this.handleField(evaluated.error, "name");
      const message = this.describeError(evaluated.error);
      if (evaluated.error.alive) evaluated.error.dispose();
      const isSyntax = name === "SyntaxError";
      const label = isSyntax ? "Syntax error in program" : "Program failed";
      const fullMessage = `${label}: ${message}`;
      return formatPtcError(
        this.outputFormat,
        isSyntax ? "syntax" : "runtime",
        fullMessage,
        fullMessage,
        { warnings: this.warnings },
      );
    }

    const promiseHandle = evaluated.value;
    try {
      const outcome = await this.pumpUntilSettled(promiseHandle);
      if (outcome.kind === "rejected") {
        return this.failureResult(outcome.errorKind, outcome.message);
      }

      const structured: PtcStructuredResult = { ok: true };
      if (outcome.value !== undefined) {
        structured.result = toJsonSafeValue(outcome.value);
      }
      if (this.toolCalls.length > 0) {
        structured.toolCalls = this.toolCalls;
      }
      if (this.consoleLogs.length > 0) {
        structured.logs = this.consoleLogs;
      }
      if (this.consoleLogsTruncated) {
        structured.logsTruncated = true;
      }
      if (this.warnings.length > 0) {
        structured.warnings = this.warnings;
      }

      if (this.outputFormat === "json") {
        return {
          content: JSON.stringify(structured),
          details: structured as unknown as Record<string, unknown>,
        };
      }

      const output = outcome.value === undefined ? "(no return value)" : stringifySafe(outcome.value);
      const callLines = this.log.filter((line) => line.startsWith("→"));
      const logLine =
        this.log.length > 0 ? `\nTool calls (${callLines.length}):\n${this.log.join("\n")}` : "";
      const warningPrefix = this.warnings.length > 0 ? `${this.warnings.join("\n")}\n` : "";
      return {
        content: `${warningPrefix}${output}${logLine}`,
        details: structured as unknown as Record<string, unknown>,
      };
    } finally {
      if (promiseHandle.alive) promiseHandle.dispose();
    }
  }

  /** Aborts every outstanding host call (propagated to bridged tools) and wakes the pump loop. */
  abortAll(): void {
    if (!this.abort.signal.aborted) this.abort.abort();
    this.notify();
  }

  /** Tears down host state. Safe to call more than once. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of [...this.inflight]) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.deferred.alive) entry.deferred.dispose();
    }
    this.inflight.clear();
    for (const deferred of [...this.deferredCleanup]) {
      if (deferred.alive) deferred.dispose();
    }
    this.deferredCleanup.clear();
    this.notify();
    try {
      this.runtime.removeInterruptHandler();
    } catch {
      // runtime may already be torn down
    }
  }

  // --- tool bridging -------------------------------------------------------

  private beginToolCall(name: string, payload: string): QuickJSDeferredPromise {
    const { vm } = this;
    const deferred = vm.newPromise();
    if (this.disposed) return deferred;

    if (this.abort.signal.aborted || this.interrupted) {
      this.rejectImmediately(deferred, "PTC execution aborted.");
      return deferred;
    }
    if (this.callsIssued >= this.maxToolCalls) {
      this.rejectImmediately(
        deferred,
        `PTC tool call budget exhausted (${this.maxToolCalls} calls)`,
      );
      return deferred;
    }

    let args: Record<string, unknown>;
    try {
      const parsed: unknown = payload ? JSON.parse(payload) : {};
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.rejectImmediately(deferred, `${name}: arguments must be a JSON object`);
        return deferred;
      }
      args = parsed as Record<string, unknown>;
    } catch {
      this.rejectImmediately(deferred, `${name}: arguments were not valid JSON`);
      return deferred;
    }

    this.callsIssued++;
    const startedAt = Date.now();
    const toolCallRecord: PtcToolCallRecord = { name, ok: false, durationMs: 0 };
    this.toolCalls.push(toolCallRecord);
    const entry: PendingSettlement = { deferred, toolCallRecord, startedAt };
    this.inflight.add(entry);
    this.appendLog(`→ ${name}`);

    // Every bridged call goes through ToolAuthorizer first — the same gate a
    // top-level tool call passes. PTC must not become a permission bypass.
    void this.runAuthorized(name, args)
      .then((res) => {
        toolCallRecord.ok = !res.isError;
        toolCallRecord.durationMs = Math.max(0, Date.now() - startedAt);
        this.appendLog(res.isError ? `✗ ${name}` : `✓ ${name}`);
        if (res.isError) this.settleReject(entry, `${name} failed: ${res.content}`);
        else this.settleResolve(entry, JSON.stringify({ ok: true, content: res.content }));
      })
      .catch((err: unknown) => {
        toolCallRecord.ok = false;
        toolCallRecord.durationMs = Math.max(0, Date.now() - startedAt);
        this.appendLog(`✗ ${name}`);
        this.settleReject(entry, `${name} failed: ${errorMessage(err)}`);
      });

    return deferred;
  }

  /**
   * Authorizes then executes one bridged tool call.
   *
   * Fails closed: if no authorizer was wired, the call is refused rather than run
   * unapproved. A denied call surfaces to guest code as a thrown Error so the
   * program can catch it and adapt.
   */
  private async runAuthorized(
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolExecutionResult> {
    const decision = await this.authorizeToolCall(name, args);
    if (!decision) {
      return {
        content:
          `Nested tool call to "${name}" was not authorized: no authorization ` +
          "context is available for this run, so the call was refused.",
        isError: true,
      };
    }
    if (!decision.allowed) {
      return {
        content: `Tool execution denied: ${decision.reason ?? "permission policy"}`,
        isError: true,
      };
    }
    // Honour arg rewrites, session/worktree context, and external-path grants from the authorizer.
    return await this.api.executeTool(name, decision.modifiedArgs ?? args, this.abort.signal, {
      sessionId: this.outerCtx.sessionId,
      workspaceId: this.outerCtx.workspaceId,
      workspaceRoot: this.outerCtx.workspaceRoot,
      scratchDir: this.outerCtx.scratchDir,
      allowOutsideWorkspace: Boolean(
        decision.allowOutsideWorkspace || this.outerCtx.allowOutsideWorkspace,
      ),
      ...(this.outerCtx.allowedExternalPaths
        ? { allowedExternalPaths: this.outerCtx.allowedExternalPaths }
        : {}),
    });
  }

  private rejectImmediately(deferred: QuickJSDeferredPromise, message: string): void {
    if (!deferred.alive || this.disposed) return;
    const handle = this.vm.newError(message);
    try {
      deferred.reject(handle);
    } finally {
      handle.dispose();
    }
    // Keep `deferred` alive until `BRIDGE_CALL` returns `deferred.handle` to QuickJS,
    // then dispose on the next microtask (or during execution.dispose()).
    this.deferredCleanup.add(deferred);
    queueMicrotask(() => {
      this.deferredCleanup.delete(deferred);
      if (deferred.alive) deferred.dispose();
    });
  }

  private settleResolve(entry: PendingSettlement, payload: string): void {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.deferred.alive && !this.disposed) {
      const handle = this.vm.newString(payload);
      try {
        entry.deferred.resolve(handle);
      } finally {
        handle.dispose();
        entry.deferred.dispose();
      }
    } else if (entry.deferred.alive) {
      entry.deferred.dispose();
    }
    this.finish(entry);
  }

  private settleReject(entry: PendingSettlement, message: string): void {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.deferred.alive && !this.disposed) {
      const handle = this.vm.newError(message);
      try {
        entry.deferred.reject(handle);
      } finally {
        handle.dispose();
        entry.deferred.dispose();
      }
    } else if (entry.deferred.alive) {
      entry.deferred.dispose();
    }
    this.finish(entry);
  }

  private finish(entry: PendingSettlement): void {
    this.inflight.delete(entry);
    this.notify();
  }

  private notify(): void {
    const wake = this.wake;
    if (wake) {
      this.wake = null;
      wake();
    }
  }

  // --- guest event loop ----------------------------------------------------

  /**
   * Drives the guest event loop until the program's promise settles.
   *
   * QuickJS only advances guest promises when the host calls
   * `executePendingJobs()`, so the loop alternates between:
   *   1. waiting for an outstanding bridged host call (tool / sleep) to settle, and
   *   2. draining the guest microtask queue.
   */
  private async pumpUntilSettled(promiseHandle: QuickJSHandle): Promise<SettledOutcome> {
    const { vm, runtime } = this;
    let stalledIterations = 0;

    for (;;) {
      if (this.abort.signal.aborted) {
        this.stopInterpreter();
        return {
          kind: "rejected",
          errorKind: "aborted",
          message: "PTC execution aborted by the caller.",
        };
      }
      if (Date.now() > this.deadline) {
        this.stopInterpreter();
        return {
          kind: "rejected",
          errorKind: "timeout",
          message: `PTC program exceeded the ${this.timeoutMs}ms wall-clock limit.`,
        };
      }

      const state = vm.getPromiseState(promiseHandle);
      if (state.type === "fulfilled") {
        return { kind: "fulfilled", value: this.consume(state.value) };
      }
      if (state.type === "rejected") {
        const message = this.describeError(state.error);
        if (state.error.alive) state.error.dispose();
        return { kind: "rejected", errorKind: "runtime", message };
      }

      // Always drain ready guest microtasks BEFORE sleeping on remaining host calls,
      // so `Promise.race([fast, slow])` and pipelined `await`s advance as soon as any
      // bridged call resolves rather than waiting for all inflight calls to finish.
      const pumped = runtime.executePendingJobs();
      if (pumped.error) {
        const message = this.describeError(pumped.error);
        if (pumped.error.alive) pumped.error.dispose();
        if (this.isInterrupt(message)) {
          return {
            kind: "rejected",
            errorKind: "timeout",
            message: `PTC program exceeded the ${this.timeoutMs}ms wall-clock limit.`,
          };
        }
        return { kind: "rejected", errorKind: "runtime", message };
      }

      const executed = typeof pumped.value === "number" ? pumped.value : 0;
      const after = vm.getPromiseState(promiseHandle);
      if (after.type === "fulfilled") {
        return { kind: "fulfilled", value: this.consume(after.value) };
      }
      if (after.type === "rejected") {
        const message = this.describeError(after.error);
        if (after.error.alive) after.error.dispose();
        return { kind: "rejected", errorKind: "runtime", message };
      }

      if (this.inflight.size > 0) {
        stalledIterations = 0;
        const remainingMs = this.deadline - Date.now();
        if (remainingMs <= 0) continue;
        // Wake on the next host settlement, external abort, or wall-clock deadline.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (this.wake === onWake) this.wake = null;
            resolve();
          }, remainingMs);
          timer.unref?.();
          const onWake = () => {
            clearTimeout(timer);
            resolve();
          };
          this.wake = onWake;
        });
        continue;
      }

      stalledIterations = executed > 0 ? 0 : stalledIterations + 1;
      if (stalledIterations >= MAX_STALLED_ITERATIONS) {
        return {
          kind: "rejected",
          errorKind: "stalled",
          message:
            "Program stalled: it awaits a promise nothing can resolve " +
            "(only `tools.*`, `sleep` and guest microtasks can make progress).",
        };
      }
    }
  }

  /** Stops the interpreter and rejects anything still in flight. */
  private stopInterpreter(): void {
    this.interrupted = true;
    this.abortAll();
    const now = Date.now();
    for (const entry of [...this.inflight]) {
      if (entry.toolCallRecord && entry.startedAt !== undefined) {
        entry.toolCallRecord.ok = false;
        entry.toolCallRecord.durationMs = Math.max(0, now - entry.startedAt);
      }
      this.settleReject(entry, "PTC execution interrupted.");
    }
    try {
      this.runtime.setInterruptHandler(() => true);
    } catch {
      // runtime already gone
    }
  }

  private isInterrupt(message: string): boolean {
    return /interrupted/i.test(message);
  }

  // --- guest value inspection ---------------------------------------------

  private consume(handle: QuickJSHandle): unknown {
    try {
      return this.vm.dump(handle);
    } catch {
      return undefined;
    } finally {
      if (handle.alive) handle.dispose();
    }
  }

  private handleField(handle: QuickJSHandle, field: "name" | "message"): string {
    const dump = this.safeDump(handle);
    if (dump && typeof dump === "object" && field in dump) {
      const value = (dump as Record<string, unknown>)[field];
      if (value !== undefined) return String(value);
    }
    return "";
  }

  private describeError(handle: QuickJSHandle): string {
    const dump = this.safeDump(handle);
    if (typeof dump === "string") return dump;
    if (dump && typeof dump === "object") {
      const obj = dump as Record<string, unknown>;
      if (obj.message !== undefined) return String(obj.message);
      if (obj.name !== undefined) return String(obj.name);
    }
    return "unknown error";
  }

  private safeDump(handle: QuickJSHandle): unknown {
    try {
      return this.vm.dump(handle);
    } catch {
      return undefined;
    }
  }

  private failureResult(errorKind: PtcErrorKind, message: string): ToolExecutionResult {
    const logTail = this.log.slice(-8).join("\n");
    const textContent = `Program failed: ${message}${logTail ? `\nRecent tool calls:\n${logTail}` : ""}`;
    return formatPtcError(this.outputFormat, errorKind, message, textContent, {
      toolCalls: this.toolCalls,
      logs: this.consoleLogs,
      logsTruncated: this.consoleLogsTruncated,
      warnings: this.warnings,
    });
  }
}

/**
 * Instantiates a pristine QuickJS WASM module. Each execution gets its own
 * module, runtime and context, so guest state (prototype pollution,
 * monkeypatched intrinsics, retained handles) can never survive into the next
 * program.
 */
async function createIsolatedModule(): Promise<QuickJSWASMModule> {
  return newQuickJSWASMModuleFromVariant(quickjsVariant);
}

/**
 * Builds the `ptc_execute` tool definition.
 */
export function createPtcExecuteTool(
  api: PluginAPI,
  optionsOrGetter: PtcPluginOptions | (() => PtcPluginOptions) = {},
): ToolDefinition {
  const resolveOptions =
    typeof optionsOrGetter === "function" ? optionsOrGetter : () => optionsOrGetter;

  const tool: ToolDefinition<typeof PtcExecuteParams> = {
    name: PTC_TOOL_NAME,
    description:
      "Run a JavaScript program that composes multiple allowlisted tool calls (loops, batching, " +
      "filtering, retries) in a single step. Tools are callable via `await tools.<name>(args)`; " +
      "the program's return value is the only thing reported back (as structured JSON by default, " +
      "with `ok`, `result`/`error`, `toolCalls`, `logs`, `warnings`) — intermediate tool results do " +
      "not enter the conversation. Bridged tools resolve to parsed values (JSON becomes a real " +
      "object/array) so results can be indexed and iterated directly; `tools.<name>.raw()` " +
      "returns the unparsed string. Prefer this over issuing many sequential tool calls when the " +
      "workflow has clear code-shaped structure (fan-out over a list, fetch-then-filter, retry " +
      "with backoff). The program runs in an isolated QuickJS interpreter: there is no `process`, " +
      "no `require`, no filesystem and no network beyond the configured allowlisted tools (inspect " +
      "`Object.keys(tools)` to see bridged tool names). Only tools configured for PTC are bridged; " +
      "call any other tool directly instead.",
    // Composing allowlisted calls is not a network capability per se; the tools it
    // bridges carry their own categories. "custom" has its own permission policy
    // (permissions.custom) instead of silently riding on network access.
    category: "custom",
    group: "plugin",
    parameters: PtcExecuteParams,
    async execute(rawArgs, ctx) {
      const options = resolveOptions();
      const outputFormat: PtcOutputFormat = options.outputFormat ?? DEFAULT_OUTPUT_FORMAT;
      const program = String((rawArgs as { program?: unknown }).program ?? "").trim();
      if (!program) {
        return formatPtcError(outputFormat, "config", "Missing `program` source.");
      }

      const explicitTools = [...new Set(options.allowedTools ?? [])].filter(
        (name) => name.length > 0 && name !== PTC_TOOL_NAME,
      );
      const allowedCategories = new Set(options.allowedCategories ?? DEFAULT_ALLOWED_CATEGORIES);
      const maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
      const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
      const memoryLimitBytes =
        Math.min(options.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB, MAX_MEMORY_LIMIT_MB) *
        1024 *
        1024;

      // Snapshot allowlisted tool names from the live registry so dynamically
      // registered / MCP tools discovered later are picked up. Always exclude
      // `ptc_execute` itself to prevent recursive QuickJS nesting.
      const registry = api.listTools().filter((t) => t.name !== PTC_TOOL_NAME);
      let toolNames: string[];
      let unknownNames: string[] = [];
      if (explicitTools.length > 0) {
        // Explicit allowlist wins; report typos instead of silently dropping them.
        const known = new Set(registry.map((t) => t.name));
        unknownNames = explicitTools.filter((name) => !known.has(name));
        toolNames = explicitTools.filter((name) => known.has(name));
      } else {
        toolNames = registry.filter((t) => allowedCategories.has(t.category)).map((t) => t.name);
      }
      if (toolNames.length === 0) {
        const detail =
          unknownNames.length > 0
            ? `None of the configured ptc.allowedTools are registered: ${unknownNames.join(", ")}.`
            : "No tools match the configured ptc.allowedCategories.";
        return formatPtcError(outputFormat, "config", `No tools available for PTC. ${detail}`);
      }
      // Some names resolved, some did not: run anyway but tell the model, so a
      // misconfigured allowlist looks like a config bug rather than a missing tool.
      const warnings =
        unknownNames.length > 0
          ? [`Ignored unknown ptc.allowedTools entries: ${unknownNames.join(", ")}.`]
          : [];

      // Nested calls must re-enter ToolAuthorizer. When the host did not wire one
      // (e.g. a plugin unit test or an embedding without a session runtime) we still
      // refuse every bridged call instead of silently executing it unapproved.
      const authorizeToolCall: ToolCallAuthorizer =
        ctx.authorizeToolCall ?? (async () => undefined);

      let module: QuickJSWASMModule | null = null;
      let runtime: QuickJSRuntime | null = null;
      let vm: QuickJSContext | null = null;
      let execution: PtcExecution | null = null;

      try {
        module = await createIsolatedModule();
        if (ctx.signal.aborted) {
          return formatPtcError(outputFormat, "aborted", "PTC execution aborted by the caller.", undefined, {
            warnings,
          });
        }
        runtime = module.newRuntime();
        runtime.setMemoryLimit(memoryLimitBytes);
        runtime.setMaxStackSize(1024 * 1024);
        runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + timeoutMs));
        vm = runtime.newContext();

        execution = new PtcExecution(
          api,
          vm,
          runtime,
          toolNames,
          maxToolCalls,
          timeoutMs,
          outputFormat,
          warnings,
          authorizeToolCall,
          ctx,
        );
        execution.installBridge();
        return await execution.execute(program);
      } catch (err) {
        return formatPtcError(
          outputFormat,
          "sandbox",
          `PTC sandbox error: ${errorMessage(err)}`,
          undefined,
          { warnings },
        );
      } finally {
        try {
          execution?.dispose();
        } catch {
          // best effort
        }
        try {
          vm?.dispose();
        } catch {
          // best effort
        }
        try {
          runtime?.dispose();
        } catch {
          // best effort
        }
      }
    },
  };
  return tool as unknown as ToolDefinition;
}

/**
 * Optional PTC plugin — enable via `plugins: ["ptc"]` in config.json or `--plugin ptc`.
 */
export function createPtcPlugin(
  options: PtcPluginOptions | (() => PtcPluginOptions) = {},
): AgentPlugin {
  return {
    name: "ptc",
    version: "0.2.0",
    description:
      "Programmatic Tool Calling: lets the model compose allowlisted tool calls as QuickJS-sandboxed JavaScript programs (loops, batching, retries) instead of ReAct-style step-by-step calls",
    setup(api: PluginAPI) {
      api.registerTool(createPtcExecuteTool(api, options));
    },
  };
}

export const ptcPlugin: AgentPlugin = createPtcPlugin();
