import { useEffect, useMemo, useRef, useState } from "react";
import type { GuiMessages } from "../i18n";
import type {
  GuiProjectSummary,
  GuiSkillItem,
  Locale,
  MCPServerStatus,
  MemoryRecord,
  MemoryScope,
  PendingApprovalItem,
  PluginAction,
  PluginPanel,
  SessionRecord,
} from "../types";
import { MEMORY_CATEGORIES, memoryCategoryLabel } from "../utils/memory";
import { ConfirmDialog } from "./ConfirmDialog";
import { FlatSelect } from "./FlatSelect";
import {
  ArrowLeftIcon,
  BookmarkIcon,
  BroomIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  FolderIcon,
  FolderPlusIcon,
  ForkIcon,
  GitBranchIcon,
  HoeIcon,
  PinIcon,
  PluginPanelIcon,
  PlusIcon,
  RefreshIcon,
  RestoreIcon,
  SaveIcon,
  SearchIcon,
  ServerIcon,
  TrashIcon,
} from "./Icons";
import { MemoryList } from "./MemoryList";
import { PluginPanelView } from "./PluginPanelView";

type SidebarTab = "sessions" | "skills" | "memories" | "mcp";

const COLLAPSED_PROJECTS_KEY = "acode-gui-collapsed-projects";
const SIDEBAR_WIDTH_KEY = "acode-gui-sidebar-width";
const PLUGIN_DOCK_HEIGHT_KEY = "acode-gui-sidebar-plugin-dock-height";
const MIN_SIDEBAR_WIDTH = 220;
const DEFAULT_SIDEBAR_WIDTH = 276;
const MIN_PLUGIN_DOCK_HEIGHT = 140;
const DEFAULT_PLUGIN_DOCK_HEIGHT = 270;

function readStoredPluginDockHeight(): number | null {
  try {
    const raw = window.localStorage.getItem(PLUGIN_DOCK_HEIGHT_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= MIN_PLUGIN_DOCK_HEIGHT ? Math.round(n) : null;
  } catch {
    return null;
  }
}

function saveStoredPluginDockHeight(height: number | null): void {
  try {
    if (height === null) {
      window.localStorage.removeItem(PLUGIN_DOCK_HEIGHT_KEY);
    } else {
      window.localStorage.setItem(PLUGIN_DOCK_HEIGHT_KEY, String(Math.round(height)));
    }
  } catch {
    // ignore storage errors
  }
}

function readStoredSidebarWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= MIN_SIDEBAR_WIDTH ? Math.round(n) : null;
  } catch {
    return null;
  }
}

function saveStoredSidebarWidth(width: number | null): void {
  try {
    if (width === null) {
      window.localStorage.removeItem(SIDEBAR_WIDTH_KEY);
    } else {
      window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(width)));
    }
  } catch {
    // ignore storage errors
  }
}

function readCollapsedProjects(): string[] {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_PROJECTS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

function saveCollapsedProjects(ids: string[]): void {
  try {
    window.localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify(ids));
  } catch {
    // ignore storage errors
  }
}

interface SidebarProps {
  locale: Locale;
  messages: GuiMessages;
  activeSessionId: string;
  activeWorkspaceId: string;
  switchingSessionId?: string | null;
  projects: GuiProjectSummary[];
  sessions: SessionRecord[];
  runningSessionIds: string[];
  pendingApprovals: PendingApprovalItem[];
  canAddProject: boolean;
  hiddenSessionIds: string[];
  skills: GuiSkillItem[];
  memories: MemoryRecord[];
  mcpServers: MCPServerStatus[];
  pluginPanels?: PluginPanel[];
  requestedPluginPanelId?: string | null;
  onClearRequestedPluginPanel?: () => void;
  onPluginAction?: (action: PluginAction) => void;
  onSendText?: (text: string) => void;
  onRefreshState?: () => void;
  isRunning?: boolean;
  onOpenAddProject: () => void;
  onCreateSession: (options?: {
    workspaceId?: string;
    workspaceRoot?: string;
    useWorktree?: boolean;
  }) => void;
  onSwitchSession: (sessionId: string, workspaceId?: string) => void;
  onHideSession: (sessionId: string) => void;
  onRestoreSession: (sessionId: string) => void;
  onRestoreHiddenSessions: () => void;
  onEmptyTrash: () => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onDeleteProject: (workspaceId: string) => Promise<void>;
  onForkSession: () => void;
  onToggleSkill: (name: string, active: boolean) => void;
  onReloadSkills: () => void;
  onSearchMemories: (query: string) => void;
  onSaveMemory: (input: {
    scope: MemoryScope;
    content: string;
    category?: string;
  }) => Promise<void>;
  onDeleteMemory: (id: string) => void;
  reorganizingMemories?: boolean;
  onReorganizeMemories?: () => void;
  reconnectingMcp?: string | null;
  onReconnectMcp?: (name?: string) => void;
}

export function Sidebar({
  locale,
  messages,
  activeSessionId,
  activeWorkspaceId,
  switchingSessionId = null,
  projects,
  sessions,
  runningSessionIds,
  pendingApprovals,
  canAddProject,
  hiddenSessionIds,
  skills,
  memories,
  mcpServers,
  pluginPanels = [],
  requestedPluginPanelId,
  onClearRequestedPluginPanel,
  onPluginAction,
  onSendText,
  onRefreshState,
  isRunning = false,
  onOpenAddProject,
  onCreateSession,
  onSwitchSession,
  onHideSession,
  onRestoreSession,
  onRestoreHiddenSessions,
  onEmptyTrash,
  onDeleteSession,
  onDeleteProject,
  onForkSession,
  onToggleSkill,
  onReloadSkills,
  onSearchMemories,
  onSaveMemory,
  onDeleteMemory,
  reorganizingMemories = false,
  onReorganizeMemories,
  reconnectingMcp = null,
  onReconnectMcp,
}: SidebarProps) {
  const [tab, setTab] = useState<SidebarTab>("sessions");
  const [customWidth, setCustomWidth] = useState<number | null>(readStoredSidebarWidth);
  const [resizing, setResizing] = useState(false);
  const [showTrash, setShowTrash] = useState(false);
  const [collapsedProjectIds, setCollapsedProjectIds] = useState<string[]>(readCollapsedProjects);
  const [expandedSkillNames, setExpandedSkillNames] = useState<string[]>([]);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null);
  const [pendingDeleteSession, setPendingDeleteSession] = useState<SessionRecord | null>(null);
  const [pendingEmptyTrash, setPendingEmptyTrash] = useState(false);
  const [emptyingTrash, setEmptyingTrash] = useState(false);
  const [pendingDeleteProject, setPendingDeleteProject] = useState<GuiProjectSummary | null>(null);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const [memQuery, setMemQuery] = useState("");
  const [memScopeFilter, setMemScopeFilter] = useState<"all" | MemoryScope>("all");
  const [memCategoryFilter, setMemCategoryFilter] = useState<string>("all");
  const [newMemContent, setNewMemContent] = useState("");
  const [newMemScope, setNewMemScope] = useState<MemoryScope>("workspace");
  const [newMemCategory, setNewMemCategory] = useState("general");
  const memoryTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [savingMem, setSavingMem] = useState(false);
  const searchComposingRef = useRef(false);

  const sidebarPluginPanels = useMemo(
    () => pluginPanels.filter((p) => p.placement === "sidebar"),
    [pluginPanels],
  );
  const [activePluginPanelId, setActivePluginPanelId] = useState<string | null>(null);
  const [dockOpen, setDockOpen] = useState(true);
  const [dockHeight, setDockHeight] = useState<number>(
    () => readStoredPluginDockHeight() ?? DEFAULT_PLUGIN_DOCK_HEIGHT,
  );
  const [resizingDock, setResizingDock] = useState(false);

  useEffect(() => {
    if (sidebarPluginPanels.length === 0) {
      setActivePluginPanelId(null);
      return;
    }
    if (!activePluginPanelId || !sidebarPluginPanels.some((p) => p.id === activePluginPanelId)) {
      setActivePluginPanelId(sidebarPluginPanels[0]?.id ?? null);
    }
  }, [sidebarPluginPanels, activePluginPanelId]);

  useEffect(() => {
    if (!requestedPluginPanelId) return;
    if (sidebarPluginPanels.some((p) => p.id === requestedPluginPanelId)) {
      setActivePluginPanelId(requestedPluginPanelId);
      setDockOpen(true);
      onClearRequestedPluginPanel?.();
    }
  }, [requestedPluginPanelId, sidebarPluginPanels, onClearRequestedPluginPanel]);

  const activePluginPanel =
    sidebarPluginPanels.find((p) => p.id === activePluginPanelId) ?? sidebarPluginPanels[0] ?? null;

  const handleDockResizeStart = (e: React.MouseEvent<HTMLHRElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = dockHeight;
    setResizingDock(true);
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";

    let latestHeight = startHeight;
    const onMove = (ev: MouseEvent) => {
      const maxHeight = Math.min(Math.floor(window.innerHeight * 0.62), 560);
      latestHeight = Math.max(
        MIN_PLUGIN_DOCK_HEIGHT,
        Math.min(maxHeight, startHeight + (startY - ev.clientY)),
      );
      setDockHeight(latestHeight);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setResizingDock(false);
      saveStoredPluginDockHeight(latestHeight);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const t = messages.sidebar;
  const hiddenSet = new Set(hiddenSessionIds);
  const runningSet = new Set(runningSessionIds);
  const collapsedSet = new Set(collapsedProjectIds);
  const expandedSkillSet = new Set(expandedSkillNames);

  const toggleSkillExpanded = (name: string) => {
    setExpandedSkillNames((prev) =>
      prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name],
    );
  };

  const approvalsBySession = new Map<string, number>();
  for (const item of pendingApprovals) {
    const sid = item.request.sessionId;
    approvalsBySession.set(sid, (approvalsBySession.get(sid) ?? 0) + 1);
  }

  // Gather all sessions across all projects (fallback to active workspace's sessions if projects empty)
  const effectiveProjects: GuiProjectSummary[] =
    projects.length > 0
      ? projects
      : [
          {
            workspaceId: activeWorkspaceId,
            workspaceRoot: "",
            name: "Workspace",
            isGitRepo: false,
            gitBranch: null,
            lastAccessedAt: "",
            sessions,
            runningSessionIds,
          },
        ];

  const allSessions = effectiveProjects.flatMap((p) => p.sessions);
  const visibleTotalSessions = allSessions.filter((s) => !hiddenSet.has(s.sessionId)).length;
  const trashedSessions = allSessions.filter((s) => hiddenSet.has(s.sessionId));
  const projectNameById = new Map(effectiveProjects.map((p) => [p.workspaceId, p.name]));
  const activeProject = effectiveProjects.find((p) => p.workspaceId === activeWorkspaceId);

  const toggleProjectCollapsed = (workspaceId: string) => {
    const next = collapsedSet.has(workspaceId)
      ? collapsedProjectIds.filter((id) => id !== workspaceId)
      : [...collapsedProjectIds, workspaceId];
    setCollapsedProjectIds(next);
    saveCollapsedProjects(next);
  };

  const handlePermanentDelete = async (session: SessionRecord) => {
    if (deletingSessionId) return;
    setDeletingSessionId(session.sessionId);
    try {
      await onDeleteSession(session.sessionId);
      setPendingDeleteSession(null);
    } finally {
      setDeletingSessionId(null);
    }
  };

  const handleConfirmEmptyTrash = async () => {
    if (emptyingTrash) return;
    setEmptyingTrash(true);
    try {
      await onEmptyTrash();
      setPendingEmptyTrash(false);
    } finally {
      setEmptyingTrash(false);
    }
  };

  const handleConfirmDeleteProject = async () => {
    if (!pendingDeleteProject || deletingProjectId) return;
    const targetId = pendingDeleteProject.workspaceId;
    setDeletingProjectId(targetId);
    try {
      await onDeleteProject(targetId);
      setPendingDeleteProject(null);
    } finally {
      setDeletingProjectId(null);
    }
  };

  const handleSaveMemory = async () => {
    const trimmed = newMemContent.trim();
    if (!trimmed || savingMem) return;
    setSavingMem(true);
    try {
      await onSaveMemory({ scope: newMemScope, content: trimmed, category: newMemCategory });
      setNewMemContent("");
      setNewMemCategory("general");
    } finally {
      setSavingMem(false);
    }
  };

  // Grow the composer with its content so a long note stays readable while typing, while
  // keeping a ceiling so the sidebar list is not pushed off-screen. The measurement happens
  // after render, so it must re-run on every draft change (the value is read by the DOM).
  // biome-ignore lint/correctness/useExhaustiveDependencies: newMemContent is the trigger
  useEffect(() => {
    const el = memoryTextareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [newMemContent]);

  const effectiveWidth = Math.max(MIN_SIDEBAR_WIDTH, customWidth ?? DEFAULT_SIDEBAR_WIDTH);

  const handleResizeStart = (e: React.MouseEvent<HTMLHRElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = effectiveWidth;
    setResizing(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    let latestWidth = startWidth;
    const onMove = (ev: MouseEvent) => {
      const maxWidth = Math.min(Math.floor(window.innerWidth * 0.48), 640);
      latestWidth = Math.max(
        MIN_SIDEBAR_WIDTH,
        Math.min(maxWidth, startWidth + (ev.clientX - startX)),
      );
      setCustomWidth(latestWidth);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setResizing(false);
      saveStoredSidebarWidth(latestWidth);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <aside
      className={`sidebar${resizing ? " resizing" : ""}`}
      style={{ width: `${effectiveWidth}px` }}
      aria-label={t.ariaLabel}
    >
      <hr
        className="sidebar-resize-handle"
        aria-orientation="vertical"
        aria-label={messages.inspector.resizeHandleTitle}
        title={messages.inspector.resizeHandleTitle}
        onMouseDown={handleResizeStart}
        onDoubleClick={() => {
          setCustomWidth(null);
          saveStoredSidebarWidth(null);
        }}
      />
      <div className="sidebar-top">
        <div className="sidebar-primary-actions">
          <button
            type="button"
            className="new-session-btn"
            title={t.newSession}
            aria-label={t.newSession}
            onClick={() => onCreateSession({ workspaceId: activeWorkspaceId })}
          >
            <PlusIcon size={15} />
          </button>
          {activeProject?.isGitRepo && (
            <button
              type="button"
              className="new-worktree-btn"
              title={t.newWorktreeInProjectTitle(activeProject.name)}
              aria-label={t.newWorktreeInProjectTitle(activeProject.name)}
              onClick={() =>
                onCreateSession({
                  workspaceId: activeWorkspaceId,
                  useWorktree: true,
                })
              }
            >
              <GitBranchIcon size={15} />
            </button>
          )}
          {canAddProject && (
            <button
              type="button"
              className="new-worktree-btn"
              title={t.addProject}
              aria-label={t.addProject}
              onClick={onOpenAddProject}
            >
              <FolderPlusIcon size={15} />
            </button>
          )}
        </div>

        <div className="segmented-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "sessions"}
            title={t.tabSessions}
            aria-label={t.tabSessions}
            className={`segmented-tab-btn${tab === "sessions" ? " active" : ""}`}
            onClick={() => setTab("sessions")}
          >
            <FolderIcon size={14} />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "skills"}
            title={t.tabSkills}
            aria-label={t.tabSkills}
            className={`segmented-tab-btn${tab === "skills" ? " active" : ""}`}
            onClick={() => setTab("skills")}
          >
            <HoeIcon size={14} />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "memories"}
            title={t.tabMemory}
            aria-label={t.tabMemory}
            className={`segmented-tab-btn${tab === "memories" ? " active" : ""}`}
            onClick={() => setTab("memories")}
          >
            <BookmarkIcon size={14} />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "mcp"}
            title={t.tabMcp}
            aria-label={t.tabMcp}
            className={`segmented-tab-btn${tab === "mcp" ? " active" : ""}`}
            onClick={() => setTab("mcp")}
          >
            <ServerIcon size={14} />
          </button>
        </div>
      </div>

      <div className="sidebar-body">
        {tab === "sessions" &&
          (showTrash ? (
            <>
              <div className="sidebar-toolbar">
                <span className="sidebar-count">{t.trashCount(trashedSessions.length)}</span>
                <div className="sidebar-toolbar-actions">
                  {trashedSessions.length > 0 && (
                    <>
                      <button
                        type="button"
                        className="icon-btn compact-icon-btn"
                        title={t.restoreAllSessions}
                        aria-label={t.restoreAllSessions}
                        onClick={() => {
                          onRestoreHiddenSessions();
                          setShowTrash(false);
                        }}
                      >
                        <RestoreIcon size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn compact-icon-btn trash-empty-btn"
                        title={t.emptyTrashTitle}
                        aria-label={t.emptyTrashTitle}
                        disabled={emptyingTrash}
                        onClick={() => setPendingEmptyTrash(true)}
                      >
                        <TrashIcon size={13} />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="icon-btn compact-icon-btn"
                    title={t.backToSessions}
                    aria-label={t.backToSessions}
                    onClick={() => setShowTrash(false)}
                  >
                    <ArrowLeftIcon size={13} />
                  </button>
                </div>
              </div>
              {trashedSessions.length === 0 ? (
                <div className="empty-hint">{t.trashEmpty}</div>
              ) : (
                trashedSessions.map((s) => {
                  const isSub = s.depth > 0 || s.role !== "main";
                  const projName = projectNameById.get(s.workspaceId);
                  const hasStaticBadges = Boolean(projName || isSub);
                  const hoverTooltip = `${s.title || t.untitledSession}\n${t.msgsCount(s.messageCount)} · ${s.model}`;
                  return (
                    <div
                      key={s.sessionId}
                      className={`sidebar-row${isSub ? " nested" : ""}`}
                      title={hoverTooltip}
                    >
                      <div className="sidebar-row-select static">
                        <div className="sidebar-row-main">
                          <span className="sidebar-row-title">{s.title || t.untitledSession}</span>
                          {hasStaticBadges && (
                            <span className="sidebar-row-meta">
                              {projName && <span className="pill">{projName}</span>}
                              {isSub && <span className="pill accent">{s.role}</span>}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="sidebar-row-actions">
                        <button
                          type="button"
                          className="sidebar-row-restore"
                          title={t.restoreSessionTitle}
                          aria-label={t.restoreSessionTitle}
                          onClick={() => onRestoreSession(s.sessionId)}
                        >
                          <RestoreIcon size={13} />
                        </button>
                        <button
                          type="button"
                          className="sidebar-row-delete"
                          title={t.deleteSessionTitle}
                          aria-label={t.deleteSessionTitle}
                          disabled={deletingSessionId === s.sessionId}
                          onClick={() => setPendingDeleteSession(s)}
                        >
                          <TrashIcon size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </>
          ) : (
            <>
              <div className="sidebar-toolbar">
                <span className="sidebar-count">
                  {t.projectCount(effectiveProjects.length, visibleTotalSessions)}
                </span>
                <div className="sidebar-toolbar-actions">
                  <button
                    type="button"
                    className="icon-btn compact-icon-btn trash-count-btn"
                    title={t.trashLabel(trashedSessions.length)}
                    aria-label={t.trashLabel(trashedSessions.length)}
                    onClick={() => setShowTrash(true)}
                  >
                    <TrashIcon size={13} />
                    {trashedSessions.length > 0 && (
                      <span className="trash-count-num">{trashedSessions.length}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="icon-btn compact-icon-btn"
                    onClick={onForkSession}
                    title={t.forkTitle}
                    aria-label={t.forkTitle}
                  >
                    <ForkIcon size={13} />
                  </button>
                </div>
              </div>

              <div className="project-tree">
                {effectiveProjects.map((project) => {
                  const isCollapsed = collapsedSet.has(project.workspaceId);
                  const isActiveProject = project.workspaceId === activeWorkspaceId;
                  const visibleSessions = project.sessions.filter(
                    (s) => !hiddenSet.has(s.sessionId),
                  );
                  const projectRunningCount = project.sessions.filter((s) =>
                    runningSet.has(s.sessionId),
                  ).length;
                  const projectApprovalCount = project.sessions.reduce(
                    (sum, s) => sum + (approvalsBySession.get(s.sessionId) ?? 0),
                    0,
                  );

                  return (
                    <div
                      key={project.workspaceId}
                      className={`project-group${isActiveProject ? " active-project" : ""}`}
                    >
                      <div className="project-header">
                        <button
                          type="button"
                          className="project-header-toggle"
                          title={
                            isCollapsed
                              ? `${t.expandProjectTitle} (${project.workspaceRoot})`
                              : `${t.collapseProjectTitle} (${project.workspaceRoot})`
                          }
                          aria-expanded={!isCollapsed}
                          onClick={() => toggleProjectCollapsed(project.workspaceId)}
                        >
                          {isCollapsed ? (
                            <ChevronRightIcon size={13} className="project-chevron" />
                          ) : (
                            <ChevronDownIcon size={13} className="project-chevron" />
                          )}
                          <FolderIcon size={13} className="project-folder-icon" />
                          <span className="project-name">{project.name}</span>
                          {project.gitBranch && (
                            <span className="project-branch mono" title={project.gitBranch}>
                              {project.gitBranch}
                            </span>
                          )}
                          {projectRunningCount > 0 && (
                            <span
                              className="project-running-badge"
                              title={t.runningBadge(projectRunningCount)}
                            >
                              <span className="status-dot running" />
                              <span>{projectRunningCount}</span>
                            </span>
                          )}
                          {projectApprovalCount > 0 && (
                            <span
                              className="pill warning"
                              title={t.approvalWaitingBadge(projectApprovalCount)}
                            >
                              !{projectApprovalCount}
                            </span>
                          )}
                        </button>

                        <div className="project-header-actions">
                          <button
                            type="button"
                            className="project-action-btn"
                            title={t.newSessionInProjectTitle(project.name)}
                            aria-label={t.newSessionInProjectTitle(project.name)}
                            onClick={() =>
                              onCreateSession({
                                workspaceId: project.workspaceId,
                                workspaceRoot: project.workspaceRoot,
                              })
                            }
                          >
                            <PlusIcon size={13} />
                          </button>
                          {project.isGitRepo && (
                            <button
                              type="button"
                              className="project-action-btn"
                              title={t.newWorktreeInProjectTitle(project.name)}
                              aria-label={t.newWorktreeInProjectTitle(project.name)}
                              onClick={() =>
                                onCreateSession({
                                  workspaceId: project.workspaceId,
                                  workspaceRoot: project.workspaceRoot,
                                  useWorktree: true,
                                })
                              }
                            >
                              <GitBranchIcon size={13} />
                            </button>
                          )}
                          <button
                            type="button"
                            className="project-action-btn danger"
                            title={
                              effectiveProjects.length <= 1
                                ? t.cannotDeleteLastProject
                                : t.deleteProjectTitle(project.name)
                            }
                            aria-label={
                              effectiveProjects.length <= 1
                                ? t.cannotDeleteLastProject
                                : t.deleteProjectTitle(project.name)
                            }
                            disabled={
                              effectiveProjects.length <= 1 ||
                              projectRunningCount > 0 ||
                              deletingProjectId === project.workspaceId
                            }
                            onClick={() => setPendingDeleteProject(project)}
                          >
                            <TrashIcon size={13} />
                          </button>
                        </div>
                      </div>

                      {!isCollapsed && (
                        <div className="project-sessions">
                          {visibleSessions.length === 0 ? (
                            <div className="empty-hint compact">{t.noSessions}</div>
                          ) : (
                            visibleSessions.map((s) => {
                              const isActive = s.sessionId === activeSessionId;
                              const isSwitching = s.sessionId === switchingSessionId;
                              const isSub = s.depth > 0 || s.role !== "main";
                              const isRunning = runningSet.has(s.sessionId);
                              const pendingCount = approvalsBySession.get(s.sessionId) ?? 0;
                              const hasStaticBadges = Boolean(
                                isSub || s.worktreeBranch || pendingCount > 0,
                              );
                              const hoverTooltip = `${s.title || t.untitledSession}\n${t.msgsCount(s.messageCount)} · ${s.model}`;

                              return (
                                <div
                                  key={s.sessionId}
                                  className={`sidebar-row${isActive ? " active" : ""}${isSub ? " nested" : ""}`}
                                >
                                  <button
                                    type="button"
                                    className="sidebar-row-select"
                                    title={hoverTooltip}
                                    onClick={() =>
                                      onSwitchSession(s.sessionId, project.workspaceId)
                                    }
                                  >
                                    <div className="sidebar-row-main">
                                      <span className="sidebar-row-title-line">
                                        {isSwitching ? (
                                          <RefreshIcon
                                            size={11}
                                            className="spin-icon sidebar-switching-icon"
                                          />
                                        ) : (
                                          isRunning && (
                                            <span
                                              className="status-dot running"
                                              title={t.runningBadge(1)}
                                            />
                                          )
                                        )}
                                        <span className="sidebar-row-title">
                                          {s.title || t.untitledSession}
                                        </span>
                                      </span>
                                      {hasStaticBadges && (
                                        <span className="sidebar-row-meta">
                                          {isSub && <span className="pill accent">{s.role}</span>}
                                          {s.worktreeBranch && (
                                            <span
                                              className="pill worktree mono"
                                              title={s.worktreePath ?? s.worktreeBranch}
                                            >
                                              <GitBranchIcon size={10} />
                                              <span>{s.worktreeBranch}</span>
                                            </span>
                                          )}
                                          {pendingCount > 0 && (
                                            <span className="pill warning">
                                              {t.approvalWaitingBadge(pendingCount)}
                                            </span>
                                          )}
                                        </span>
                                      )}
                                    </div>
                                  </button>
                                  <button
                                    type="button"
                                    className="sidebar-row-hide"
                                    title={t.hideSessionTitle}
                                    aria-label={t.hideSessionTitle}
                                    onClick={() => onHideSession(s.sessionId)}
                                  >
                                    <CloseIcon size={13} />
                                  </button>
                                </div>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          ))}

        {tab === "skills" && (
          <>
            <div className="sidebar-toolbar">
              <span className="sidebar-count">{t.skillsDiscovered(skills.length)}</span>
              <button
                type="button"
                className="icon-btn compact-icon-btn"
                title={t.reload}
                aria-label={t.reload}
                onClick={onReloadSkills}
              >
                <RefreshIcon size={13} />
              </button>
            </div>
            {skills.length === 0 ? (
              <div className="empty-hint">{t.noSkills}</div>
            ) : (
              skills.map((skill) => {
                const isExpanded = expandedSkillSet.has(skill.name);
                return (
                  <div
                    key={skill.name}
                    className={`sidebar-card sidebar-skill-card${isExpanded ? " expanded" : ""}`}
                  >
                    <div className="sidebar-card-head">
                      <button
                        type="button"
                        className="sidebar-card-toggle"
                        aria-expanded={isExpanded}
                        title={skill.name}
                        onClick={() => toggleSkillExpanded(skill.name)}
                      >
                        {isExpanded ? (
                          <ChevronDownIcon size={13} className="sidebar-card-chevron" />
                        ) : (
                          <ChevronRightIcon size={13} className="sidebar-card-chevron" />
                        )}
                        <span className="sidebar-card-title">{skill.name}</span>
                      </button>
                      <button
                        type="button"
                        className={`icon-btn compact-icon-btn${skill.active ? " active" : ""}`}
                        title={skill.active ? t.pinned : t.pin}
                        aria-label={skill.active ? t.pinned : t.pin}
                        onClick={() => onToggleSkill(skill.name, !skill.active)}
                      >
                        <PinIcon size={13} />
                      </button>
                    </div>
                    {isExpanded && (
                      <>
                        {skill.description && (
                          <div className="sidebar-card-desc">{skill.description}</div>
                        )}
                        <div className="sidebar-row-meta">
                          <span className="pill">{skill.scope}</span>
                          {skill.resourceFiles.length > 0 && (
                            <span className="pill">{t.filesCount(skill.resourceFiles.length)}</span>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                );
              })
            )}
          </>
        )}

        {tab === "memories" &&
          (() => {
            const extraCategories = Array.from(
              new Set(
                memories
                  .map((m) => m.category.trim())
                  .filter(
                    (cat) =>
                      cat.length > 0 && !(MEMORY_CATEGORIES as readonly string[]).includes(cat),
                  ),
              ),
            ).sort((a, b) => a.localeCompare(b));
            const filterCategories = [...MEMORY_CATEGORIES, ...extraCategories];
            const hasActiveFilter = memScopeFilter !== "all" || memCategoryFilter !== "all";
            const filteredMemories = memories.filter((m) => {
              if (memScopeFilter !== "all" && m.scope !== memScopeFilter) return false;
              if (memCategoryFilter !== "all") {
                const cat = m.category.trim() || "general";
                if (cat !== memCategoryFilter) return false;
              }
              return true;
            });

            return (
              <>
                <div className="search-box">
                  <SearchIcon size={13} />
                  <input
                    type="search"
                    placeholder={t.searchMemoriesPlaceholder}
                    value={memQuery}
                    onCompositionStart={() => {
                      searchComposingRef.current = true;
                    }}
                    onCompositionEnd={(e) => {
                      searchComposingRef.current = false;
                      onSearchMemories(e.currentTarget.value);
                    }}
                    onChange={(e) => {
                      const val = e.target.value;
                      setMemQuery(val);
                      if (!searchComposingRef.current) {
                        onSearchMemories(val);
                      }
                    }}
                  />
                </div>

                <div className="memory-filter-row">
                  <FlatSelect
                    size="sm"
                    title={t.memoryFilterScopeAria}
                    ariaLabel={t.memoryFilterScopeAria}
                    value={memScopeFilter}
                    options={[
                      { value: "all", label: t.memoryFilterAllScopes },
                      { value: "session", label: t.memoryScopeLabels.session },
                      { value: "workspace", label: t.memoryScopeLabels.workspace },
                      { value: "global", label: t.memoryScopeLabels.global },
                    ]}
                    onChange={(val) => setMemScopeFilter(val as "all" | MemoryScope)}
                  />
                  <FlatSelect
                    size="sm"
                    title={t.memoryFilterCategoryAria}
                    ariaLabel={t.memoryFilterCategoryAria}
                    value={memCategoryFilter}
                    options={[
                      { value: "all", label: t.memoryFilterAllCategories },
                      ...filterCategories.map((category) => ({
                        value: category,
                        label: memoryCategoryLabel(category, t.memoryCategoryLabels),
                      })),
                    ]}
                    onChange={setMemCategoryFilter}
                  />
                  {hasActiveFilter && (
                    <button
                      type="button"
                      className="memory-filter-reset"
                      title={t.memoryFilterReset}
                      onClick={() => {
                        setMemScopeFilter("all");
                        setMemCategoryFilter("all");
                      }}
                    >
                      {t.memoryFilteredCount(filteredMemories.length, memories.length)}
                    </button>
                  )}
                  {onReorganizeMemories && (
                    <button
                      type="button"
                      className="icon-btn compact-icon-btn"
                      title={
                        reorganizingMemories ? t.reorganizingMemories : t.reorganizeMemoriesTitle
                      }
                      aria-label={t.reorganizeMemoriesTitle}
                      disabled={reorganizingMemories || memories.length < 2}
                      onClick={onReorganizeMemories}
                    >
                      {reorganizingMemories ? (
                        <RefreshIcon size={13} className="spin-icon" />
                      ) : (
                        <BroomIcon size={13} />
                      )}
                    </button>
                  )}
                </div>

                <div className="memory-form">
                  <textarea
                    ref={memoryTextareaRef}
                    placeholder={t.memoryNotePlaceholder}
                    value={newMemContent}
                    rows={2}
                    onChange={(e) => setNewMemContent(e.target.value)}
                    onKeyDown={(e) => {
                      // Ctrl/Cmd+Enter saves without leaving the keyboard.
                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                        e.preventDefault();
                        void handleSaveMemory();
                      }
                    }}
                  />
                  <div className="memory-form-row">
                    <FlatSelect
                      size="sm"
                      title={t.memoryScopeFieldLabel}
                      ariaLabel={t.memoryScopeFieldLabel}
                      value={newMemScope}
                      options={[
                        { value: "session", label: t.memoryScopeLabels.session },
                        { value: "workspace", label: t.memoryScopeLabels.workspace },
                        { value: "global", label: t.memoryScopeLabels.global },
                      ]}
                      onChange={(val) => setNewMemScope(val as MemoryScope)}
                    />
                    <FlatSelect
                      size="sm"
                      title={t.memoryCategoryFieldLabel}
                      ariaLabel={t.memoryCategoryFieldLabel}
                      value={newMemCategory}
                      options={MEMORY_CATEGORIES.map((category) => ({
                        value: category,
                        label: memoryCategoryLabel(category, t.memoryCategoryLabels),
                      }))}
                      onChange={setNewMemCategory}
                    />
                    <button
                      type="button"
                      className="btn btn-primary icon-only-btn"
                      title={messages.common.save}
                      aria-label={messages.common.save}
                      disabled={!newMemContent.trim() || savingMem}
                      onClick={() => void handleSaveMemory()}
                    >
                      <SaveIcon size={13} />
                    </button>
                  </div>
                </div>

                {memories.length === 0 ? (
                  <div className="empty-hint">{t.noMemories}</div>
                ) : filteredMemories.length === 0 ? (
                  <div className="empty-hint">{t.memoryFilterEmpty}</div>
                ) : (
                  <MemoryList
                    messages={t}
                    memories={filteredMemories}
                    onDeleteMemory={onDeleteMemory}
                  />
                )}
              </>
            );
          })()}

        {tab === "mcp" && (
          <>
            <div className="sidebar-toolbar">
              <span className="sidebar-count">{t.serversCount(mcpServers.length)}</span>
              {onReconnectMcp && mcpServers.length > 0 && (
                <button
                  type="button"
                  className="icon-btn compact-icon-btn"
                  title={reconnectingMcp === "__all__" ? t.mcpReconnecting : t.mcpReconnectAllTitle}
                  aria-label={t.mcpReconnectAllTitle}
                  disabled={Boolean(reconnectingMcp)}
                  onClick={() => onReconnectMcp()}
                >
                  <RefreshIcon
                    size={13}
                    className={reconnectingMcp === "__all__" ? "spin-icon" : undefined}
                  />
                </button>
              )}
            </div>
            {mcpServers.length === 0 ? (
              <div className="empty-hint">{t.noMcpServers}</div>
            ) : (
              mcpServers.map((srv) => {
                const isReconnectingThis =
                  reconnectingMcp === srv.name || reconnectingMcp === "__all__";
                return (
                  <div key={srv.name} className="sidebar-card">
                    <div className="sidebar-card-head">
                      <span className="sidebar-card-title">{srv.name}</span>
                      <div className="sidebar-toolbar-actions">
                        <span className={`pill ${srv.connected ? "success" : "danger"}`}>
                          {srv.connected ? t.mcpConnected : t.mcpError}
                        </span>
                        {onReconnectMcp && (
                          <button
                            type="button"
                            className="icon-btn compact-icon-btn"
                            title={
                              isReconnectingThis ? t.mcpReconnecting : t.mcpReconnectServerTitle
                            }
                            aria-label={t.mcpReconnectServerTitle}
                            disabled={Boolean(reconnectingMcp)}
                            onClick={() => onReconnectMcp(srv.name)}
                          >
                            <RefreshIcon
                              size={12}
                              className={isReconnectingThis ? "spin-icon" : undefined}
                            />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="sidebar-row-meta">
                      <span className="pill">{srv.transport}</span>
                      <span>{t.toolsCount(srv.toolCount)}</span>
                    </div>
                    {srv.error && <div className="sidebar-card-desc">{srv.error}</div>}
                  </div>
                );
              })
            )}
          </>
        )}
      </div>

      {sidebarPluginPanels.length > 0 && activePluginPanel && (
        <section
          className={`sidebar-plugin-dock${dockOpen ? " open" : " collapsed"}${resizingDock ? " resizing" : ""}`}
          style={dockOpen ? { height: `${dockHeight}px` } : undefined}
          aria-label={activePluginPanel.titleI18n?.[locale] ?? activePluginPanel.title}
        >
          {dockOpen && (
            <hr
              className="sidebar-plugin-dock-resize"
              aria-orientation="horizontal"
              aria-label={messages.inspector.resizeHandleTitle}
              title={messages.inspector.resizeHandleTitle}
              onMouseDown={handleDockResizeStart}
              onDoubleClick={() => {
                setDockHeight(DEFAULT_PLUGIN_DOCK_HEIGHT);
                saveStoredPluginDockHeight(null);
              }}
            />
          )}
          <div className="sidebar-plugin-dock-header">
            <div className="sidebar-plugin-dock-tabs" role="tablist">
              {sidebarPluginPanels.map((panel) => {
                const panelTitle = panel.titleI18n?.[locale] ?? panel.title;
                const isSelected = panel.id === activePluginPanel.id;
                return (
                  <button
                    key={panel.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected && dockOpen}
                    title={panelTitle}
                    className={`sidebar-plugin-dock-tab${isSelected && dockOpen ? " active" : ""}`}
                    onClick={() => {
                      if (isSelected) {
                        setDockOpen((prev) => !prev);
                      } else {
                        setActivePluginPanelId(panel.id);
                        setDockOpen(true);
                      }
                    }}
                  >
                    <PluginPanelIcon
                      icon={panel.icon}
                      size={12}
                      className="sidebar-plugin-dock-icon"
                    />
                    <span className="sidebar-plugin-dock-title">{panelTitle}</span>
                    {panel.badge && <span className="plugin-tab-badge">{panel.badge}</span>}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="icon-btn compact-icon-btn"
              title={dockOpen ? t.collapseProjectTitle : t.expandProjectTitle}
              aria-label={dockOpen ? t.collapseProjectTitle : t.expandProjectTitle}
              aria-expanded={dockOpen}
              onClick={() => setDockOpen((prev) => !prev)}
            >
              <ChevronDownIcon
                size={13}
                className={`sidebar-plugin-dock-chevron${dockOpen ? "" : " collapsed"}`}
              />
            </button>
          </div>
          {dockOpen && (
            <div className="sidebar-plugin-dock-body">
              <PluginPanelView
                panel={activePluginPanel}
                locale={locale}
                messages={messages}
                isRunning={isRunning}
                hideHeader
                onAction={(act) => onPluginAction?.(act)}
                onSendText={(txt) => onSendText?.(txt)}
                onStateRefresh={onRefreshState}
              />
            </div>
          )}
        </section>
      )}

      {pendingDeleteProject && (
        <ConfirmDialog
          ariaLabel={t.confirmDeleteProjectTitle}
          title={t.confirmDeleteProjectTitle}
          description={t.confirmDeleteProjectBody(
            pendingDeleteProject.name,
            pendingDeleteProject.sessions.length,
          )}
          path={pendingDeleteProject.workspaceRoot || undefined}
          note={t.confirmDeleteProjectNote}
          confirmLabel={t.confirmDeleteBtn}
          cancelLabel={t.cancelBtn}
          busy={Boolean(deletingProjectId)}
          busyLabel={t.deleting}
          onConfirm={() => void handleConfirmDeleteProject()}
          onCancel={() => setPendingDeleteProject(null)}
        />
      )}

      {pendingDeleteSession && (
        <ConfirmDialog
          ariaLabel={t.deleteSessionTitle}
          title={t.deleteSessionTitle}
          description={t.confirmDeleteSession(pendingDeleteSession.title || t.untitledSession)}
          confirmLabel={t.confirmDeleteSessionBtn}
          cancelLabel={t.cancelBtn}
          busy={deletingSessionId === pendingDeleteSession.sessionId}
          busyLabel={t.deleting}
          onConfirm={() => void handlePermanentDelete(pendingDeleteSession)}
          onCancel={() => setPendingDeleteSession(null)}
        />
      )}

      {pendingEmptyTrash && (
        <ConfirmDialog
          ariaLabel={t.confirmEmptyTrashTitle}
          title={t.confirmEmptyTrashTitle}
          description={t.confirmEmptyTrash(trashedSessions.length)}
          confirmLabel={t.confirmEmptyTrashBtn}
          cancelLabel={t.cancelBtn}
          busy={emptyingTrash}
          busyLabel={t.deleting}
          onConfirm={() => void handleConfirmEmptyTrash()}
          onCancel={() => setPendingEmptyTrash(false)}
        />
      )}
    </aside>
  );
}
