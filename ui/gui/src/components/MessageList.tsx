import { useEffect, useRef, useState } from "react";
import type { GuiMessages } from "../i18n";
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
  uiMessages: GuiMessages;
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
  const [open, setOpen] = useState(Boolean(streaming));

  return (
    <div className="thinking-box">
      <button type="button" className="thinking-trigger" onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
        <SparkleIcon size={13} />
        <span>{streaming ? streamingLabel : doneLabel}</span>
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
  const [open, setOpen] = useState(status === "error");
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

export function MessageList({
  uiMessages,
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
  const t = uiMessages.messageList;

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
          {visibleMessages.map((msg) => {
            if (msg.role === "user") {
              const text = msg.content
                .filter((b) => b.type === "text")
                .map((b) => b.text)
                .join("");
              const images = msg.content.filter((b) => b.type === "image");
              return (
                <div key={msg.id} className="msg-user">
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
                  {text && <div>{text}</div>}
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

            return (
              <div key={msg.id} className="msg-assistant">
                <div className="msg-meta">
                  <span className="msg-meta-model">{msg.model || t.assistantFallback}</span>
                  {msg.usage && (
                    <span className="mono">
                      {t.tokensInOut(
                        msg.usage.inputTokens.toLocaleString(),
                        msg.usage.outputTokens.toLocaleString(),
                      )}
                    </span>
                  )}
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
              </div>
            );
          })}

          {draft && (
            <div className="msg-assistant">
              <div className="msg-meta">
                <span className="msg-meta-model">{draft.model}</span>
                <span className="pill accent">{t.streaming}</span>
              </div>
              {draft.thinking.length > 0 && (
                <ThinkingBlock
                  text={draft.thinking}
                  streaming
                  streamingLabel={t.thinkingStreaming}
                  doneLabel={t.thoughtProcess}
                />
              )}
              {draft.text.length > 0 && (
                <Markdown
                  content={draft.text}
                  copyLabel={uiMessages.common.copy}
                  copiedLabel={uiMessages.common.copied}
                />
              )}
            </div>
          )}

          {liveTools.map((tool) => (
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
                className="btn"
                onClick={() => onInspectSubAgent(sub.subSessionId)}
              >
                {t.inspect}
              </button>
            </div>
          ))}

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
                  className="btn btn-primary"
                  onClick={() => onResolveApproval(item.id, "allow")}
                >
                  {t.allowOnce}
                </button>
                <button
                  type="button"
                  className="btn btn-success"
                  onClick={() => onResolveApproval(item.id, "allow_session")}
                >
                  {t.allowSession}
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => onResolveApproval(item.id, "deny")}
                >
                  {t.deny}
                </button>
              </div>
            </div>
          ))}

          {notices.map((notice) => (
            <div key={notice.id} className="command-card">
              <div className="command-card-head">
                <span className="mono">{notice.command}</span>
                <span>{t.commandOutput}</span>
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
