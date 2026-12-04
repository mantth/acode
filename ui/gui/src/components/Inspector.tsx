import type { GuiMessages } from "../i18n";
import type { GuiToolSummary, SessionRecord, TodoItem } from "../types";
import { LayersIcon } from "./Icons";

interface InspectorProps {
  messages: GuiMessages;
  session: SessionRecord;
  providerDisplayName: string;
  todos: TodoItem[];
  subagents: SessionRecord[];
  tools: GuiToolSummary[];
  compacting: boolean;
  onCompact: () => void;
  onSwitchSession: (sessionId: string) => void;
}

export function Inspector({
  messages,
  session,
  providerDisplayName,
  todos,
  subagents,
  tools,
  compacting,
  onCompact,
  onSwitchSession,
}: InspectorProps) {
  const t = messages.inspector;
  const completedCount = todos.filter((item) => item.status === "completed").length;
  const progressPct = todos.length > 0 ? Math.round((completedCount / todos.length) * 100) : 0;
  const groupedTools = new Map<string, GuiToolSummary[]>();
  for (const tool of tools) {
    const list = groupedTools.get(tool.category) ?? [];
    list.push(tool);
    groupedTools.set(tool.category, list);
  }

  return (
    <aside className="inspector" aria-label={t.ariaLabel}>
      <div className="inspector-section">
        <div className="inspector-heading">
          <span>{t.contextAndUsage}</span>
          <button type="button" className="icon-text-btn" disabled={compacting} onClick={onCompact}>
            {compacting ? t.compacting : t.compact}
          </button>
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
        </div>

        {session.parentSessionId && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              if (session.parentSessionId) {
                onSwitchSession(session.parentSessionId);
              }
            }}
          >
            {t.backToParent}
          </button>
        )}
      </div>

      <div className="inspector-section">
        <div className="inspector-heading">
          <span>{t.tasks(completedCount, todos.length)}</span>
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
                    {item.status === "completed" ? "✓" : item.status === "in_progress" ? "~" : "○"}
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
          <span>{t.subAgents(subagents.length)}</span>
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
          <span>{t.tools(tools.length)}</span>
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
    </aside>
  );
}
