import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Writable } from "node:stream";

export type TerminalPtyBackend = "node-pty" | "python-pty" | "pipe";

export interface TerminalExitInfo {
  exitCode: number | null;
  signal: string | null;
}

export interface TerminalPtySession {
  readonly backend: TerminalPtyBackend;
  readonly shell: string;
  readonly cwd: string;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(listener: (chunk: string) => void): () => void;
  onExit(listener: (info: TerminalExitInfo) => void): () => void;
}

export interface SpawnTerminalPtyOptions {
  cwd: string;
  cols?: number;
  rows?: number;
  env?: NodeJS.ProcessEnv;
  shell?: string;
}

interface NodePtyDisposable {
  dispose(): void;
}

interface NodePtyInstance {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): NodePtyDisposable;
  onExit(listener: (e: { exitCode: number; signal?: number }) => void): NodePtyDisposable;
}

interface NodePtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string>;
    },
  ): NodePtyInstance;
}

let cachedNodePty: NodePtyModule | null | undefined;
let cachedPython3Path: string | null | undefined;

async function tryLoadNodePty(): Promise<NodePtyModule | null> {
  if (cachedNodePty !== undefined) return cachedNodePty;
  try {
    // Dynamic specifier prevents bundlers (e.g. desktop-backend.mjs) from requiring native node-pty at build time
    const modName = "node-pty";
    const mod = (await import(modName)) as Partial<NodePtyModule> & {
      default?: Partial<NodePtyModule>;
    };
    const resolved = typeof mod.spawn === "function" ? mod : mod.default;
    cachedNodePty =
      resolved && typeof resolved.spawn === "function" ? (resolved as NodePtyModule) : null;
  } catch {
    cachedNodePty = null;
  }
  return cachedNodePty;
}

function findPython3(): string | null {
  if (cachedPython3Path !== undefined) return cachedPython3Path;
  if (process.platform === "win32") {
    cachedPython3Path = null;
    return null;
  }
  for (const candidate of ["python3", "/usr/bin/python3", "/usr/local/bin/python3"]) {
    const res = spawnSync(candidate, ["-c", "import pty, termios, fcntl, select"], {
      stdio: "ignore",
      timeout: 2000,
    });
    if (res.status === 0) {
      cachedPython3Path = candidate;
      return candidate;
    }
  }
  cachedPython3Path = null;
  return null;
}

export function resolveDefaultShell(env: NodeJS.ProcessEnv = process.env): {
  shell: string;
  args: string[];
} {
  if (process.platform === "win32") {
    const comspec = env.COMSPEC || "cmd.exe";
    const pwsh = "powershell.exe";
    const hasPwsh = spawnSync(pwsh, ["-NoProfile", "-Command", "exit 0"], {
      stdio: "ignore",
      timeout: 1500,
    });
    if (hasPwsh.status === 0) {
      return { shell: pwsh, args: ["-NoLogo"] };
    }
    return { shell: comspec, args: [] };
  }

  const candidates = [env.SHELL, "/bin/zsh", "/bin/bash", "/bin/sh"].filter((s): s is string =>
    Boolean(s && existsSync(s)),
  );
  const shell = candidates[0] ?? "/bin/sh";
  return { shell, args: [] };
}

function clampDim(value: number | undefined, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value as number)));
}

function buildTerminalEnv(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v === "string") out[k] = v;
  }
  out.TERM = "xterm-256color";
  out.COLORTERM = "truecolor";
  out.LANG = out.LANG || "en_US.UTF-8";
  return out;
}

/**
 * Inline Python 3 PTY bridge (zero C++ dependencies, works on Linux & macOS):
 * - fd 0 (stdin): raw terminal keystrokes -> PTY master
 * - fd 1 (stdout): raw PTY master output -> caller
 * - fd 3: newline-delimited "<cols> <rows>\n" resize control channel -> TIOCSWINSZ + SIGWINCH
 */
const PYTHON_PTY_BRIDGE = `
import errno, fcntl, os, pty, select, signal, struct, sys, termios

shell = sys.argv[1]
cols = int(sys.argv[2])
rows = int(sys.argv[3])
ctrl_fd = 3

pid, master_fd = pty.fork()
if pid == 0:
    try:
        os.close(ctrl_fd)
    except OSError:
        pass
    os.execvp(shell, [shell])
    os._exit(127)

def set_winsize(c, r):
    try:
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except OSError:
        pass

set_winsize(cols, rows)

stdin_fd = 0
stdout_fd = 1
ctrl_buf = b""
watch_fds = [stdin_fd, master_fd, ctrl_fd]
exited_code = 0

def cleanup_child():
    try:
        os.killpg(pid, signal.SIGHUP)
    except OSError:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass

while True:
    try:
        rlist, _, _ = select.select(watch_fds, [], [], 0.25)
    except (OSError, ValueError):
        break

    if master_fd in rlist:
        try:
            chunk = os.read(master_fd, 16384)
        except OSError as e:
            if e.errno == errno.EIO:
                break
            break
        if not chunk:
            break
        try:
            os.write(stdout_fd, chunk)
        except OSError:
            cleanup_child()
            break

    if stdin_fd in rlist:
        try:
            data = os.read(stdin_fd, 4096)
        except OSError:
            data = b""
        if not data:
            cleanup_child()
            break
        try:
            os.write(master_fd, data)
        except OSError:
            break

    if ctrl_fd in rlist:
        try:
            cdata = os.read(ctrl_fd, 1024)
        except OSError:
            cdata = b""
        if not cdata:
            if ctrl_fd in watch_fds:
                watch_fds.remove(ctrl_fd)
        else:
            ctrl_buf += cdata
            while b"\\n" in ctrl_buf:
                line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                parts = line.decode("utf-8", "ignore").strip().split()
                if len(parts) == 2:
                    try:
                        nc, nr = int(parts[0]), int(parts[1])
                        if nc > 0 and nr > 0:
                            set_winsize(nc, nr)
                            try:
                                os.killpg(pid, signal.SIGWINCH)
                            except OSError:
                                try:
                                    os.kill(pid, signal.SIGWINCH)
                                except OSError:
                                    pass
                    except ValueError:
                        pass

    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            if os.WIFEXITED(status):
                exited_code = os.WEXITSTATUS(status)
            elif os.WIFSIGNALED(status):
                exited_code = 128 + os.WTERMSIG(status)
            # Drain any remaining buffered output
            while True:
                r2, _, _ = select.select([master_fd], [], [], 0.02)
                if not r2:
                    break
                try:
                    tail = os.read(master_fd, 16384)
                    if not tail:
                        break
                    os.write(stdout_fd, tail)
                except OSError:
                    break
            break
    except ChildProcessError:
        break

try:
    os.close(master_fd)
except OSError:
    pass
sys.exit(exited_code)
`;

function spawnPythonPtySession(params: {
  python3: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  env: Record<string, string>;
}): TerminalPtySession {
  const child: ChildProcess = spawn(
    params.python3,
    ["-u", "-c", PYTHON_PTY_BRIDGE, params.shell, String(params.cols), String(params.rows)],
    {
      cwd: params.cwd,
      env: params.env,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    },
  );

  const ctrlStream = child.stdio[3] as Writable | null;
  const dataListeners = new Set<(chunk: string) => void>();
  const exitListeners = new Set<(info: TerminalExitInfo) => void>();
  let closed = false;

  const emitData = (chunk: string) => {
    for (const fn of dataListeners) fn(chunk);
  };
  const emitExit = (info: TerminalExitInfo) => {
    if (closed) return;
    closed = true;
    for (const fn of exitListeners) fn(info);
  };

  child.stdout?.on("data", (buf: Buffer | string) => {
    emitData(typeof buf === "string" ? buf : buf.toString("utf8"));
  });
  child.stderr?.on("data", (buf: Buffer | string) => {
    emitData(typeof buf === "string" ? buf : buf.toString("utf8"));
  });
  child.on("exit", (code, signal) => {
    emitExit({ exitCode: code, signal: signal ?? null });
  });
  child.on("error", (err) => {
    emitData(`\r\n[terminal error] ${err.message}\r\n`);
    emitExit({ exitCode: 1, signal: null });
  });

  return {
    backend: "python-pty",
    shell: params.shell,
    cwd: params.cwd,
    write(data) {
      if (closed || !child.stdin || child.stdin.destroyed) return;
      child.stdin.write(data);
    },
    resize(cols, rows) {
      if (closed || !ctrlStream || ctrlStream.destroyed) return;
      const safeCols = clampDim(cols, 80, 10, 500);
      const safeRows = clampDim(rows, 24, 4, 200);
      ctrlStream.write(`${safeCols} ${safeRows}\n`);
    },
    kill() {
      if (closed) return;
      try {
        ctrlStream?.end();
      } catch {
        // ignore
      }
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    },
    onData(listener) {
      dataListeners.add(listener);
      return () => {
        dataListeners.delete(listener);
      };
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => {
        exitListeners.delete(listener);
      };
    },
  };
}

function spawnPipeShellSession(params: {
  shell: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}): TerminalPtySession {
  const child = spawn(params.shell, params.args, {
    cwd: params.cwd,
    env: params.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const dataListeners = new Set<(chunk: string) => void>();
  const exitListeners = new Set<(info: TerminalExitInfo) => void>();
  let closed = false;
  let lineBuffer = "";

  const emitData = (chunk: string) => {
    for (const fn of dataListeners) fn(chunk);
  };
  const emitExit = (info: TerminalExitInfo) => {
    if (closed) return;
    closed = true;
    for (const fn of exitListeners) fn(info);
  };

  const forwardOutput = (buf: Buffer | string) => {
    const raw = typeof buf === "string" ? buf : buf.toString("utf8");
    // Normalize lone LF to CRLF for xterm rendering in pipe fallback mode
    emitData(raw.replace(/\r?\n/g, "\r\n"));
  };

  child.stdout?.on("data", forwardOutput);
  child.stderr?.on("data", forwardOutput);
  child.on("exit", (code, signal) => {
    emitExit({ exitCode: code, signal: signal ?? null });
  });
  child.on("error", (err) => {
    emitData(`\r\n[terminal error] ${err.message}\r\n`);
    emitExit({ exitCode: 1, signal: null });
  });

  return {
    backend: "pipe",
    shell: params.shell,
    cwd: params.cwd,
    write(data) {
      if (closed || !child.stdin || child.stdin.destroyed) return;
      for (const ch of data) {
        if (ch === "\x03") {
          lineBuffer = "";
          emitData("^C\r\n");
          try {
            child.kill("SIGINT");
          } catch {
            // ignore
          }
          continue;
        }
        if (ch === "\r" || ch === "\n") {
          emitData("\r\n");
          child.stdin.write(`${lineBuffer}\n`);
          lineBuffer = "";
          continue;
        }
        if (ch === "\x7f" || ch === "\b") {
          if (lineBuffer.length > 0) {
            lineBuffer = lineBuffer.slice(0, -1);
            emitData("\b \b");
          }
          continue;
        }
        lineBuffer += ch;
        emitData(ch);
      }
    },
    resize() {
      // Pipe fallback has no PTY ioctl; ignore resize cleanly
    },
    kill() {
      if (closed) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    },
    onData(listener) {
      dataListeners.add(listener);
      return () => {
        dataListeners.delete(listener);
      };
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => {
        exitListeners.delete(listener);
      };
    },
  };
}

/**
 * Spawns an interactive terminal session using the best available backend:
 * 1. `node-pty` (if optionally installed)
 * 2. `python3` stdlib PTY bridge (Linux / macOS — zero native compilation, real PTY + resize)
 * 3. Persistent interactive `child_process.spawn` fallback (Windows / minimal containers)
 */
export async function spawnTerminalPtySession(
  options: SpawnTerminalPtyOptions,
): Promise<TerminalPtySession> {
  const cols = clampDim(options.cols, 80, 10, 500);
  const rows = clampDim(options.rows, 24, 4, 200);
  const env = buildTerminalEnv(options.env ?? process.env);
  const resolved = options.shell
    ? { shell: options.shell, args: [] as string[] }
    : resolveDefaultShell(env);

  // 1. Optional native node-pty
  const nodePty = await tryLoadNodePty();
  if (nodePty) {
    const ptyProc = nodePty.spawn(resolved.shell, resolved.args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd: options.cwd,
      env,
    });
    return {
      backend: "node-pty",
      shell: resolved.shell,
      cwd: options.cwd,
      write: (data) => ptyProc.write(data),
      resize: (c, r) => ptyProc.resize(clampDim(c, 80, 10, 500), clampDim(r, 24, 4, 200)),
      kill: () => ptyProc.kill(),
      onData: (listener) => {
        const d = ptyProc.onData(listener);
        return () => d.dispose();
      },
      onExit: (listener) => {
        const d = ptyProc.onExit((e) =>
          listener({ exitCode: e.exitCode, signal: e.signal ? String(e.signal) : null }),
        );
        return () => d.dispose();
      },
    };
  }

  // 2. Zero-native Python 3 PTY bridge on Unix
  const python3 = findPython3();
  if (python3) {
    return spawnPythonPtySession({
      python3,
      shell: resolved.shell,
      cwd: options.cwd,
      cols,
      rows,
      env,
    });
  }

  // 3. Persistent interactive pipe shell fallback
  return spawnPipeShellSession({
    shell: resolved.shell,
    args: resolved.args,
    cwd: options.cwd,
    env,
  });
}
