import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { type ITheme, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshIcon, TrashIcon } from "./Icons";

interface TerminalViewProps {
  sessionId: string;
  workspaceRoot: string;
  visible: boolean;
  title: string;
  clearTitle: string;
  restartTitle: string;
}

type ConnectionStatus = "connecting" | "connected" | "exited" | "error";

const DARK_THEME: ITheme = {
  background: "#13151a",
  foreground: "#e4e7ef",
  cursor: "#6ea8fe",
  cursorAccent: "#13151a",
  selectionBackground: "rgba(110, 168, 254, 0.28)",
  black: "#1e222a",
  red: "#f87171",
  green: "#4ade80",
  yellow: "#facc15",
  blue: "#60a5fa",
  magenta: "#c084fc",
  cyan: "#22d3ee",
  white: "#e2e8f0",
  brightBlack: "#64748b",
  brightRed: "#fca5a5",
  brightGreen: "#86efac",
  brightYellow: "#fde047",
  brightBlue: "#93c5fd",
  brightMagenta: "#d8b4fe",
  brightCyan: "#67e8f9",
  brightWhite: "#f8fafc",
};

const LIGHT_THEME: ITheme = {
  background: "#f8f9fb",
  foreground: "#1e2430",
  cursor: "#2563eb",
  cursorAccent: "#f8f9fb",
  selectionBackground: "rgba(37, 99, 235, 0.2)",
  black: "#1e293b",
  red: "#dc2626",
  green: "#16a34a",
  yellow: "#ca8a04",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0891b2",
  white: "#cbd5e1",
  brightBlack: "#64748b",
  brightRed: "#ef4444",
  brightGreen: "#22c55e",
  brightYellow: "#eab308",
  brightBlue: "#3b82f6",
  brightMagenta: "#a855f7",
  brightCyan: "#06b6d4",
  brightWhite: "#0f172a",
};

function readCurrentTheme(): ITheme {
  return document.documentElement.dataset.theme === "light" ? LIGHT_THEME : DARK_THEME;
}

function readAuthToken(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="acode-token"]');
  return meta?.content ?? "";
}

function buildTerminalWsUrl(params: {
  sessionId: string;
  cwd: string;
  cols: number;
  rows: number;
}): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const url = new URL(`${proto}//${window.location.host}/api/terminal/ws`);
  const token = readAuthToken();
  if (token) url.searchParams.set("token", token);
  if (params.sessionId) url.searchParams.set("sessionId", params.sessionId);
  if (params.cwd) url.searchParams.set("cwd", params.cwd);
  url.searchParams.set("cols", String(params.cols));
  url.searchParams.set("rows", String(params.rows));
  return url.toString();
}

function shellBasename(shellPath: string): string {
  const parts = shellPath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || shellPath;
}

export function TerminalView({
  sessionId,
  workspaceRoot,
  visible,
  title,
  clearTitle,
  restartTitle,
}: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [shellLabel, setShellLabel] = useState("");
  const [backendLabel, setBackendLabel] = useState("");
  const [reconnectSeq, setReconnectSeq] = useState(0);

  const sendResize = useCallback(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;
    try {
      fit.fit();
    } catch {
      return;
    }
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    }
  }, []);

  // Initialize xterm instance once and observe theme + container resize
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: "bar",
      fontFamily:
        '"Cascadia Mono", "JetBrains Mono", "Fira Code", "SF Mono", Menlo, Monaco, Consolas, "Noto Sans SC", "Microsoft YaHei UI", monospace',
      fontSize: 13,
      lineHeight: 1.35,
      scrollback: 5000,
      theme: readCurrentTheme(),
      convertEol: false,
      allowProposedApi: true,
    });
    const fitAddon = new FitAddon();
    const linksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(linksAddon);
    term.open(container);
    try {
      fitAddon.fit();
    } catch {
      // container may start hidden
    }

    termRef.current = term;
    fitRef.current = fitAddon;

    const dataDisposable = term.onData((data) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data }));
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      if (container.offsetWidth > 0 && container.offsetHeight > 0) {
        sendResize();
      }
    });
    resizeObserver.observe(container);

    const themeObserver = new MutationObserver(() => {
      term.options.theme = readCurrentTheme();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    return () => {
      themeObserver.disconnect();
      resizeObserver.disconnect();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [sendResize]);

  // Connect WebSocket PTY session whenever workspaceRoot changes or user clicks Restart
  // biome-ignore lint/correctness/useExhaustiveDependencies: reconnectSeq intentionally triggers shell restart
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;

    const prevWs = wsRef.current;
    if (prevWs) {
      prevWs.close();
      wsRef.current = null;
    }

    term.reset();
    setStatus("connecting");
    setShellLabel("");
    setBackendLabel("");

    const wsUrl = buildTerminalWsUrl({
      sessionId,
      cwd: workspaceRoot,
      cols: term.cols || 80,
      rows: term.rows || 24,
    });
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    let disposed = false;

    ws.onopen = () => {
      if (disposed) return;
      setStatus("connected");
      sendResize();
      term.focus();
    };

    ws.onmessage = (event) => {
      if (disposed || typeof event.data !== "string") return;
      try {
        const msg = JSON.parse(event.data) as {
          type?: string;
          data?: string;
          shell?: string;
          backend?: string;
          exitCode?: number | null;
          message?: string;
        };
        if (msg.type === "ready") {
          setShellLabel(msg.shell ? shellBasename(msg.shell) : "");
          setBackendLabel(msg.backend === "pipe" ? "pipe" : "pty");
        } else if (msg.type === "output" && typeof msg.data === "string") {
          term.write(msg.data);
        } else if (msg.type === "exit") {
          setStatus("exited");
          term.writeln(
            `\r\n\x1b[2m[process exited${typeof msg.exitCode === "number" ? ` (${msg.exitCode})` : ""}]\x1b[0m`,
          );
        } else if (msg.type === "error" && msg.message) {
          setStatus("error");
          term.writeln(`\r\n\x1b[31m[error] ${msg.message}\x1b[0m`);
        }
      } catch {
        // ignore malformed frames
      }
    };

    ws.onerror = () => {
      if (disposed) return;
      setStatus("error");
    };

    ws.onclose = () => {
      if (disposed) return;
      setStatus((prev) => (prev === "error" ? prev : "exited"));
    };

    return () => {
      disposed = true;
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      ws.close();
    };
  }, [sessionId, workspaceRoot, reconnectSeq, sendResize]);

  // Refit & focus when the terminal tab becomes visible
  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => {
      sendResize();
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [visible, sendResize]);

  return (
    <div className="inspector-pane xterm-pane" style={visible ? undefined : { display: "none" }}>
      <div className="inspector-pane-bar">
        <div className="xterm-bar-left">
          <span
            className={`status-dot ${
              status === "connected" ? "online" : status === "connecting" ? "running" : "offline"
            }`}
          />
          <span className="inspector-pane-path mono">{shellLabel || title}</span>
          {backendLabel && <span className="pill mono">{backendLabel}</span>}
        </div>
        <div className="xterm-bar-actions">
          <button
            type="button"
            className="icon-btn compact-icon-btn"
            title={clearTitle}
            aria-label={clearTitle}
            onClick={() => {
              termRef.current?.clear();
              termRef.current?.focus();
            }}
          >
            <TrashIcon size={13} />
          </button>
          <button
            type="button"
            className="icon-btn compact-icon-btn"
            title={restartTitle}
            aria-label={restartTitle}
            onClick={() => setReconnectSeq((n) => n + 1)}
          >
            <RefreshIcon size={13} />
          </button>
        </div>
      </div>

      <div className="xterm-host" ref={containerRef} />
    </div>
  );
}
