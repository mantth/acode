import { useRef, useState } from "react";
import type { GuiMessages } from "../i18n";
import type {
  GuiSkillItem,
  MCPServerStatus,
  MemoryRecord,
  MemoryScope,
  SessionRecord,
} from "../types";
import {
  CloseIcon,
  ForkIcon,
  PlusIcon,
  RefreshIcon,
  RestoreIcon,
  SearchIcon,
  TrashIcon,
} from "./Icons";

type SidebarTab = "sessions" | "skills" | "memories" | "mcp";

interface SidebarProps {
  messages: GuiMessages;
  activeSessionId: string;
  sessions: SessionRecord[];
  hiddenSessionIds: string[];
  skills: GuiSkillItem[];
  memories: MemoryRecord[];
  mcpServers: MCPServerStatus[];
  onCreateSession: () => void;
  onSwitchSession: (sessionId: string) => void;
  onHideSession: (sessionId: string) => void;
  onRestoreSession: (sessionId: string) => void;
  onRestoreHiddenSessions: () => void;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onForkSession: () => void;
  onToggleSkill: (name: string, active: boolean) => void;
  onReloadSkills: () => void;
  onSearchMemories: (query: string) => void;
  onSaveMemory: (input: { scope: MemoryScope; content: string }) => Promise<void>;
  onDeleteMemory: (id: string) => void;
}

export function Sidebar({
  messages,
  activeSessionId,
  sessions,
  hiddenSessionIds,
  skills,
  memories,
  mcpServers,
  onCreateSession,
  onSwitchSession,
  onHideSession,
  onRestoreSession,
  onRestoreHiddenSessions,
  onDeleteSession,
  onForkSession,
  onToggleSkill,
  onReloadSkills,
  onSearchMemories,
  onSaveMemory,
  onDeleteMemory,
}: SidebarProps) {
  const [tab, setTab] = useState<SidebarTab>("sessions");
  const [showTrash, setShowTrash] = useState(false);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null);
  const [memQuery, setMemQuery] = useState("");
  const [newMemContent, setNewMemContent] = useState("");
  const [newMemScope, setNewMemScope] = useState<MemoryScope>("workspace");
  const [savingMem, setSavingMem] = useState(false);
  const searchComposingRef = useRef(false);

  const t = messages.sidebar;
  const hiddenSet = new Set(hiddenSessionIds);
  const visibleSessions = sessions.filter((s) => !hiddenSet.has(s.sessionId));
  const trashedSessions = sessions.filter((s) => hiddenSet.has(s.sessionId));

  const handlePermanentDelete = async (session: SessionRecord) => {
    if (deletingSessionId) return;
    const title = session.title || t.untitledSession;
    if (!window.confirm(t.confirmDeleteSession(title))) return;
    setDeletingSessionId(session.sessionId);
    try {
      await onDeleteSession(session.sessionId);
    } finally {
      setDeletingSessionId(null);
    }
  };

  const handleSaveMemory = async () => {
    const trimmed = newMemContent.trim();
    if (!trimmed || savingMem) return;
    setSavingMem(true);
    try {
      await onSaveMemory({ scope: newMemScope, content: trimmed });
      setNewMemContent("");
    } finally {
      setSavingMem(false);
    }
  };

  return (
    <aside className="sidebar" aria-label={t.ariaLabel}>
      <div className="sidebar-top">
        <button type="button" className="new-session-btn" onClick={onCreateSession}>
          <PlusIcon size={15} />
          <span>{t.newSession}</span>
        </button>

        <div className="segmented-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "sessions"}
            className={`segmented-tab-btn${tab === "sessions" ? " active" : ""}`}
            onClick={() => setTab("sessions")}
          >
            {t.tabSessions}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "skills"}
            className={`segmented-tab-btn${tab === "skills" ? " active" : ""}`}
            onClick={() => setTab("skills")}
          >
            {t.tabSkills}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "memories"}
            className={`segmented-tab-btn${tab === "memories" ? " active" : ""}`}
            onClick={() => setTab("memories")}
          >
            {t.tabMemory}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "mcp"}
            className={`segmented-tab-btn${tab === "mcp" ? " active" : ""}`}
            onClick={() => setTab("mcp")}
          >
            {t.tabMcp}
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
                    <button
                      type="button"
                      className="icon-text-btn"
                      onClick={() => {
                        onRestoreHiddenSessions();
                        setShowTrash(false);
                      }}
                    >
                      <span>{t.restoreAllSessions}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-text-btn"
                    onClick={() => setShowTrash(false)}
                  >
                    <span>{t.backToSessions}</span>
                  </button>
                </div>
              </div>
              {trashedSessions.length === 0 ? (
                <div className="empty-hint">{t.trashEmpty}</div>
              ) : (
                trashedSessions.map((s) => {
                  const isSub = s.depth > 0 || s.role !== "main";
                  return (
                    <div key={s.sessionId} className={`sidebar-row${isSub ? " nested" : ""}`}>
                      <div className="sidebar-row-select static">
                        <div className="sidebar-row-main">
                          <span className="sidebar-row-title">{s.title || t.untitledSession}</span>
                          <span className="sidebar-row-meta">
                            {isSub && <span className="pill accent">{s.role}</span>}
                            <span>{t.msgsCount(s.messageCount)}</span>
                            <span className="mono">{s.model}</span>
                          </span>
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
                          onClick={() => void handlePermanentDelete(s)}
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
                <span className="sidebar-count">{t.sessionCount(visibleSessions.length)}</span>
                <div className="sidebar-toolbar-actions">
                  <button
                    type="button"
                    className="icon-text-btn"
                    onClick={() => setShowTrash(true)}
                  >
                    <TrashIcon size={13} />
                    <span>{t.trashLabel(trashedSessions.length)}</span>
                  </button>
                  <button
                    type="button"
                    className="icon-text-btn"
                    onClick={onForkSession}
                    title={t.forkTitle}
                  >
                    <ForkIcon size={13} />
                    <span>{t.fork}</span>
                  </button>
                </div>
              </div>
              {visibleSessions.length === 0 ? (
                <div className="empty-hint">{t.noSessions}</div>
              ) : (
                visibleSessions.map((s) => {
                  const isActive = s.sessionId === activeSessionId;
                  const isSub = s.depth > 0 || s.role !== "main";
                  return (
                    <div
                      key={s.sessionId}
                      className={`sidebar-row${isActive ? " active" : ""}${isSub ? " nested" : ""}`}
                    >
                      <button
                        type="button"
                        className="sidebar-row-select"
                        onClick={() => onSwitchSession(s.sessionId)}
                      >
                        <div className="sidebar-row-main">
                          <span className="sidebar-row-title">{s.title || t.untitledSession}</span>
                          <span className="sidebar-row-meta">
                            {isSub && <span className="pill accent">{s.role}</span>}
                            <span>{t.msgsCount(s.messageCount)}</span>
                            <span className="mono">{s.model}</span>
                          </span>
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
            </>
          ))}

        {tab === "skills" && (
          <>
            <div className="sidebar-toolbar">
              <span className="sidebar-count">{t.skillsDiscovered(skills.length)}</span>
              <button type="button" className="icon-text-btn" onClick={onReloadSkills}>
                <RefreshIcon size={13} />
                <span>{t.reload}</span>
              </button>
            </div>
            {skills.length === 0 ? (
              <div className="empty-hint">{t.noSkills}</div>
            ) : (
              skills.map((skill) => (
                <div key={skill.name} className="sidebar-card">
                  <div className="sidebar-card-head">
                    <span className="sidebar-card-title">{skill.name}</span>
                    <button
                      type="button"
                      className={`pin-btn${skill.active ? " active" : ""}`}
                      onClick={() => onToggleSkill(skill.name, !skill.active)}
                    >
                      {skill.active ? t.pinned : t.pin}
                    </button>
                  </div>
                  <div className="sidebar-card-desc">{skill.description}</div>
                  <div className="sidebar-row-meta">
                    <span className="pill">{skill.scope}</span>
                    {skill.resourceFiles.length > 0 && (
                      <span className="pill">{t.filesCount(skill.resourceFiles.length)}</span>
                    )}
                  </div>
                </div>
              ))
            )}
          </>
        )}

        {tab === "memories" && (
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

            <div className="memory-form">
              <textarea
                placeholder={t.memoryNotePlaceholder}
                value={newMemContent}
                onChange={(e) => setNewMemContent(e.target.value)}
              />
              <div className="memory-form-row">
                <select
                  className="mini-select"
                  value={newMemScope}
                  onChange={(e) => setNewMemScope(e.target.value as MemoryScope)}
                >
                  <option value="session">{t.memoryScopeLabels.session}</option>
                  <option value="workspace">{t.memoryScopeLabels.workspace}</option>
                  <option value="global">{t.memoryScopeLabels.global}</option>
                </select>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!newMemContent.trim() || savingMem}
                  onClick={() => void handleSaveMemory()}
                >
                  {messages.common.save}
                </button>
              </div>
            </div>

            {memories.length === 0 ? (
              <div className="empty-hint">{t.noMemories}</div>
            ) : (
              memories.map((m) => (
                <div key={m.id} className="sidebar-card">
                  <div className="sidebar-card-head">
                    <span className="pill accent">
                      {m.scope}/{m.category}
                    </span>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t.deleteMemoryTitle}
                      onClick={() => onDeleteMemory(m.id)}
                    >
                      <TrashIcon size={13} />
                    </button>
                  </div>
                  <div className="sidebar-card-desc">{m.content}</div>
                </div>
              ))
            )}
          </>
        )}

        {tab === "mcp" && (
          <>
            <div className="sidebar-toolbar">
              <span className="sidebar-count">{t.serversCount(mcpServers.length)}</span>
            </div>
            {mcpServers.length === 0 ? (
              <div className="empty-hint">{t.noMcpServers}</div>
            ) : (
              mcpServers.map((srv) => (
                <div key={srv.name} className="sidebar-card">
                  <div className="sidebar-card-head">
                    <span className="sidebar-card-title">{srv.name}</span>
                    <span className={`pill ${srv.connected ? "success" : "danger"}`}>
                      {srv.connected ? t.mcpConnected : t.mcpError}
                    </span>
                  </div>
                  <div className="sidebar-row-meta">
                    <span className="pill">{srv.transport}</span>
                    <span>{t.toolsCount(srv.toolCount)}</span>
                  </div>
                  {srv.error && <div className="sidebar-card-desc">{srv.error}</div>}
                </div>
              ))
            )}
          </>
        )}
      </div>
    </aside>
  );
}
