import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { guiApi } from "../api/client";
import {
  type ListedModel,
  type SlashSuggestion,
  THINKING_LEVELS,
  type ThinkingLevel,
} from "../types";
import { RefreshIcon, SendIcon, StopIcon } from "./Icons";

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  isRunning: boolean;
  provider: string;
  model: string;
  providers: string[];
  models: ListedModel[];
  thinkingLevel: ThinkingLevel;
  refreshingModels: boolean;
  onSend: (text: string) => void;
  onSteer: (text: string) => void;
  onFollowUp: (text: string) => void;
  onAbort: () => void;
  onSelectModel: (provider: string, model: string) => void;
  onRefreshRemoteModels: () => void;
  onSelectThinking: (level: ThinkingLevel) => void;
}

export function Composer({
  value,
  onChange,
  isRunning,
  provider,
  model,
  providers,
  models,
  thinkingLevel,
  refreshingModels,
  onSend,
  onSteer,
  onFollowUp,
  onAbort,
  onSelectModel,
  onRefreshRemoteModels,
  onSelectThinking,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [suggestions, setSuggestions] = useState<SlashSuggestion[]>([]);
  const [totalMatched, setTotalMatched] = useState(0);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [selectionMoved, setSelectionMoved] = useState(false);
  const [paletteDismissed, setPaletteDismissed] = useState(false);

  // Auto-resize textarea cleanly
  // biome-ignore lint/correctness/useExhaustiveDependencies: recompute height when input changes
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [value]);

  // Fetch live slash hints when input starts with "/"
  useEffect(() => {
    if (!value.startsWith("/") || value.includes("\n")) {
      setSuggestions([]);
      setTotalMatched(0);
      setSelectionMoved(false);
      setPaletteDismissed(false);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      void guiApi
        .getSlashHints(value)
        .then((res) => {
          if (cancelled) return;
          setSuggestions(res.items);
          setTotalMatched(res.totalMatched);
          setSelectedIdx(0);
          setSelectionMoved(false);
        })
        .catch(() => {
          if (!cancelled) {
            setSuggestions([]);
            setTotalMatched(0);
          }
        });
    }, 45);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [value]);

  const showPalette = !paletteDismissed && value.startsWith("/") && suggestions.length > 0;

  const applySuggestion = (item: SlashSuggestion) => {
    onChange(item.completion);
    setSelectionMoved(false);
    setPaletteDismissed(false);
    textareaRef.current?.focus();
  };

  const handleSubmit = (overrideText?: string) => {
    const trimmed = (overrideText ?? value).trim();
    if (!trimmed) return;
    if (isRunning && !trimmed.startsWith("/")) {
      onFollowUp(trimmed);
    } else {
      onSend(trimmed);
    }
    onChange("");
    setSelectionMoved(false);
    setPaletteDismissed(false);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (showPalette) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIdx((idx) => (idx + 1) % suggestions.length);
        setSelectionMoved(true);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIdx((idx) => (idx - 1 + suggestions.length) % suggestions.length);
        setSelectionMoved(true);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        const hit = suggestions[selectedIdx] ?? suggestions[0];
        if (hit) applySuggestion(hit);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setPaletteDismissed(true);
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (showPalette) {
        const hit = suggestions[selectedIdx] ?? suggestions[0];
        const trimmed = value.trim();
        if (hit) {
          const hitCmd = hit.completion.trim();
          const isExactTyped =
            trimmed.toLowerCase() === hitCmd.toLowerCase() ||
            trimmed.toLowerCase() === hit.label.trim().toLowerCase();
          const hasCustomArgs =
            trimmed.includes(" ") && !hitCmd.toLowerCase().startsWith(trimmed.toLowerCase());
          const shouldApply = selectionMoved || (!isExactTyped && !hasCustomArgs);

          if (shouldApply) {
            if (hit.requiresArg) {
              applySuggestion(hit);
              return;
            }
            handleSubmit(hitCmd);
            return;
          }
        }
      }
      handleSubmit();
    }
  };

  // Ensure current provider/model is always selectable in dropdown
  const currentValue = `${provider}::${model}`;
  const modelOptions = [...models];
  if (!modelOptions.some((m) => m.provider === provider && m.id === model)) {
    modelOptions.unshift({
      provider,
      id: model,
      source: "config",
    });
  }

  return (
    <div className="composer-dock">
      <div className="composer-wrap">
        {showPalette && (
          <div className="slash-palette" role="listbox" aria-label="Slash command suggestions">
            <div className="slash-palette-head">
              <span>Commands ({totalMatched})</span>
              <span>Tab to complete · Esc to hide</span>
            </div>
            <div className="slash-palette-list">
              {suggestions.map((item, idx) => (
                <button
                  key={item.label}
                  type="button"
                  role="option"
                  aria-selected={idx === selectedIdx}
                  className={`slash-item${idx === selectedIdx ? " selected" : ""}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applySuggestion(item);
                  }}
                >
                  <span className="slash-item-cmd">
                    {item.label}
                    {item.usage && <span className="slash-item-usage">{item.usage}</span>}
                  </span>
                  <span className="slash-item-desc">{item.description}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="composer-box">
          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={1}
            placeholder={
              isRunning
                ? "Type to steer or queue a follow-up..."
                : "Ask ateam anything, or type / for commands..."
            }
            value={value}
            onChange={(e) => {
              onChange(e.target.value);
              setPaletteDismissed(false);
            }}
            onKeyDown={handleKeyDown}
          />

          <div className="composer-footer">
            <div className="composer-controls">
              <select
                className="control-select mono"
                aria-label="Active model"
                value={currentValue}
                onChange={(e) => {
                  const [nextProvider, ...rest] = e.target.value.split("::");
                  const nextModel = rest.join("::");
                  if (nextProvider && nextModel) {
                    onSelectModel(nextProvider, nextModel);
                  }
                }}
              >
                {providers.map((prov) => {
                  const group = modelOptions.filter((m) => m.provider === prov);
                  if (group.length === 0) return null;
                  return (
                    <optgroup key={prov} label={prov}>
                      {group.map((m) => (
                        <option key={`${m.provider}::${m.id}`} value={`${m.provider}::${m.id}`}>
                          {m.id}
                          {m.source === "remote" ? " (remote)" : ""}
                        </option>
                      ))}
                    </optgroup>
                  );
                })}
              </select>

              <button
                type="button"
                className="icon-btn"
                title="Refresh remote models from provider API"
                disabled={refreshingModels}
                onClick={onRefreshRemoteModels}
              >
                <RefreshIcon size={14} />
              </button>

              <select
                className="control-select"
                aria-label="Thinking level"
                value={thinkingLevel}
                onChange={(e) => onSelectThinking(e.target.value as ThinkingLevel)}
              >
                {THINKING_LEVELS.map((lvl) => (
                  <option key={lvl} value={lvl}>
                    Thinking: {lvl}
                  </option>
                ))}
              </select>
            </div>

            <div className="composer-actions">
              {isRunning ? (
                <>
                  <button
                    type="button"
                    className="btn"
                    disabled={!value.trim()}
                    onClick={() => {
                      const trimmed = value.trim();
                      if (!trimmed) return;
                      onSteer(trimmed);
                      onChange("");
                    }}
                  >
                    Steer
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={!value.trim()}
                    onClick={() => {
                      const trimmed = value.trim();
                      if (!trimmed) return;
                      onFollowUp(trimmed);
                      onChange("");
                    }}
                  >
                    Follow-up
                  </button>
                  <button type="button" className="btn btn-danger" onClick={onAbort}>
                    <StopIcon size={13} />
                    <span>Stop</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!value.trim()}
                  onClick={() => handleSubmit()}
                >
                  <SendIcon size={14} />
                  <span>Send</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
