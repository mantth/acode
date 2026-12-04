import { useEffect, useRef, useState } from "react";
import type {
  AgentMessage,
  CommandNotice,
  LiveSubAgentActivity,
  LiveToolActivity,
  PendingApprovalItem,
  StreamingDraft,
  ToolApprovalDecision,
  ToolCallContentBlock,
  ToolResultContentBlock,
} from "../types";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  LayersIcon,
  ShieldIcon,
  SparkleIcon,
  WrenchIcon,
} from "./Icons";
import { Markdown } from "./Markdown";

interface MessageListProps {
  messages: AgentMessage[];
  draft: StreamingDraft | null;
  liveTools: LiveToolActivity[];
  liveSubAgents: LiveSubAgentActivity[];
  pendingApprovals: PendingApprovalItem[];
  notices: CommandNotice[];
  isRunning: boolean;
  onStarterPrompt: (prompt: string) => void;
  onResolveApproval: (id: string, decision: ToolApprovalDecision) => void;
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

function ThinkingBlock({ text, streaming }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(Boolean(streaming));

  return (
    <div className="thinking-box">
      <button type="button" className="thinking-trigger" onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
        <SparkleIcon size={13} />
        <span>{streaming ? "Thinking..." : "Thought process"}</span>
      </button>
      {open && <div className="thinking-content">{text}</div>}
    </div>
  );
}

function ToolExecutionCard({
  toolName,
  args,
  output,
  status,
  durationMs,
  truncated,
  artifactPath,
}: {
  toolName: string;
  args: Record<string, unknown>;
  output?: string;
  status: "running" | "done" | "error";
  durationMs?: number;
  truncated?: boolean;
  artifactPath?: string;
}) {
  const [open, setOpen] = useState(status === "error");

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
          {truncated && <span className="pill warning">truncated</span>}
          {status === "running" && <span className="pill accent">running</span>}
          {status === "error" && <span className="pill danger">error</span>}
          {typeof durationMs === "number" && <span className="mono">{durationMs}ms</span>}
        </div>
      </button>

      {open && (
        <div className="tool-card-body">
          <div className="tool-section-label">Arguments</div>
          <pre className="tool-pre mono">{JSON.stringify(args, null, 2)}</pre>
          {output !== undefined && (
            <>
              <div className="tool-section-label">
                Output{artifactPath ? ` (full artifact: ${artifactPath})` : ""}
              </div>
              <pre className="tool-pre mono">{output || "(empty output)"}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

const STARTER_PROMPTS = [
  {
    title: "Explore workspace",
    subtitle: "Summarize architecture and key modules",
    prompt: "Inspect this workspace and summarize its architecture, entry points, and key modules.",
  },
  {
    title: "Run diagnostics",
    subtitle: "Check git status and test suite health",
    prompt: "Check the current git status and run tests to verify everything is healthy.",
  },
  {
    title: "Plan a change",
    subtitle: "Draft an implementation plan before editing",
    prompt: "Help me review recent changes and plan the next engineering milestone.",
  },
];

export function MessageList({
  messages,
  draft,
  liveTools,
  liveSubAgents,
  pendingApprovals,
  notices,
  isRunning,
  onStarterPrompt,
  onResolveApproval,
  onInspectSubAgent,
}: MessageListProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);

  // Build map from toolCallId -> ToolResultContentBlock across persisted tool messages
  const toolResultById = new Map<string, ToolResultContentBlock>();
  for (const msg of messages) {
    if (msg.role !== "tool") continue;
    for (const block of msg.content) {
      if (block.type === "tool_result") {
        toolResultById.set(block.toolCallId, block);
      }
    }
  }

  const visibleMessages = messages.filter((m) => m.role === "user" || m.role === "assistant");
  const isEmpty =
    visibleMessages.length === 0 &&
    !draft &&
    liveTools.length === 0 &&
    notices.length === 0 &&
    pendingApprovals.length === 0;

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll smoothly on live stream updates
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [
    visibleMessages.length,
    draft?.text.length,
    draft?.thinking.length,
    liveTools.length,
    pendingApprovals.length,
    notices.length,
  ]);

  return (
    <div className="messages-scroll">
      {isEmpty ? (
        <div className="welcome-state">
          <div className="welcome-badge">ac</div>
          <h1 className="welcome-title">acode</h1>
          <p className="welcome-sub">
            A Simple General-Purpose Agent — type a task or press{" "}
            <code className="md-inline-code">/</code> for commands.
          </p>
          <div className="starter-grid">
            {STARTER_PROMPTS.map((item) => (
              <button
                key={item.title}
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
          {visibleMessages.map((msg) => {
            if (msg.role === "user") {
              const text = msg.content
                .filter((b) => b.type === "text")
                .map((b) => b.text)
                .join("");
              return (
                <div key={msg.id} className="msg-user">
                  {text}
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
              .filter((t) => t.trim().length > 0)
              .join("\n\n");
            const fullText = textBlocks.map((b) => b.text).join("");

            return (
              <div key={msg.id} className="msg-assistant">
                <div className="msg-meta">
                  <span className="msg-meta-model">
                    {msg.provider && msg.model ? `${msg.provider}/${msg.model}` : "assistant"}
                  </span>
                  {msg.usage && (
                    <span className="mono">
                      {msg.usage.inputTokens.toLocaleString()} in ·{" "}
                      {msg.usage.outputTokens.toLocaleString()} out
                    </span>
                  )}
                </div>

                {fullThinking.length > 0 && <ThinkingBlock text={fullThinking} />}

                {fullText.trim().length > 0 && <Markdown content={fullText} />}

                {toolCalls.map((call) => {
                  const res = toolResultById.get(call.id);
                  return (
                    <ToolExecutionCard
                      key={call.id}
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
              </div>
            );
          })}

          {draft && (
            <div className="msg-assistant">
              <div className="msg-meta">
                <span className="msg-meta-model">
                  {draft.provider}/{draft.model}
                </span>
                <span className="pill accent">streaming</span>
              </div>
              {draft.thinking.length > 0 && <ThinkingBlock text={draft.thinking} streaming />}
              {draft.text.length > 0 && <Markdown content={draft.text} />}
            </div>
          )}

          {liveTools.map((tool) => (
            <ToolExecutionCard
              key={`live-${tool.toolCallId}`}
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
                  <span>Sub-Agent: {sub.role}</span>
                  <span className={`pill ${sub.status === "running" ? "accent" : "success"}`}>
                    {sub.status === "running" ? "running" : sub.stopReason || "done"}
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
                className="btn"
                onClick={() => onInspectSubAgent(sub.subSessionId)}
              >
                Inspect
              </button>
            </div>
          ))}

          {pendingApprovals.map((item) => (
            <div key={item.id} className="approval-card" role="alert">
              <div className="approval-head">
                <div className="approval-title">
                  <ShieldIcon size={15} />
                  <span>Approval Required: {item.request.toolName}</span>
                </div>
                <span className="pill warning">{item.request.category}</span>
              </div>
              {item.request.reason && (
                <div className="sidebar-card-desc">{item.request.reason}</div>
              )}
              <pre className="tool-pre mono">{JSON.stringify(item.request.args, null, 2)}</pre>
              <div className="approval-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => onResolveApproval(item.id, "allow")}
                >
                  Allow Once
                </button>
                <button
                  type="button"
                  className="btn btn-success"
                  onClick={() => onResolveApproval(item.id, "allow_session")}
                >
                  Allow for Session
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => onResolveApproval(item.id, "deny")}
                >
                  Deny
                </button>
              </div>
            </div>
          ))}

          {notices.map((notice) => (
            <div key={notice.id} className="command-card">
              <div className="command-card-head">
                <span className="mono">{notice.command}</span>
                <span>command output</span>
              </div>
              <pre className="mono">{notice.lines.join("\n")}</pre>
            </div>
          ))}

          <div ref={bottomRef} />
        </div>
      )}
    </div>
  );
}
