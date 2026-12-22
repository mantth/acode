import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { GuiMessages } from "../i18n";
import type { InteractiveUIPlacement, InteractiveUIResponse } from "../types";
import {
  AppWindowIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ColumnsIcon,
  CopyIcon,
  FileTextIcon,
} from "./Icons";
import { InteractiveFrame } from "./InteractiveFrame";

export interface InteractiveWidgetCardProps {
  widgetId: string;
  title: string;
  description?: string;
  html: string;
  placement?: InteractiveUIPlacement;
  height?: number;
  waitForResponse?: boolean;
  submitHint?: string;
  /** Non-empty while a blocking `render_ui` call is actively awaiting user submission. */
  pendingUIId?: string;
  /** Status derived from the persisted tool result once settled (for history replay). */
  settledStatus?: "submitted" | "cancelled" | "error";
  uiMessages: GuiMessages;
  isRunning: boolean;
  onSendText: (text: string) => void;
  onSubmitUI?: (id: string, response: InteractiveUIResponse) => Promise<void> | void;
}

export function InteractiveWidgetCard({
  widgetId,
  title,
  description,
  html,
  placement = "inline",
  height,
  waitForResponse = false,
  submitHint,
  pendingUIId,
  settledStatus,
  uiMessages,
  isRunning,
  onSendText,
  onSubmitUI,
}: InteractiveWidgetCardProps) {
  const t = uiMessages.messageList;
  const [collapsed, setCollapsed] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(() => Boolean(pendingUIId && placement === "panel"));
  const [submitting, setSubmitting] = useState(false);

  const isPending = Boolean(pendingUIId);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(html).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  const handleSubmit =
    isPending && pendingUIId && onSubmitUI
      ? async (payload: { data?: unknown; text?: string }) => {
          if (submitting) return;
          setSubmitting(true);
          try {
            await onSubmitUI(pendingUIId, {
              ...(payload.data !== undefined ? { data: payload.data } : {}),
              ...(payload.text ? { text: payload.text } : {}),
            });
            setExpanded(false);
          } finally {
            setSubmitting(false);
          }
        }
      : undefined;

  const handleCancel =
    isPending && pendingUIId && onSubmitUI
      ? () => {
          if (submitting) return;
          setSubmitting(true);
          void Promise.resolve(onSubmitUI(pendingUIId, { cancelled: true })).finally(() => {
            setSubmitting(false);
            setExpanded(false);
          });
        }
      : undefined;

  const renderStatusPill = () => {
    if (isPending) {
      return <span className="pill accent">{t.interactiveUiAwaitingInput}</span>;
    }
    if (waitForResponse && settledStatus === "submitted") {
      return <span className="pill success">{t.interactiveUiSubmitted}</span>;
    }
    if (waitForResponse && settledStatus === "cancelled") {
      return <span className="pill warning">{t.interactiveUiDismissed}</span>;
    }
    return null;
  };

  return (
    <>
      <div
        className={`interactive-ui-card${isPending ? " is-pending" : ""}${collapsed ? " is-collapsed" : ""}`}
      >
        <div className="interactive-ui-header">
          <button
            type="button"
            className="interactive-ui-trigger"
            title={collapsed ? t.interactiveUiExpand : t.interactiveUiCollapse}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed ? <ChevronRightIcon size={14} /> : <ChevronDownIcon size={14} />}
            <AppWindowIcon size={13} />
            <span className="interactive-ui-title" title={title}>
              {title}
            </span>
            {renderStatusPill()}
          </button>

          <div className="interactive-ui-actions">
            <button
              type="button"
              className={`icon-btn compact-icon-btn${showSource ? " is-active" : ""}`}
              title={showSource ? t.interactiveUiPreview : t.interactiveUiViewSource}
              aria-label={showSource ? t.interactiveUiPreview : t.interactiveUiViewSource}
              onClick={() => {
                setCollapsed(false);
                setShowSource((v) => !v);
              }}
            >
              <FileTextIcon size={13} />
            </button>
            <button
              type="button"
              className="icon-btn compact-icon-btn"
              title={copied ? uiMessages.common.copied : uiMessages.common.copy}
              aria-label={copied ? uiMessages.common.copied : uiMessages.common.copy}
              onClick={handleCopy}
            >
              {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            </button>
            <button
              type="button"
              className="icon-btn compact-icon-btn"
              title={t.interactiveUiOpenModal}
              aria-label={t.interactiveUiOpenModal}
              onClick={() => setExpanded(true)}
            >
              <ColumnsIcon size={13} />
            </button>
          </div>
        </div>

        {!collapsed && description && <div className="interactive-ui-desc">{description}</div>}

        {!collapsed && (
          <div className="interactive-ui-body">
            {showSource ? (
              <pre className="interactive-ui-source mono">{html}</pre>
            ) : (
              <InteractiveFrame
                frameId={`inline:${widgetId}`}
                title={title}
                html={html}
                autoResize
                initialHeight={height}
                isRunning={isRunning}
                onSendText={onSendText}
                onSubmit={handleSubmit}
                onCancel={handleCancel}
              />
            )}
          </div>
        )}

        {!collapsed && isPending && (
          <div className="interactive-ui-footer">
            <span className="interactive-ui-hint">{submitHint || t.interactiveUiPendingHint}</span>
            <button
              type="button"
              className="btn"
              disabled={submitting}
              onClick={() => handleCancel?.()}
            >
              {t.interactiveUiDismiss}
            </button>
          </div>
        )}
      </div>

      {expanded &&
        createPortal(
          <div
            className="modal-backdrop interactive-ui-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={title}
          >
            <button
              type="button"
              className="modal-backdrop-dismiss"
              aria-label={uiMessages.common.dismiss}
              onClick={() => setExpanded(false)}
            />
            <div className="modal-card interactive-ui-modal">
              <div className="modal-header">
                <div className="interactive-ui-title-wrap">
                  <AppWindowIcon size={14} />
                  <h3 className="modal-title">{title}</h3>
                  {renderStatusPill()}
                </div>
                <button
                  type="button"
                  className="icon-btn compact-icon-btn"
                  title={uiMessages.common.dismiss}
                  aria-label={uiMessages.common.dismiss}
                  onClick={() => setExpanded(false)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>
              {description && <div className="interactive-ui-desc modal-desc">{description}</div>}
              <div className="interactive-ui-modal-body">
                <InteractiveFrame
                  frameId={`modal:${widgetId}`}
                  title={title}
                  html={html}
                  autoResize={false}
                  className="interactive-ui-modal-iframe"
                  isRunning={isRunning}
                  onSendText={(text) => {
                    setExpanded(false);
                    onSendText(text);
                  }}
                  onSubmit={handleSubmit}
                  onCancel={handleCancel}
                />
              </div>
              {isPending && (
                <div className="interactive-ui-footer">
                  <span className="interactive-ui-hint">
                    {submitHint || t.interactiveUiPendingHint}
                  </span>
                  <button
                    type="button"
                    className="btn"
                    disabled={submitting}
                    onClick={() => handleCancel?.()}
                  >
                    {t.interactiveUiDismiss}
                  </button>
                </div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
