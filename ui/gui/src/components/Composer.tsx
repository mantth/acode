import {
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { guiApi } from "../api/client";
import type { GuiMessages } from "../i18n";
import {
  type ImageContentBlock,
  type ListedModel,
  type Locale,
  PERMISSION_MODES,
  type PermissionMode,
  type SlashSuggestion,
  THINKING_LEVELS,
  type ThinkingLevel,
} from "../types";
import { RefreshIcon, SendIcon, StopIcon } from "./Icons";

interface AttachedImage extends ImageContentBlock {
  id: string;
}

const MAX_IMAGES = 6;

function readFileAsImage(file: File): Promise<AttachedImage | null> {
  if (!file.type.startsWith("image/")) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      if (commaIdx < 0) {
        resolve(null);
        return;
      }
      const base64 = result.slice(commaIdx + 1);
      if (!base64) {
        resolve(null);
        return;
      }
      resolve({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        type: "image",
        mediaType: file.type || "image/png",
        data: base64,
        filename: file.name || undefined,
      });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

interface ComposerProps {
  locale: Locale;
  messages: GuiMessages;
  value: string;
  onChange: (value: string) => void;
  isRunning: boolean;
  provider: string;
  model: string;
  models: ListedModel[];
  thinkingLevel: ThinkingLevel;
  permissionMode: PermissionMode;
  refreshingModels: boolean;
  onSend: (text: string, images?: ImageContentBlock[]) => void;
  onSteer: (text: string) => void;
  onFollowUp: (text: string) => void;
  onAbort: () => void;
  onSelectModel: (provider: string, model: string) => void;
  onRefreshRemoteModels: () => void;
  onSelectThinking: (level: ThinkingLevel) => void;
  onSelectPermissionMode: (mode: PermissionMode) => void;
}

export function Composer({
  locale,
  messages,
  value,
  onChange,
  isRunning,
  provider,
  model,
  models,
  thinkingLevel,
  permissionMode,
  refreshingModels,
  onSend,
  onSteer,
  onFollowUp,
  onAbort,
  onSelectModel,
  onRefreshRemoteModels,
  onSelectThinking,
  onSelectPermissionMode,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isComposingRef = useRef(false);
  const compositionEndAtRef = useRef(0);

  const [suggestions, setSuggestions] = useState<SlashSuggestion[]>([]);
  const [totalMatched, setTotalMatched] = useState(0);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [selectionMoved, setSelectionMoved] = useState(false);
  const [paletteDismissed, setPaletteDismissed] = useState(false);
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>([]);

  const t = messages.composer;

  const appendImageFiles = async (files: File[]) => {
    const loaded: AttachedImage[] = [];
    for (const file of files) {
      const img = await readFileAsImage(file);
      if (img) loaded.push(img);
    }
    if (loaded.length === 0) return;
    setAttachedImages((prev) => [...prev, ...loaded].slice(0, MAX_IMAGES));
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (files.length > 0) {
      void appendImageFiles(files);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageFiles: File[] = [];
    for (const item of Array.from(items)) {
      if (item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void appendImageFiles(imageFiles);
    }
  };

  // Auto-resize textarea cleanly
  // biome-ignore lint/correctness/useExhaustiveDependencies: recompute height when input changes
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [value]);

  // Fetch live slash hints when input starts with "/" (also refreshes when locale switches)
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
        .getSlashHints(value, locale)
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
  }, [value, locale]);

  const showPalette = !paletteDismissed && value.startsWith("/") && suggestions.length > 0;

  const applySuggestion = (item: SlashSuggestion) => {
    onChange(item.completion);
    setSelectionMoved(false);
    setPaletteDismissed(false);
    textareaRef.current?.focus();
  };

  const handleSubmit = (overrideText?: string) => {
    const trimmed = (overrideText ?? value).trim();
    const imagesToSend: ImageContentBlock[] = attachedImages.map(
      ({ type, mediaType, data, filename }) => ({
        type,
        mediaType,
        data,
        ...(filename ? { filename } : {}),
      }),
    );
    if (!trimmed && imagesToSend.length === 0) return;
    if (isRunning && !trimmed.startsWith("/")) {
      onFollowUp(trimmed || "[image attached]");
    } else {
      onSend(trimmed, imagesToSend.length > 0 ? imagesToSend : undefined);
    }
    onChange("");
    setAttachedImages([]);
    setSelectionMoved(false);
    setPaletteDismissed(false);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Ignore keydown events during IME composition (e.g. Chinese pinyin candidate confirmation).
    // Checking compositionEndAtRef also prevents Safari's post-compositionend Enter from submitting.
    if (
      isComposingRef.current ||
      e.nativeEvent.isComposing ||
      e.keyCode === 229 ||
      (e.key === "Enter" && Date.now() - compositionEndAtRef.current < 30)
    ) {
      return;
    }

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
          <div className="slash-palette" role="listbox" aria-label={t.slashPaletteAria}>
            <div className="slash-palette-head">
              <span>{t.commandsCount(totalMatched)}</span>
              <span>{t.slashPaletteHint}</span>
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
          {attachedImages.length > 0 && (
            <div className="composer-attachments">
              {attachedImages.map((img) => (
                <div key={img.id} className="attachment-chip">
                  <img
                    className="attachment-thumb"
                    src={`data:${img.mediaType};base64,${img.data}`}
                    alt={img.filename ?? t.imageAttachmentAlt}
                  />
                  <button
                    type="button"
                    className="attachment-remove"
                    title={t.removeImageTitle}
                    aria-label={t.removeImageTitle}
                    onClick={() =>
                      setAttachedImages((prev) => prev.filter((item) => item.id !== img.id))
                    }
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={1}
            placeholder={isRunning ? t.placeholderRunning : t.placeholderIdle}
            value={value}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
              compositionEndAtRef.current = Date.now();
            }}
            onChange={(e) => {
              onChange(e.target.value);
              setPaletteDismissed(false);
            }}
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
          />

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            style={{ display: "none" }}
            onChange={handleFileChange}
          />

          <div className="composer-footer">
            <div className="composer-controls">
              <button
                type="button"
                className="icon-btn"
                title={t.attachImageTitle}
                aria-label={t.attachImageTitle}
                disabled={isRunning || attachedImages.length >= MAX_IMAGES}
                onClick={() => fileInputRef.current?.click()}
              >
                <svg
                  width={14}
                  height={14}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.8}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                  <circle cx="8.5" cy="8.5" r="1.5" />
                  <polyline points="21 15 16 10 5 21" />
                </svg>
              </button>

              <select
                className="control-select mono"
                aria-label={t.activeModelAria}
                value={currentValue}
                onChange={(e) => {
                  const [nextProvider, ...rest] = e.target.value.split("::");
                  const nextModel = rest.join("::");
                  if (nextProvider && nextModel) {
                    onSelectModel(nextProvider, nextModel);
                  }
                }}
              >
                {modelOptions.map((m) => (
                  <option key={`${m.provider}::${m.id}`} value={`${m.provider}::${m.id}`}>
                    {m.id}
                    {m.source === "remote" ? t.remoteTag : ""}
                  </option>
                ))}
              </select>

              <button
                type="button"
                className="icon-btn"
                title={t.refreshRemoteModelsTitle}
                disabled={refreshingModels}
                onClick={onRefreshRemoteModels}
              >
                <RefreshIcon size={14} />
              </button>

              <select
                className="control-select"
                aria-label={t.thinkingLevelAria}
                value={thinkingLevel}
                onChange={(e) => onSelectThinking(e.target.value as ThinkingLevel)}
              >
                {THINKING_LEVELS.map((lvl) => (
                  <option key={lvl} value={lvl}>
                    {t.thinkingPrefix} {t.thinkingLabels[lvl]}
                  </option>
                ))}
              </select>

              <select
                className={`control-select perm-mode-${permissionMode}`}
                aria-label={t.permissionModeAria}
                title={t.permissionModeTitles[permissionMode]}
                value={permissionMode}
                onChange={(e) => onSelectPermissionMode(e.target.value as PermissionMode)}
              >
                {PERMISSION_MODES.map((m) => (
                  <option key={m} value={m}>
                    {t.permissionModePrefix} {t.permissionModeLabels[m]}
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
                    {t.steer}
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
                    {t.followUp}
                  </button>
                  <button type="button" className="btn btn-danger" onClick={onAbort}>
                    <StopIcon size={13} />
                    <span>{t.stop}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!value.trim() && attachedImages.length === 0}
                  onClick={() => handleSubmit()}
                >
                  <SendIcon size={14} />
                  <span>{t.send}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
