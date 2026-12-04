import { useCallback, useEffect, useRef, useState } from "react";
import { guiApi } from "./api/client";
import { Composer } from "./components/Composer";
import { MonitorIcon, MoonIcon, PanelLeftIcon, PanelRightIcon, SunIcon } from "./components/Icons";
import { Inspector } from "./components/Inspector";
import { MessageList } from "./components/MessageList";
import { Sidebar } from "./components/Sidebar";
import { WorkspaceSwitcher } from "./components/WorkspaceSwitcher";
import { getGuiMessages, readStoredLocale, saveStoredLocale } from "./i18n";
import type {
  AgentEvent,
  CommandNotice,
  GuiStateSnapshot,
  ImageContentBlock,
  LiveSubAgentActivity,
  LiveToolActivity,
  Locale,
  MemoryRecord,
  MemoryScope,
  PendingApprovalItem,
  PermissionMode,
  StreamingDraft,
  ThemePreference,
  ThinkingLevel,
  ToolApprovalDecision,
} from "./types";

function readInitialTheme(): ThemePreference {
  try {
    const stored = localStorage.getItem("acode-theme");
    if (stored === "light" || stored === "dark" || stored === "system") {
      return stored;
    }
  } catch {
    // ignore storage errors
  }
  return "system";
}

function resolveTheme(pref: ThemePreference): "light" | "dark" {
  if (pref === "light" || pref === "dark") return pref;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

const HIDDEN_SESSIONS_KEY = "acode-gui-hidden-sessions";

function readHiddenSessions(): string[] {
  try {
    const raw = window.localStorage.getItem(HIDDEN_SESSIONS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

function saveHiddenSessions(ids: string[]): void {
  try {
    window.localStorage.setItem(HIDDEN_SESSIONS_KEY, JSON.stringify(ids));
  } catch {
    // ignore storage errors
  }
}

export function App() {
  const [themePref, setThemePref] = useState<ThemePreference>(readInitialTheme);
  const [hiddenSessionIds, setHiddenSessionIds] = useState<string[]>(readHiddenSessions);
  const initialStoredLocaleRef = useRef<Locale | null>(readStoredLocale());
  const initialLocaleSyncedRef = useRef(false);
  const [locale, setLocale] = useState<Locale>(() => initialStoredLocaleRef.current ?? "en");

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);

  const [snapshot, setSnapshot] = useState<GuiStateSnapshot | null>(null);
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [connected, setConnected] = useState(false);

  const [composerValue, setComposerValue] = useState("");
  const [draft, setDraft] = useState<StreamingDraft | null>(null);
  const [liveTools, setLiveTools] = useState<LiveToolActivity[]>([]);
  const [liveSubAgents, setLiveSubAgents] = useState<LiveSubAgentActivity[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApprovalItem[]>([]);
  const [notices, setNotices] = useState<CommandNotice[]>([]);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [refreshingModels, setRefreshingModels] = useState(false);
  const [compacting, setCompacting] = useState(false);

  const uiMessages = getGuiMessages(locale);

  // Apply theme preference & react to OS theme changes
  useEffect(() => {
    const apply = () => {
      document.documentElement.dataset.theme = resolveTheme(themePref);
    };
    apply();
    try {
      localStorage.setItem("acode-theme", themePref);
    } catch {
      // ignore
    }

    if (themePref !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => apply();
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, [themePref]);

  // Sync document language attribute & page title
  useEffect(() => {
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
    document.title = getGuiMessages(locale).documentTitle;
  }, [locale]);

  const refreshState = useCallback(async () => {
    try {
      const next = await guiApi.getState();
      setSnapshot(next);
      setMemories(next.memories);
      setPendingApprovals(next.pendingApprovals);

      if (!initialLocaleSyncedRef.current) {
        initialLocaleSyncedRef.current = true;
        const stored = initialStoredLocaleRef.current;
        if (stored && stored !== next.locale) {
          void guiApi.setLocale(stored).catch(() => {});
        } else if (next.locale) {
          setLocale(next.locale);
        }
      } else if (next.locale) {
        setLocale(next.locale);
        saveStoredLocale(next.locale);
      }

      if (!next.isRunning) {
        setDraft(null);
        setLiveTools([]);
        setLiveSubAgents([]);
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const refreshRemoteModels = useCallback(async () => {
    setRefreshingModels(true);
    try {
      const res = await guiApi.listModels({ remote: true });
      setSnapshot((prev) => (prev ? { ...prev, models: res.models } : prev));
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshingModels(false);
    }
  }, []);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  // Live SSE event stream (batches token deltas every ~50ms to reduce React & Markdown churn)
  useEffect(() => {
    const DRAFT_FLUSH_MS = 50;
    let draftBuffer: StreamingDraft | null = null;
    let draftFlushTimer: ReturnType<typeof setTimeout> | null = null;

    const clearDraftFlushTimer = () => {
      if (draftFlushTimer !== null) {
        clearTimeout(draftFlushTimer);
        draftFlushTimer = null;
      }
    };

    const scheduleDraftFlush = () => {
      if (draftFlushTimer !== null) return;
      draftFlushTimer = setTimeout(() => {
        draftFlushTimer = null;
        if (draftBuffer) {
          setDraft({ ...draftBuffer });
        }
      }, DRAFT_FLUSH_MS);
    };

    const handleAgentEvent = (event: AgentEvent) => {
      switch (event.type) {
        case "agent_start":
          setSnapshot((prev) => (prev ? { ...prev, isRunning: true } : prev));
          setErrorBanner(null);
          break;

        case "turn_start":
          setSnapshot((prev) => {
            if (!prev || prev.session.sessionId !== event.sessionId) return prev;
            if (prev.messages.some((m) => m.id === event.input.id)) return prev;
            return { ...prev, messages: [...prev.messages, event.input] };
          });
          break;

        case "message_start":
          clearDraftFlushTimer();
          draftBuffer = {
            messageId: event.messageId,
            provider: event.provider,
            model: event.model,
            thinking: "",
            text: "",
          };
          setDraft({ ...draftBuffer });
          break;

        case "thinking_delta":
          if (draftBuffer && draftBuffer.messageId === event.messageId) {
            draftBuffer.thinking += event.delta;
            scheduleDraftFlush();
          }
          break;

        case "message_delta":
          if (draftBuffer && draftBuffer.messageId === event.messageId) {
            draftBuffer.text += event.delta;
            scheduleDraftFlush();
          }
          break;

        case "message_end":
          clearDraftFlushTimer();
          draftBuffer = null;
          setDraft(null);
          setSnapshot((prev) => {
            if (!prev || prev.session.sessionId !== event.sessionId) return prev;
            if (prev.messages.some((m) => m.id === event.message.id)) return prev;
            return { ...prev, messages: [...prev.messages, event.message] };
          });
          break;

        case "tool_start":
          setLiveTools((prev) => [
            ...prev.filter((t) => t.toolCallId !== event.toolCallId),
            {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              args: event.args,
              status: "running",
              output: "",
            },
          ]);
          break;

        case "tool_update":
          setLiveTools((prev) =>
            prev.map((t) => {
              if (t.toolCallId !== event.toolCallId) return t;
              const MAX_LIVE_OUTPUT = 64 * 1024;
              if (t.output.length >= MAX_LIVE_OUTPUT) return t;
              const remaining = MAX_LIVE_OUTPUT - t.output.length;
              const chunk =
                event.chunk.length <= remaining ? event.chunk : event.chunk.slice(0, remaining);
              return { ...t, output: t.output + chunk };
            }),
          );
          break;

        case "tool_end":
          setLiveTools((prev) =>
            prev.map((t) =>
              t.toolCallId === event.toolCallId
                ? {
                    ...t,
                    status: event.result.isError ? "error" : "done",
                    output: event.result.content,
                    durationMs: event.durationMs,
                    truncated: event.result.truncated,
                    artifactPath: event.result.artifactPath,
                  }
                : t,
            ),
          );
          break;

        case "subagent_start":
          setLiveSubAgents((prev) => [
            ...prev.filter((s) => s.subSessionId !== event.subSessionId),
            {
              subSessionId: event.subSessionId,
              role: event.role,
              depth: event.depth,
              task: event.task,
              provider: event.provider,
              model: event.model,
              status: "running",
            },
          ]);
          break;

        case "subagent_end":
          setLiveSubAgents((prev) =>
            prev.map((s) =>
              s.subSessionId === event.subSessionId
                ? {
                    ...s,
                    status: "done",
                    stopReason: event.stopReason,
                    durationMs: event.durationMs,
                  }
                : s,
            ),
          );
          break;

        case "todo_updated":
          setSnapshot((prev) => (prev ? { ...prev, todos: event.items } : prev));
          break;

        case "agent_end":
          clearDraftFlushTimer();
          draftBuffer = null;
          setSnapshot((prev) => (prev ? { ...prev, isRunning: false } : prev));
          setDraft(null);
          void refreshState();
          break;

        case "error":
          setErrorBanner(event.error);
          break;

        default:
          break;
      }
    };

    const unsubscribe = guiApi.subscribe({
      onReady: () => {
        setConnected(true);
      },
      onAgentEvent: handleAgentEvent,
      onApprovalRequired: (item) => {
        setPendingApprovals((prev) => [...prev.filter((p) => p.id !== item.id), item]);
      },
      onApprovalResolved: ({ id }) => {
        setPendingApprovals((prev) => prev.filter((p) => p.id !== id));
      },
      onStateChanged: () => {
        void refreshState();
      },
      onError: () => {
        setConnected(false);
      },
    });

    return () => {
      clearDraftFlushTimer();
      unsubscribe();
    };
  }, [refreshState]);

  const handleSelectLocale = async (nextLocale: Locale) => {
    setLocale(nextLocale);
    saveStoredLocale(nextLocale);
    try {
      await guiApi.setLocale(nextLocale);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSend = async (text: string, images?: ImageContentBlock[]) => {
    setErrorBanner(null);
    try {
      if (text.startsWith("/")) {
        const res = await guiApi.runCommand(text);
        setNotices((prev) => [
          ...prev,
          {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            command: text,
            lines:
              res.output.length > 0
                ? res.output
                : [res.handled ? uiMessages.common.done : uiMessages.common.unknownCommand],
            createdAt: new Date().toISOString(),
          },
        ]);
        await refreshState();
        return;
      }
      setNotices([]);
      setLiveTools([]);
      setLiveSubAgents([]);
      await guiApi.sendPrompt(text, images);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSteer = async (text: string) => {
    try {
      await guiApi.steer(text);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFollowUp = async (text: string) => {
    try {
      await guiApi.followUp(text);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAbort = async () => {
    try {
      await guiApi.abort();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateSession = async () => {
    try {
      setNotices([]);
      setDraft(null);
      setLiveTools([]);
      setLiveSubAgents([]);
      await guiApi.createSession();
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSwitchSession = async (sessionId: string) => {
    try {
      setNotices([]);
      setDraft(null);
      setLiveTools([]);
      setLiveSubAgents([]);
      await guiApi.switchSession(sessionId);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleForkSession = async () => {
    try {
      setNotices([]);
      await guiApi.forkSession();
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSelectModel = async (provider: string, model: string) => {
    try {
      await guiApi.setModel(provider, model);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSelectThinking = async (level: ThinkingLevel) => {
    try {
      await guiApi.setThinkingLevel(level);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSelectPermissionMode = async (mode: PermissionMode) => {
    try {
      await guiApi.setPermissionMode(mode);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleSkill = async (name: string, active: boolean) => {
    try {
      await guiApi.toggleSkill(name, active);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleReloadSkills = async () => {
    try {
      await guiApi.reloadSkills();
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSearchMemories = async (q: string) => {
    try {
      const res = await guiApi.listMemories(q.trim() || undefined);
      setMemories(res.memories);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveMemory = async (input: { scope: MemoryScope; content: string }) => {
    await guiApi.saveMemory(input);
    await refreshState();
  };

  const handleDeleteMemory = async (id: string) => {
    try {
      await guiApi.deleteMemory(id);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResolveApproval = async (id: string, decision: ToolApprovalDecision) => {
    try {
      await guiApi.resolveApproval(id, decision);
      setPendingApprovals((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCompact = async () => {
    setCompacting(true);
    try {
      const res = await guiApi.compact();
      setNotices((prev) => [
        ...prev,
        {
          id: `compact-${Date.now()}`,
          command: "/compact",
          lines: [
            res.compacted
              ? uiMessages.compact.compacted(res.compactedEntryCount, res.consolidatedMemoryCount)
              : uiMessages.compact.nothingNeeded,
          ],
          createdAt: new Date().toISOString(),
        },
      ]);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setCompacting(false);
    }
  };

  const session = snapshot?.session;
  const statusClass = !connected
    ? "status-dot disconnected"
    : snapshot?.isRunning
      ? "status-dot running"
      : "status-dot";

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-left">
          <button
            type="button"
            className={`icon-btn${sidebarOpen ? " active" : ""}`}
            title={uiMessages.topbar.toggleSidebar}
            onClick={() => setSidebarOpen((v) => !v)}
          >
            <PanelLeftIcon size={16} />
          </button>

          <div className="brand">
            <span className="brand-mark">ac</span>
            <span>acode</span>
          </div>

          {snapshot && (
            <WorkspaceSwitcher
              messages={uiMessages}
              workspaceRoot={snapshot.workspaceRoot}
              workspaces={snapshot.workspaces}
              canSwitch={snapshot.canSwitchWorkspace}
              isRunning={snapshot.isRunning}
              onSwitchWorkspace={async (targetPath) => {
                await guiApi.switchWorkspace(targetPath);
                setDraft(null);
                setLiveTools([]);
                setLiveSubAgents([]);
                setPendingApprovals([]);
                setNotices([]);
                await refreshState();
              }}
            />
          )}
        </div>

        <div className="topbar-center">
          <div className="session-heading">
            <span
              className={statusClass}
              title={connected ? uiMessages.topbar.connected : uiMessages.topbar.reconnecting}
            />
            <span>{session?.title || uiMessages.topbar.loadingSession}</span>
          </div>
        </div>

        <div className="topbar-right">
          <fieldset className="theme-toggle" aria-label={uiMessages.topbar.languageAriaLabel}>
            <button
              type="button"
              title={uiMessages.topbar.switchToEn}
              className={`theme-toggle-btn lang-toggle-btn${locale === "en" ? " active" : ""}`}
              onClick={() => void handleSelectLocale("en")}
            >
              EN
            </button>
            <button
              type="button"
              title={uiMessages.topbar.switchToZh}
              className={`theme-toggle-btn lang-toggle-btn${locale === "zh" ? " active" : ""}`}
              onClick={() => void handleSelectLocale("zh")}
            >
              中文
            </button>
          </fieldset>

          <fieldset className="theme-toggle" aria-label={uiMessages.topbar.themeAriaLabel}>
            <button
              type="button"
              title={uiMessages.topbar.themeLight}
              className={`theme-toggle-btn${themePref === "light" ? " active" : ""}`}
              onClick={() => setThemePref("light")}
            >
              <SunIcon size={14} />
            </button>
            <button
              type="button"
              title={uiMessages.topbar.themeDark}
              className={`theme-toggle-btn${themePref === "dark" ? " active" : ""}`}
              onClick={() => setThemePref("dark")}
            >
              <MoonIcon size={14} />
            </button>
            <button
              type="button"
              title={uiMessages.topbar.themeSystem}
              className={`theme-toggle-btn${themePref === "system" ? " active" : ""}`}
              onClick={() => setThemePref("system")}
            >
              <MonitorIcon size={14} />
            </button>
          </fieldset>

          <button
            type="button"
            className={`icon-btn${inspectorOpen ? " active" : ""}`}
            title={uiMessages.topbar.toggleInspector}
            onClick={() => setInspectorOpen((v) => !v)}
          >
            <PanelRightIcon size={16} />
          </button>
        </div>
      </header>

      <div className="workbench">
        {sidebarOpen && snapshot && (
          <Sidebar
            messages={uiMessages}
            activeSessionId={snapshot.session.sessionId}
            sessions={snapshot.sessions}
            hiddenSessionIds={hiddenSessionIds}
            skills={snapshot.skills}
            memories={memories}
            mcpServers={snapshot.mcpServers}
            onCreateSession={() => void handleCreateSession()}
            onSwitchSession={(id) => void handleSwitchSession(id)}
            onHideSession={(id) => {
              const nextHidden = hiddenSessionIds.includes(id)
                ? hiddenSessionIds
                : [...hiddenSessionIds, id];
              setHiddenSessionIds(nextHidden);
              saveHiddenSessions(nextHidden);
              if (id === snapshot.session.sessionId) {
                const hiddenSet = new Set(nextHidden);
                const fallback = snapshot.sessions.find((s) => !hiddenSet.has(s.sessionId));
                if (fallback) {
                  void handleSwitchSession(fallback.sessionId);
                }
              }
            }}
            onRestoreSession={(id) => {
              const nextHidden = hiddenSessionIds.filter((item) => item !== id);
              setHiddenSessionIds(nextHidden);
              saveHiddenSessions(nextHidden);
            }}
            onRestoreHiddenSessions={() => {
              const currentIds = new Set(snapshot.sessions.map((s) => s.sessionId));
              const nextHidden = hiddenSessionIds.filter((id) => !currentIds.has(id));
              setHiddenSessionIds(nextHidden);
              saveHiddenSessions(nextHidden);
            }}
            onDeleteSession={async (id) => {
              try {
                await guiApi.deleteSession(id);
                const nextHidden = hiddenSessionIds.filter((item) => item !== id);
                setHiddenSessionIds(nextHidden);
                saveHiddenSessions(nextHidden);
                await refreshState();
              } catch (err) {
                setErrorBanner(err instanceof Error ? err.message : String(err));
              }
            }}
            onForkSession={() => void handleForkSession()}
            onToggleSkill={(name, active) => void handleToggleSkill(name, active)}
            onReloadSkills={() => void handleReloadSkills()}
            onSearchMemories={(q) => void handleSearchMemories(q)}
            onSaveMemory={handleSaveMemory}
            onDeleteMemory={(id) => void handleDeleteMemory(id)}
          />
        )}

        <main className="canvas-pane">
          <MessageList
            uiMessages={uiMessages}
            messages={snapshot?.messages ?? []}
            draft={draft}
            liveTools={liveTools}
            liveSubAgents={liveSubAgents}
            pendingApprovals={pendingApprovals}
            notices={notices}
            isRunning={Boolean(snapshot?.isRunning)}
            onStarterPrompt={(prompt) => void handleSend(prompt)}
            onResolveApproval={(id, dec) => void handleResolveApproval(id, dec)}
            onInspectSubAgent={(id) => void handleSwitchSession(id)}
          />

          {errorBanner && (
            <div className="error-toast" role="alert">
              <span>{errorBanner}</span>
              <button type="button" className="icon-text-btn" onClick={() => setErrorBanner(null)}>
                {uiMessages.common.dismiss}
              </button>
            </div>
          )}

          {snapshot && (
            <Composer
              locale={locale}
              messages={uiMessages}
              value={composerValue}
              onChange={setComposerValue}
              isRunning={snapshot.isRunning}
              provider={snapshot.session.provider}
              model={snapshot.session.model}
              models={snapshot.models}
              thinkingLevel={snapshot.thinkingLevel}
              permissionMode={snapshot.permissionMode}
              refreshingModels={refreshingModels}
              onSend={(text, images) => void handleSend(text, images)}
              onSteer={(text) => void handleSteer(text)}
              onFollowUp={(text) => void handleFollowUp(text)}
              onAbort={() => void handleAbort()}
              onSelectModel={(prov, mod) => void handleSelectModel(prov, mod)}
              onRefreshRemoteModels={() => void refreshRemoteModels()}
              onSelectThinking={(lvl) => void handleSelectThinking(lvl)}
              onSelectPermissionMode={(mode) => void handleSelectPermissionMode(mode)}
            />
          )}
        </main>

        {inspectorOpen && snapshot && (
          <Inspector
            messages={uiMessages}
            session={snapshot.session}
            providerDisplayName={snapshot.providerDisplayName}
            todos={snapshot.todos ?? []}
            subagents={snapshot.subagents}
            tools={snapshot.tools}
            compacting={compacting}
            onCompact={() => void handleCompact()}
            onSwitchSession={(id) => void handleSwitchSession(id)}
          />
        )}
      </div>
    </div>
  );
}
