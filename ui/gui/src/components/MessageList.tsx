import type { KeyboardEvent, TouchEvent, WheelEvent } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { GuiMessages } from "../i18n";
import type {
  AgentMessage,
  CommandNotice,
  InteractiveUIPlacement,
  InteractiveUIResponse,
  LiveSubAgentActivity,
  LiveToolActivity,
  MessageFileAttachment,
  PendingApprovalItem,
  PendingInteractiveUIItem,
  PendingQuestionItem,
  StreamingDraft,
  ToolApprovalDecision,
  ToolCallContentBlock,
  ToolResultContentBlock,
  UserQuestionResponse,
} from "../types";
import {
  buildRenderSegments,
  countFailedToolCalls,
  messageNarration,
  tallyToolCalls,
} from "../utils/render-segments";
import { isNearBottom, isScrollAwayIntent } from "../utils/scroll-follow";
import { computeSessionCacheStats, computeSessionSpeedStats } from "../utils/usage";
import {
  AcodeLogo,
  ArrowUpIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CompassIcon,
  EyeIcon,
  FileTextIcon,
  FolderPlusIcon,
  LayersIcon,
  RefreshIcon,
  ShieldCheckIcon,
  ShieldIcon,
  WrenchIcon,
} from "./Icons";
import { InteractiveWidgetCard } from "./InteractiveWidgetCard";
import { Markdown } from "./Markdown";
import { QuestionCard } from "./QuestionCard";

export interface PendingBreakerItem {
  id: string;
  reason: string;
  limit: number;
  steps: number;
  toolCalls: number;
  toolErrors: number;
  summaryText: string;
}

export interface PendingSteerItem {
  id: string;
  text: string;
  createdAt: string;
}

const INTERNAL_USER_MESSAGE_KINDS = new Set(["progress_checkpoint", "empty_response_recovery"]);

interface MessageListProps {
  uiMessages: GuiMessages;
  sessionId: string;
  messages: AgentMessage[];
  draft: StreamingDraft | null;
  liveTools: LiveToolActivity[];
  liveSubAgents: LiveSubAgentActivity[];
  pendingApprovals: PendingApprovalItem[];
  pendingQuestions: PendingQuestionItem[];
  pendingInteractiveUIs?: PendingInteractiveUIItem[];
  pendingSteers?: PendingSteerItem[];
  pendingBreaker?: PendingBreakerItem | null;
  notices: CommandNotice[];
  isRunning: boolean;
  hasMoreHistory?: boolean;
  loadingHistory?: boolean;
  onLoadMoreHistory?: () => void;
  onStarterPrompt: (prompt: string) => void;
  onSendText?: (text: string) => void;
  onResolveApproval: (id: string, decision: ToolApprovalDecision, whitelistPath?: string) => void;
  onAnswerQuestion: (id: string, response: UserQuestionResponse) => void;
  onSubmitInteractiveUI?: (id: string, response: InteractiveUIResponse) => Promise<void> | void;
  onContinueBreaker?: (checkpointId: string) => void;
  onTerminateBreaker?: (checkpointId: string) => void;
  onInspectSubAgent: (sessionId: string) => void;
}

function summarizeArgs(args: Record<string, unknown>): string {
  const keys = Object.keys(args);
  if (keys.length === 0) return "";
  const firstKey = keys[0];
  if (!firstKey) return "";
  const val = args[firstKey];
  const raw = typeof val === "string" ? val : JSON.stringify(val);
  const compact = raw.replace(/\s+/g, " ").trim();
  const clipped = compact.length > 70 ? `${compact.slice(0, 70)}...` : compact;
  return `${firstKey}: ${clipped}`;
}

function ThinkingBlock({
  text,
  streaming,
  streamingLabel,
  doneLabel,
}: {
  text: string;
  streaming?: boolean;
  streamingLabel: string;
  doneLabel: string;
}) {
  // Thinking is collapsed by default — including while it is actively streaming.
  // The user opts in by clicking the trigger. Keep this as pure local state (no
  // effects), so there is no post-render open/close churn and the first painted
  // frame is always the correct collapsed layout.
  const [open, setOpen] = useState(false);

  return (
    <div className="thinking-box">
      <button
        type="button"
        className="thinking-trigger"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
        <BrainIcon size={13} />
        <span>{streaming ? streamingLabel : doneLabel}</span>
        {streaming && <RefreshIcon size={12} className="spin-icon thinking-stream-spin" />}
      </button>
      {open && <div className="thinking-content">{text}</div>}
    </div>
  );
}

function ToolExecutionCard({
  uiMessages,
  toolName,
  args,
  output,
  status,
  durationMs,
  truncated,
  artifactPath,
}: {
  uiMessages: GuiMessages;
  toolName: string;
  args: Record<string, unknown>;
  output?: string;
  status: "running" | "done" | "error";
  durationMs?: number;
  truncated?: boolean;
  artifactPath?: string;
}) {
  const [open, setOpen] = useState(false);
  const t = uiMessages.messageList;

  return (
    <div className="tool-card">
      <button type="button" className="tool-card-head" onClick={() => setOpen((v) => !v)}>
        <div className="tool-card-left">
          {open ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
          <WrenchIcon size={13} />
          <span className="tool-name">{toolName}</span>
          <span className="tool-arg-preview">{summarizeArgs(args)}</span>
        </div>
        <div className="tool-card-right">
          {truncated && <span className="pill warning">{t.toolTruncated}</span>}
          {status === "running" && <span className="pill accent">{t.toolRunning}</span>}
          {status === "error" && <span className="pill danger">{t.toolError}</span>}
          {typeof durationMs === "number" && <span className="mono">{durationMs}ms</span>}
        </div>
      </button>

      {open && (
        <div className="tool-card-body">
          <div className="tool-section-label">{t.toolArguments}</div>
          <pre className="tool-pre mono">{JSON.stringify(args, null, 2)}</pre>
          {output !== undefined && (
            <>
              <div className="tool-section-label">
                {t.toolOutput}
                {artifactPath ? t.toolFullArtifact(artifactPath) : ""}
              </div>
              <pre className="tool-pre mono">{output || t.toolEmptyOutput}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function formatMsgTime(createdAt: string, format: (time: string) => string): string {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return "";
  return format(date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
}

/** Once a running turn exceeds this many tool calls, collapse earlier steps and show only the latest call */
const LIVE_TOOL_COLLAPSE_THRESHOLD = 3;

type ProcessTimelineItem =
  | { kind: "thinking"; key: string; text: string }
  | { kind: "tool_call"; key: string; call: ToolCallContentBlock };

function ToolProcessGroup({
  uiMessages,
  steps,
  toolResultById,
  liveToolById,
  isRunning,
  collapsedByDefault,
}: {
  uiMessages: GuiMessages;
  /** Consecutive tool-calling steps between two prose steps, folded as one group. */
  steps: AgentMessage[];
  toolResultById: Map<string, ToolResultContentBlock>;
  liveToolById: Map<string, LiveToolActivity>;
  isRunning: boolean;
  collapsedByDefault: boolean;
}) {
  const [open, setOpen] = useState(!collapsedByDefault);
  const [showAllWhileLive, setShowAllWhileLive] = useState(false);
  const prevCollapsedRef = useRef(collapsedByDefault);
  const t = uiMessages.messageList;

  useEffect(() => {
    if (!prevCollapsedRef.current && collapsedByDefault) {
      setOpen(false);
      setShowAllWhileLive(false);
    }
    prevCollapsedRef.current = collapsedByDefault;
  }, [collapsedByDefault]);

  // Reasoning and tool calls are the folded process. Prose from these steps is NOT
  // included here: it renders in the outer layer as a `prose` segment, which is
  // what splits groups apart.
  const timelineItems: ProcessTimelineItem[] = [];
  const allToolCalls: ToolCallContentBlock[] = [];

  for (const step of steps) {
    const thinkingBlocks = step.content.filter((b) => b.type === "thinking");
    const toolCalls = step.content.filter((b): b is ToolCallContentBlock => b.type === "tool_call");
    allToolCalls.push(...toolCalls);

    const fullThinking = thinkingBlocks
      .map((b) => b.thinking)
      .filter((txt) => txt.trim().length > 0)
      .join("\n\n");
    if (fullThinking.length > 0) {
      timelineItems.push({ kind: "thinking", key: `${step.id}:thinking`, text: fullThinking });
    }
    for (const call of toolCalls) {
      timelineItems.push({ kind: "tool_call", key: call.id, call });
    }
  }

  // Summary line: per-tool-name breakdown ("read_file \u00d72 bash \u00d71") instead of one
  // opaque total, so a folded group still says what the agent did.
  const callTally = tallyToolCalls(allToolCalls);
  const totalCalls = allToolCalls.length;
  const toolCalls = allToolCalls;
  const liveErrorIds = new Set<string>();
  for (const [id, live] of liveToolById) {
    if (live.status === "error") liveErrorIds.add(id);
  }
  const errorCount = countFailedToolCalls(toolCalls, toolResultById, liveErrorIds);

  // While streaming (not yet collapsed by turn completion): once this step's tool
  // calls exceed LIVE_TOOL_COLLAPSE_THRESHOLD, fold earlier calls away and keep
  // only the latest one visible. Once the turn finishes, `collapsedByDefault`
  // collapses the whole step group.
  const shouldCapLive = !collapsedByDefault && !showAllWhileLive;
  let hiddenCount = 0;
  if (shouldCapLive && totalCalls > LIVE_TOOL_COLLAPSE_THRESHOLD) {
    let lastToolIdx = -1;
    for (let idx = timelineItems.length - 1; idx >= 0; idx--) {
      if (timelineItems[idx]?.kind === "tool_call") {
        lastToolIdx = idx;
        break;
      }
    }
    if (lastToolIdx > 0) {
      hiddenCount = lastToolIdx;
    }
  }
  const displayedItems = hiddenCount > 0 ? timelineItems.slice(hiddenCount) : timelineItems;

  return (
    <div className="tool-group-wrap">
      <div className="tool-group">
        <button type="button" className="tool-group-trigger" onClick={() => setOpen((v) => !v)}>
          {open ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
          <WrenchIcon size={13} />
          <span className="tool-group-label">
            {totalCalls > 0 ? t.toolProcessSummary(callTally, errorCount) : t.stepSummary}
          </span>
          {totalCalls > 0 && (
            <span className="pill tool-group-count">
              {totalCalls === 1 ? t.toolCallCountOne(totalCalls) : t.toolCallCountMany(totalCalls)}
            </span>
          )}
        </button>

        {open && (
          <div className="tool-group-body">
            {hiddenCount > 0 && (
              <button
                type="button"
                className="tool-group-hidden-hint"
                onClick={() => setShowAllWhileLive(true)}
              >
                {t.earlierStepsHidden(hiddenCount)}
              </button>
            )}
            {displayedItems.map((item) => {
              if (item.kind === "thinking") {
                return (
                  <ThinkingBlock
                    key={item.key}
                    text={item.text}
                    streamingLabel={t.thinkingStreaming}
                    doneLabel={t.thoughtProcess}
                  />
                );
              }
              const call = item.call;
              const res = toolResultById.get(call.id);
              const live = liveToolById.get(call.id);
              const status: "running" | "done" | "error" = res
                ? res.isError
                  ? "error"
                  : "done"
                : live
                  ? live.status
                  : isRunning
                    ? "running"
                    : "done";
              return (
                <ToolExecutionCard
                  key={item.key}
                  uiMessages={uiMessages}
                  toolName={call.name}
                  args={call.arguments}
                  output={res?.content ?? live?.output}
                  status={status}
                  durationMs={live?.durationMs}
                  truncated={res?.truncated ?? live?.truncated}
                  artifactPath={res?.artifactPath ?? live?.artifactPath}
                />
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function MessageList({
  uiMessages,
  sessionId,
  messages,
  draft,
  liveTools,
  liveSubAgents,
  pendingApprovals,
  pendingQuestions,
  pendingInteractiveUIs = [],
  pendingSteers = [],
  pendingBreaker = null,
  onAnswerQuestion,
  onSubmitInteractiveUI,
  onContinueBreaker,
  onTerminateBreaker,
  notices,
  isRunning,
  hasMoreHistory = false,
  loadingHistory = false,
  onLoadMoreHistory,
  onStarterPrompt,
  onSendText,
  onResolveApproval,
  onInspectSubAgent,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const prevFirstMsgIdRef = useRef<string | undefined>(undefined);
  const prevLastMsgIdRef = useRef<string | undefined>(undefined);
  const prevSessionIdRef = useRef<string>(sessionId);
  const skipNextAutoScrollRef = useRef(false);
  const lastVisibleCountRef = useRef(0);
  const nearBottomRef = useRef(true);
  const scrollSpyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressScrollSpyUntilRef = useRef(0);
  const t = uiMessages.messageList;

  // Build map from toolCallId -> ToolResultContentBlock across persisted tool messages
  const toolResultById = useMemo(() => {
    const map = new Map<string, ToolResultContentBlock>();
    for (const msg of messages) {
      if (msg.role !== "tool") continue;
      for (const block of msg.content) {
        if (block.type === "tool_result") {
          map.set(block.toolCallId, block);
        }
      }
    }
    return map;
  }, [messages]);

  const visibleMessages = useMemo(
    () =>
      messages.filter(
        (m) =>
          (m.role === "user" && !INTERNAL_USER_MESSAGE_KINDS.has(String(m.metadata?.kind ?? ""))) ||
          m.role === "assistant",
      ),
    [messages],
  );

  const cacheStats = useMemo(() => computeSessionCacheStats(messages), [messages]);
  const speedStats = useMemo(() => computeSessionSpeedStats(messages), [messages]);

  const liveToolById = useMemo(() => {
    const map = new Map<string, LiveToolActivity>();
    for (const lt of liveTools) {
      map.set(lt.toolCallId, lt);
    }
    return map;
  }, [liveTools]);

  const unattachedLiveTools = useMemo(() => {
    if (liveTools.length === 0) return liveTools;
    const renderedToolCallIds = new Set<string>();
    for (const msg of visibleMessages) {
      if (msg.role !== "assistant") continue;
      for (const block of msg.content) {
        if (block.type === "tool_call") {
          renderedToolCallIds.add(block.id);
        }
      }
    }
    const unattached = liveTools.filter((lt) => !renderedToolCallIds.has(lt.toolCallId));
    return unattached.length > LIVE_TOOL_COLLAPSE_THRESHOLD ? unattached.slice(-1) : unattached;
  }, [liveTools, visibleMessages]);

  // The live reasoning trace shown by the bottom status indicator. It stays
  // available for the whole step (not only during the reasoning phase) so the
  // user can expand it after the answer starts streaming in.
  const liveThinking = draft?.thinking.trim() ?? "";
  const isThinking = Boolean(
    isRunning && liveThinking.length > 0 && draft?.text.trim().length === 0,
  );
  // Expansion state is scoped to the current streaming message id, so every new
  // model step starts with its reasoning trace collapsed — no effect needed, and
  // no stale "open" state leaking across steps.
  const [thinkingToggle, setThinkingToggle] = useState<{ messageId?: string; open: boolean }>({
    open: false,
  });
  const thinkingOpen = thinkingToggle.open && thinkingToggle.messageId === draft?.messageId;
  const toggleThinking = () => {
    setThinkingToggle({ messageId: draft?.messageId, open: !thinkingOpen });
  };
  const segments = useMemo(
    () => buildRenderSegments(visibleMessages, isRunning),
    [visibleMessages, isRunning],
  );
  const pendingUIByToolCallId = useMemo(() => {
    const map = new Map<string, PendingInteractiveUIItem>();
    for (const item of pendingInteractiveUIs) {
      if (item.request.toolCallId) {
        map.set(item.request.toolCallId, item);
      }
    }
    return map;
  }, [pendingInteractiveUIs]);
  const unattachedPendingUIs = useMemo(() => {
    if (pendingInteractiveUIs.length === 0) return pendingInteractiveUIs;
    const renderedUiIds = new Set<string>();
    for (const seg of segments) {
      if (seg.kind === "interactive_ui") {
        renderedUiIds.add(seg.call.id);
      }
    }
    return pendingInteractiveUIs.filter(
      (item) => !item.request.toolCallId || !renderedUiIds.has(item.request.toolCallId),
    );
  }, [pendingInteractiveUIs, segments]);
  const userTurns = useMemo(() => {
    const turns: Array<{ id: string; index: number; preview: string }> = [];
    for (const seg of segments) {
      if (
        seg.kind === "message" &&
        seg.msg.role === "user" &&
        seg.msg.metadata?.kind !== "background_task_callback" &&
        seg.msg.metadata?.kind !== "runtime_event"
      ) {
        const displayOverride =
          typeof seg.msg.metadata?.displayText === "string"
            ? seg.msg.metadata.displayText.replace(/\s+/g, " ").trim()
            : null;
        const rawText =
          displayOverride !== null
            ? displayOverride
            : seg.msg.content
                .filter((b) => b.type === "text")
                .map((b) => b.text)
                .join(" ")
                .replace(/\s+/g, " ")
                .trim();
        const attachedNames = Array.isArray(seg.msg.metadata?.attachments)
          ? (seg.msg.metadata.attachments as Array<{ name?: unknown }>)
              .map((a) => (typeof a?.name === "string" ? a.name : ""))
              .filter(Boolean)
          : [];
        const fallback =
          attachedNames.length > 0 ? `[file] ${attachedNames.join(", ")}` : "[image]";
        const sourceText = rawText || fallback;
        const preview = sourceText.length > 72 ? `${sourceText.slice(0, 72)}…` : sourceText;
        turns.push({ id: seg.msg.id, index: turns.length + 1, preview });
      }
    }
    return turns;
  }, [segments]);

  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [expandedBgCallbacks, setExpandedBgCallbacks] = useState<Record<string, boolean>>({});

  const isEmpty =
    visibleMessages.length === 0 &&
    !draft &&
    liveTools.length === 0 &&
    notices.length === 0 &&
    pendingApprovals.length === 0 &&
    pendingQuestions.length === 0 &&
    pendingInteractiveUIs.length === 0 &&
    pendingSteers.length === 0 &&
    !pendingBreaker;

  const firstMessageId = messages[0]?.id;
  const lastMessageId = messages[messages.length - 1]?.id;

  // Preserve viewport scroll offset when older history messages are prepended at the top
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const sameSession = prevSessionIdRef.current === sessionId;
    const didPrepend =
      sameSession &&
      Boolean(prevFirstMsgIdRef.current) &&
      firstMessageId !== prevFirstMsgIdRef.current &&
      lastMessageId === prevLastMsgIdRef.current;

    if (didPrepend && el && prependAnchorRef.current) {
      const delta = el.scrollHeight - prependAnchorRef.current.scrollHeight;
      el.scrollTop = prependAnchorRef.current.scrollTop + delta;
      prependAnchorRef.current = null;
      skipNextAutoScrollRef.current = true;
    } else if (!sameSession) {
      prependAnchorRef.current = null;
      skipNextAutoScrollRef.current = false;
      lastVisibleCountRef.current = 0;
      nearBottomRef.current = true;
    }

    prevSessionIdRef.current = sessionId;
    prevFirstMsgIdRef.current = firstMessageId;
    prevLastMsgIdRef.current = lastMessageId;
  }, [sessionId, firstMessageId, lastMessageId]);

  const updateActiveTurn = () => {
    const el = scrollRef.current;
    if (!el || userTurns.length === 0) return;
    // When pinned at or near the bottom (e.g. during live thinking / tool execution),
    // always highlight the latest turn instead of bouncing back to the previous turn.
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distFromBottom <= 48) {
      const latestId = userTurns[userTurns.length - 1]?.id ?? null;
      setActiveTurnId((prev) => (prev === latestId ? prev : latestId));
      return;
    }
    const nodes = el.querySelectorAll<HTMLElement>("[data-turn-id]");
    if (nodes.length === 0) return;
    const containerTop = el.getBoundingClientRect().top;
    const threshold = containerTop + Math.min(160, el.clientHeight * 0.35);
    let current = nodes[0]?.dataset.turnId ?? null;
    for (const node of nodes) {
      if (node.getBoundingClientRect().top <= threshold) {
        current = node.dataset.turnId ?? current;
      } else {
        break;
      }
    }
    setActiveTurnId((prev) => (prev === current ? prev : current));
  };

  useEffect(() => {
    return () => {
      if (scrollSpyTimerRef.current !== null) {
        clearTimeout(scrollSpyTimerRef.current);
        scrollSpyTimerRef.current = null;
      }
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: coalesce scroll updates via rAF on live stream updates
  useEffect(() => {
    if (skipNextAutoScrollRef.current) {
      skipNextAutoScrollRef.current = false;
      return;
    }
    // A new user message means the user just sent something: always follow it
    // down, even if they had scrolled up before.
    const lastMsg = visibleMessages[visibleMessages.length - 1];
    if (lastMsg?.role === "user" && visibleMessages.length > lastVisibleCountRef.current) {
      nearBottomRef.current = true;
    }
    lastVisibleCountRef.current = visibleMessages.length;

    // Follow the stream only when the user is near the bottom. nearBottomRef
    // is maintained by the scroll handler (user-driven scrolling), NOT by
    // measuring the distance after render — a single large streamed chunk can
    // momentarily push content beyond the threshold before the viewport
    // catches up, which made the follow toggle on/off between updates and
    // caused visible jank ("flicker") while the agent was working.
    if (!nearBottomRef.current) return;
    const frameId = requestAnimationFrame(() => {
      suppressScrollSpyUntilRef.current = performance.now() + 250;
      bottomRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
      if (userTurns.length > 0) {
        const latestId = userTurns[userTurns.length - 1]?.id ?? null;
        setActiveTurnId((prev) => (prev === latestId ? prev : latestId));
      }
    });
    return () => cancelAnimationFrame(frameId);
  }, [
    sessionId,
    visibleMessages.length,
    draft?.text.length,
    draft?.thinking.length,
    liveTools.length,
    pendingApprovals.length,
    pendingSteers.length,
    pendingBreaker?.id,
    notices.length,
  ]);

  const triggerLoadMore = () => {
    if (!hasMoreHistory || loadingHistory || !onLoadMoreHistory) return;
    const el = scrollRef.current;
    if (el) {
      prependAnchorRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
    }
    onLoadMoreHistory();
  };

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (el.scrollTop < 100 && hasMoreHistory && !loadingHistory) {
      triggerLoadMore();
    }
    // Track whether the viewport is near the bottom. This is updated on EVERY
    // scroll event — including ones that arrive inside the programmatic
    // follow-scroll suppression window. Suppressing it there was the bug behind
    // "I cannot scroll up while the agent is thinking": the user's upward
    // gesture was ignored, `nearBottomRef` stayed true, and the very next
    // thinking delta scrolled the transcript back to the bottom.
    nearBottomRef.current = isNearBottom(el);
    // Only the turn-spy bookkeeping is suppressed for programmatic scrolls, so
    // the follow-scroll does not flip the highlighted turn.
    if (performance.now() < suppressScrollSpyUntilRef.current) return;
    if (scrollSpyTimerRef.current !== null) {
      clearTimeout(scrollSpyTimerRef.current);
    }
    scrollSpyTimerRef.current = setTimeout(() => {
      scrollSpyTimerRef.current = null;
      if (performance.now() < suppressScrollSpyUntilRef.current) return;
      updateActiveTurn();
    }, 120);
  };

  // User-driven scroll intent. A wheel/touch/key gesture that points away from
  // the bottom detaches the transcript from the live stream immediately, before
  // any layout change or scroll event has had a chance to run. Without this the
  // stream keeps winning the race against the user's gesture.
  const detachIfScrollingAway = (gesture: { deltaY?: number; key?: string }) => {
    const el = scrollRef.current;
    if (!el) return;
    if (isScrollAwayIntent(gesture, el)) nearBottomRef.current = false;
  };

  const handleScrollIntent = (e: WheelEvent<HTMLDivElement> | TouchEvent<HTMLDivElement>) => {
    detachIfScrollingAway("deltaY" in e ? { deltaY: e.deltaY } : {});
  };

  const handleScrollKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    detachIfScrollingAway({ key: e.key });
  };

  const jumpToTurn = (turnId: string) => {
    const el = scrollRef.current;
    if (!el) return;
    const target = el.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(turnId)}"]`);
    if (target) {
      if (scrollSpyTimerRef.current !== null) {
        clearTimeout(scrollSpyTimerRef.current);
        scrollSpyTimerRef.current = null;
      }
      suppressScrollSpyUntilRef.current = performance.now() + 600;
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      setActiveTurnId(turnId);
    }
  };

  return (
    <div className="messages-viewport">
      <div
        ref={scrollRef}
        className="messages-scroll"
        role="log"
        aria-label={t.transcriptAria}
        onScroll={handleScroll}
        onWheel={handleScrollIntent}
        onTouchMove={handleScrollIntent}
        onKeyDown={handleScrollKeyDown}
      >
        {isEmpty ? (
          <div className="welcome-state">
            <AcodeLogo size={48} className="welcome-logo" />
            <h1 className="welcome-title">acode</h1>
            <p className="welcome-sub">
              {t.welcomeSubtitlePrefix}
              <code className="md-inline-code">/</code>
              {t.welcomeSubtitleSuffix}
            </p>
            <div className="starter-grid">
              {t.starterPrompts.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="starter-card"
                  onClick={() => onStarterPrompt(item.prompt)}
                >
                  <strong>{item.title}</strong>
                  <span>{item.subtitle}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="messages-column">
            {hasMoreHistory && (
              <div className="history-load-bar">
                <button
                  type="button"
                  className="icon-btn compact-icon-btn"
                  title={loadingHistory ? t.loadingOlderHistory : t.loadOlderHistoryTitle}
                  aria-label={loadingHistory ? t.loadingOlderHistory : t.loadOlderHistoryTitle}
                  disabled={loadingHistory}
                  onClick={triggerLoadMore}
                >
                  {loadingHistory ? (
                    <RefreshIcon size={14} className="spin-icon" />
                  ) : (
                    <ArrowUpIcon size={14} />
                  )}
                </button>
              </div>
            )}
            {segments.map((seg) => {
              if (seg.kind === "tool_group") {
                return (
                  <ToolProcessGroup
                    key={seg.id}
                    uiMessages={uiMessages}
                    steps={seg.steps}
                    toolResultById={toolResultById}
                    liveToolById={liveToolById}
                    isRunning={isRunning}
                    collapsedByDefault={seg.collapsedByDefault}
                  />
                );
              }

              if (seg.kind === "interactive_ui") {
                const args = seg.call.arguments ?? {};
                const res = toolResultById.get(seg.call.id);
                const pendingItem = pendingUIByToolCallId.get(seg.call.id);
                const inlineHtml =
                  typeof args.html === "string" && args.html.trim() ? args.html : "";
                const pendingHtml =
                  typeof pendingItem?.request.html === "string" && pendingItem.request.html.trim()
                    ? pendingItem.request.html
                    : "";
                const html = inlineHtml || pendingHtml;
                const argFilePath =
                  typeof args.file_path === "string" && args.file_path.trim()
                    ? args.file_path.trim()
                    : undefined;
                const artifactPath =
                  typeof res?.artifactPath === "string" && res.artifactPath.trim()
                    ? res.artifactPath.trim()
                    : undefined;
                const sourcePath =
                  !html && !res?.isError ? (artifactPath ?? argFilePath) : undefined;
                const fallbackSourcePath =
                  sourcePath && argFilePath && argFilePath !== sourcePath ? argFilePath : undefined;

                if ((!html.trim() && !sourcePath) || (res?.isError && !pendingItem)) {
                  return (
                    <ToolExecutionCard
                      key={seg.id}
                      uiMessages={uiMessages}
                      toolName={seg.call.name}
                      args={args}
                      output={res?.content}
                      status={res?.isError ? "error" : "done"}
                      truncated={res?.truncated}
                      artifactPath={res?.artifactPath}
                    />
                  );
                }

                const title =
                  typeof args.title === "string" && args.title.trim()
                    ? args.title.trim()
                    : "Interactive UI";
                const description =
                  typeof args.description === "string" && args.description.trim()
                    ? args.description.trim()
                    : undefined;
                const placement: InteractiveUIPlacement =
                  args.placement === "panel" ? "panel" : "inline";
                const height =
                  typeof args.height === "number" && Number.isFinite(args.height)
                    ? args.height
                    : undefined;
                const waitForResponse = args.wait_for_response === true;
                const submitHint =
                  typeof args.submit_hint === "string" && args.submit_hint.trim()
                    ? args.submit_hint.trim()
                    : undefined;
                const settledStatus: "submitted" | "cancelled" | "error" | undefined = pendingItem
                  ? undefined
                  : res?.isError
                    ? "error"
                    : res && waitForResponse
                      ? /dismissed the interactive ui/i.test(res.content)
                        ? "cancelled"
                        : "submitted"
                      : undefined;

                return (
                  <div key={seg.id} className="msg-assistant msg-interactive-ui">
                    <InteractiveWidgetCard
                      widgetId={seg.call.id}
                      title={title}
                      description={description}
                      html={html}
                      sourcePath={sourcePath}
                      fallbackSourcePath={fallbackSourcePath}
                      sessionId={sessionId}
                      placement={placement}
                      height={height}
                      waitForResponse={waitForResponse}
                      submitHint={submitHint}
                      pendingUIId={pendingItem?.id}
                      settledStatus={settledStatus}
                      uiMessages={uiMessages}
                      isRunning={isRunning}
                      onSendText={onSendText ?? onStarterPrompt}
                      onSubmitUI={onSubmitInteractiveUI}
                    />
                  </div>
                );
              }

              // Prose emitted alongside tool calls: rendered in the outer layer,
              // the tool calls themselves are folded into the following group.
              if (seg.kind === "prose") {
                const text = messageNarration(seg.msg).trim();
                const thinking = seg.msg.content
                  .filter((b) => b.type === "thinking")
                  .map((b) => b.thinking)
                  .filter((txt) => txt.trim().length > 0)
                  .join("\n\n");
                return (
                  <div key={seg.id} className="msg-assistant msg-prose">
                    {thinking.length > 0 && (
                      <ThinkingBlock
                        text={thinking}
                        streamingLabel={t.thinkingStreaming}
                        doneLabel={t.thoughtProcess}
                      />
                    )}
                    <Markdown
                      content={text}
                      copyLabel={uiMessages.common.copy}
                      copiedLabel={uiMessages.common.copied}
                    />
                  </div>
                );
              }

              const msg = seg.msg;
              if (msg.role === "user") {
                const text = msg.content
                  .filter((b) => b.type === "text")
                  .map((b) => b.text)
                  .join("");
                const timeLabel = formatMsgTime(msg.createdAt, t.msgTimestamp);

                if (
                  msg.metadata?.kind === "background_task_callback" ||
                  msg.metadata?.kind === "runtime_event"
                ) {
                  const tasks = Array.isArray(msg.metadata.tasks)
                    ? (msg.metadata.tasks as Array<Record<string, unknown>>)
                    : [];
                  const taskCount =
                    typeof msg.metadata.count === "number" ? msg.metadata.count : tasks.length || 1;
                  const taskId = String(msg.metadata.taskId ?? tasks[0]?.taskId ?? "");
                  const command =
                    typeof msg.metadata.command === "string"
                      ? msg.metadata.command
                      : taskCount > 1
                        ? tasks
                            .map((item) => String(item.taskId ?? item.id ?? ""))
                            .filter(Boolean)
                            .join(", ")
                        : "";
                  const succeeded =
                    taskCount > 1
                      ? tasks.every((item) => item.succeeded !== false)
                      : Boolean(msg.metadata.succeeded);
                  const exitCode =
                    typeof msg.metadata.exitCode === "number" ? msg.metadata.exitCode : null;
                  const exitSignal =
                    typeof msg.metadata.exitSignal === "string" ? msg.metadata.exitSignal : null;
                  const isExpanded = Boolean(expandedBgCallbacks[msg.id]);
                  const summaryLabel =
                    taskCount > 1
                      ? succeeded
                        ? t.bgCallbackCompleted(`${taskCount} tasks`)
                        : t.bgCallbackFailed(`${taskCount} tasks`, exitCode, exitSignal)
                      : succeeded
                        ? t.bgCallbackCompleted(taskId)
                        : t.bgCallbackFailed(taskId, exitCode, exitSignal);
                  return (
                    <div
                      key={msg.id}
                      className={`bg-callback-bar${succeeded ? " is-done" : " is-failed"}`}
                    >
                      <button
                        type="button"
                        className="bg-callback-trigger"
                        title={t.bgCallbackToggleTitle}
                        aria-expanded={isExpanded}
                        onClick={() =>
                          setExpandedBgCallbacks((prev) => ({
                            ...prev,
                            [msg.id]: !prev[msg.id],
                          }))
                        }
                      >
                        <span className="bg-callback-icon" aria-hidden="true">
                          {succeeded ? <CheckIcon size={12} /> : <CloseIcon size={12} />}
                        </span>
                        <span className="bg-callback-label">{summaryLabel}</span>
                        {command && (
                          <span className="bg-callback-cmd mono" title={command}>
                            {command}
                          </span>
                        )}
                        <span className="bg-callback-time">{timeLabel}</span>
                        <span className="bg-callback-chevron" aria-hidden="true">
                          {isExpanded ? (
                            <ChevronDownIcon size={12} />
                          ) : (
                            <ChevronRightIcon size={12} />
                          )}
                        </span>
                      </button>
                      {isExpanded && text && <pre className="bg-callback-detail mono">{text}</pre>}
                    </div>
                  );
                }

                const images = msg.content.filter((b) => b.type === "image");
                const fileAttachments: MessageFileAttachment[] = Array.isArray(
                  msg.metadata?.attachments,
                )
                  ? (msg.metadata.attachments as unknown[]).filter(
                      (item): item is MessageFileAttachment =>
                        Boolean(item) &&
                        typeof item === "object" &&
                        typeof (item as Record<string, unknown>).name === "string" &&
                        typeof (item as Record<string, unknown>).path === "string",
                    )
                  : [];
                const displayText =
                  typeof msg.metadata?.displayText === "string" ? msg.metadata.displayText : text;
                const formatFileSize = (size: number) => {
                  if (!Number.isFinite(size) || size < 0) return "";
                  if (size < 1024) return `${size} B`;
                  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
                  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
                };
                const isSteer = Boolean(msg.metadata?.steering);
                return (
                  <div key={msg.id} data-turn-id={msg.id} className="msg-user-row">
                    <div className={`msg-user${isSteer ? " msg-user-steer" : ""}`}>
                      {isSteer && (
                        <div className="steer-badge applied">
                          <CompassIcon size={12} />
                          <span>{t.steerAppliedBadge}</span>
                        </div>
                      )}
                      {images.length > 0 && (
                        <div className="msg-images">
                          {images.map((img) => (
                            <img
                              key={`${img.mediaType}-${img.data.slice(0, 24)}`}
                              className="msg-image-thumb"
                              src={`data:${img.mediaType};base64,${img.data}`}
                              alt={img.filename ?? uiMessages.composer.imageAttachmentAlt}
                            />
                          ))}
                        </div>
                      )}
                      {fileAttachments.length > 0 && (
                        <div className="msg-attachments">
                          {fileAttachments.map((file) => (
                            <div
                              key={`${file.path}-${file.name}`}
                              className="msg-file-chip"
                              title={file.path}
                            >
                              <FileTextIcon size={13} />
                              <span className="msg-file-name">{file.name}</span>
                              {typeof file.size === "number" && (
                                <span className="msg-file-size mono">
                                  {formatFileSize(file.size)}
                                </span>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                      {displayText && <div>{displayText}</div>}
                    </div>
                    <div className="msg-time">{timeLabel}</div>
                  </div>
                );
              }

              const thinkingBlocks = msg.content.filter((b) => b.type === "thinking");
              const textBlocks = msg.content.filter((b) => b.type === "text");
              const toolCalls = msg.content.filter(
                (b): b is ToolCallContentBlock => b.type === "tool_call",
              );
              const fullThinking = thinkingBlocks
                .map((b) => b.thinking)
                .filter((txt) => txt.trim().length > 0)
                .join("\n\n");
              const fullText = textBlocks.map((b) => b.text).join("");

              const turnCache = cacheStats.byAssistantMessageId.get(msg.id);
              const turnSpeed = speedStats.get(msg.id);
              const cachePillClass =
                turnCache && turnCache.hitRate >= 0.5
                  ? "pill success"
                  : turnCache && turnCache.hitRate > 0
                    ? "pill accent"
                    : "pill";

              return (
                <div key={msg.id} className="msg-assistant">
                  <div className="msg-meta">
                    <span className="msg-meta-model">{msg.model || t.assistantFallback}</span>
                    <span className="msg-time">{formatMsgTime(msg.createdAt, t.msgTimestamp)}</span>
                  </div>

                  {fullThinking.length > 0 && (
                    <ThinkingBlock
                      text={fullThinking}
                      streamingLabel={t.thinkingStreaming}
                      doneLabel={t.thoughtProcess}
                    />
                  )}

                  {fullText.trim().length > 0 && (
                    <Markdown
                      content={fullText}
                      copyLabel={uiMessages.common.copy}
                      copiedLabel={uiMessages.common.copied}
                    />
                  )}

                  {toolCalls.map((call) => {
                    const res = toolResultById.get(call.id);
                    return (
                      <ToolExecutionCard
                        key={call.id}
                        uiMessages={uiMessages}
                        toolName={call.name}
                        args={call.arguments}
                        output={res?.content}
                        status={
                          res ? (res.isError ? "error" : "done") : isRunning ? "running" : "done"
                        }
                        truncated={res?.truncated}
                        artifactPath={res?.artifactPath}
                      />
                    );
                  })}

                  {(msg.usage || turnCache || turnSpeed) && (
                    <div className="msg-meta msg-footer-meta">
                      {msg.usage && (
                        <span className="mono">
                          {t.tokensInOut(
                            msg.usage.inputTokens.toLocaleString(),
                            msg.usage.outputTokens.toLocaleString(),
                          )}
                        </span>
                      )}
                      {turnCache && (
                        <span
                          className={`${cachePillClass} mono`}
                          title={t.cacheHitTooltip(
                            turnCache.cacheReadTokens.toLocaleString(),
                            turnCache.totalPromptTokens.toLocaleString(),
                            turnCache.cacheWriteTokens > 0
                              ? turnCache.cacheWriteTokens.toLocaleString()
                              : undefined,
                          )}
                        >
                          {t.cacheHitBadge(turnCache.hitRateLabel)}
                        </span>
                      )}
                      {turnSpeed && (
                        <span
                          className="pill mono"
                          title={t.tokenSpeedTooltip(
                            turnSpeed.outputTokens.toLocaleString(),
                            (turnSpeed.durationMs / 1000).toFixed(1),
                            turnSpeed.speedLabel,
                          )}
                        >
                          {turnSpeed.speedLabel}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {/* Skip the empty draft block between model steps: each step ends with
                message_end (draft removed) and the next step starts a fresh empty
                draft. Rendering that empty shell for one or two frames before the
                first text delta arrives made the transcript visibly flicker while
                the agent was working. Only mount the block once there is actual
                text to show.

                Streaming thinking is intentionally NOT rendered here: the live
                reasoning state is surfaced by the bottom status indicator
                ("Thinking…"), so the transcript tail stays free of the collapsed
                thinking shell. Persisted thinking blocks stay reachable through
                the turn's "Thought process" disclosure and the tool group. */}
            {draft && draft.text.length > 0 && (
              <div className="msg-assistant">
                <div className="msg-meta">
                  <span className="msg-meta-model">{draft.model}</span>
                  <span className="pill accent">{t.streaming}</span>
                </div>
                <Markdown
                  content={draft.text}
                  copyLabel={uiMessages.common.copy}
                  copiedLabel={uiMessages.common.copied}
                />
              </div>
            )}

            {unattachedLiveTools.map((tool) => (
              <ToolExecutionCard
                key={`live-${tool.toolCallId}`}
                uiMessages={uiMessages}
                toolName={tool.toolName}
                args={tool.args}
                output={tool.output}
                status={tool.status}
                durationMs={tool.durationMs}
                truncated={tool.truncated}
                artifactPath={tool.artifactPath}
              />
            ))}

            {liveSubAgents.map((sub) => (
              <div key={sub.subSessionId} className="subagent-card">
                <div className="subagent-card-info">
                  <div className="subagent-card-title">
                    <LayersIcon size={14} />
                    <span>
                      {t.subAgentPrefix} {sub.role}
                    </span>
                    <span className={`pill ${sub.status === "running" ? "accent" : "success"}`}>
                      {sub.status === "running"
                        ? t.subAgentRunning
                        : sub.stopReason || t.subAgentDone}
                    </span>
                    <span className="mono">{sub.model}</span>
                    {typeof sub.durationMs === "number" && (
                      <span className="mono">{sub.durationMs}ms</span>
                    )}
                  </div>
                  <div className="subagent-card-task">{sub.task}</div>
                </div>
                <button
                  type="button"
                  className="btn icon-only-btn"
                  title={t.inspect}
                  aria-label={t.inspect}
                  onClick={() => onInspectSubAgent(sub.subSessionId)}
                >
                  <EyeIcon size={14} />
                </button>
              </div>
            ))}

            {pendingSteers.map((steer) => (
              <div key={steer.id} className="msg-user-row steer-pending-row" role="status">
                <div className="msg-user msg-user-steer steer-pending">
                  <div className="steer-badge pending">
                    <CompassIcon size={12} />
                    <span>{t.steerPendingBadge}</span>
                  </div>
                  <div>{steer.text}</div>
                </div>
                <div className="msg-time">{t.steerPendingHint}</div>
              </div>
            ))}

            {pendingQuestions.map((item) => (
              <QuestionCard key={item.id} item={item} messages={t} onAnswer={onAnswerQuestion} />
            ))}

            {unattachedPendingUIs.map((item) => (
              <div key={item.id} className="msg-assistant msg-interactive-ui">
                <InteractiveWidgetCard
                  widgetId={item.request.toolCallId ?? item.id}
                  title={item.request.title}
                  description={item.request.description}
                  html={item.request.html}
                  placement={item.request.placement}
                  height={item.request.height}
                  waitForResponse={item.request.waitForResponse}
                  submitHint={item.request.submitHint}
                  pendingUIId={item.id}
                  uiMessages={uiMessages}
                  isRunning={isRunning}
                  onSendText={onSendText ?? onStarterPrompt}
                  onSubmitUI={onSubmitInteractiveUI}
                />
              </div>
            ))}

            {pendingBreaker &&
              (() => {
                const reasonInfo = t.breakerReason(pendingBreaker.reason, pendingBreaker.limit);
                return (
                  <div key={pendingBreaker.id} className="approval-card" role="alert">
                    <div className="approval-head">
                      <div className="approval-title">
                        <ShieldIcon size={15} />
                        <span>{t.breakerTitle}</span>
                      </div>
                      <span className="pill warning">{reasonInfo.badge}</span>
                    </div>
                    <div className="sidebar-card-desc">{reasonInfo.description}</div>
                    <div className="breaker-stats">
                      {t.breakerStats(
                        pendingBreaker.steps,
                        pendingBreaker.toolCalls,
                        pendingBreaker.toolErrors,
                      )}
                    </div>
                    {pendingBreaker.summaryText && (
                      <details className="breaker-details">
                        <summary>{t.breakerDetails}</summary>
                        <pre className="tool-pre mono">{pendingBreaker.summaryText}</pre>
                      </details>
                    )}
                    <div className="approval-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => onContinueBreaker?.(pendingBreaker.id)}
                      >
                        <CheckIcon size={14} />
                        <span>{t.breakerContinue}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => onTerminateBreaker?.(pendingBreaker.id)}
                      >
                        <CloseIcon size={14} />
                        <span>{t.breakerTerminate}</span>
                      </button>
                    </div>
                  </div>
                );
              })()}

            {pendingApprovals.map((item) => (
              <div key={item.id} className="approval-card" role="alert">
                <div className="approval-head">
                  <div className="approval-title">
                    <ShieldIcon size={15} />
                    <span>{t.approvalRequired(item.request.toolName)}</span>
                  </div>
                  <span className="pill warning">{item.request.category}</span>
                </div>
                {item.request.reason && (
                  <div className="sidebar-card-desc">{item.request.reason}</div>
                )}
                {item.request.previewDiff ? (
                  <div className="diff-preview mono">
                    {item.request.previewDiff
                      .split("\n")
                      .map((line, lineNo) => ({
                        key: `${item.id}:L${lineNo}:${line.slice(0, 24)}`,
                        line,
                        cls:
                          line.startsWith("+++") || line.startsWith("---")
                            ? "diff-line diff-line-meta"
                            : line.startsWith("@@")
                              ? "diff-line diff-line-hunk"
                              : line.startsWith("+")
                                ? "diff-line diff-line-add"
                                : line.startsWith("-")
                                  ? "diff-line diff-line-del"
                                  : "diff-line",
                      }))
                      .map((entry) => (
                        <div key={entry.key} className={entry.cls}>
                          {entry.line || " "}
                        </div>
                      ))}
                  </div>
                ) : (
                  <pre className="tool-pre mono">{JSON.stringify(item.request.args, null, 2)}</pre>
                )}
                <div className="approval-actions">
                  <button
                    type="button"
                    className="btn btn-primary icon-only-btn"
                    title={t.allowOnce}
                    aria-label={t.allowOnce}
                    onClick={() => onResolveApproval(item.id, "allow")}
                  >
                    <CheckIcon size={14} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-success icon-only-btn"
                    title={t.allowSession}
                    aria-label={t.allowSession}
                    onClick={() => onResolveApproval(item.id, "allow_session")}
                  >
                    <ShieldCheckIcon size={14} />
                  </button>
                  {item.request.reason?.startsWith("Outside workspace") &&
                    typeof item.request.args.path === "string" &&
                    item.request.args.path.trim().length > 0 && (
                      <button
                        type="button"
                        className="btn btn-success icon-only-btn"
                        title={`${t.allowAndWhitelistDir}: ${item.request.args.path}`}
                        aria-label={t.allowAndWhitelistDir}
                        onClick={() => {
                          const raw = String(item.request.args.path ?? "").trim();
                          if (raw) {
                            onResolveApproval(item.id, "allow_session", raw);
                          }
                        }}
                      >
                        <FolderPlusIcon size={14} />
                      </button>
                    )}
                  <button
                    type="button"
                    className="btn btn-danger icon-only-btn"
                    title={t.deny}
                    aria-label={t.deny}
                    onClick={() => onResolveApproval(item.id, "deny")}
                  >
                    <CloseIcon size={14} />
                  </button>
                </div>
              </div>
            ))}

            {notices.map((notice) => {
              const isNoticeRunning = notice.status === "running";
              const isNoticeError = notice.status === "error";
              return (
                <div
                  key={notice.id}
                  className={`command-card${isNoticeRunning ? " is-running" : ""}${isNoticeError ? " is-error" : ""}`}
                  aria-busy={isNoticeRunning || undefined}
                >
                  <div className="command-card-head">
                    <span className="command-card-cmd mono">
                      {isNoticeRunning && <RefreshIcon size={12} className="spin-icon" />}
                      <span>{notice.command}</span>
                    </span>
                    {isNoticeRunning ? (
                      <span className="pill accent">{t.commandRunning}</span>
                    ) : isNoticeError ? (
                      <span className="pill danger">{t.commandError}</span>
                    ) : (
                      <span>{t.commandOutput}</span>
                    )}
                  </div>
                  {isNoticeRunning && (
                    <div className="command-progress-track" aria-hidden="true">
                      <div className="command-progress-bar" />
                    </div>
                  )}
                  <pre className="mono">{notice.lines.join("\n")}</pre>
                </div>
              );
            })}

            {isRunning && (
              <div className="agent-status" aria-live="polite" aria-busy="true">
                {liveThinking ? (
                  <button
                    type="button"
                    className="agent-status-trigger"
                    aria-expanded={thinkingOpen}
                    onClick={toggleThinking}
                  >
                    <span className="agent-working-icon" aria-hidden="true">
                      {isThinking ? (
                        <BrainIcon size={14} className="agent-thinking-spark" />
                      ) : (
                        <RefreshIcon size={14} className="spin-icon" />
                      )}
                    </span>
                    <span className="agent-working-label">
                      {isThinking ? t.agentThinking : t.agentWorking}
                    </span>
                    {thinkingOpen ? (
                      <ChevronDownIcon size={12} className="agent-status-chevron" />
                    ) : (
                      <ChevronRightIcon size={12} className="agent-status-chevron" />
                    )}
                  </button>
                ) : (
                  <div className="agent-status-row">
                    <span className="agent-working-icon" aria-hidden="true">
                      <RefreshIcon size={14} className="spin-icon" />
                    </span>
                    <span className="agent-working-label">{t.agentWorking}</span>
                  </div>
                )}
                {thinkingOpen && liveThinking && (
                  <div className="thinking-content agent-status-thinking">{liveThinking}</div>
                )}
              </div>
            )}

            <div ref={bottomRef} />
          </div>
        )}
      </div>

      {userTurns.length >= 2 && (
        <nav className="turn-jump-rail" aria-label={uiMessages.inspector.jumpRailAria}>
          {userTurns.map((turn) => {
            const isActive = (activeTurnId ?? userTurns[userTurns.length - 1]?.id) === turn.id;
            return (
              <button
                key={turn.id}
                type="button"
                className={`turn-jump-btn${isActive ? " active" : ""}`}
                title={`#${turn.index} · ${turn.preview}`}
                aria-label={uiMessages.inspector.jumpToTurn(turn.index)}
                aria-current={isActive ? "step" : undefined}
                onClick={() => jumpToTurn(turn.id)}
              >
                <span className="turn-jump-indicator" />
              </button>
            );
          })}
        </nav>
      )}
    </div>
  );
}
