import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { z } from "zod";
import type { SandboxConfig } from "../config/types.js";
import {
  cleanPowerShellClixml,
  closeFdSafely,
  mergeSandboxReadOnlyPaths,
  openSeccompFilterFd,
  wrapCommandWithSandbox,
} from "../core/sandbox.js";
import type { ToolDefinition } from "../core/types.js";

export type BackgroundProcessStatus = "running" | "exited";

export type NotifyOnExitPolicy = "always" | "on_error" | "never";

export type NotifyOnExitOption = boolean | NotifyOnExitPolicy;

export function normalizeNotifyOnExitPolicy(option?: NotifyOnExitOption): NotifyOnExitPolicy {
  if (option === undefined || option === true || option === "always") return "always";
  if (option === false || option === "never") return "never";
  return "on_error";
}

export function shouldNotifyProcessExit(
  policy: NotifyOnExitPolicy,
  exitCode: number | null,
  exitSignal: NodeJS.Signals | null,
): boolean {
  if (policy === "never") return false;
  if (policy === "always") return true;
  return exitCode !== 0 || exitSignal !== null;
}

export interface BackgroundProcessSnapshot {
  id: string;
  sessionId?: string;
  command: string;
  cwd: string;
  pid?: number;
  status: BackgroundProcessStatus;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  startedAt: string;
  endedAt?: string;
  outputBytes: number;
  notifyOnExit: boolean;
  notifyPolicy?: NotifyOnExitPolicy;
}

export interface BackgroundProcessEvent {
  type: "started" | "exited";
  snapshot: BackgroundProcessSnapshot;
  /** Tail of buffered output captured at exit for callback notifications */
  outputTail?: string;
  /** True when stopped explicitly via stop() / stopAll() rather than exiting naturally */
  stoppedManually?: boolean;
  /** True when the process already exited before start() returned */
  exitedDuringStart?: boolean;
}

export type BackgroundProcessListener = (event: BackgroundProcessEvent) => void;

interface ManagedBackgroundProcess {
  id: string;
  sessionId?: string;
  command: string;
  cwd: string;
  child: ChildProcessWithoutNullStreams;
  status: BackgroundProcessStatus;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  startedAt: string;
  endedAt?: string;
  output: string;
  /** Byte/char offset already consumed by incremental readOutput calls */
  readCursor: number;
  /** Number of leading chars dropped when buffer exceeded maxBufferChars */
  droppedChars: number;
  notifyPolicy: NotifyOnExitPolicy;
  stoppedManually: boolean;
  startReturned: boolean;
  exitNotified: boolean;
  /**
   * True once the agent has already observed the exited state (via start(), readOutput(),
   * stop(), or runtime notification drain). Prevents stale/duplicate exit callbacks.
   */
  exitAcknowledged: boolean;
  /** Cached exit event payload for lazy pull/drain by AgentLoop */
  exitEvent?: BackgroundProcessEvent;
  waiters: Set<() => void>;
}

const MAX_BUFFER_CHARS = 256 * 1024;
const MAX_RUNNING_PROCESSES = 12;
const MAX_TRACKED_PROCESSES = 32;

/**
 * Kills a background process and everything it spawned.
 *
 * On Windows there is no process group to signal (negative PIDs are unsupported), so killing the
 * shell wrapper alone leaves the real command running as an orphan — the pipes stay open, `close`
 * never fires, and the entry looks busy forever while a stray process keeps burning CPU.
 * `taskkill /T` walks the tree instead. The returned promise resolves once the kill has been
 * issued, so callers that need the exit event can await it rather than racing it.
 */
function killProcessTree(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): Promise<void> {
  const pid = child.pid;

  if (pid && process.platform === "win32") {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.once("exit", done);
        killer.once("error", () => {
          // taskkill unavailable: fall back to a direct signal.
          try {
            child.kill(signal);
          } catch {
            // Already gone.
          }
          done();
        });
        // Never let a hung taskkill block the caller.
        const timer = setTimeout(done, 2_000);
        timer.unref?.();
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Already gone.
        }
        done();
      }
    });
  }

  if (pid) {
    try {
      // Negative PID signals the entire process group created with detached: true
      process.kill(-pid, signal);
      return Promise.resolve();
    } catch {
      // Fall through to direct child kill
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited
  }
  return Promise.resolve();
}

/**
 * Manages long-running background shell processes (dev servers, watchers, tunnels)
 * with incremental log reading, stdin interaction, process-group cleanup, and automatic
 * teardown on RuntimeContainer disposal.
 */
export class BackgroundProcessManager {
  private readonly processes = new Map<string, ManagedBackgroundProcess>();
  private readonly listeners = new Set<BackgroundProcessListener>();

  private readonly getSandbox: () => SandboxConfig | undefined;

  constructor(sandbox?: SandboxConfig | (() => SandboxConfig | undefined)) {
    this.getSandbox = typeof sandbox === "function" ? sandbox : () => sandbox;
  }

  subscribe(listener: BackgroundProcessListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: BackgroundProcessEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener errors so process management never crashes
      }
    }
  }

  private notifyWaiters(entry: ManagedBackgroundProcess): void {
    for (const wake of entry.waiters) {
      wake();
    }
    entry.waiters.clear();
  }

  private pruneOldExited(): void {
    if (this.processes.size < MAX_TRACKED_PROCESSES) return;
    for (const [id, entry] of this.processes) {
      if (entry.status === "exited") {
        this.processes.delete(id);
        if (this.processes.size < MAX_TRACKED_PROCESSES) break;
      }
    }
  }

  private toSnapshot(entry: ManagedBackgroundProcess): BackgroundProcessSnapshot {
    return {
      id: entry.id,
      sessionId: entry.sessionId,
      command: entry.command,
      cwd: entry.cwd,
      pid: entry.child.pid,
      status: entry.status,
      exitCode: entry.exitCode,
      exitSignal: entry.exitSignal,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      outputBytes: Buffer.byteLength(entry.output, "utf8"),
      notifyOnExit: entry.notifyPolicy !== "never",
      notifyPolicy: entry.notifyPolicy,
    };
  }

  private emitExitOnce(entry: ManagedBackgroundProcess): void {
    if (entry.exitNotified) return;
    entry.exitNotified = true;
    const exitedDuringStart = !entry.startReturned;
    if (
      exitedDuringStart ||
      entry.stoppedManually ||
      !shouldNotifyProcessExit(entry.notifyPolicy, entry.exitCode, entry.exitSignal)
    ) {
      entry.exitAcknowledged = true;
    }
    const tailLimit = 4_000;
    const outputTail =
      entry.output.length > tailLimit ? entry.output.slice(-tailLimit) : entry.output;
    const event: BackgroundProcessEvent = {
      type: "exited",
      snapshot: this.toSnapshot(entry),
      outputTail,
      stoppedManually: entry.stoppedManually,
      exitedDuringStart,
    };
    entry.exitEvent = event;
    this.emit(event);
  }

  async start(params: {
    command: string;
    cwd: string;
    sessionId?: string;
    waitMs?: number;
    notifyOnExit?: NotifyOnExitOption;
    extraReadOnlyPaths?: string[];
    tempDir?: string;
  }): Promise<{ snapshot: BackgroundProcessSnapshot; initialOutput: string }> {
    const runningCount = [...this.processes.values()].filter((p) => p.status === "running").length;
    if (runningCount >= MAX_RUNNING_PROCESSES) {
      throw new Error(
        `Maximum concurrent background processes (${MAX_RUNNING_PROCESSES}) reached. Stop an existing task first.`,
      );
    }

    this.pruneOldExited();

    const id = `bg_${randomBytes(4).toString("hex")}`;
    const effectiveSandbox = mergeSandboxReadOnlyPaths(
      this.getSandbox(),
      params.extraReadOnlyPaths,
    );
    const spec = wrapCommandWithSandbox(params.command, params.cwd, effectiveSandbox, {
      tempDir: params.tempDir,
    });
    const seccompFd = spec.seccompBpf ? openSeccompFilterFd(spec.seccompBpf) : undefined;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(spec.file, spec.args, {
        cwd: spec.cwd ?? params.cwd,
        env: spec.env ?? { ...process.env, PAGER: "cat" },
        stdio:
          seccompFd !== undefined ? ["pipe", "pipe", "pipe", seccompFd] : ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      }) as ChildProcessWithoutNullStreams;
    } catch (err) {
      spec.cleanup?.();
      throw err;
    } finally {
      closeFdSafely(seccompFd);
    }

    const entry: ManagedBackgroundProcess = {
      id,
      sessionId: params.sessionId,
      command: params.command,
      cwd: params.cwd,
      child,
      status: "running",
      exitCode: null,
      exitSignal: null,
      startedAt: new Date().toISOString(),
      output: "",
      readCursor: 0,
      droppedChars: 0,
      notifyPolicy: normalizeNotifyOnExitPolicy(params.notifyOnExit),
      stoppedManually: false,
      startReturned: false,
      exitNotified: false,
      exitAcknowledged: false,
      waiters: new Set(),
    };

    const appendOutput = (chunk: Buffer) => {
      const cleaned = cleanPowerShellClixml(chunk.toString("utf8"));
      const text = spec.rewriteOutput ? spec.rewriteOutput(cleaned) : cleaned;
      entry.output += text;
      if (entry.output.length > MAX_BUFFER_CHARS) {
        const overflow = entry.output.length - MAX_BUFFER_CHARS;
        entry.output = entry.output.slice(overflow);
        entry.droppedChars += overflow;
      }
      this.notifyWaiters(entry);
    };

    child.stdout.on("data", appendOutput);
    child.stderr.on("data", appendOutput);

    child.on("close", (code, signal) => {
      spec.cleanup?.();
      entry.status = "exited";
      entry.exitCode = code;
      entry.exitSignal = signal;
      entry.endedAt = new Date().toISOString();
      this.notifyWaiters(entry);
      this.emitExitOnce(entry);
    });

    child.on("error", (err) => {
      entry.output += `\n[Process error: ${err.message}]\n`;
      entry.status = "exited";
      entry.exitCode = -1;
      entry.endedAt = new Date().toISOString();
      this.notifyWaiters(entry);
      this.emitExitOnce(entry);
    });

    this.processes.set(id, entry);
    this.emit({ type: "started", snapshot: this.toSnapshot(entry) });

    const waitMs = Math.min(10_000, Math.max(0, params.waitMs ?? 2_000));
    if (waitMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          entry.waiters.delete(onEvent);
          resolve();
        }, waitMs);
        const onEvent = () => {
          if (entry.status === "exited") {
            clearTimeout(timer);
            entry.waiters.delete(onEvent);
            resolve();
          }
        };
        if (entry.status === "exited") {
          clearTimeout(timer);
          resolve();
          return;
        }
        entry.waiters.add(onEvent);
      });
    }

    entry.startReturned = true;
    if (entry.status === "exited") {
      entry.exitAcknowledged = true;
    }
    const initialOutput = entry.output;
    entry.readCursor = entry.droppedChars + entry.output.length;

    return {
      snapshot: this.toSnapshot(entry),
      initialOutput,
    };
  }

  async readOutput(
    id: string,
    options: {
      fromStart?: boolean;
      waitMs?: number;
      waitForExit?: boolean;
      maxChars?: number;
    } = {},
  ): Promise<{ snapshot: BackgroundProcessSnapshot; output: string; truncated: boolean }> {
    const entry = this.processes.get(id);
    if (!entry) {
      throw new Error(`Background process "${id}" not found.`);
    }

    const getUnread = (): string => {
      if (options.fromStart) return entry.output;
      const localOffset = Math.max(0, entry.readCursor - entry.droppedChars);
      return entry.output.slice(localOffset);
    };

    const waitForExit = Boolean(options.waitForExit);
    const defaultWaitMs = waitForExit ? 10_000 : 0;
    const waitMs = Math.min(30_000, Math.max(0, options.waitMs ?? defaultWaitMs));

    let chunk = getUnread();
    if (entry.status === "running" && waitMs > 0 && (waitForExit || !chunk)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          entry.waiters.delete(onEvent);
          resolve();
        }, waitMs);
        const onEvent = () => {
          if (waitForExit && entry.status !== "exited") {
            return;
          }
          clearTimeout(timer);
          entry.waiters.delete(onEvent);
          resolve();
        };
        if (entry.status === "exited") {
          clearTimeout(timer);
          resolve();
          return;
        }
        entry.waiters.add(onEvent);
      });
      chunk = getUnread();
    }

    entry.readCursor = entry.droppedChars + entry.output.length;
    if (entry.status === "exited") {
      entry.exitAcknowledged = true;
    }

    const maxChars = Math.max(256, options.maxChars ?? 16_000);
    const truncated = chunk.length > maxChars;
    const output = truncated ? chunk.slice(chunk.length - maxChars) : chunk;

    return {
      snapshot: this.toSnapshot(entry),
      output,
      truncated,
    };
  }

  /**
   * Returns true if there is at least one exited background process for `sessionId`
   * whose exit has not yet been acknowledged by the agent.
   */
  hasUnacknowledgedExits(sessionId?: string): boolean {
    for (const entry of this.processes.values()) {
      if (sessionId && entry.sessionId && entry.sessionId !== sessionId) continue;
      if (
        entry.status === "exited" &&
        !entry.exitAcknowledged &&
        !entry.stoppedManually &&
        shouldNotifyProcessExit(entry.notifyPolicy, entry.exitCode, entry.exitSignal)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Pulls and acknowledges all pending unacknowledged exit events for `sessionId`.
   * Used by AgentLoop for lazy, coalesced delivery inside the inner loop or idle wakeup.
   */
  drainUnacknowledgedExits(sessionId?: string): BackgroundProcessEvent[] {
    const drained: BackgroundProcessEvent[] = [];
    for (const entry of this.processes.values()) {
      if (sessionId && entry.sessionId && entry.sessionId !== sessionId) continue;
      if (
        entry.status === "exited" &&
        !entry.exitAcknowledged &&
        !entry.stoppedManually &&
        shouldNotifyProcessExit(entry.notifyPolicy, entry.exitCode, entry.exitSignal)
      ) {
        entry.exitAcknowledged = true;
        const tailLimit = 4_000;
        const outputTail =
          entry.exitEvent?.outputTail ??
          (entry.output.length > tailLimit ? entry.output.slice(-tailLimit) : entry.output);
        drained.push(
          entry.exitEvent ?? {
            type: "exited",
            snapshot: this.toSnapshot(entry),
            outputTail,
            stoppedManually: false,
            exitedDuringStart: false,
          },
        );
      }
    }
    return drained;
  }

  /**
   * Marks all currently exited processes for `sessionId` as acknowledged so they will not
   * trigger subsequent notifications (e.g. after a user-initiated abort).
   */
  acknowledgeAllExits(sessionId?: string): number {
    let count = 0;
    for (const entry of this.processes.values()) {
      if (sessionId && entry.sessionId && entry.sessionId !== sessionId) continue;
      if (entry.status === "exited" && !entry.exitAcknowledged) {
        entry.exitAcknowledged = true;
        count++;
      }
    }
    return count;
  }

  sendInput(id: string, input: string): BackgroundProcessSnapshot {
    const entry = this.processes.get(id);
    if (!entry) {
      throw new Error(`Background process "${id}" not found.`);
    }
    if (entry.status !== "running") {
      throw new Error(`Background process "${id}" is not running (status=${entry.status}).`);
    }
    entry.child.stdin.write(input);
    return this.toSnapshot(entry);
  }

  async stop(id: string, signal: NodeJS.Signals = "SIGTERM"): Promise<BackgroundProcessSnapshot> {
    const entry = this.processes.get(id);
    if (!entry) {
      throw new Error(`Background process "${id}" not found.`);
    }

    entry.exitAcknowledged = true;
    if (entry.status === "running") {
      entry.stoppedManually = true;
      await killProcessTree(entry.child, signal);
      await new Promise<void>((resolve) => {
        if (entry.status === "exited") {
          resolve();
          return;
        }
        const forceTimer = setTimeout(() => {
          if (entry.status === "running") {
            void killProcessTree(entry.child, "SIGKILL");
          }
          setTimeout(() => {
            entry.waiters.delete(onExit);
            resolve();
          }, 200);
        }, 1_500);
        const onExit = () => {
          if (entry.status === "exited") {
            clearTimeout(forceTimer);
            entry.waiters.delete(onExit);
            resolve();
          }
        };
        entry.waiters.add(onExit);
      });
    }

    return this.toSnapshot(entry);
  }

  list(sessionId?: string): BackgroundProcessSnapshot[] {
    const all = [...this.processes.values()];
    const filtered = sessionId ? all.filter((e) => !e.sessionId || e.sessionId === sessionId) : all;
    return filtered.map((e) => this.toSnapshot(e));
  }

  async stopAll(): Promise<number> {
    const running = [...this.processes.values()].filter((e) => e.status === "running");
    await Promise.all(running.map((e) => this.stop(e.id)));
    return running.length;
  }
}

const StartBgParams = z.object({
  command: z.string().min(1).describe("Shell command to run in the background"),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(10_000)
    .optional()
    .describe(
      "Initial synchronous wait in ms to capture startup output or let short commands finish inline (default: 2000). Commands that finish within this window return their full result immediately without scheduling a background notification.",
    ),
  notifyOnExit: z
    .union([z.boolean(), z.enum(["always", "on_error", "never"])])
    .optional()
    .describe(
      "Exit notification policy: true/'always' (default) notifies on completion or failure; 'on_error' notifies only on non-zero exit/crash (ideal for dev servers/watchers); false/'never' disables exit notifications.",
    ),
});

const OutputBgParams = z.object({
  id: z.string().min(1).describe("Background process ID returned by bash_bg_start"),
  fromStart: z
    .boolean()
    .optional()
    .describe(
      "If true, return full buffered output instead of only unread output since last check",
    ),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(30_000)
    .optional()
    .describe(
      "Optional wait in ms for new output (or for process exit when waitForExit=true). Defaults to 0, or 10000 when waitForExit=true.",
    ),
  waitForExit: z
    .boolean()
    .optional()
    .describe(
      "If true, block until the process exits (up to waitMs, default 10000ms) and return its final status and output in one call.",
    ),
});

const InputBgParams = z.object({
  id: z.string().min(1).describe("Background process ID"),
  input: z.string().describe("Text to write to stdin (include '\\n' if a newline is needed)"),
});

const StopBgParams = z.object({
  id: z
    .string()
    .min(1)
    .describe("Background process ID to terminate, or 'all' to stop all running processes"),
});

const ListBgParams = z.object({});

function formatSnapshotHeader(s: BackgroundProcessSnapshot): string {
  const exitPart =
    s.status === "exited"
      ? ` (exitCode=${s.exitCode ?? "null"}${s.exitSignal ? `, signal=${s.exitSignal}` : ""})`
      : "";
  return `[${s.id}] status=${s.status}${exitPart} pid=${s.pid ?? "n/a"} cmd=${s.command}`;
}

export function formatBackgroundExitNotification(event: BackgroundProcessEvent): string {
  const s = event.snapshot;
  const succeeded = s.exitCode === 0 && !s.exitSignal;
  const heading = succeeded ? "[Background Task Completed]" : "[Background Task Failed]";
  const exitDetail = `exitCode=${s.exitCode ?? "null"}${s.exitSignal ? `, signal=${s.exitSignal}` : ""}`;

  let durationLine = "";
  if (s.startedAt && s.endedAt) {
    const ms = Math.max(0, new Date(s.endedAt).getTime() - new Date(s.startedAt).getTime());
    const sec = (ms / 1000).toFixed(ms < 10_000 ? 1 : 0);
    durationLine = `\nDuration: ${sec}s`;
  }

  const tail = event.outputTail?.trimEnd() ?? "";
  const outputSection = tail ? `\n\nRecent output:\n${tail}` : "\n\nRecent output: (no output)";
  return `${heading}\nTask ID: ${s.id}\nCommand: ${s.command}\nStatus: exited (${exitDetail})${durationLine}${outputSection}\n\n(Use \`bash_bg_output\` with id="${s.id}" and fromStart=true if you need the full buffered log.)`;
}

export function formatBackgroundExitBatchNotification(events: BackgroundProcessEvent[]): string {
  if (events.length === 1 && events[0]) {
    return formatBackgroundExitNotification(events[0]);
  }
  const sections = events.map((ev) => formatBackgroundExitNotification(ev));
  return `[Background Tasks Updated (${events.length})]\n\n${sections.join("\n\n---\n\n")}`;
}

export function createBackgroundProcessTools(manager: BackgroundProcessManager): ToolDefinition[] {
  const startTool: ToolDefinition<typeof StartBgParams> = {
    name: "bash_bg_start",
    description:
      "Start a shell command in the background (e.g. build, test run, dev server, file watcher). Waits briefly (default 2s) so short commands finish inline with their full output; longer tasks continue in the background and automatically notify you when they complete or fail — do NOT poll bash_bg_output in a loop.",
    category: "execute",
    group: "shell",
    parameters: StartBgParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof StartBgParams>;
      if (ctx.scratchDir) {
        try {
          mkdirSync(ctx.scratchDir, { recursive: true });
        } catch {
          // Best effort
        }
      }
      const { snapshot, initialOutput } = await manager.start({
        command: args.command,
        cwd: ctx.workspaceRoot,
        sessionId: ctx.sessionId,
        waitMs: args.waitMs,
        notifyOnExit: args.notifyOnExit,
        extraReadOnlyPaths: ctx.allowedExternalPaths,
        tempDir: ctx.scratchDir,
      });
      const body = initialOutput.trimEnd();
      let callbackHint = "";
      if (snapshot.status === "running") {
        if (snapshot.notifyPolicy === "on_error") {
          callbackHint =
            "\n(running in background — you will be notified automatically if it fails; no need to poll)";
        } else if (snapshot.notifyOnExit) {
          callbackHint =
            "\n(running in background — you will be automatically notified when it completes or fails; no need to poll)";
        }
      }
      return {
        content: body
          ? `${formatSnapshotHeader(snapshot)}${callbackHint}\n\n${body}`
          : `${formatSnapshotHeader(snapshot)}${callbackHint}\n(no initial output yet)`,
        isError: snapshot.status === "exited" && snapshot.exitCode !== 0,
      };
    },
  };

  const outputTool: ToolDefinition<typeof OutputBgParams> = {
    name: "bash_bg_output",
    description:
      "Inspect status and read incremental or full buffered output of a background task on demand, or set waitForExit=true to wait for a task to finish. Do NOT call this in a polling loop — background tasks with notifyOnExit automatically notify you when they finish or fail.",
    category: "read",
    group: "shell",
    parameters: OutputBgParams,
    async execute(rawArgs) {
      const args = rawArgs as z.infer<typeof OutputBgParams>;
      const { snapshot, output, truncated } = await manager.readOutput(args.id, {
        fromStart: args.fromStart,
        waitMs: args.waitMs,
        waitForExit: args.waitForExit,
      });
      const truncNote = truncated ? "\n[...showing tail of buffered output...]" : "";
      const body = output.trimEnd();
      return {
        content: body
          ? `${formatSnapshotHeader(snapshot)}${truncNote}\n\n${body}`
          : `${formatSnapshotHeader(snapshot)}\n(no new output)`,
      };
    },
  };

  const inputTool: ToolDefinition<typeof InputBgParams> = {
    name: "bash_bg_input",
    description: "Send stdin input to a running background process.",
    category: "execute",
    group: "shell",
    parameters: InputBgParams,
    async execute(rawArgs) {
      const args = rawArgs as z.infer<typeof InputBgParams>;
      const snapshot = manager.sendInput(args.id, args.input);
      return {
        content: `Sent ${args.input.length} chars to ${snapshot.id} (status=${snapshot.status}).`,
      };
    },
  };

  const stopTool: ToolDefinition<typeof StopBgParams> = {
    name: "bash_bg_stop",
    description: "Terminate a running background process by ID (or 'all' to stop all).",
    category: "execute",
    group: "shell",
    parameters: StopBgParams,
    async execute(rawArgs) {
      const args = rawArgs as z.infer<typeof StopBgParams>;
      if (args.id === "all") {
        const stopped = await manager.stopAll();
        return { content: `Stopped ${stopped} running background process(es).` };
      }
      const snapshot = await manager.stop(args.id);
      return { content: `Stopped ${formatSnapshotHeader(snapshot)}` };
    },
  };

  const listTool: ToolDefinition<typeof ListBgParams> = {
    name: "bash_bg_list",
    description: "List all managed background processes and their current status.",
    category: "read",
    group: "shell",
    parameters: ListBgParams,
    async execute(_rawArgs, ctx) {
      const items = manager.list(ctx.sessionId);
      if (items.length === 0) {
        return { content: "No background processes." };
      }
      return { content: items.map(formatSnapshotHeader).join("\n") };
    },
  };

  return [startTool, outputTool, inputTool, stopTool, listTool];
}
