import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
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
  notifyOnExit: boolean;
  stoppedManually: boolean;
  startReturned: boolean;
  exitNotified: boolean;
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
      notifyOnExit: entry.notifyOnExit,
    };
  }

  private emitExitOnce(entry: ManagedBackgroundProcess): void {
    if (entry.exitNotified) return;
    entry.exitNotified = true;
    const tailLimit = 4_000;
    const outputTail =
      entry.output.length > tailLimit ? entry.output.slice(-tailLimit) : entry.output;
    this.emit({
      type: "exited",
      snapshot: this.toSnapshot(entry),
      outputTail,
      stoppedManually: entry.stoppedManually,
      exitedDuringStart: !entry.startReturned,
    });
  }

  async start(params: {
    command: string;
    cwd: string;
    sessionId?: string;
    waitMs?: number;
    notifyOnExit?: boolean;
    extraReadOnlyPaths?: string[];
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
    const spec = wrapCommandWithSandbox(params.command, params.cwd, effectiveSandbox);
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
      notifyOnExit: params.notifyOnExit ?? true,
      stoppedManually: false,
      startReturned: false,
      exitNotified: false,
      waiters: new Set(),
    };

    const appendOutput = (chunk: Buffer) => {
      const text = cleanPowerShellClixml(chunk.toString("utf8"));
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

    const waitMs = Math.min(5_000, Math.max(0, params.waitMs ?? 300));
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
    const initialOutput = entry.output;
    entry.readCursor = entry.droppedChars + entry.output.length;

    return {
      snapshot: this.toSnapshot(entry),
      initialOutput,
    };
  }

  async readOutput(
    id: string,
    options: { fromStart?: boolean; waitMs?: number; maxChars?: number } = {},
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

    let chunk = getUnread();
    const waitMs = Math.min(10_000, Math.max(0, options.waitMs ?? 0));
    if (!chunk && waitMs > 0 && entry.status === "running") {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          entry.waiters.delete(onEvent);
          resolve();
        }, waitMs);
        const onEvent = () => {
          clearTimeout(timer);
          entry.waiters.delete(onEvent);
          resolve();
        };
        entry.waiters.add(onEvent);
      });
      chunk = getUnread();
    }

    entry.readCursor = entry.droppedChars + entry.output.length;

    const maxChars = Math.max(256, options.maxChars ?? 16_000);
    const truncated = chunk.length > maxChars;
    const output = truncated ? chunk.slice(chunk.length - maxChars) : chunk;

    return {
      snapshot: this.toSnapshot(entry),
      output,
      truncated,
    };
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
    .max(5_000)
    .optional()
    .describe("Optional initial wait in ms to capture startup output (default: 300)"),
  notifyOnExit: z
    .boolean()
    .optional()
    .describe(
      "Automatically notify you via callback when this process completes or fails (default: true). Set to false for long-lived daemons you do not need exit notifications for.",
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
    .max(10_000)
    .optional()
    .describe("Optional wait in ms for new output if none is currently buffered (default: 0)"),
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

export function createBackgroundProcessTools(manager: BackgroundProcessManager): ToolDefinition[] {
  const startTool: ToolDefinition<typeof StartBgParams> = {
    name: "bash_bg_start",
    description:
      "Start a shell command in the background (e.g. build, test run, dev server, file watcher) and return its task ID. By default (notifyOnExit: true), you will be automatically notified via callback when the process completes or fails — do NOT poll bash_bg_output in a loop to wait for completion.",
    category: "execute",
    parameters: StartBgParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof StartBgParams>;
      const { snapshot, initialOutput } = await manager.start({
        command: args.command,
        cwd: ctx.workspaceRoot,
        sessionId: ctx.sessionId,
        waitMs: args.waitMs,
        notifyOnExit: args.notifyOnExit,
        extraReadOnlyPaths: ctx.allowedExternalPaths,
      });
      const body = initialOutput.trimEnd();
      const callbackHint =
        snapshot.status === "running" && snapshot.notifyOnExit
          ? "\n(running in background — you will be automatically notified when it completes or fails; no need to poll)"
          : "";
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
      "Inspect status and read incremental or full buffered output of a background task on demand. Do NOT call this in a polling loop to wait for completion — background tasks with notifyOnExit=true automatically notify you when they finish or fail.",
    category: "read",
    parameters: OutputBgParams,
    async execute(rawArgs) {
      const args = rawArgs as z.infer<typeof OutputBgParams>;
      const { snapshot, output, truncated } = await manager.readOutput(args.id, {
        fromStart: args.fromStart,
        waitMs: args.waitMs,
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
