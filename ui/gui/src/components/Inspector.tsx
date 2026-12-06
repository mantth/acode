import {
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { guiApi } from "../api/client";
import type { GuiMessages } from "../i18n";
import type {
  AgentMessage,
  GitDiffResponse,
  GuiToolSummary,
  Locale,
  PluginAction,
  PluginPanel,
  SessionRecord,
  TerminalExecResponse,
  TodoItem,
  WorkspaceFileContentResponse,
  WorkspaceFileTreeResponse,
  WorktreeStatusSummary,
} from "../types";
import { highlightLines, highlightToNodes } from "../utils/highlight";
import { parseSplitDiff } from "../utils/split-diff";
import { computeSessionCacheStats } from "../utils/usage";
import {
  ArrowLeftIcon,
  ArrowUpIcon,
  BotIcon,
  CheckIcon,
  CloseIcon,
  ColumnsIcon,
  CompressIcon,
  CopyIcon,
  FileDiffIcon,
  FileTextIcon,
  FolderIcon,
  GitBranchIcon,
  GitMergeIcon,
  LayersIcon,
  ListChecksIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  ShieldIcon,
  SparkleIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
  WrenchIcon,
} from "./Icons";
import { PluginPanelView } from "./PluginPanelView";

type InspectorTab = "overview" | "files" | "diff" | "terminal" | `plugin:${string}`;

const INSPECTOR_WIDTH_KEY = "acode-gui-inspector-width";
const MIN_INSPECTOR_WIDTH = 280;
const DEFAULT_OVERVIEW_WIDTH = 284;
const DEFAULT_TOOL_PANEL_WIDTH = 420;
const TWO_COL_THRESHOLD = 560;
const SPLIT_DIFF_THRESHOLD = 760;

function readStoredInspectorWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(INSPECTOR_WIDTH_KEY);
    if (!raw) return null;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= MIN_INSPECTOR_WIDTH) {
      return parsed;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function saveStoredInspectorWidth(width: number | null): void {
  try {
    if (width === null) {
      window.localStorage.removeItem(INSPECTOR_WIDTH_KEY);
    } else {
      window.localStorage.setItem(INSPECTOR_WIDTH_KEY, String(Math.round(width)));
    }
  } catch {
    // ignore storage errors
  }
}

interface TerminalEntry extends TerminalExecResponse {
  id: string;
  running?: boolean;
  runId?: string;
}

interface InspectorProps {
  locale: Locale;
  messages: GuiMessages;
  conversationMessages: AgentMessage[];
  session: SessionRecord;
  providerDisplayName: string;
  todos: TodoItem[];
  subagents: SessionRecord[];
  tools: GuiToolSummary[];
  pluginPanels?: PluginPanel[];
  requestedPluginPanelId?: string | null;
  onClearRequestedPluginPanel?: () => void;
  onPluginAction?: (action: PluginAction) => void;
  onSendText?: (text: string) => void;
  onRefreshState?: () => void;
  activeWorktree: WorktreeStatusSummary | null;
  temporaryExternalPaths: string[];
  isRunning: boolean;
  compacting: boolean;
  onCompact: () => void;
  onSwitchSession: (sessionId: string) => void;
  onMergeWorktree: (sessionId: string, removeAfterMerge: boolean) => Promise<void>;
  onRemoveWorktree: (sessionId: string) => Promise<void>;
  onAddExternalPath: (path: string) => Promise<void>;
  onRemoveExternalPath: (path: string) => Promise<void>;
}

function formatFileSize(bytes?: number): string {
  if (typeof bytes !== "number") return "";
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}

export function Inspector({
  locale,
  messages,
  conversationMessages,
  session,
  providerDisplayName,
  todos,
  subagents,
  tools,
  pluginPanels = [],
  requestedPluginPanelId,
  onClearRequestedPluginPanel,
  onPluginAction,
  onSendText,
  onRefreshState,
  activeWorktree,
  temporaryExternalPaths,
  isRunning,
  compacting,
  onCompact,
  onSwitchSession,
  onMergeWorktree,
  onRemoveWorktree,
  onAddExternalPath,
  onRemoveExternalPath,
}: InspectorProps) {
  const [tab, setTab] = useState<InspectorTab>("overview");
  const [customWidth, setCustomWidth] = useState<number | null>(readStoredInspectorWidth);
  const [resizing, setResizing] = useState(false);
  const [diffModeOverride, setDiffModeOverride] = useState<"auto" | "split" | "unified">("auto");
  const [worktreeBusy, setWorktreeBusy] = useState(false);
  const [extPathInput, setExtPathInput] = useState("");
  const [extPathBusy, setExtPathBusy] = useState(false);

  // Files tab state
  const [fileTree, setFileTree] = useState<WorkspaceFileTreeResponse | null>(null);
  const [filePreview, setFilePreview] = useState<WorkspaceFileContentResponse | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [copiedFile, setCopiedFile] = useState(false);

  // Diff tab state
  const [diffData, setDiffData] = useState<GitDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);

  // Terminal tab state
  const [termCommand, setTermCommand] = useState("");
  const [termRunning, setTermRunning] = useState(false);
  const [activeTermRunId, setActiveTermRunId] = useState<string | null>(null);
  const [termEntries, setTermEntries] = useState<TerminalEntry[]>([]);
  const [termHistory, setTermHistory] = useState<string[]>([]);
  const [termHistoryIdx, setTermHistoryIdx] = useState(-1);
  const termBottomRef = useRef<HTMLDivElement | null>(null);
  const termAbortRef = useRef<AbortController | null>(null);

  const cacheSummary = useMemo(
    () => computeSessionCacheStats(conversationMessages),
    [conversationMessages],
  );

  const t = messages.inspector;
  const completedCount = todos.filter((item) => item.status === "completed").length;
  const progressPct = todos.length > 0 ? Math.round((completedCount / todos.length) * 100) : 0;
  const groupedTools = new Map<string, GuiToolSummary[]>();
  for (const tool of tools) {
    const list = groupedTools.get(tool.category) ?? [];
    list.push(tool);
    groupedTools.set(tool.category, list);
  }

  const highlightedFile = useMemo(() => {
    if (!filePreview || filePreview.isBinary) return null;
    return highlightLines(filePreview.content, filePreview.relativePath);
  }, [filePreview]);

  const effectiveWidth =
    customWidth ?? (tab === "overview" ? DEFAULT_OVERVIEW_WIDTH : DEFAULT_TOOL_PANEL_WIDTH);
  const isTwoCol = effectiveWidth >= TWO_COL_THRESHOLD;
  const isSplitDiff =
    diffModeOverride === "split"
      ? true
      : diffModeOverride === "unified"
        ? false
        : effectiveWidth >= SPLIT_DIFF_THRESHOLD;

  const splitDiffRows = useMemo(() => {
    if (!isSplitDiff || !diffData?.diff) return [];
    const filePath = diffData.selectedPath ?? undefined;
    return parseSplitDiff(diffData.diff).map((row) => ({
      ...row,
      oldNodes:
        !row.isHunk && row.oldKind !== "empty" && row.oldText
          ? highlightToNodes(row.oldText, filePath).nodes
          : null,
      newNodes:
        !row.isHunk && row.newKind !== "empty" && row.newText
          ? highlightToNodes(row.newText, filePath).nodes
          : null,
    }));
  }, [isSplitDiff, diffData?.diff, diffData?.selectedPath]);

  const unifiedDiffLines = useMemo(() => {
    if (isSplitDiff || !diffData?.diff) return [];
    const filePath = diffData.selectedPath ?? undefined;
    return diffData.diff.split("\n").map((line, lineNo) => {
      const isMeta =
        line.startsWith("+++") ||
        line.startsWith("---") ||
        line.startsWith("diff --git ") ||
        line.startsWith("index ");
      const isHunk = line.startsWith("@@");
      const isAdd = !isMeta && line.startsWith("+");
      const isDel = !isMeta && line.startsWith("-");
      const prefix = isAdd ? "+" : isDel ? "-" : line.startsWith(" ") ? " " : "";
      const codeBody = prefix ? line.slice(1) : line;
      const cls = isMeta
        ? "diff-line diff-line-meta"
        : isHunk
          ? "diff-line diff-line-hunk"
          : isAdd
            ? "diff-line diff-line-add"
            : isDel
              ? "diff-line diff-line-del"
              : "diff-line";
      return {
        key: `${diffData.selectedPath ?? "d"}:L${lineNo}:${line.slice(0, 24)}`,
        cls,
        prefix,
        plain: isMeta || isHunk,
        raw: line,
        nodes: !isMeta && !isHunk && codeBody ? highlightToNodes(codeBody, filePath).nodes : null,
      };
    });
  }, [isSplitDiff, diffData?.diff, diffData?.selectedPath]);

  const handleResizeStart = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = effectiveWidth;
    setResizing(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    let latestWidth = startWidth;
    const onMove = (ev: MouseEvent) => {
      const maxWidth = Math.min(Math.floor(window.innerWidth * 0.72), 1280);
      latestWidth = Math.max(
        MIN_INSPECTOR_WIDTH,
        Math.min(maxWidth, startWidth + (startX - ev.clientX)),
      );
      setCustomWidth(latestWidth);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setResizing(false);
      saveStoredInspectorWidth(latestWidth);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const loadFiles = useCallback(
    async (relPath?: string) => {
      setFilesLoading(true);
      setFilesError(null);
      try {
        const res = await guiApi.listWorkspaceFiles(relPath, session.sessionId);
        setFileTree(res);
      } catch (err) {
        setFilesError(err instanceof Error ? err.message : String(err));
      } finally {
        setFilesLoading(false);
      }
    },
    [session.sessionId],
  );

  const openFile = useCallback(
    async (relPath: string) => {
      setFilesError(null);
      try {
        const res = await guiApi.readWorkspaceFile(relPath, session.sessionId);
        setFilePreview(res);
      } catch (err) {
        setFilesError(err instanceof Error ? err.message : String(err));
      }
    },
    [session.sessionId],
  );

  const loadDiff = useCallback(
    async (targetPath?: string) => {
      setDiffLoading(true);
      setDiffError(null);
      try {
        const res = await guiApi.getGitDiff({ path: targetPath, sessionId: session.sessionId });
        setDiffData(res);
      } catch (err) {
        setDiffError(err instanceof Error ? err.message : String(err));
      } finally {
        setDiffLoading(false);
      }
    },
    [session.sessionId],
  );

  const inspectorPluginPanels = useMemo(
    () => pluginPanels.filter((p) => p.placement === "inspector"),
    [pluginPanels],
  );

  useEffect(() => {
    if (!requestedPluginPanelId) return;
    if (inspectorPluginPanels.some((p) => p.id === requestedPluginPanelId)) {
      setTab(`plugin:${requestedPluginPanelId}`);
      onClearRequestedPluginPanel?.();
    }
  }, [requestedPluginPanelId, inspectorPluginPanels, onClearRequestedPluginPanel]);

  useEffect(() => {
    if (tab.startsWith("plugin:")) {
      const id = tab.slice("plugin:".length);
      if (!inspectorPluginPanels.some((p) => p.id === id)) {
        setTab("overview");
      }
    }
  }, [tab, inspectorPluginPanels]);

  useEffect(() => {
    if (tab === "files") {
      setFilePreview(null);
      void loadFiles("");
    } else if (tab === "diff") {
      void loadDiff();
    }
  }, [tab, loadFiles, loadDiff]);

  const scrollTerminalToBottom = () => {
    requestAnimationFrame(() => {
      termBottomRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
    });
  };

  useEffect(() => {
    return () => {
      termAbortRef.current?.abort();
    };
  }, []);

  const stopTerminal = async () => {
    const runId = activeTermRunId;
    if (runId) {
      try {
        await guiApi.killTerminal(runId);
      } catch {
        // fallback to aborting the stream
        termAbortRef.current?.abort();
      }
    } else {
      termAbortRef.current?.abort();
    }
  };

  const runTerminal = async () => {
    // If a command is currently running, treat input as interactive stdin
    if (termRunning && activeTermRunId) {
      const line = termCommand;
      setTermCommand("");
      try {
        await guiApi.sendTerminalInput(activeTermRunId, `${line}\n`);
        setTermEntries((prev) =>
          prev.map((item) =>
            item.runId === activeTermRunId ? { ...item, output: `${item.output}${line}\n` } : item,
          ),
        );
        scrollTerminalToBottom();
      } catch {
        // ignore stdin write errors if process just exited
      }
      return;
    }

    const cmd = termCommand.trim();
    if (!cmd || termRunning) return;
    const entryId = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setTermRunning(true);
    setActiveTermRunId(null);
    setTermCommand("");
    setTermHistory((prev) => [cmd, ...prev.filter((c) => c !== cmd)].slice(0, 50));
    setTermHistoryIdx(-1);

    setTermEntries((prev) => [
      ...prev.slice(-39),
      {
        id: entryId,
        command: cmd,
        cwd: "",
        output: "",
        exitCode: 0,
        durationMs: 0,
        timedOut: false,
        running: true,
      },
    ]);
    scrollTerminalToBottom();

    const controller = new AbortController();
    termAbortRef.current = controller;

    try {
      await guiApi.streamTerminal(
        cmd,
        session.sessionId,
        {
          onStart: ({ runId, cwd }) => {
            setActiveTermRunId(runId);
            setTermEntries((prev) =>
              prev.map((item) => (item.id === entryId ? { ...item, runId, cwd } : item)),
            );
          },
          onChunk: ({ data }) => {
            setTermEntries((prev) =>
              prev.map((item) =>
                item.id === entryId ? { ...item, output: `${item.output}${data}` } : item,
              ),
            );
            scrollTerminalToBottom();
          },
          onExit: ({ exitCode, durationMs, timedOut, error }) => {
            setTermEntries((prev) =>
              prev.map((item) =>
                item.id === entryId
                  ? {
                      ...item,
                      running: false,
                      exitCode,
                      durationMs,
                      timedOut,
                      output: error
                        ? `${item.output}${item.output ? "\n" : ""}${error}`
                        : item.output,
                    }
                  : item,
              ),
            );
            scrollTerminalToBottom();
          },
        },
        controller.signal,
      );
    } catch (err) {
      const msg =
        err instanceof DOMException && err.name === "AbortError"
          ? "[terminated]"
          : err instanceof Error
            ? err.message
            : String(err);
      setTermEntries((prev) =>
        prev.map((item) =>
          item.id === entryId
            ? {
                ...item,
                running: false,
                exitCode: item.running ? 1 : item.exitCode,
                output: `${item.output}${item.output ? "\n" : ""}${msg}`,
              }
            : item,
        ),
      );
    } finally {
      if (termAbortRef.current === controller) {
        termAbortRef.current = null;
      }
      setActiveTermRunId(null);
      setTermRunning(false);
      // Ensure the entry is never left stuck in running state if stream closed without exit event
      setTermEntries((prev) =>
        prev.map((item) =>
          item.id === entryId && item.running ? { ...item, running: false } : item,
        ),
      );
      scrollTerminalToBottom();
    }
  };

  return (
    <aside
      className={`inspector${resizing ? " resizing" : ""}`}
      style={{ width: `${effectiveWidth}px` }}
      aria-label={t.ariaLabel}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: pointer drag handle for resizing right inspector */}
      <div
        className="inspector-resize-handle"
        title={t.resizeHandleTitle}
        onMouseDown={handleResizeStart}
        onDoubleClick={() => {
          setCustomWidth(null);
          saveStoredInspectorWidth(null);
        }}
      />
      <div className="inspector-top">
        <div className="segmented-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "overview"}
            title={t.tabOverview}
            aria-label={t.tabOverview}
            className={`segmented-tab-btn${tab === "overview" ? " active" : ""}`}
            onClick={() => setTab("overview")}
          >
            <LayersIcon size={14} />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "files"}
            title={t.tabFiles}
            aria-label={t.tabFiles}
            className={`segmented-tab-btn${tab === "files" ? " active" : ""}`}
            onClick={() => setTab("files")}
          >
            <FileTextIcon size={14} />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "diff"}
            title={t.tabDiff}
            aria-label={t.tabDiff}
            className={`segmented-tab-btn${tab === "diff" ? " active" : ""}`}
            onClick={() => setTab("diff")}
          >
            <FileDiffIcon size={14} />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "terminal"}
            title={t.tabTerminal}
            aria-label={t.tabTerminal}
            className={`segmented-tab-btn${tab === "terminal" ? " active" : ""}`}
            onClick={() => setTab("terminal")}
          >
            <TerminalIcon size={14} />
          </button>
          {inspectorPluginPanels.map((panel) => {
            const panelTitle = panel.titleI18n?.[locale] ?? panel.title;
            const panelTab: InspectorTab = `plugin:${panel.id}`;
            return (
              <button
                key={panel.id}
                type="button"
                role="tab"
                aria-selected={tab === panelTab}
                title={panelTitle}
                aria-label={panelTitle}
                className={`segmented-tab-btn plugin-tab-btn${tab === panelTab ? " active" : ""}`}
                onClick={() => setTab(panelTab)}
              >
                <SparkleIcon size={13} />
                {panel.badge && <span className="plugin-tab-badge">{panel.badge}</span>}
              </button>
            );
          })}
        </div>
      </div>

      {tab.startsWith("plugin:") &&
        (() => {
          const activeId = tab.slice("plugin:".length);
          const activePanel = inspectorPluginPanels.find((p) => p.id === activeId);
          if (!activePanel) return null;
          return (
            <PluginPanelView
              panel={activePanel}
              locale={locale}
              messages={messages}
              isRunning={isRunning}
              onAction={(act) => onPluginAction?.(act)}
              onSendText={(txt) => onSendText?.(txt)}
              onStateRefresh={onRefreshState}
            />
          );
        })()}

      {tab === "overview" && (
        <div className="inspector-body">
          <div className="inspector-section">
            <div className="inspector-heading">
              <span className="worktree-heading-label">
                <LayersIcon size={13} />
                <span>{t.contextAndUsage}</span>
              </span>
              <div className="inspector-heading-actions">
                {session.parentSessionId && (
                  <button
                    type="button"
                    className="icon-btn compact-icon-btn"
                    title={t.backToParent}
                    aria-label={t.backToParent}
                    onClick={() => {
                      if (session.parentSessionId) {
                        onSwitchSession(session.parentSessionId);
                      }
                    }}
                  >
                    <ArrowLeftIcon size={13} />
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn compact-icon-btn"
                  title={compacting ? t.compacting : t.compact}
                  aria-label={compacting ? t.compacting : t.compact}
                  disabled={compacting}
                  onClick={onCompact}
                >
                  <CompressIcon size={13} />
                </button>
              </div>
            </div>

            <div className="stat-grid">
              <div className="stat-box">
                <span className="stat-label">{t.provider}</span>
                <span className="stat-value" title={providerDisplayName}>
                  {providerDisplayName}
                </span>
              </div>
              <div className="stat-box">
                <span className="stat-label">{t.role}</span>
                <span className="stat-value">{session.role}</span>
              </div>
              <div className="stat-box">
                <span className="stat-label">{t.messages}</span>
                <span className="stat-value">{session.messageCount}</span>
              </div>
              <div className="stat-box">
                <span className="stat-label">{t.inputTokens}</span>
                <span className="stat-value">{session.totalInputTokens.toLocaleString()}</span>
              </div>
              <div className="stat-box">
                <span className="stat-label">{t.outputTokens}</span>
                <span className="stat-value">{session.totalOutputTokens.toLocaleString()}</span>
              </div>
              <div
                className="stat-box"
                title={
                  cacheSummary.latestTurn && cacheSummary.sessionTotal
                    ? t.cacheHitSummaryTooltip(
                        cacheSummary.latestTurn.hitRateLabel,
                        cacheSummary.sessionTotal.hitRateLabel,
                        cacheSummary.sessionTotal.cacheReadTokens.toLocaleString(),
                        cacheSummary.sessionTotal.totalPromptTokens.toLocaleString(),
                      )
                    : undefined
                }
              >
                <span className="stat-label">{t.cacheHitRate}</span>
                <span className="stat-value">
                  {cacheSummary.latestTurn ? cacheSummary.latestTurn.hitRateLabel : "—"}
                </span>
              </div>
            </div>
          </div>

          {(activeWorktree || session.worktreeBranch) && (
            <div className="inspector-section">
              <div className="inspector-heading">
                <span className="worktree-heading-label">
                  <GitBranchIcon size={13} />
                  <span>{t.worktreeHeading}</span>
                </span>
              </div>
              <div className="worktree-card">
                <div className="worktree-meta-row">
                  <span className="stat-label">{t.worktreeBranch}</span>
                  <span
                    className="mono worktree-branch-value"
                    title={activeWorktree?.path ?? session.worktreePath ?? ""}
                  >
                    {activeWorktree?.branch ?? session.worktreeBranch}
                  </span>
                </div>
                {activeWorktree?.baseBranch && (
                  <div className="worktree-meta-row">
                    <span className="stat-label">{t.worktreeBase}</span>
                    <span className="mono">{activeWorktree.baseBranch}</span>
                  </div>
                )}
                <div className="sidebar-row-meta">
                  {activeWorktree && activeWorktree.dirtyCount > 0 ? (
                    <span className="pill warning">
                      {t.worktreeDirtyFiles(activeWorktree.dirtyCount)}
                    </span>
                  ) : (
                    <span className="pill success">{t.worktreeClean}</span>
                  )}
                  {activeWorktree && activeWorktree.aheadCount > 0 && (
                    <span className="pill accent">
                      {t.worktreeAheadCommits(activeWorktree.aheadCount)}
                    </span>
                  )}
                </div>
                {activeWorktree && activeWorktree.changedFiles.length > 0 && (
                  <ul className="worktree-files-list mono">
                    {activeWorktree.changedFiles.slice(0, 8).map((file) => (
                      <li key={file} title={file}>
                        {file}
                      </li>
                    ))}
                  </ul>
                )}
                <div className="worktree-actions">
                  <button
                    type="button"
                    className="btn btn-primary icon-only-btn"
                    disabled={isRunning || worktreeBusy}
                    title={t.worktreeMergeAndCleanBtn}
                    aria-label={t.worktreeMergeAndCleanBtn}
                    onClick={async () => {
                      setWorktreeBusy(true);
                      try {
                        await onMergeWorktree(session.sessionId, true);
                      } finally {
                        setWorktreeBusy(false);
                      }
                    }}
                  >
                    <GitMergeIcon size={14} />
                  </button>
                  <button
                    type="button"
                    className="btn icon-only-btn"
                    disabled={isRunning || worktreeBusy}
                    title={t.worktreeMergeBtn}
                    aria-label={t.worktreeMergeBtn}
                    onClick={async () => {
                      setWorktreeBusy(true);
                      try {
                        await onMergeWorktree(session.sessionId, false);
                      } finally {
                        setWorktreeBusy(false);
                      }
                    }}
                  >
                    <CheckIcon size={14} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger icon-only-btn"
                    disabled={isRunning || worktreeBusy}
                    title={t.worktreeRemoveBtn}
                    aria-label={t.worktreeRemoveBtn}
                    onClick={async () => {
                      const branch = activeWorktree?.branch ?? session.worktreeBranch ?? "";
                      if (!window.confirm(t.worktreeConfirmRemove(branch))) return;
                      setWorktreeBusy(true);
                      try {
                        await onRemoveWorktree(session.sessionId);
                      } finally {
                        setWorktreeBusy(false);
                      }
                    }}
                  >
                    <TrashIcon size={14} />
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="inspector-section">
            <div className="inspector-heading">
              <span className="worktree-heading-label">
                <ListChecksIcon size={13} />
                <span>{t.tasks(completedCount, todos.length)}</span>
              </span>
              {todos.length > 0 && <span className="mono">{progressPct}%</span>}
            </div>
            {todos.length === 0 ? (
              <div className="sidebar-card-desc">{t.noTasks}</div>
            ) : (
              <>
                <div className="todo-progress">
                  <div className="todo-progress-bar" style={{ width: `${progressPct}%` }} />
                </div>
                <ul className="todo-list">
                  {todos.map((item) => (
                    <li key={item.id} className={`todo-item status-${item.status}`}>
                      <span className="todo-marker mono">
                        {item.status === "completed"
                          ? "✓"
                          : item.status === "in_progress"
                            ? "~"
                            : "○"}
                      </span>
                      <span className="todo-content">{item.content}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>

          <div className="inspector-section">
            <div className="inspector-heading">
              <span className="worktree-heading-label">
                <BotIcon size={13} />
                <span>{t.subAgents(subagents.length)}</span>
              </span>
            </div>
            {subagents.length === 0 ? (
              <div className="sidebar-card-desc">{t.noSubAgents}</div>
            ) : (
              subagents.map((sub) => (
                <button
                  key={sub.sessionId}
                  type="button"
                  className="sidebar-row"
                  onClick={() => onSwitchSession(sub.sessionId)}
                >
                  <div className="sidebar-row-main">
                    <span className="sidebar-row-title">
                      <LayersIcon size={12} style={{ marginRight: 5, verticalAlign: "-1px" }} />
                      {sub.role}: {sub.title}
                    </span>
                    <span className="sidebar-row-meta">
                      {sub.worktreeBranch && (
                        <span className="pill worktree mono">{sub.worktreeBranch}</span>
                      )}
                      <span>{messages.sidebar.msgsCount(sub.messageCount)}</span>
                      <span className="mono">{sub.model}</span>
                    </span>
                  </div>
                </button>
              ))
            )}
          </div>

          <div className="inspector-section">
            <div className="inspector-heading">
              <span className="worktree-heading-label">
                <ShieldIcon size={13} />
                <span>{t.externalWhitelistHeading(temporaryExternalPaths.length)}</span>
              </span>
            </div>
            <div className="ext-whitelist-form">
              <input
                type="text"
                className="ext-whitelist-input mono"
                placeholder={t.externalWhitelistPlaceholder}
                value={extPathInput}
                disabled={extPathBusy}
                onChange={(e) => setExtPathInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && extPathInput.trim() && !extPathBusy) {
                    const val = extPathInput.trim();
                    setExtPathBusy(true);
                    void onAddExternalPath(val)
                      .then(() => setExtPathInput(""))
                      .finally(() => setExtPathBusy(false));
                  }
                }}
              />
              <button
                type="button"
                className="icon-btn compact-icon-btn"
                title={t.externalWhitelistAddTitle}
                aria-label={t.externalWhitelistAddTitle}
                disabled={!extPathInput.trim() || extPathBusy}
                onClick={() => {
                  const val = extPathInput.trim();
                  if (!val || extPathBusy) return;
                  setExtPathBusy(true);
                  void onAddExternalPath(val)
                    .then(() => setExtPathInput(""))
                    .finally(() => setExtPathBusy(false));
                }}
              >
                <PlusIcon size={13} />
              </button>
            </div>
            {temporaryExternalPaths.length === 0 ? (
              <div className="sidebar-card-desc">{t.externalWhitelistEmpty}</div>
            ) : (
              <ul className="ext-whitelist-list">
                {temporaryExternalPaths.map((extPath) => (
                  <li key={extPath} className="ext-whitelist-item">
                    <span className="ext-whitelist-path mono" title={extPath}>
                      {extPath}
                    </span>
                    <button
                      type="button"
                      className="icon-btn compact-icon-btn"
                      title={t.externalWhitelistRemoveTitle}
                      aria-label={t.externalWhitelistRemoveTitle}
                      onClick={() => void onRemoveExternalPath(extPath)}
                    >
                      <CloseIcon size={12} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="inspector-section">
            <div className="inspector-heading">
              <span className="worktree-heading-label">
                <WrenchIcon size={13} />
                <span>{t.tools(tools.length)}</span>
              </span>
            </div>
            {[...groupedTools.entries()].map(([category, group]) => (
              <div key={category} className="tool-group">
                <div className="tool-group-title">
                  {t.toolCategoryLabel(category)} ({group.length})
                </div>
                <div className="tool-chip-list">
                  {group.map((tool) => (
                    <span key={tool.name} className="tool-chip" title={tool.description}>
                      {tool.name}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "files" && (
        <div className="inspector-pane">
          <div className="inspector-pane-bar">
            <span className="inspector-pane-path mono" title={fileTree?.root ?? ""}>
              /{fileTree?.relativePath ?? ""}
            </span>
            <div className="inspector-heading-actions">
              {fileTree?.parentRelativePath !== null &&
                fileTree?.parentRelativePath !== undefined && (
                  <button
                    type="button"
                    className="icon-btn compact-icon-btn"
                    title={t.filesParentTitle}
                    aria-label={t.filesParentTitle}
                    disabled={filesLoading}
                    onClick={() => void loadFiles(fileTree.parentRelativePath ?? "")}
                  >
                    <ArrowUpIcon size={13} />
                  </button>
                )}
              <button
                type="button"
                className="icon-btn compact-icon-btn"
                title={t.filesRefreshTitle}
                aria-label={t.filesRefreshTitle}
                disabled={filesLoading}
                onClick={() => void loadFiles(fileTree?.relativePath ?? "")}
              >
                <RefreshIcon size={13} className={filesLoading ? "spin-icon" : undefined} />
              </button>
            </div>
          </div>

          {filesError && <div className="workspace-modal-error">{filesError}</div>}

          <div
            className={`inspector-split-body${filePreview && isTwoCol ? " two-col" : ""}${filePreview ? "" : " list-only"}`}
          >
            <div className="inspector-file-list">
              {!fileTree || fileTree.entries.length === 0 ? (
                <div className="empty-hint compact">{t.filesEmptyDir}</div>
              ) : (
                fileTree.entries.map((entry) => {
                  const isSelected = filePreview?.relativePath === entry.relativePath;
                  return (
                    <button
                      key={entry.relativePath}
                      type="button"
                      className={`inspector-file-row${isSelected ? " active" : ""}`}
                      title={entry.relativePath}
                      onClick={() => {
                        if (entry.kind === "dir") {
                          void loadFiles(entry.relativePath);
                        } else {
                          void openFile(entry.relativePath);
                        }
                      }}
                    >
                      {entry.kind === "dir" ? (
                        <FolderIcon size={13} className="project-folder-icon" />
                      ) : (
                        <FileTextIcon size={13} className="project-chevron" />
                      )}
                      <span className="inspector-file-name">{entry.name}</span>
                      {entry.kind === "file" && (
                        <span className="inspector-file-size mono">
                          {formatFileSize(entry.size)}
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>

            {filePreview && (
              <div className="inspector-preview-box">
                <div className="inspector-preview-head">
                  <span className="mono inspector-pane-path" title={filePreview.relativePath}>
                    {filePreview.relativePath}
                  </span>
                  <div className="inspector-heading-actions">
                    {!filePreview.isBinary && (
                      <button
                        type="button"
                        className="icon-btn compact-icon-btn"
                        title={copiedFile ? messages.common.copied : messages.common.copy}
                        aria-label={copiedFile ? messages.common.copied : messages.common.copy}
                        onClick={() => {
                          void navigator.clipboard?.writeText(filePreview.content).then(() => {
                            setCopiedFile(true);
                            setTimeout(() => setCopiedFile(false), 1500);
                          });
                        }}
                      >
                        {copiedFile ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-btn compact-icon-btn"
                      title={messages.common.dismiss}
                      aria-label={messages.common.dismiss}
                      onClick={() => setFilePreview(null)}
                    >
                      <CloseIcon size={12} />
                    </button>
                  </div>
                </div>
                {filePreview.isBinary ? (
                  <div className="empty-hint compact">{t.filesBinaryHint}</div>
                ) : (
                  <>
                    {filePreview.truncated && (
                      <div className="sidebar-card-desc" style={{ padding: "4px 8px" }}>
                        {t.filesTruncatedHint}
                      </div>
                    )}
                    <div className="inspector-code-scroll hljs mono">
                      {(highlightedFile?.lines ?? []).map((row) => (
                        <div key={row.lineNo} className="code-line-row">
                          <span className="code-line-num">{row.lineNo}</span>
                          <span className="code-line-text">
                            {row.nodes.length > 0 ? row.nodes : " "}
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "diff" && (
        <div className="inspector-pane">
          <div className="inspector-pane-bar">
            <span className="inspector-pane-path mono">
              {diffData?.branch ? `${diffData.branch} (${diffData.files.length})` : t.tabDiff}
            </span>
            <div className="inspector-heading-actions">
              <button
                type="button"
                className={`icon-btn compact-icon-btn${isSplitDiff ? " active" : ""}`}
                title={isSplitDiff ? t.diffModeUnifiedTitle : t.diffModeSplitTitle}
                aria-label={isSplitDiff ? t.diffModeUnifiedTitle : t.diffModeSplitTitle}
                onClick={() => setDiffModeOverride(isSplitDiff ? "unified" : "split")}
              >
                <ColumnsIcon size={13} />
              </button>
              <button
                type="button"
                className="icon-btn compact-icon-btn"
                title={t.diffRefreshTitle}
                aria-label={t.diffRefreshTitle}
                disabled={diffLoading}
                onClick={() => void loadDiff(diffData?.selectedPath ?? undefined)}
              >
                <RefreshIcon size={13} className={diffLoading ? "spin-icon" : undefined} />
              </button>
            </div>
          </div>

          {diffError && <div className="workspace-modal-error">{diffError}</div>}

          {diffData && !diffData.isGitRepo ? (
            <div className="empty-hint compact">{t.diffNotGitRepo}</div>
          ) : diffData && diffData.files.length === 0 ? (
            <div className="empty-hint compact">{t.diffNoChanges}</div>
          ) : (
            <div className={`inspector-split-body${isTwoCol ? " two-col" : ""}`}>
              <div className="inspector-file-list">
                {(diffData?.files ?? []).map((f) => {
                  const isSelected = diffData?.selectedPath === f.path;
                  const badgeClass =
                    f.status === "??" || f.status === "A"
                      ? "success"
                      : f.status === "D"
                        ? "danger"
                        : "warning";
                  return (
                    <button
                      key={f.path}
                      type="button"
                      className={`inspector-file-row${isSelected ? " active" : ""}`}
                      title={f.path}
                      onClick={() => void loadDiff(f.path)}
                    >
                      <span className={`pill ${badgeClass} mono`}>{f.status}</span>
                      <span className="inspector-file-name mono">{f.path}</span>
                    </button>
                  );
                })}
              </div>

              <div className="inspector-preview-box">
                {diffData?.diff ? (
                  isSplitDiff ? (
                    <div className="split-diff-scroll hljs mono">
                      {splitDiffRows.map((row) =>
                        row.isHunk ? (
                          <div key={row.key} className="split-diff-hunk diff-line-hunk">
                            {row.hunkText}
                          </div>
                        ) : (
                          <div key={row.key} className="split-diff-row">
                            <div className={`split-diff-cell kind-${row.oldKind}`}>
                              <span className="split-diff-num">{row.oldLineNo ?? ""}</span>
                              <span className="split-diff-text">{row.oldNodes ?? " "}</span>
                            </div>
                            <div className={`split-diff-cell kind-${row.newKind}`}>
                              <span className="split-diff-num">{row.newLineNo ?? ""}</span>
                              <span className="split-diff-text">{row.newNodes ?? " "}</span>
                            </div>
                          </div>
                        ),
                      )}
                    </div>
                  ) : (
                    <div className="diff-preview inspector-diff-view hljs mono">
                      {unifiedDiffLines.map((entry) => (
                        <div key={entry.key} className={entry.cls}>
                          {entry.plain ? (
                            entry.raw || " "
                          ) : (
                            <>
                              {entry.prefix && (
                                <span className="diff-line-prefix">{entry.prefix}</span>
                              )}
                              <span>{entry.nodes ?? " "}</span>
                            </>
                          )}
                        </div>
                      ))}
                    </div>
                  )
                ) : (
                  <div className="empty-hint compact">{t.diffEmptySelection}</div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {tab === "terminal" && (
        <div className="inspector-pane">
          <div className="inspector-pane-bar">
            <span className="inspector-pane-path mono">{t.tabTerminal}</span>
            <button
              type="button"
              className="icon-btn compact-icon-btn"
              title={t.terminalClearTitle}
              aria-label={t.terminalClearTitle}
              disabled={termEntries.length === 0}
              onClick={() => setTermEntries([])}
            >
              <TrashIcon size={13} />
            </button>
          </div>

          <div className="terminal-output-scroll">
            {termEntries.length === 0 ? (
              <div className="empty-hint compact">{t.terminalEmptyHint}</div>
            ) : (
              termEntries.map((entry) => (
                <div key={entry.id} className="terminal-entry">
                  <div className="terminal-entry-head">
                    <span className="terminal-entry-cmd mono">$ {entry.command}</span>
                    {entry.running ? (
                      <span className="pill accent mono">
                        <span className="status-dot running" />
                      </span>
                    ) : (
                      <span className={`pill ${entry.exitCode === 0 ? "success" : "danger"} mono`}>
                        {entry.exitCode}
                        {entry.durationMs > 0 ? ` · ${(entry.durationMs / 1000).toFixed(1)}s` : ""}
                      </span>
                    )}
                  </div>
                  {entry.output && <pre className="terminal-entry-pre mono">{entry.output}</pre>}
                </div>
              ))
            )}
            <div ref={termBottomRef} />
          </div>

          <div className="terminal-input-row">
            <input
              type="text"
              className="ext-whitelist-input mono"
              placeholder={termRunning ? "stdin..." : t.terminalPlaceholder}
              value={termCommand}
              onChange={(e) => setTermCommand(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  void runTerminal();
                } else if (
                  e.ctrlKey &&
                  e.key.toLowerCase() === "c" &&
                  termRunning &&
                  !termCommand
                ) {
                  e.preventDefault();
                  void stopTerminal();
                } else if (e.key === "ArrowUp" && !termRunning && termHistory.length > 0) {
                  e.preventDefault();
                  const nextIdx = Math.min(termHistoryIdx + 1, termHistory.length - 1);
                  setTermHistoryIdx(nextIdx);
                  setTermCommand(termHistory[nextIdx] ?? "");
                } else if (e.key === "ArrowDown" && !termRunning) {
                  e.preventDefault();
                  if (termHistoryIdx <= 0) {
                    setTermHistoryIdx(-1);
                    setTermCommand("");
                  } else {
                    const nextIdx = termHistoryIdx - 1;
                    setTermHistoryIdx(nextIdx);
                    setTermCommand(termHistory[nextIdx] ?? "");
                  }
                }
              }}
            />
            {termRunning ? (
              <button
                type="button"
                className="btn btn-danger icon-only-btn compact-icon-btn"
                title="Stop (Ctrl+C)"
                aria-label="Stop"
                onClick={() => void stopTerminal()}
              >
                <StopIcon size={12} />
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary icon-only-btn compact-icon-btn"
                title={t.terminalRunTitle}
                aria-label={t.terminalRunTitle}
                disabled={!termCommand.trim()}
                onClick={() => void runTerminal()}
              >
                <PlayIcon size={12} />
              </button>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
