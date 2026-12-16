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
  BackgroundProcessSummary,
  CheckpointSummary,
  GitDiffResponse,
  GuiToolSummary,
  Locale,
  PluginAction,
  PluginPanel,
  SessionRecord,
  TodoItem,
  WorkspaceFileContentResponse,
  WorkspaceFileTreeResponse,
  WorktreeStatusSummary,
} from "../types";
import { highlightLines, highlightToNodes } from "../utils/highlight";
import { parseSplitDiff } from "../utils/split-diff";
import { computeSessionCacheStats } from "../utils/usage";
import { ConfirmDialog } from "./ConfirmDialog";
import {
  ActivityIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ColumnsIcon,
  CompressIcon,
  CopyIcon,
  FileDiffIcon,
  FileTextIcon,
  FolderIcon,
  GitBranchIcon,
  GitMergeIcon,
  InfoIcon,
  LayersIcon,
  ListChecksIcon,
  PluginPanelIcon,
  PlusIcon,
  PuzzleIcon,
  RefreshIcon,
  ShieldIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
  WrenchIcon,
} from "./Icons";
import { PluginPanelView } from "./PluginPanelView";
import { TerminalView } from "./TerminalView";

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

interface InspectorProps {
  locale: Locale;
  messages: GuiMessages;
  conversationMessages: AgentMessage[];
  session: SessionRecord;
  workspaceRoot: string;
  providerDisplayName: string;
  todos: TodoItem[];
  backgroundProcesses?: BackgroundProcessSummary[];
  checkpoints: CheckpointSummary[];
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
  onStopBackgroundProcess?: (id: string) => Promise<void>;
  onUndoCheckpoint: (checkpointId?: string) => Promise<void>;
  onClearCheckpoints: (checkpointId?: string) => Promise<void>;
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

function formatElapsed(startedAt: string, endedAt: string | undefined, nowMs: number): string {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "";
  const endMs = endedAt ? Date.parse(endedAt) : nowMs;
  const sec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem > 0 ? `${rem}s` : ""}`;
}

export function Inspector({
  locale,
  messages,
  conversationMessages,
  session,
  workspaceRoot,
  providerDisplayName,
  todos,
  backgroundProcesses = [],
  checkpoints,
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
  onStopBackgroundProcess,
  onUndoCheckpoint,
  onClearCheckpoints,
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
  const [pendingRemoveBranch, setPendingRemoveBranch] = useState<string | null>(null);
  const [extPathInput, setExtPathInput] = useState("");
  const [extPathBusy, setExtPathBusy] = useState(false);

  // Background tasks state
  const [expandedBgId, setExpandedBgId] = useState<string | null>(null);
  const [bgLogs, setBgLogs] = useState<Record<string, string>>({});
  const [bgLogLoading, setBgLogLoading] = useState<string | null>(null);
  const [stoppingBgId, setStoppingBgId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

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

  // Terminal tab state (mounted lazily on first open and kept alive across tab switches)
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [undoingCheckpointId, setUndoingCheckpointId] = useState<string | null>(null);

  const runningBgCount = useMemo(
    () => backgroundProcesses.filter((p) => p.status === "running").length,
    [backgroundProcesses],
  );

  const sortedBackgroundProcesses = useMemo(() => {
    return [...backgroundProcesses].sort((a, b) => {
      if (a.status !== b.status) return a.status === "running" ? -1 : 1;
      return Date.parse(b.startedAt) - Date.parse(a.startedAt);
    });
  }, [backgroundProcesses]);

  const loadBgOutput = useCallback(
    async (id: string) => {
      setBgLogLoading(id);
      try {
        const res = await guiApi.getBackgroundProcessOutput(id, session.sessionId);
        setBgLogs((prev) => ({ ...prev, [id]: res.output }));
      } catch {
        // ignore if process was pruned
      } finally {
        setBgLogLoading((prev) => (prev === id ? null : prev));
      }
    },
    [session.sessionId],
  );

  useEffect(() => {
    if (runningBgCount === 0) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [runningBgCount]);

  useEffect(() => {
    if (!expandedBgId) return;
    const proc = backgroundProcesses.find((p) => p.id === expandedBgId);
    if (!proc) {
      setExpandedBgId(null);
      return;
    }
    void loadBgOutput(expandedBgId);
    if (proc.status !== "running") return;
    const timer = window.setInterval(() => {
      void loadBgOutput(expandedBgId);
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [expandedBgId, backgroundProcesses, loadBgOutput]);

  const cacheSummary = useMemo(
    () => computeSessionCacheStats(conversationMessages),
    [conversationMessages],
  );

  const t = messages.inspector;
  const completedCount = todos.filter((item) => item.status === "completed").length;
  const progressPct = todos.length > 0 ? Math.round((completedCount / todos.length) * 100) : 0;
  const TOOL_GROUP_ORDER = [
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
  ];
  const rawGroupedTools = new Map<string, GuiToolSummary[]>();
  for (const tool of tools) {
    const key = tool.group ?? tool.category;
    const list = rawGroupedTools.get(key) ?? [];
    list.push(tool);
    rawGroupedTools.set(key, list);
  }
  const groupedTools = new Map<string, GuiToolSummary[]>();
  for (const key of TOOL_GROUP_ORDER) {
    const list = rawGroupedTools.get(key);
    if (list && list.length > 0) {
      groupedTools.set(key, list);
      rawGroupedTools.delete(key);
    }
  }
  for (const [key, list] of rawGroupedTools.entries()) {
    groupedTools.set(key, list);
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
  const [pluginMenuOpen, setPluginMenuOpen] = useState(false);
  const pluginMenuRef = useRef<HTMLDivElement | null>(null);

  const activeInspectorPlugin = useMemo(() => {
    if (!tab.startsWith("plugin:")) return null;
    const id = tab.slice("plugin:".length);
    return inspectorPluginPanels.find((p) => p.id === id) ?? null;
  }, [tab, inspectorPluginPanels]);

  const multiPluginBadge = useMemo(() => {
    if (activeInspectorPlugin?.badge) return activeInspectorPlugin.badge;
    if (inspectorPluginPanels.some((p) => p.badge === "!")) return "!";
    return inspectorPluginPanels.find((p) => p.badge)?.badge;
  }, [activeInspectorPlugin, inspectorPluginPanels]);

  useEffect(() => {
    if (!pluginMenuOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      if (pluginMenuRef.current && !pluginMenuRef.current.contains(event.target as Node)) {
        setPluginMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPluginMenuOpen(false);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [pluginMenuOpen]);

  useEffect(() => {
    if (inspectorPluginPanels.length <= 1 && pluginMenuOpen) {
      setPluginMenuOpen(false);
    }
  }, [inspectorPluginPanels.length, pluginMenuOpen]);

  useEffect(() => {
    if (!requestedPluginPanelId) return;
    if (inspectorPluginPanels.some((p) => p.id === requestedPluginPanelId)) {
      setTab(`plugin:${requestedPluginPanelId}`);
      setPluginMenuOpen(false);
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
    } else if (tab === "terminal") {
      setTerminalMounted(true);
    }
  }, [tab, loadFiles, loadDiff]);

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
            className={`segmented-tab-btn${runningBgCount > 0 ? " plugin-tab-btn" : ""}${tab === "overview" ? " active" : ""}`}
            onClick={() => {
              setPluginMenuOpen(false);
              setTab("overview");
            }}
          >
            <LayersIcon size={14} />
            {runningBgCount > 0 && <span className="plugin-tab-badge">{runningBgCount}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "files"}
            title={t.tabFiles}
            aria-label={t.tabFiles}
            className={`segmented-tab-btn${tab === "files" ? " active" : ""}`}
            onClick={() => {
              setPluginMenuOpen(false);
              setTab("files");
            }}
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
            onClick={() => {
              setPluginMenuOpen(false);
              setTab("diff");
            }}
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
            onClick={() => {
              setPluginMenuOpen(false);
              setTab("terminal");
            }}
          >
            <TerminalIcon size={14} />
          </button>
          {inspectorPluginPanels.length === 1 &&
            (() => {
              const panel = inspectorPluginPanels[0];
              if (!panel) return null;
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
                  <PluginPanelIcon icon={panel.icon} size={14} />
                  {panel.badge && <span className="plugin-tab-badge">{panel.badge}</span>}
                </button>
              );
            })()}
          {inspectorPluginPanels.length > 1 && (
            <div ref={pluginMenuRef} className="inspector-plugin-menu-wrap">
              <button
                type="button"
                role="tab"
                aria-selected={Boolean(activeInspectorPlugin)}
                aria-haspopup="menu"
                aria-expanded={pluginMenuOpen}
                title={
                  activeInspectorPlugin
                    ? (activeInspectorPlugin.titleI18n?.[locale] ?? activeInspectorPlugin.title)
                    : locale === "zh"
                      ? "插件"
                      : "Plugins"
                }
                aria-label={locale === "zh" ? "插件菜单" : "Plugin panels"}
                className={`segmented-tab-btn plugin-tab-btn plugin-menu-trigger${
                  activeInspectorPlugin || pluginMenuOpen ? " active" : ""
                }`}
                onClick={() => setPluginMenuOpen((prev) => !prev)}
              >
                {activeInspectorPlugin ? (
                  <PluginPanelIcon icon={activeInspectorPlugin.icon} size={14} />
                ) : (
                  <PuzzleIcon size={14} />
                )}
                {multiPluginBadge && <span className="plugin-tab-badge">{multiPluginBadge}</span>}
                <ChevronDownIcon
                  size={10}
                  className={`plugin-menu-caret${pluginMenuOpen ? " open" : ""}`}
                />
              </button>
              {pluginMenuOpen && (
                <div className="inspector-plugin-menu" role="menu">
                  {inspectorPluginPanels.map((panel) => {
                    const panelTitle = panel.titleI18n?.[locale] ?? panel.title;
                    const panelTab: InspectorTab = `plugin:${panel.id}`;
                    const isSelected = tab === panelTab;
                    return (
                      <button
                        key={panel.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        className={`inspector-plugin-menu-item${isSelected ? " active" : ""}`}
                        onClick={() => {
                          setTab(panelTab);
                          setPluginMenuOpen(false);
                        }}
                      >
                        <PluginPanelIcon icon={panel.icon} size={14} />
                        <span className="inspector-plugin-menu-title">{panelTitle}</span>
                        {panel.badge && <span className="plugin-tab-badge">{panel.badge}</span>}
                        {isSelected && (
                          <CheckIcon size={12} className="inspector-plugin-menu-check" />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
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
                    onClick={() => {
                      setPendingRemoveBranch(
                        activeWorktree?.branch ?? session.worktreeBranch ?? "",
                      );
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
                    <li
                      key={item.id}
                      className={`todo-item status-${item.status}`}
                      title={
                        item.dependsOn?.length
                          ? `dependsOn: ${item.dependsOn.join(", ")}`
                          : undefined
                      }
                    >
                      <span className="todo-marker mono">
                        {item.status === "completed"
                          ? "✓"
                          : item.status === "in_progress"
                            ? "~"
                            : "○"}
                      </span>
                      <span className="todo-content">{item.content}</span>
                      {item.subSessionId && (
                        <button
                          type="button"
                          className="icon-text-btn mono"
                          title={t.openSubAgentTitle}
                          onClick={() => {
                            if (item.subSessionId) onSwitchSession(item.subSessionId);
                          }}
                        >
                          <LayersIcon size={11} />
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>

          <div className="inspector-section">
            <div className="inspector-heading">
              <span className="worktree-heading-label">
                <ActivityIcon size={13} />
                <span>{t.backgroundTasks(runningBgCount, backgroundProcesses.length)}</span>
              </span>
              {runningBgCount > 0 && <span className="bg-running-dot" aria-hidden="true" />}
            </div>
            {sortedBackgroundProcesses.length === 0 ? (
              <div className="sidebar-card-desc">{t.noBackgroundTasks}</div>
            ) : (
              <ul className="bg-task-list">
                {sortedBackgroundProcesses.map((proc) => {
                  const isProcRunning = proc.status === "running";
                  const succeeded = !isProcRunning && proc.exitCode === 0 && !proc.exitSignal;
                  const isExpanded = expandedBgId === proc.id;
                  const elapsed = formatElapsed(proc.startedAt, proc.endedAt, nowMs);
                  return (
                    <li
                      key={proc.id}
                      className={`bg-task-item${isProcRunning ? " is-running" : succeeded ? " is-done" : " is-failed"}`}
                    >
                      <div className="bg-task-row">
                        <button
                          type="button"
                          className="bg-task-toggle"
                          title={t.bgLogsToggleTitle}
                          aria-expanded={isExpanded}
                          onClick={() => setExpandedBgId(isExpanded ? null : proc.id)}
                        >
                          {isExpanded ? (
                            <ChevronDownIcon size={12} />
                          ) : (
                            <ChevronRightIcon size={12} />
                          )}
                          <span className="bg-task-cmd mono" title={proc.command}>
                            {proc.command}
                          </span>
                        </button>
                        <div className="bg-task-actions">
                          <span
                            className={`pill ${isProcRunning ? "accent" : succeeded ? "success" : "danger"}`}
                          >
                            {isProcRunning
                              ? t.bgStatusRunning
                              : succeeded
                                ? t.bgStatusCompleted
                                : t.bgStatusFailed(proc.exitCode, proc.exitSignal)}
                          </span>
                          {isProcRunning && onStopBackgroundProcess && (
                            <button
                              type="button"
                              className="icon-btn compact-icon-btn bg-task-stop-btn"
                              title={t.bgStopTitle}
                              aria-label={t.bgStopTitle}
                              disabled={stoppingBgId === proc.id}
                              onClick={() => {
                                setStoppingBgId(proc.id);
                                void onStopBackgroundProcess(proc.id).finally(() =>
                                  setStoppingBgId((prev) => (prev === proc.id ? null : prev)),
                                );
                              }}
                            >
                              <StopIcon size={11} />
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="bg-task-meta mono">
                        <span>{proc.id}</span>
                        {proc.pid ? <span>pid {proc.pid}</span> : null}
                        {elapsed ? <span>{elapsed}</span> : null}
                        {proc.outputBytes > 0 ? (
                          <span>{formatFileSize(proc.outputBytes)}</span>
                        ) : null}
                      </div>
                      {isExpanded && (
                        <div className="bg-task-log-wrap">
                          <div className="bg-task-log-toolbar">
                            <span className="mono">{proc.cwd}</span>
                            <button
                              type="button"
                              className="icon-btn compact-icon-btn"
                              title={t.bgLogsRefreshTitle}
                              aria-label={t.bgLogsRefreshTitle}
                              disabled={bgLogLoading === proc.id}
                              onClick={() => void loadBgOutput(proc.id)}
                            >
                              <RefreshIcon size={11} />
                            </button>
                          </div>
                          <pre className="bg-task-log mono">
                            {bgLogs[proc.id]?.trimEnd() || t.bgNoOutput}
                          </pre>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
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
                <ArrowLeftIcon size={13} />
                <span>{t.checkpoints(checkpoints.length)}</span>
              </span>
              {checkpoints.length > 0 && (
                <div className="sidebar-toolbar-actions">
                  <button
                    type="button"
                    className="icon-text-btn"
                    disabled={isRunning || undoingCheckpointId !== null}
                    onClick={() => {
                      setUndoingCheckpointId("__latest__");
                      void onUndoCheckpoint(undefined).finally(() => setUndoingCheckpointId(null));
                    }}
                  >
                    {t.undoLatest}
                  </button>
                  <button
                    type="button"
                    className="icon-text-btn trash-empty-btn"
                    title={t.clearCheckpoints}
                    disabled={undoingCheckpointId !== null}
                    onClick={() => {
                      setUndoingCheckpointId("__clear__");
                      void onClearCheckpoints(undefined).finally(() =>
                        setUndoingCheckpointId(null),
                      );
                    }}
                  >
                    <TrashIcon size={12} />
                    <span>{t.clearCheckpoints}</span>
                  </button>
                </div>
              )}
            </div>
            {checkpoints.length === 0 ? (
              <div className="sidebar-card-desc">{t.noCheckpoints}</div>
            ) : (
              <div className="checkpoint-list">
                {[...checkpoints].reverse().map((cp) => (
                  <div key={cp.id} className="checkpoint-item" title={cp.files.join("\n")}>
                    <div className="checkpoint-item-main">
                      <span className="checkpoint-item-label">{cp.label}</span>
                      <span className="checkpoint-item-meta mono">
                        {cp.id} · {t.checkpointFilesCount(cp.files.length)}
                      </span>
                    </div>
                    <div className="sidebar-toolbar-actions">
                      <button
                        type="button"
                        className="icon-btn compact-icon-btn"
                        title={t.rollbackToHere}
                        aria-label={t.rollbackToHere}
                        disabled={isRunning || undoingCheckpointId !== null}
                        onClick={() => {
                          setUndoingCheckpointId(cp.id);
                          void onUndoCheckpoint(cp.id).finally(() => setUndoingCheckpointId(null));
                        }}
                      >
                        <ArrowLeftIcon size={12} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn compact-icon-btn trash-empty-btn"
                        title={t.clearCheckpointTitle}
                        aria-label={t.clearCheckpointTitle}
                        disabled={undoingCheckpointId !== null}
                        onClick={() => {
                          setUndoingCheckpointId(cp.id);
                          void onClearCheckpoints(cp.id).finally(() =>
                            setUndoingCheckpointId(null),
                          );
                        }}
                      >
                        <TrashIcon size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="inspector-section">
            <div className="inspector-heading">
              <span className="worktree-heading-label">
                <ShieldIcon size={13} />
                <span>{t.externalWhitelistHeading(temporaryExternalPaths.length)}</span>
                <span
                  className="ext-whitelist-scope-hint"
                  title={t.externalWhitelistScopeHint}
                  aria-label={t.externalWhitelistScopeHint}
                >
                  <InfoIcon size={12} />
                </span>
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
            {[...groupedTools.entries()].map(([groupKey, group]) => (
              <div key={groupKey} className="tool-group">
                <div className="tool-group-title">
                  {t.toolGroupLabel(groupKey)} ({group.length})
                </div>
                <div className="tool-chip-list">
                  {group.map((tool) => (
                    <span
                      key={tool.name}
                      className="tool-chip"
                      title={`[${t.toolCategoryLabel(tool.category)}] ${tool.description}`}
                    >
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

      {terminalMounted && (
        <TerminalView
          sessionId={session.sessionId}
          workspaceRoot={workspaceRoot}
          visible={tab === "terminal"}
          title={t.tabTerminal}
          clearTitle={t.terminalClearTitle}
          restartTitle={t.terminalRestartTitle}
        />
      )}

      {pendingRemoveBranch !== null && (
        <ConfirmDialog
          ariaLabel={t.worktreeRemoveConfirmTitle}
          title={t.worktreeRemoveConfirmTitle}
          description={t.worktreeConfirmRemove(pendingRemoveBranch)}
          confirmLabel={t.worktreeRemoveConfirmBtn}
          cancelLabel={messages.sidebar.cancelBtn}
          busy={worktreeBusy}
          onConfirm={() => {
            setWorktreeBusy(true);
            void onRemoveWorktree(session.sessionId)
              .catch(() => {})
              .finally(() => {
                setWorktreeBusy(false);
                setPendingRemoveBranch(null);
              });
          }}
          onCancel={() => setPendingRemoveBranch(null)}
        />
      )}
    </aside>
  );
}
