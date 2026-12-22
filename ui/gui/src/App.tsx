import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { guiApi } from "./api/client";
import { Composer } from "./components/Composer";
import {
  AcodeLogo,
  CloseIcon,
  MonitorIcon,
  MoonIcon,
  PanelLeftIcon,
  PanelRightIcon,
  SettingsIcon,
  SunIcon,
} from "./components/Icons";
import { Inspector } from "./components/Inspector";
import {
  MessageList,
  type PendingBreakerItem,
  type PendingSteerItem,
} from "./components/MessageList";
import { PluginPanelView } from "./components/PluginPanelView";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { WorkspaceSwitcher } from "./components/WorkspaceSwitcher";
import { WorkspaceTrustScreen } from "./components/WorkspaceTrustScreen";
import { getGuiMessages, readStoredLocale, saveStoredLocale } from "./i18n";
import type {
  AgentEvent,
  CommandNotice,
  GuiStateSnapshot,
  ImageContentBlock,
  InteractiveUIResponse,
  LiveSubAgentActivity,
  LiveToolActivity,
  Locale,
  MemoryRecord,
  MemoryScope,
  PendingApprovalItem,
  PendingInteractiveUIItem,
  PendingQuestionItem,
  PermissionMode,
  PluginAction,
  PluginNotification,
  PromptFileAttachment,
  StreamingDraft,
  ThemePreference,
  ThinkingLevel,
  ToolApprovalDecision,
  UserQuestionResponse,
} from "./types";
import { computeCacheHitStats } from "./utils/usage";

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

const LEGACY_HIDDEN_SESSIONS_KEY = "acode-gui-hidden-sessions";

function readLegacyHiddenSessions(): string[] {
  try {
    const raw = window.localStorage.getItem(LEGACY_HIDDEN_SESSIONS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

function clearLegacyHiddenSessions(): void {
  try {
    window.localStorage.removeItem(LEGACY_HIDDEN_SESSIONS_KEY);
  } catch {
    // ignore storage errors
  }
}

const DISMISSED_BREAKERS_KEY = "acode-gui-dismissed-breakers";

function readDismissedBreakers(): string[] {
  try {
    const raw = window.sessionStorage.getItem(DISMISSED_BREAKERS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

function saveDismissedBreakers(ids: string[]): void {
  try {
    window.sessionStorage.setItem(DISMISSED_BREAKERS_KEY, JSON.stringify(ids.slice(-100)));
  } catch {
    // ignore storage errors
  }
}

export function App() {
  const [themePref, setThemePref] = useState<ThemePreference>(readInitialTheme);
  const [dismissedBreakerIds, setDismissedBreakerIds] = useState<string[]>(readDismissedBreakers);
  const legacyTrashMigratedRef = useRef(false);
  const initialStoredLocaleRef = useRef<Locale | null>(readStoredLocale());
  const initialLocaleSyncedRef = useRef(false);
  const [locale, setLocale] = useState<Locale>(() => initialStoredLocaleRef.current ?? "en");

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const [snapshot, setSnapshot] = useState<GuiStateSnapshot | null>(null);
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [connected, setConnected] = useState(false);

  const hiddenSessionIds = useMemo(() => {
    if (!snapshot) return [];
    const trashed = new Set<string>();
    for (const s of snapshot.sessions) {
      if (s.trashedAt) trashed.add(s.sessionId);
    }
    for (const project of snapshot.projects ?? []) {
      for (const s of project.sessions) {
        if (s.trashedAt) trashed.add(s.sessionId);
      }
    }
    return [...trashed];
  }, [snapshot]);

  const [composerValue, setComposerValue] = useState("");
  const [draftsBySession, setDraftsBySession] = useState<Record<string, StreamingDraft>>({});
  const [liveToolsBySession, setLiveToolsBySession] = useState<Record<string, LiveToolActivity[]>>(
    {},
  );
  const [liveSubAgentsBySession, setLiveSubAgentsBySession] = useState<
    Record<string, LiveSubAgentActivity[]>
  >({});
  const [pendingSteersBySession, setPendingSteersBySession] = useState<
    Record<string, PendingSteerItem[]>
  >({});
  const [runningSessionIds, setRunningSessionIds] = useState<string[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApprovalItem[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<PendingQuestionItem[]>([]);
  const [pendingInteractiveUIs, setPendingInteractiveUIs] = useState<PendingInteractiveUIItem[]>(
    [],
  );
  const [notices, setNotices] = useState<CommandNotice[]>([]);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [pluginNotifications, setPluginNotifications] = useState<PluginNotification[]>([]);
  const [requestedSidebarPanelId, setRequestedSidebarPanelId] = useState<string | null>(null);
  const [requestedInspectorPanelId, setRequestedInspectorPanelId] = useState<string | null>(null);
  const [modalPluginPanelId, setModalPluginPanelId] = useState<string | null>(null);

  const [refreshingModels, setRefreshingModels] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [reorganizingMemories, setReorganizingMemories] = useState(false);
  const [reconnectingMcp, setReconnectingMcp] = useState<string | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [switchingTarget, setSwitchingTarget] = useState<{
    sessionId: string;
    workspaceId?: string;
  } | null>(null);

  const activeSessionIdRef = useRef<string>("");
  const loadingHistoryRef = useRef(false);
  const switchSeqRef = useRef(0);
  const recentSelfSwitchRef = useRef<{ sessionId: string; expiresAt: number } | null>(null);
  const uiMessages = getGuiMessages(locale);
  const uiMessagesRef = useRef(uiMessages);
  uiMessagesRef.current = uiMessages;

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

  const applyStateSnapshot = useCallback((next: GuiStateSnapshot) => {
    const nextSid = next.session?.sessionId ?? "";
    activeSessionIdRef.current = nextSid;
    setSnapshot((prev) => {
      // If staying on the same session and user already loaded older history, preserve the older prefix
      if (
        prev?.session &&
        next.session &&
        prev.session.sessionId === next.session.sessionId &&
        prev.messages.length > next.messages.length
      ) {
        const nextIds = new Set(next.messages.map((m) => m.id));
        const olderPrefix = prev.messages.filter((m) => !nextIds.has(m.id));
        if (olderPrefix.length > 0) {
          const merged = [...olderPrefix, ...next.messages];
          return {
            ...next,
            messages: merged,
            hasMoreHistory:
              typeof next.totalMessages === "number"
                ? merged.length < next.totalMessages
                : Boolean(prev.hasMoreHistory),
          };
        }
      }
      return next;
    });
    setMemories(next.memories);
    setPendingApprovals(next.pendingApprovals);
    setPendingQuestions(next.pendingQuestions ?? []);
    setPendingInteractiveUIs(next.pendingInteractiveUIs ?? []);
    setPluginNotifications(next.pluginNotifications ?? []);
    setRunningSessionIds(next.runningSessionIds ?? (next.isRunning && nextSid ? [nextSid] : []));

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

    // Clean up live state for sessions that are no longer running
    const runningSet = new Set(next.runningSessionIds ?? []);
    if (nextSid && !next.isRunning && !runningSet.has(nextSid)) {
      const sid = nextSid;
      setDraftsBySession((prev) => {
        if (!(sid in prev)) return prev;
        const copy = { ...prev };
        delete copy[sid];
        return copy;
      });
      setLiveToolsBySession((prev) => {
        if (!(sid in prev)) return prev;
        const copy = { ...prev };
        delete copy[sid];
        return copy;
      });
      setLiveSubAgentsBySession((prev) => {
        if (!(sid in prev)) return prev;
        const copy = { ...prev };
        delete copy[sid];
        return copy;
      });
    }
  }, []);

  const performRefreshState = useCallback(async () => {
    try {
      const next = await guiApi.getState();
      applyStateSnapshot(next);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  }, [applyStateSnapshot]);

  const refreshStateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshStateWaitersRef = useRef<Array<() => void>>([]);
  const refreshStateInFlightRef = useRef<Promise<void> | null>(null);

  // Session switches broadcast state_changed while the click handler also refreshes.
  // Coalesce those bursts into one serialized /api/state request instead of building
  // two full snapshots (which can each hit remote /models on a cold provider).
  const refreshState = useCallback(() => {
    return new Promise<void>((resolve) => {
      refreshStateWaitersRef.current.push(resolve);
      if (refreshStateTimerRef.current !== null) {
        clearTimeout(refreshStateTimerRef.current);
      }
      refreshStateTimerRef.current = setTimeout(() => {
        refreshStateTimerRef.current = null;
        const waiters = refreshStateWaitersRef.current.splice(0);
        const run = async () => {
          if (refreshStateInFlightRef.current) {
            await refreshStateInFlightRef.current;
          }
          const promise = performRefreshState();
          refreshStateInFlightRef.current = promise;
          try {
            await promise;
          } finally {
            if (refreshStateInFlightRef.current === promise) {
              refreshStateInFlightRef.current = null;
            }
          }
        };
        void run().finally(() => {
          for (const waiter of waiters) waiter();
        });
      }, 30);
    });
  }, [performRefreshState]);

  useEffect(() => {
    return () => {
      if (refreshStateTimerRef.current !== null) {
        clearTimeout(refreshStateTimerRef.current);
        refreshStateTimerRef.current = null;
      }
      for (const waiter of refreshStateWaitersRef.current) waiter();
      refreshStateWaitersRef.current = [];
    };
  }, []);

  useEffect(() => {
    if (!snapshot || legacyTrashMigratedRef.current) return;
    legacyTrashMigratedRef.current = true;
    const legacyIds = readLegacyHiddenSessions();
    if (legacyIds.length === 0) return;

    const allSessions = [
      ...snapshot.sessions,
      ...(snapshot.projects ?? []).flatMap((p) => p.sessions),
    ];
    const byId = new Map(allSessions.map((s) => [s.sessionId, s]));
    const toMigrate = legacyIds.filter((id) => {
      const rec = byId.get(id);
      return rec && !rec.trashedAt;
    });
    clearLegacyHiddenSessions();
    if (toMigrate.length === 0) return;

    void Promise.allSettled(toMigrate.map((id) => guiApi.trashSession(id))).then(() =>
      refreshState(),
    );
  }, [snapshot, refreshState]);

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

  // Live SSE event stream — tracks per-session drafts, tools, and sub-agents concurrently
  useEffect(() => {
    const DRAFT_FLUSH_MS = 50;
    const draftBuffers = new Map<string, StreamingDraft>();
    const dirtyDraftSessions = new Set<string>();
    let draftFlushTimer: ReturnType<typeof setTimeout> | null = null;

    const clearDraftFlushTimer = () => {
      if (draftFlushTimer !== null) {
        clearTimeout(draftFlushTimer);
        draftFlushTimer = null;
      }
    };

    const scheduleDraftFlush = (sessionId: string) => {
      dirtyDraftSessions.add(sessionId);
      if (draftFlushTimer !== null) return;
      draftFlushTimer = setTimeout(() => {
        draftFlushTimer = null;
        if (dirtyDraftSessions.size === 0) return;
        const updates: Record<string, StreamingDraft> = {};
        for (const sid of dirtyDraftSessions) {
          const buf = draftBuffers.get(sid);
          if (buf) {
            updates[sid] = { ...buf };
          }
        }
        dirtyDraftSessions.clear();
        if (Object.keys(updates).length > 0) {
          setDraftsBySession((prev) => ({ ...prev, ...updates }));
        }
      }, DRAFT_FLUSH_MS);
    };

    const handleAgentEvent = (event: AgentEvent) => {
      const sid = event.sessionId;
      switch (event.type) {
        case "agent_start":
          setRunningSessionIds((prev) => (prev.includes(sid) ? prev : [...prev, sid]));
          setSnapshot((prev) =>
            prev?.session?.sessionId === sid ? { ...prev, isRunning: true } : prev,
          );
          if (activeSessionIdRef.current === sid) {
            setErrorBanner(null);
          }
          break;

        case "turn_start":
          setSnapshot((prev) => {
            if (!prev?.session || prev.session.sessionId !== sid) return prev;
            if (prev.messages.some((m) => m.id === event.input.id)) return prev;
            return { ...prev, messages: [...prev.messages, event.input] };
          });
          break;

        case "message_start": {
          const fresh: StreamingDraft = {
            messageId: event.messageId,
            provider: event.provider,
            model: event.model,
            thinking: "",
            text: "",
          };
          draftBuffers.set(sid, fresh);
          dirtyDraftSessions.delete(sid);
          setDraftsBySession((prev) => ({ ...prev, [sid]: { ...fresh } }));
          break;
        }

        case "thinking_delta": {
          const buf = draftBuffers.get(sid);
          if (buf && buf.messageId === event.messageId) {
            buf.thinking += event.delta;
            scheduleDraftFlush(sid);
          }
          break;
        }

        case "message_delta": {
          const buf = draftBuffers.get(sid);
          if (buf && buf.messageId === event.messageId) {
            buf.text += event.delta;
            scheduleDraftFlush(sid);
          }
          break;
        }

        case "message_end":
          draftBuffers.delete(sid);
          dirtyDraftSessions.delete(sid);
          setDraftsBySession((prev) => {
            if (!(sid in prev)) return prev;
            const copy = { ...prev };
            delete copy[sid];
            return copy;
          });
          setSnapshot((prev) => {
            if (!prev?.session || prev.session.sessionId !== sid) return prev;
            const nextMessages = prev.messages.some((m) => m.id === event.message.id)
              ? prev.messages
              : [...prev.messages, event.message];
            let nextContextUsage = prev.contextUsage;
            if (event.message.role === "assistant" && event.message.usage && prev.contextUsage) {
              const stats = computeCacheHitStats(event.message.usage, event.message.provider);
              const usedTokens = stats.totalPromptTokens + (event.message.usage.outputTokens ?? 0);
              nextContextUsage = {
                ...prev.contextUsage,
                usedTokens,
                usageRatio: Math.min(
                  1,
                  Math.max(0, usedTokens / Math.max(1, prev.contextUsage.contextWindow)),
                ),
              };
            }
            return {
              ...prev,
              messages: nextMessages,
              contextUsage: nextContextUsage,
            };
          });
          break;

        case "tool_start":
          setLiveToolsBySession((prev) => {
            const list = prev[sid] ?? [];
            return {
              ...prev,
              [sid]: [
                ...list.filter((t) => t.toolCallId !== event.toolCallId),
                {
                  toolCallId: event.toolCallId,
                  toolName: event.toolName,
                  args: event.args,
                  status: "running",
                  output: "",
                },
              ],
            };
          });
          break;

        case "tool_update":
          setLiveToolsBySession((prev) => {
            const list = prev[sid];
            if (!list) return prev;
            return {
              ...prev,
              [sid]: list.map((t) => {
                if (t.toolCallId !== event.toolCallId) return t;
                const MAX_LIVE_OUTPUT = 64 * 1024;
                if (t.output.length >= MAX_LIVE_OUTPUT) return t;
                const remaining = MAX_LIVE_OUTPUT - t.output.length;
                const chunk =
                  event.chunk.length <= remaining ? event.chunk : event.chunk.slice(0, remaining);
                return { ...t, output: t.output + chunk };
              }),
            };
          });
          break;

        case "tool_end":
          setLiveToolsBySession((prev) => {
            const list = prev[sid];
            if (!list) return prev;
            return {
              ...prev,
              [sid]: list.map((t) =>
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
            };
          });
          break;

        case "subagent_start":
          setLiveSubAgentsBySession((prev) => {
            const list = prev[sid] ?? [];
            return {
              ...prev,
              [sid]: [
                ...list.filter((s) => s.subSessionId !== event.subSessionId),
                {
                  subSessionId: event.subSessionId,
                  role: event.role,
                  depth: event.depth,
                  task: event.task,
                  provider: event.provider,
                  model: event.model,
                  status: "running",
                  worktreePath: event.worktreePath,
                  worktreeBranch: event.worktreeBranch,
                },
              ],
            };
          });
          break;

        case "subagent_end":
          setLiveSubAgentsBySession((prev) => {
            const list = prev[sid];
            if (!list) return prev;
            return {
              ...prev,
              [sid]: list.map((s) =>
                s.subSessionId === event.subSessionId
                  ? {
                      ...s,
                      status: "done",
                      stopReason: event.stopReason,
                      durationMs: event.durationMs,
                      worktreePath: event.worktreePath ?? s.worktreePath,
                      worktreeBranch: event.worktreeBranch ?? s.worktreeBranch,
                    }
                  : s,
              ),
            };
          });
          break;

        case "compaction_start":
          if (activeSessionIdRef.current === sid) {
            setCompacting(true);
            const msgs = uiMessagesRef.current;
            const noticeText =
              event.reason === "auto"
                ? msgs.compact.autoCompactingProgress
                : msgs.compact.compactingProgress;
            setNotices((prev) => {
              const hasRunningCompact = prev.some(
                (n) => n.status === "running" && /^\/compact(\s|$)/i.test(n.command),
              );
              if (hasRunningCompact) return prev;
              return [
                ...prev,
                {
                  id: `sse-compact-${Date.now()}`,
                  command: event.reason === "auto" ? "/compact (auto)" : "/compact",
                  lines: [noticeText],
                  createdAt: event.timestamp,
                  status: "running",
                },
              ];
            });
          }
          break;

        case "compaction_end":
          if (activeSessionIdRef.current === sid) {
            setCompacting(false);
            const msgs = uiMessagesRef.current;
            setNotices((prev) =>
              prev.map((n) =>
                n.id.startsWith("sse-compact-") && n.status === "running"
                  ? {
                      ...n,
                      status: "done",
                      lines: [
                        event.compactedEntryCount > 0
                          ? msgs.compact.compacted(
                              event.compactedEntryCount,
                              event.consolidatedMemoryCount,
                            )
                          : msgs.compact.nothingNeeded,
                      ],
                    }
                  : n,
              ),
            );
            void refreshState();
          }
          break;

        case "steering_injected":
          setPendingSteersBySession((prev) => {
            if (!(sid in prev)) return prev;
            const copy = { ...prev };
            delete copy[sid];
            return copy;
          });
          if (activeSessionIdRef.current === sid) {
            void refreshState();
          }
          break;

        case "runtime_notification":
          if (activeSessionIdRef.current === sid) {
            void refreshState();
          }
          break;

        case "progress_checkpoint":
          if (activeSessionIdRef.current === sid) {
            void refreshState();
          }
          break;

        case "todo_updated":
          setSnapshot((prev) =>
            prev?.session?.sessionId === sid ? { ...prev, todos: event.items } : prev,
          );
          break;

        case "background_processes_updated":
          setSnapshot((prev) =>
            prev?.session?.sessionId === sid
              ? { ...prev, backgroundProcesses: event.processes }
              : prev,
          );
          break;

        case "agent_end":
          draftBuffers.delete(sid);
          dirtyDraftSessions.delete(sid);
          setRunningSessionIds((prev) => prev.filter((id) => id !== sid));
          setPendingSteersBySession((prev) => {
            if (!(sid in prev)) return prev;
            const copy = { ...prev };
            delete copy[sid];
            return copy;
          });
          setDraftsBySession((prev) => {
            if (!(sid in prev)) return prev;
            const copy = { ...prev };
            delete copy[sid];
            return copy;
          });
          setLiveToolsBySession((prev) => {
            if (!(sid in prev)) return prev;
            const copy = { ...prev };
            delete copy[sid];
            return copy;
          });
          setLiveSubAgentsBySession((prev) => {
            if (!(sid in prev)) return prev;
            const copy = { ...prev };
            delete copy[sid];
            return copy;
          });
          setSnapshot((prev) =>
            prev?.session?.sessionId === sid ? { ...prev, isRunning: false } : prev,
          );
          void refreshState();
          break;

        case "error":
          if (activeSessionIdRef.current === sid) {
            setErrorBanner(event.error);
          }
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
      onQuestionRequired: (item) => {
        setPendingQuestions((prev) => [...prev.filter((q) => q.id !== item.id), item]);
      },
      onQuestionResolved: ({ id }) => {
        setPendingQuestions((prev) => prev.filter((q) => q.id !== id));
      },
      onInteractiveUIRequired: (item) => {
        setPendingInteractiveUIs((prev) => [...prev.filter((u) => u.id !== item.id), item]);
      },
      onInteractiveUIResolved: ({ id }) => {
        setPendingInteractiveUIs((prev) => prev.filter((u) => u.id !== id));
      },
      onStateChanged: (payload) => {
        if (
          payload.reason === "session_switched" &&
          payload.sessionId &&
          recentSelfSwitchRef.current &&
          recentSelfSwitchRef.current.sessionId === payload.sessionId &&
          Date.now() < recentSelfSwitchRef.current.expiresAt
        ) {
          return;
        }
        void refreshState();
      },
      onPluginNotification: (event) => {
        if (event.type === "dismiss") {
          setPluginNotifications((prev) => prev.filter((item) => item.id !== event.id));
          return;
        }
        const n = event.notification;
        setPluginNotifications((prev) => [...prev.filter((item) => item.id !== n.id), n]);
        if (
          n.desktopNotify &&
          typeof Notification !== "undefined" &&
          Notification.permission === "granted" &&
          document.hidden
        ) {
          try {
            const loc: Locale = document.documentElement.lang === "zh-CN" ? "zh" : "en";
            const title = n.titleI18n?.[loc] ?? n.title ?? `acode · ${n.plugin}`;
            const body = n.messageI18n?.[loc] ?? n.message;
            new Notification(title, { body });
          } catch {
            // ignore notification errors
          }
        }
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

  const activeSessionId = snapshot?.session?.sessionId ?? "";
  const activeDraft = activeSessionId ? (draftsBySession[activeSessionId] ?? null) : null;
  const activeLiveTools = activeSessionId ? (liveToolsBySession[activeSessionId] ?? []) : [];
  const activeLiveSubAgents = activeSessionId
    ? (liveSubAgentsBySession[activeSessionId] ?? [])
    : [];
  const activePendingSteers = activeSessionId
    ? (pendingSteersBySession[activeSessionId] ?? [])
    : [];
  const activeIsRunning = Boolean(
    snapshot?.isRunning || (activeSessionId && runningSessionIds.includes(activeSessionId)),
  );
  const activePendingApprovals = pendingApprovals.filter(
    (item) => !activeSessionId || item.request.sessionId === activeSessionId,
  );
  const activePendingQuestions = pendingQuestions.filter(
    (item) => !activeSessionId || item.request.sessionId === activeSessionId,
  );
  const activePendingInteractiveUIs = pendingInteractiveUIs.filter(
    (item) => !activeSessionId || item.request.sessionId === activeSessionId,
  );
  const activePendingBreaker = useMemo<PendingBreakerItem | null>(() => {
    if (!snapshot?.session || activeIsRunning) return null;
    const msgs = snapshot.messages;
    if (msgs.length === 0) return null;
    const lastMsg = msgs[msgs.length - 1];
    if (lastMsg?.metadata?.kind !== "progress_checkpoint") return null;
    if (dismissedBreakerIds.includes(lastMsg.id)) return null;
    const meta = lastMsg.metadata;
    const summaryText = lastMsg.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
    return {
      id: lastMsg.id,
      reason: typeof meta.reason === "string" ? meta.reason : "unknown",
      limit: typeof meta.limit === "number" ? meta.limit : 0,
      steps: typeof meta.steps === "number" ? meta.steps : 0,
      toolCalls: typeof meta.toolCalls === "number" ? meta.toolCalls : 0,
      toolErrors: typeof meta.toolErrors === "number" ? meta.toolErrors : 0,
      summaryText,
    };
  }, [snapshot, activeIsRunning, dismissedBreakerIds]);

  const dismissBreaker = useCallback((checkpointId: string) => {
    setDismissedBreakerIds((prev) => {
      if (prev.includes(checkpointId)) return prev;
      const next = [...prev, checkpointId];
      saveDismissedBreakers(next);
      return next;
    });
  }, []);

  const handleOpenPluginPanel = useCallback(
    (panelId: string) => {
      const target = (snapshot?.pluginPanels ?? []).find((p) => p.id === panelId);
      if (target?.placement === "modal") {
        setModalPluginPanelId(panelId);
        return;
      }
      if (target?.placement === "inspector") {
        setInspectorOpen(true);
        setRequestedInspectorPanelId(panelId);
        return;
      }
      setSidebarOpen(true);
      setRequestedSidebarPanelId(panelId);
    },
    [snapshot?.pluginPanels],
  );

  const handlePluginAction = (action: PluginAction, onDismiss?: () => void) => {
    if (action.kind === "dismiss") {
      onDismiss?.();
      return;
    }
    if (action.kind === "open_panel" && action.payload) {
      handleOpenPluginPanel(action.payload);
      return;
    }
    if (action.payload) {
      if (action.kind === "prompt") {
        onDismiss?.();
      }
      void handleSend(action.payload);
    }
  };

  const handleSelectLocale = async (nextLocale: Locale) => {
    setLocale(nextLocale);
    saveStoredLocale(nextLocale);
    try {
      await guiApi.setLocale(nextLocale);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSend = async (
    text: string,
    images?: ImageContentBlock[],
    files?: PromptFileAttachment[],
  ) => {
    setErrorBanner(null);
    const sid = activeSessionId || undefined;
    try {
      if (text.startsWith("/")) {
        const noticeId = `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const isCompactCmd = /^\/compact(\s|$)/i.test(text);
        if (isCompactCmd) setCompacting(true);
        setNotices((prev) => [
          ...prev,
          {
            id: noticeId,
            command: text,
            lines: [
              isCompactCmd
                ? uiMessages.compact.compactingProgress
                : uiMessages.messageList.commandRunningHint,
            ],
            createdAt: new Date().toISOString(),
            status: "running",
          },
        ]);
        try {
          const res = await guiApi.runCommand(text, sid);
          setNotices((prev) =>
            prev.map((n) =>
              n.id === noticeId
                ? {
                    ...n,
                    status: "done",
                    lines:
                      res.output.length > 0
                        ? res.output
                        : [res.handled ? uiMessages.common.done : uiMessages.common.unknownCommand],
                  }
                : n,
            ),
          );
          await refreshState();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setNotices((prev) =>
            prev.map((n) => (n.id === noticeId ? { ...n, status: "error", lines: [msg] } : n)),
          );
          setErrorBanner(msg);
        } finally {
          if (isCompactCmd) setCompacting(false);
        }
        return;
      }
      setNotices([]);
      if (sid) {
        setLiveToolsBySession((prev) => ({ ...prev, [sid]: [] }));
        setLiveSubAgentsBySession((prev) => ({ ...prev, [sid]: [] }));
      }
      await guiApi.sendPrompt(text, images, sid, files);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSteer = async (text: string) => {
    try {
      const sid = activeSessionId || undefined;
      await guiApi.steer(text, sid);
      if (sid) {
        const item: PendingSteerItem = {
          id: `steer-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          text,
          createdAt: new Date().toISOString(),
        };
        setPendingSteersBySession((prev) => ({
          ...prev,
          [sid]: [...(prev[sid] ?? []), item],
        }));
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFollowUp = async (text: string) => {
    try {
      await guiApi.followUp(text, activeSessionId || undefined);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAbort = async () => {
    try {
      await guiApi.abort(activeSessionId || undefined);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateSession = async (options?: {
    workspaceId?: string;
    workspaceRoot?: string;
    useWorktree?: boolean;
  }) => {
    try {
      setNotices([]);
      setErrorBanner(null);
      await guiApi.createSession(options);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSwitchSession = async (sessionId: string, workspaceId?: string) => {
    if (
      !switchingTarget &&
      sessionId === activeSessionId &&
      (!workspaceId || workspaceId === snapshot?.session?.workspaceId)
    ) {
      return;
    }

    const seq = ++switchSeqRef.current;
    setSwitchingTarget({ sessionId, workspaceId });
    setNotices([]);
    setErrorBanner(null);
    recentSelfSwitchRef.current = { sessionId, expiresAt: Date.now() + 2000 };

    try {
      const res = await guiApi.switchSession(sessionId, workspaceId ? { workspaceId } : undefined);
      if (seq !== switchSeqRef.current) return;
      if (res.state) {
        applyStateSnapshot(res.state);
      } else {
        await refreshState();
      }
    } catch (err) {
      if (seq === switchSeqRef.current) {
        recentSelfSwitchRef.current = null;
        setErrorBanner(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === switchSeqRef.current) {
        setSwitchingTarget(null);
      }
    }
  };

  const handleForkSession = async () => {
    try {
      setNotices([]);
      await guiApi.forkSession(undefined, activeSessionId || undefined);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMergeWorktree = async (sessionId: string, removeAfterMerge: boolean) => {
    setErrorBanner(null);
    try {
      const res = await guiApi.mergeWorktree(sessionId, {
        removeAfterMerge,
        deleteBranch: removeAfterMerge,
      });
      setNotices((prev) => [
        ...prev,
        {
          id: `wt-merge-${Date.now()}`,
          command: `git merge ${res.branch}`,
          lines: [
            uiMessages.inspector.worktreeMergedNotice(res.branch, res.targetBranch ?? "HEAD"),
            res.summary,
          ],
          createdAt: new Date().toISOString(),
        },
      ]);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveWorktree = async (sessionId: string) => {
    setErrorBanner(null);
    try {
      await guiApi.removeWorktree(sessionId, { deleteBranch: true });
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSelectModel = async (provider: string, model: string) => {
    try {
      await guiApi.setModel(provider, model, activeSessionId || undefined);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSelectThinking = async (level: ThinkingLevel) => {
    try {
      await guiApi.setThinkingLevel(level, activeSessionId || undefined);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSelectPermissionMode = async (mode: PermissionMode) => {
    try {
      await guiApi.setPermissionMode(mode, activeSessionId || undefined);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleSkill = async (name: string, active: boolean) => {
    try {
      await guiApi.toggleSkill(name, active, activeSessionId || undefined);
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

  const handleReconnectMcp = async (name?: string) => {
    const key = name ?? "__all__";
    if (reconnectingMcp) return;
    setReconnectingMcp(key);
    try {
      await guiApi.reconnectMcp(name, activeSessionId || undefined);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setReconnectingMcp(null);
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

  const handleSaveMemory = async (input: {
    scope: MemoryScope;
    content: string;
    category?: string;
  }) => {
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

  const handleReorganizeMemories = async () => {
    if (reorganizingMemories) return;
    setReorganizingMemories(true);
    const noticeId = `mem-groom-${Date.now()}`;
    setNotices((prev) => [
      ...prev,
      {
        id: noticeId,
        command: "/memory groom",
        lines: [uiMessages.sidebar.reorganizingMemories],
        createdAt: new Date().toISOString(),
        status: "running",
      },
    ]);
    try {
      const res = await guiApi.reorganizeMemories(activeSessionId || undefined);
      const summaryLine =
        res.mergedCount > 0 || res.updatedCount > 0 || res.deletedCount > 0
          ? uiMessages.sidebar.reorganizedMemoriesSummary(
              res.inspectedCount,
              res.mergedCount,
              res.updatedCount,
              res.deletedCount,
            )
          : uiMessages.sidebar.reorganizedMemoriesClean(res.inspectedCount);
      setNotices((prev) =>
        prev.map((n) => (n.id === noticeId ? { ...n, status: "done", lines: [summaryLine] } : n)),
      );
      await refreshState();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setNotices((prev) =>
        prev.map((n) => (n.id === noticeId ? { ...n, status: "error", lines: [msg] } : n)),
      );
      setErrorBanner(msg);
    } finally {
      setReorganizingMemories(false);
    }
  };

  const handleLoadMoreHistory = useCallback(async () => {
    if (loadingHistoryRef.current) return;
    if (!snapshot?.hasMoreHistory || snapshot.messages.length === 0) return;
    const sid = snapshot.session?.sessionId;
    if (!sid) return;
    const oldestId = snapshot.messages[0]?.id;
    if (!oldestId) return;

    loadingHistoryRef.current = true;
    setLoadingHistory(true);
    try {
      const res = await guiApi.getOlderMessages(sid, oldestId, 40);
      setSnapshot((prev) => {
        if (!prev?.session || prev.session.sessionId !== sid) return prev;
        const existingIds = new Set(prev.messages.map((m) => m.id));
        const freshOlder = res.messages.filter((m) => !existingIds.has(m.id));
        return {
          ...prev,
          messages: [...freshOlder, ...prev.messages],
          hasMoreHistory: res.hasMore && freshOlder.length > 0,
          totalMessages: res.totalMessages,
        };
      });
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      loadingHistoryRef.current = false;
      setLoadingHistory(false);
    }
  }, [snapshot]);

  const handleResolveApproval = async (
    id: string,
    decision: ToolApprovalDecision,
    whitelistPath?: string,
  ) => {
    try {
      await guiApi.resolveApproval(id, decision, whitelistPath);
      setPendingApprovals((prev) => prev.filter((item) => item.id !== id));
      if (whitelistPath) {
        await refreshState();
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAnswerQuestion = async (id: string, response: UserQuestionResponse) => {
    // Drop the card optimistically so a double click cannot answer twice; the server is
    // authoritative and a failed POST re-syncs the pending list from the snapshot.
    setPendingQuestions((prev) => prev.filter((item) => item.id !== id));
    try {
      await guiApi.answerQuestion(id, response);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
      void refreshState();
    }
  };

  const handleSubmitInteractiveUI = async (id: string, response: InteractiveUIResponse) => {
    setPendingInteractiveUIs((prev) => prev.filter((item) => item.id !== id));
    try {
      await guiApi.submitInteractiveUI(id, response);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
      void refreshState();
    }
  };

  const handleAddExternalPath = async (targetPath: string) => {
    setErrorBanner(null);
    try {
      await guiApi.addTemporaryExternalPath(targetPath);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveExternalPath = async (targetPath: string) => {
    setErrorBanner(null);
    try {
      await guiApi.removeTemporaryExternalPath(targetPath);
      await refreshState();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCompact = async () => {
    setCompacting(true);
    const noticeId = `compact-${Date.now()}`;
    setNotices((prev) => [
      ...prev,
      {
        id: noticeId,
        command: "/compact",
        lines: [uiMessages.compact.compactingProgress],
        createdAt: new Date().toISOString(),
        status: "running",
      },
    ]);
    try {
      const res = await guiApi.compact(undefined, activeSessionId || undefined);
      setNotices((prev) =>
        prev.map((n) =>
          n.id === noticeId
            ? {
                ...n,
                status: "done",
                lines: [
                  res.compacted
                    ? uiMessages.compact.compacted(
                        res.compactedEntryCount,
                        res.consolidatedMemoryCount,
                      )
                    : uiMessages.compact.nothingNeeded,
                ],
              }
            : n,
        ),
      );
      await refreshState();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setNotices((prev) =>
        prev.map((n) => (n.id === noticeId ? { ...n, status: "error", lines: [msg] } : n)),
      );
      setErrorBanner(msg);
    } finally {
      setCompacting(false);
    }
  };

  const session = snapshot?.session;
  const statusClass = !connected
    ? "status-dot disconnected"
    : activeIsRunning
      ? "status-dot running"
      : "status-dot";

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand" title="acode">
            <AcodeLogo size={22} />
          </div>

          <button
            type="button"
            className={`icon-btn${sidebarOpen ? " active" : ""}`}
            title={uiMessages.topbar.toggleSidebar}
            onClick={() => setSidebarOpen((v) => !v)}
          >
            <PanelLeftIcon size={16} />
          </button>

          {snapshot?.workspaceReady && snapshot.session && (
            <WorkspaceSwitcher
              messages={uiMessages}
              workspaceRoot={snapshot.workspaceRoot}
              workspaces={snapshot.workspaces}
              canSwitch={snapshot.canSwitchWorkspace}
              activeWorktreeBranch={snapshot.session.worktreeBranch}
              modalOpen={projectModalOpen}
              onModalOpenChange={setProjectModalOpen}
              onSwitchWorkspace={async (targetPath) => {
                await guiApi.switchWorkspace(targetPath);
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
            {runningSessionIds.length > 1 && (
              <span className="pill accent">
                {uiMessages.sidebar.runningBadge(runningSessionIds.length)}
              </span>
            )}
          </div>
        </div>

        <div className="topbar-right">
          {(snapshot?.pluginStatusItems ?? []).map((item) => {
            const label = item.labelI18n?.[locale] ?? item.label;
            const tooltip = item.tooltipI18n?.[locale] ?? item.tooltip;
            const toneClass = item.tone ? `tone-${item.tone}` : "tone-neutral";
            if (!item.action) {
              return (
                <span key={item.id} className={`plugin-status-pill ${toneClass}`} title={tooltip}>
                  {label}
                </span>
              );
            }
            const action = item.action;
            return (
              <button
                key={item.id}
                type="button"
                className={`plugin-status-pill clickable ${toneClass}`}
                title={tooltip}
                disabled={action.kind === "prompt" && activeIsRunning}
                onClick={() => {
                  if (action.kind === "open_panel") {
                    handleOpenPluginPanel(action.payload);
                  } else {
                    void handleSend(action.payload);
                  }
                }}
              >
                {label}
              </button>
            );
          })}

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
            className={`icon-btn${settingsOpen ? " active" : ""}`}
            title={uiMessages.topbar.openSettings}
            aria-label={uiMessages.topbar.openSettings}
            onClick={() => setSettingsOpen(true)}
          >
            <SettingsIcon size={16} />
          </button>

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

      {snapshot && !snapshot.workspaceReady ? (
        <WorkspaceTrustScreen
          locale={locale}
          workspaces={snapshot.workspaces}
          onTrustedWorkspace={async () => {
            setNotices([]);
            await refreshState();
          }}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      ) : (
        <div className="workbench">
          {sidebarOpen && snapshot && snapshot.session && (
            <Sidebar
              locale={locale}
              messages={uiMessages}
              activeSessionId={switchingTarget?.sessionId ?? snapshot.session.sessionId}
              activeWorkspaceId={switchingTarget?.workspaceId ?? snapshot.session.workspaceId}
              switchingSessionId={switchingTarget?.sessionId ?? null}
              projects={snapshot.projects ?? []}
              sessions={snapshot.sessions}
              runningSessionIds={runningSessionIds}
              pendingApprovals={pendingApprovals}
              canAddProject={snapshot.canSwitchWorkspace}
              hiddenSessionIds={hiddenSessionIds}
              skills={snapshot.skills}
              memories={memories}
              mcpServers={snapshot.mcpServers}
              pluginPanels={snapshot.pluginPanels ?? []}
              requestedPluginPanelId={requestedSidebarPanelId}
              onClearRequestedPluginPanel={() => setRequestedSidebarPanelId(null)}
              onPluginAction={(act) => handlePluginAction(act)}
              onSendText={(txt) => void handleSend(txt)}
              onRefreshState={() => void refreshState()}
              isRunning={activeIsRunning}
              onOpenAddProject={() => setProjectModalOpen(true)}
              onCreateSession={(opts) => void handleCreateSession(opts)}
              onSwitchSession={(id, wsId) => void handleSwitchSession(id, wsId)}
              onHideSession={(id) => {
                void (async () => {
                  try {
                    await guiApi.trashSession(id);
                    await refreshState();
                  } catch (err) {
                    setErrorBanner(err instanceof Error ? err.message : String(err));
                  }
                })();
              }}
              onRestoreSession={(id) => {
                void (async () => {
                  try {
                    await guiApi.restoreSession(id);
                    await refreshState();
                  } catch (err) {
                    setErrorBanner(err instanceof Error ? err.message : String(err));
                  }
                })();
              }}
              onRestoreHiddenSessions={() => {
                void (async () => {
                  try {
                    await guiApi.restoreAllTrashedSessions();
                    await refreshState();
                  } catch (err) {
                    setErrorBanner(err instanceof Error ? err.message : String(err));
                  }
                })();
              }}
              onEmptyTrash={async () => {
                try {
                  await guiApi.emptyTrash();
                  await refreshState();
                } catch (err) {
                  setErrorBanner(err instanceof Error ? err.message : String(err));
                }
              }}
              onDeleteSession={async (id) => {
                try {
                  await guiApi.deleteSession(id);
                  await refreshState();
                } catch (err) {
                  setErrorBanner(err instanceof Error ? err.message : String(err));
                }
              }}
              onDeleteProject={async (workspaceId) => {
                try {
                  await guiApi.deleteWorkspace(workspaceId);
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
              reorganizingMemories={reorganizingMemories}
              onReorganizeMemories={() => void handleReorganizeMemories()}
              reconnectingMcp={reconnectingMcp}
              onReconnectMcp={(name) => void handleReconnectMcp(name)}
            />
          )}

          <main className={`canvas-pane${switchingTarget ? " is-switching" : ""}`}>
            <MessageList
              uiMessages={uiMessages}
              sessionId={activeSessionId}
              messages={snapshot?.messages ?? []}
              draft={activeDraft}
              liveTools={activeLiveTools}
              liveSubAgents={activeLiveSubAgents}
              pendingApprovals={activePendingApprovals}
              pendingQuestions={activePendingQuestions}
              pendingInteractiveUIs={activePendingInteractiveUIs}
              pendingSteers={activePendingSteers}
              pendingBreaker={activePendingBreaker}
              onAnswerQuestion={(id, response) => void handleAnswerQuestion(id, response)}
              onSubmitInteractiveUI={(id, response) => handleSubmitInteractiveUI(id, response)}
              onContinueBreaker={(id) => {
                dismissBreaker(id);
                void handleSend(uiMessages.messageList.breakerContinuePrompt);
              }}
              onTerminateBreaker={(id) => {
                dismissBreaker(id);
                if (activeIsRunning) {
                  void handleAbort();
                }
              }}
              notices={notices}
              isRunning={activeIsRunning}
              hasMoreHistory={Boolean(snapshot?.hasMoreHistory)}
              loadingHistory={loadingHistory}
              onLoadMoreHistory={() => void handleLoadMoreHistory()}
              onStarterPrompt={(prompt) => void handleSend(prompt)}
              onSendText={(text) => void handleSend(text)}
              onResolveApproval={(id, dec, wl) => void handleResolveApproval(id, dec, wl)}
              onInspectSubAgent={(id) => void handleSwitchSession(id)}
            />

            {pluginNotifications.length > 0 && (
              <div className="plugin-toast-stack" role="status" aria-live="polite">
                {pluginNotifications.map((n) => {
                  const text = n.messageI18n?.[locale] ?? n.message;
                  const dismissThis = () => {
                    setPluginNotifications((prev) => prev.filter((item) => item.id !== n.id));
                    void guiApi.dismissPluginNotification(n.id).catch(() => {});
                  };
                  return (
                    <div key={n.id} className={`plugin-toast level-${n.level}`}>
                      <span className="plugin-toast-text" title={text}>
                        {text}
                      </span>
                      <div className="plugin-toast-actions">
                        {(n.actions ?? []).map((act) => {
                          const actLabel = act.labelI18n?.[locale] ?? act.label;
                          const variantClass =
                            act.variant === "primary"
                              ? "btn-primary"
                              : act.variant === "danger"
                                ? "btn-danger"
                                : "";
                          return (
                            <button
                              key={act.id}
                              type="button"
                              className={`btn ${variantClass} plugin-toast-btn`}
                              disabled={act.kind === "prompt" && activeIsRunning}
                              onClick={() => handlePluginAction(act, dismissThis)}
                            >
                              {actLabel}
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          className="icon-btn compact-icon-btn"
                          title={uiMessages.common.dismiss}
                          aria-label={uiMessages.common.dismiss}
                          onClick={dismissThis}
                        >
                          <CloseIcon size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {errorBanner && (
              <div className="error-toast" role="alert">
                <span>{errorBanner}</span>
                <button
                  type="button"
                  className="icon-btn compact-icon-btn"
                  title={uiMessages.common.dismiss}
                  aria-label={uiMessages.common.dismiss}
                  onClick={() => setErrorBanner(null)}
                >
                  <CloseIcon size={13} />
                </button>
              </div>
            )}

            {snapshot && snapshot.session && (
              <Composer
                locale={locale}
                sessionId={activeSessionId}
                messages={uiMessages}
                value={composerValue}
                onChange={setComposerValue}
                isRunning={activeIsRunning}
                provider={snapshot.session.provider}
                model={snapshot.session.model}
                models={snapshot.models}
                thinkingLevel={snapshot.thinkingLevel}
                permissionMode={snapshot.permissionMode}
                contextUsage={snapshot.contextUsage}
                refreshingModels={refreshingModels}
                onSend={(text, images, files) => void handleSend(text, images, files)}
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

          {inspectorOpen && snapshot && snapshot.session && (
            <Inspector
              locale={locale}
              messages={uiMessages}
              conversationMessages={snapshot.messages}
              session={snapshot.session}
              workspaceRoot={snapshot.workspaceRoot}
              providerDisplayName={snapshot.providerDisplayName}
              todos={snapshot.todos ?? []}
              backgroundProcesses={snapshot.backgroundProcesses ?? []}
              checkpoints={snapshot.checkpoints ?? []}
              subagents={snapshot.subagents}
              tools={snapshot.tools}
              pluginPanels={snapshot.pluginPanels ?? []}
              requestedPluginPanelId={requestedInspectorPanelId}
              onClearRequestedPluginPanel={() => setRequestedInspectorPanelId(null)}
              onPluginAction={(act) => handlePluginAction(act)}
              onSendText={(txt) => void handleSend(txt)}
              onRefreshState={() => void refreshState()}
              activeWorktree={snapshot.activeWorktree ?? null}
              temporaryExternalPaths={snapshot.temporaryExternalPaths ?? []}
              isRunning={activeIsRunning}
              compacting={compacting}
              onCompact={() => void handleCompact()}
              onStopBackgroundProcess={async (id) => {
                try {
                  const res = await guiApi.stopBackgroundProcess(id, snapshot.session?.sessionId);
                  setSnapshot((prev) =>
                    prev ? { ...prev, backgroundProcesses: res.backgroundProcesses } : prev,
                  );
                } catch (err) {
                  setErrorBanner(err instanceof Error ? err.message : String(err));
                }
              }}
              onUndoCheckpoint={async (checkpointId) => {
                try {
                  await guiApi.undoCheckpoint(checkpointId, snapshot.session?.sessionId);
                  await refreshState();
                } catch (err) {
                  setErrorBanner(err instanceof Error ? err.message : String(err));
                }
              }}
              onClearCheckpoints={async (checkpointId) => {
                try {
                  await guiApi.clearCheckpoints(checkpointId, snapshot.session?.sessionId);
                  await refreshState();
                } catch (err) {
                  setErrorBanner(err instanceof Error ? err.message : String(err));
                }
              }}
              onSwitchSession={(id) => void handleSwitchSession(id)}
              onMergeWorktree={handleMergeWorktree}
              onRemoveWorktree={handleRemoveWorktree}
              onAddExternalPath={handleAddExternalPath}
              onRemoveExternalPath={handleRemoveExternalPath}
            />
          )}
        </div>
      )}

      {modalPluginPanelId &&
        (() => {
          const modalPanel = (snapshot?.pluginPanels ?? []).find(
            (p) => p.id === modalPluginPanelId,
          );
          if (!modalPanel) return null;
          const modalTitle = modalPanel.titleI18n?.[locale] ?? modalPanel.title;
          return (
            <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={modalTitle}>
              <button
                type="button"
                className="modal-backdrop-dismiss"
                aria-label={uiMessages.common.dismiss}
                onClick={() => setModalPluginPanelId(null)}
              />
              <div className="modal-card plugin-panel-modal">
                <div className="modal-header">
                  <h3 className="modal-title">{modalTitle}</h3>
                  <button
                    type="button"
                    className="icon-btn compact-icon-btn"
                    title={uiMessages.common.dismiss}
                    aria-label={uiMessages.common.dismiss}
                    onClick={() => setModalPluginPanelId(null)}
                  >
                    <CloseIcon size={14} />
                  </button>
                </div>
                <div className="plugin-panel-modal-body">
                  <PluginPanelView
                    panel={modalPanel}
                    locale={locale}
                    messages={uiMessages}
                    isRunning={activeIsRunning}
                    onAction={(act) => handlePluginAction(act, () => setModalPluginPanelId(null))}
                    onSendText={(txt) => {
                      setModalPluginPanelId(null);
                      void handleSend(txt);
                    }}
                    onStateRefresh={() => void refreshState()}
                  />
                </div>
              </div>
            </div>
          );
        })()}

      <SettingsModal
        open={settingsOpen}
        locale={locale}
        onClose={() => setSettingsOpen(false)}
        onSaved={async (nextLocale) => {
          if (nextLocale && nextLocale !== locale) {
            setLocale(nextLocale);
            saveStoredLocale(nextLocale);
          }
          await refreshState();
        }}
      />
    </div>
  );
}
