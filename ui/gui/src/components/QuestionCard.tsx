import { useEffect, useRef, useState } from "react";
import type { GuiMessages } from "../i18n";
import type { PendingQuestionItem, UserQuestionResponse } from "../types";
import { CloseIcon } from "./Icons";

export interface QuestionCardProps {
  item: PendingQuestionItem;
  messages: GuiMessages["messageList"];
  /** True while the answer POST is in flight (disables the controls). */
  submitting?: boolean;
  onAnswer: (id: string, response: UserQuestionResponse) => void;
}

/**
 * Inline card for an `ask_question` tool call: one click on a recommended option or a
 * typed custom answer. Rendered at the end of the transcript alongside approval cards
 * while the tool call stays blocked waiting for the answer.
 */
export function QuestionCard({ item, messages, submitting, onAnswer }: QuestionCardProps) {
  const { request } = item;
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const title = request.header ?? messages.questionTitle;

  useEffect(() => {
    if (request.allowFreeform) {
      inputRef.current?.focus();
    }
  }, [request.allowFreeform]);

  const submitText = () => {
    const value = text.trim();
    if (!value || submitting) return;
    onAnswer(item.id, { selected: [], text: value });
  };

  return (
    <section
      className="question-card"
      aria-label={title}
      aria-live="polite"
      aria-busy={submitting || undefined}
    >
      <div className="question-head">
        <div className="question-title" title={title}>
          <span className="question-mark" aria-hidden="true">
            ?
          </span>
          <span>{title}</span>
        </div>
        <button
          type="button"
          className="icon-btn compact-icon-btn"
          title={messages.questionSkip}
          aria-label={messages.questionSkip}
          disabled={submitting}
          onClick={() => onAnswer(item.id, { selected: [], cancelled: true })}
        >
          <CloseIcon size={14} />
        </button>
      </div>

      <div className="question-body">{request.question}</div>

      {request.options.length > 0 && (
        <div className="question-options">
          {request.options.map((option) => (
            <button
              key={option.value}
              type="button"
              className="question-option"
              title={option.description ?? option.label}
              disabled={submitting}
              onClick={() => onAnswer(item.id, { selected: [option.value] })}
            >
              <span className="question-option-label">{option.label}</span>
              {option.description ? (
                <span className="question-option-desc">{option.description}</span>
              ) : null}
            </button>
          ))}
        </div>
      )}

      {request.allowFreeform && (
        <div className="question-freeform">
          <input
            ref={inputRef}
            className="question-input"
            type="text"
            value={text}
            placeholder={request.placeholder ?? messages.questionFreeformPlaceholder}
            aria-label={messages.questionFreeformPlaceholder}
            disabled={submitting}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submitText();
              }
            }}
          />
          <button
            type="button"
            className="btn btn-primary"
            disabled={submitting || text.trim().length === 0}
            onClick={submitText}
          >
            {messages.questionSubmit}
          </button>
        </div>
      )}

      <div className="question-foot">
        <span className="question-hint">
          {request.allowFreeform ? messages.questionHintFreeform : messages.questionHintOptions}
        </span>
        <button
          type="button"
          className="btn-secondary question-skip-btn"
          disabled={submitting}
          onClick={() => onAnswer(item.id, { selected: [], cancelled: true })}
        >
          {messages.questionSkip}
        </button>
      </div>
    </section>
  );
}
