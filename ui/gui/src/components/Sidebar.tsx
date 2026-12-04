import { useState } from "react";
import type {
  GuiSkillItem,
  MCPServerStatus,
  MemoryRecord,
  MemoryScope,
  SessionRecord,
} from "../types";
import { ForkIcon, PlusIcon, RefreshIcon, SearchIcon, TrashIcon } from "./Icons";

type SidebarTab = "sessions" | "skills" | "memories" | "mcp";

interface SidebarProps {
  activeSessionId: string;
  sessions: SessionRecord[];
  skills: GuiSkillItem[];
  memories: MemoryRecord[];
  mcpServers: MCPServerStatus[];
  onCreateSession: () => void;
  onSwitchSession: (sessionId: string) => void;
  onForkSession: () => void;
  onToggleSkill: (name: string, active: boolean) => void;
  onReloadSkills: () => void;
  onSearchMemories: (query: string) => void;
  onSaveMemory: (input: { scope: MemoryScope; content: string }) => Promise<void>;
  onDeleteMemory: (id: string) => void;
}

export function Sidebar({
  activeSessionId,
  sessions,
  skills,
  memories,
  mcpServers,
  onCreateSession,
  onSwitchSession,
  onForkSession,
  onToggleSkill,
  onReloadSkills,
  onSearchMemories,
  onSaveMemory,
  onDeleteMemory,
}: SidebarProps) {
  const [tab, setTab] = useState<SidebarTab>("sessions");
  const [memQuery, setMemQuery] = useState("");
  const [newMemContent, setNewMemContent] = useState("");
  const [newMemScope, setNewMemScope] = useState<MemoryScope>("workspace");
  const [savingMem, setSavingMem] = useState(false);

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
    <aside className="sidebar" aria-label="Workspace sidebar">
      <div className="sidebar-top">
        <button type="button" className="new-session-btn" onClick={onCreateSession}>
          <PlusIcon size={15} />
          <span>New Session</span>
        </button>

        <div className="segmented-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "sessions"}
            className={`segmented-tab-btn${tab === "sessions" ? " active" : ""}`}
            onClick={() => setTab("sessions")}
          >
            Sessions
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "skills"}
            className={`segmented-tab-btn${tab === "skills" ? " active" : ""}`}
            onClick={() => setTab("skills")}
          >
            Skills
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "memories"}
            className={`segmented-tab-btn${tab === "memories" ? " active" : ""}`}
            onClick={() => setTab("memories")}
          >
            Memory
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "mcp"}
            className={`segmented-tab-btn${tab === "mcp" ? " active" : ""}`}
            onClick={() => setTab("mcp")}
          >
            MCP
          </button>
        </div>
      </div>

      <div className="sidebar-body">
        {tab === "sessions" && (
          <>
            <div className="sidebar-toolbar">
              <span className="sidebar-count">{sessions.length} sessions</span>
              <button
                type="button"
                className="icon-text-btn"
                onClick={onForkSession}
                title="Fork active session"
              >
                <ForkIcon size={13} />
                <span>Fork</span>
              </button>
            </div>
            {sessions.length === 0 ? (
              <div className="empty-hint">No sessions yet.</div>
            ) : (
              sessions.map((s) => {
                const isActive = s.sessionId === activeSessionId;
                const isSub = s.depth > 0 || s.role !== "main";
                return (
                  <button
                    key={s.sessionId}
                    type="button"
                    className={`sidebar-row${isActive ? " active" : ""}${isSub ? " nested" : ""}`}
                    onClick={() => onSwitchSession(s.sessionId)}
                  >
                    <div className="sidebar-row-main">
                      <span className="sidebar-row-title">{s.title || "Untitled session"}</span>
                      <span className="sidebar-row-meta">
                        {isSub && <span className="pill accent">{s.role}</span>}
                        <span>{s.messageCount} msgs</span>
                        <span className="mono">{s.model}</span>
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </>
        )}

        {tab === "skills" && (
          <>
            <div className="sidebar-toolbar">
              <span className="sidebar-count">{skills.length} discovered</span>
              <button type="button" className="icon-text-btn" onClick={onReloadSkills}>
                <RefreshIcon size={13} />
                <span>Reload</span>
              </button>
            </div>
            {skills.length === 0 ? (
              <div className="empty-hint">
                No skills found in workspace or global skill directories.
              </div>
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
                      {skill.active ? "Pinned" : "Pin"}
                    </button>
                  </div>
                  <div className="sidebar-card-desc">{skill.description}</div>
                  <div className="sidebar-row-meta">
                    <span className="pill">{skill.scope}</span>
                    {skill.resourceFiles.length > 0 && (
                      <span className="pill">{skill.resourceFiles.length} files</span>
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
                placeholder="Search memories..."
                value={memQuery}
                onChange={(e) => {
                  const val = e.target.value;
                  setMemQuery(val);
                  onSearchMemories(val);
                }}
              />
            </div>

            <div className="memory-form">
              <textarea
                placeholder="Save a persistent note (L1 session / L2 workspace / L3 global)..."
                value={newMemContent}
                onChange={(e) => setNewMemContent(e.target.value)}
              />
              <div className="memory-form-row">
                <select
                  className="mini-select"
                  value={newMemScope}
                  onChange={(e) => setNewMemScope(e.target.value as MemoryScope)}
                >
                  <option value="session">L1 Session</option>
                  <option value="workspace">L2 Workspace</option>
                  <option value="global">L3 Global</option>
                </select>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!newMemContent.trim() || savingMem}
                  onClick={() => void handleSaveMemory()}
                >
                  Save
                </button>
              </div>
            </div>

            {memories.length === 0 ? (
              <div className="empty-hint">No memories found.</div>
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
                      title="Delete memory"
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
              <span className="sidebar-count">{mcpServers.length} servers</span>
            </div>
            {mcpServers.length === 0 ? (
              <div className="empty-hint">No MCP servers configured.</div>
            ) : (
              mcpServers.map((srv) => (
                <div key={srv.name} className="sidebar-card">
                  <div className="sidebar-card-head">
                    <span className="sidebar-card-title">{srv.name}</span>
                    <span className={`pill ${srv.connected ? "success" : "danger"}`}>
                      {srv.connected ? "Connected" : "Error"}
                    </span>
                  </div>
                  <div className="sidebar-row-meta">
                    <span className="pill">{srv.transport}</span>
                    <span>{srv.toolCount} tools</span>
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
