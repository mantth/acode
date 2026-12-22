import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { guiApi } from "../api/client";
import type { GuiMessages } from "../i18n";
import {
  type ContextUsageInfo,
  type FileMentionItem,
  type ImageContentBlock,
  type ListedModel,
  type Locale,
  PERMISSION_MODES,
  type PermissionMode,
  type PromptFileAttachment,
  type SlashSuggestion,
  THINKING_LEVELS,
  type ThinkingLevel,
} from "../types";
import { FlatSelect } from "./FlatSelect";
import {
  AtSignIcon,
  CheckIcon,
  CompassIcon,
  EyeIcon,
  FileTextIcon,
  FolderIcon,
  PaperclipIcon,
  RefreshIcon,
  SendIcon,
  ShieldCheckIcon,
  ShieldIcon,
  SparkleIcon,
  StopIcon,
  ZapIcon,
} from "./Icons";

interface AttachedImage extends ImageContentBlock {
  id: string;
}

interface AttachedFile extends PromptFileAttachment {
  id: string;
  size: number;
}

interface ActiveAtMention {
  start: number;
  end: number;
  query: string;
}

const MAX_IMAGES = 6;
const MAX_FILES = 10;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

function extractActiveAtMention(text: string, cursor: number): ActiveAtMention | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, safeCursor);
  const atIdx = before.lastIndexOf("@");
  if (atIdx === -1) return null;
  if (atIdx > 0 && !/\s/.test(before[atIdx - 1] ?? "")) {
    return null;
  }
  const query = before.slice(atIdx + 1);
  if (/\s/.test(query)) return null;
  return { start: atIdx, end: safeCursor, query };
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsBase64(file: File): Promise<string | null> {
  if (file.size === 0) return Promise.resolve("");
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      if (commaIdx < 0) {
        resolve(null);
        return;
      }
      resolve(result.slice(commaIdx + 1));
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

async function readFileAsImage(file: File): Promise<AttachedImage | null> {
  if (!file.type.startsWith("image/")) return null;
  const base64 = await readFileAsBase64(file);
  if (!base64) return null;
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    type: "image",
    mediaType: file.type || "image/png",
    data: base64,
    filename: file.name || undefined,
  };
}

async function readFileAsAttachment(file: File): Promise<AttachedFile | null> {
  const base64 = await readFileAsBase64(file);
  if (base64 === null) return null;
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: file.name || "attachment",
    mediaType: file.type || "application/octet-stream",
    data: base64,
    size: file.size,
  };
}

interface ComposerProps {
  locale: Locale;
  sessionId?: string;
  messages: GuiMessages;
  value: string;
  onChange: (value: string) => void;
  isRunning: boolean;
  provider: string;
  model: string;
  models: ListedModel[];
  thinkingLevel: ThinkingLevel;
  permissionMode: PermissionMode;
  contextUsage?: ContextUsageInfo | null;
  refreshingModels: boolean;
  onSend: (text: string, images?: ImageContentBlock[], files?: PromptFileAttachment[]) => void;
  onSteer: (text: string) => void;
  onFollowUp: (text: string) => void;
  onAbort: () => void;
  onSelectModel: (provider: string, model: string) => void;
  onRefreshRemoteModels: () => void;
  onSelectThinking: (level: ThinkingLevel) => void;
  onSelectPermissionMode: (mode: PermissionMode) => void;
}

const THINKING_SHORT_BADGE: Record<ThinkingLevel, string> = {
  off: "",
  low: "L",
  medium: "M",
  high: "H",
  xhigh: "X",
};

function PermissionModeIcon({ mode, size = 14 }: { mode: PermissionMode; size?: number }) {
  switch (mode) {
    case "read-only":
      return <EyeIcon size={size} />;
    case "auto-edit":
      return <ShieldCheckIcon size={size} />;
    case "full-auto":
      return <ZapIcon size={size} />;
    default:
      return <ShieldIcon size={size} />;
  }
}

export function Composer({
  locale,
  sessionId,
  messages,
  value,
  onChange,
  isRunning,
  provider,
  model,
  models,
  thinkingLevel,
  permissionMode,
  contextUsage,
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
  const dragDepthRef = useRef(0);

  const [cursorPos, setCursorPos] = useState(value.length);
  const [suggestions, setSuggestions] = useState<SlashSuggestion[]>([]);
  const [totalMatched, setTotalMatched] = useState(0);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [selectionMoved, setSelectionMoved] = useState(false);
  const [paletteDismissed, setPaletteDismissed] = useState(false);

  const [mentionItems, setMentionItems] = useState<FileMentionItem[]>([]);
  const [mentionTotalMatched, setMentionTotalMatched] = useState(0);
  const [mentionSelectedIdx, setMentionSelectedIdx] = useState(0);
  const [mentionLoaded, setMentionLoaded] = useState(false);
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);

  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>([]);
  const [attachedFiles, setAttachedFiles] = useState<AttachedFile[]>([]);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [openMenu, setOpenMenu] = useState<"thinking" | "mode" | null>(null);
  const controlsMenuRef = useRef<HTMLDivElement | null>(null);

  const t = messages.composer;

  useEffect(() => {
    if (!uploadNotice) return;
    const timer = setTimeout(() => setUploadNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [uploadNotice]);

  useEffect(() => {
    if (!openMenu) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (controlsMenuRef.current && !controlsMenuRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const handleKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKey);
    };
  }, [openMenu]);

  const syncCursorFromEl = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    setCursorPos(el.selectionStart ?? el.value.length);
  };

  const activeMention = useMemo(
    () => extractActiveAtMention(value, Math.min(cursorPos, value.length)),
    [value, cursorPos],
  );
  const activeMentionKey = activeMention ? `${activeMention.start}:${activeMention.query}` : null;

  const appendLocalFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setUploadNotice(null);
    const loadedImages: AttachedImage[] = [];
    const loadedFiles: AttachedFile[] = [];
    const oversizedNames: string[] = [];

    for (const file of files) {
      if (file.size > MAX_FILE_BYTES) {
        oversizedNames.push(file.name || "file");
        continue;
      }
      if (file.type.startsWith("image/")) {
        const img = await readFileAsImage(file);
        if (img) loadedImages.push(img);
      } else {
        const attached = await readFileAsAttachment(file);
        if (attached) loadedFiles.push(attached);
      }
    }

    if (loadedImages.length > 0) {
      setAttachedImages((prev) => [...prev, ...loadedImages].slice(0, MAX_IMAGES));
    }
    if (loadedFiles.length > 0) {
      setAttachedFiles((prev) => [...prev, ...loadedFiles].slice(0, MAX_FILES));
    }
    if (oversizedNames.length > 0) {
      setUploadNotice(t.fileTooLargeNotice(oversizedNames.join(", "), 10));
    }
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (files.length > 0) {
      void appendLocalFiles(files);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pastedFiles: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) pastedFiles.push(file);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      void appendLocalFiles(pastedFiles);
    }
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.files || e.dataTransfer.files.length === 0) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragOver(false);
    void appendLocalFiles(Array.from(e.dataTransfer.files));
  };

  // Auto-resize textarea cleanly
  // biome-ignore lint/correctness/useExhaustiveDependencies: recompute height when input changes
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [value]);

  // Fetch live `@` workspace file & folder suggestions
  useEffect(() => {
    if (!activeMention || activeMentionKey === dismissedMentionKey) {
      setMentionItems([]);
      setMentionTotalMatched(0);
      setMentionLoaded(false);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      void guiApi
        .getFileHints(activeMention.query, { sessionId, locale, limit: 15 })
        .then((res) => {
          if (cancelled) return;
          setMentionItems(res.items);
          setMentionTotalMatched(res.totalMatched);
          setMentionSelectedIdx(0);
          setMentionLoaded(true);
        })
        .catch(() => {
          if (!cancelled) {
            setMentionItems([]);
            setMentionTotalMatched(0);
            setMentionLoaded(false);
          }
        });
    }, 45);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeMention, activeMentionKey, dismissedMentionKey, sessionId, locale]);

  // Fetch live slash hints when input starts with "/" and no active `@` mention is open
  useEffect(() => {
    if (!value.startsWith("/") || value.includes("\n") || activeMention) {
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
  }, [value, locale, activeMention]);

  const showMentionPalette =
    Boolean(activeMention) && activeMentionKey !== dismissedMentionKey && mentionLoaded;
  const showSlashPalette =
    !showMentionPalette && !paletteDismissed && value.startsWith("/") && suggestions.length > 0;

  const applySuggestion = (item: SlashSuggestion) => {
    onChange(item.completion);
    setCursorPos(item.completion.length);
    setSelectionMoved(false);
    setPaletteDismissed(false);
    textareaRef.current?.focus();
  };

  const applyMention = (item: FileMentionItem) => {
    if (!activeMention) return;
    const prefix = value.slice(0, activeMention.start);
    const suffix = value.slice(activeMention.end);
    const inserted = `@${item.path} `;
    const nextValue = `${prefix}${inserted}${suffix.replace(/^\s+/, "")}`;
    const nextCursor = prefix.length + inserted.length;
    onChange(nextValue);
    setCursorPos(nextCursor);
    setDismissedMentionKey(null);
    setMentionItems([]);
    setMentionLoaded(false);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const triggerAtMentionButton = () => {
    const el = textareaRef.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? start;
    const before = value.slice(0, start);
    const after = value.slice(end);
    const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
    const inserted = needsLeadingSpace ? " @" : "@";
    const nextValue = `${before}${inserted}${after}`;
    const nextCursor = before.length + inserted.length;
    setDismissedMentionKey(null);
    onChange(nextValue);
    setCursorPos(nextCursor);
    requestAnimationFrame(() => {
      const target = textareaRef.current;
      if (!target) return;
      target.focus();
      target.setSelectionRange(nextCursor, nextCursor);
    });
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
    const filesToSend: PromptFileAttachment[] = attachedFiles.map(
      ({ name, mediaType, data, size }) => ({
        name,
        mediaType,
        data,
        size,
      }),
    );
    if (!trimmed && imagesToSend.length === 0 && filesToSend.length === 0) return;
    if (
      isRunning &&
      !trimmed.startsWith("/") &&
      imagesToSend.length === 0 &&
      filesToSend.length === 0
    ) {
      onFollowUp(trimmed);
    } else {
      onSend(
        trimmed,
        imagesToSend.length > 0 ? imagesToSend : undefined,
        filesToSend.length > 0 ? filesToSend : undefined,
      );
    }
    onChange("");
    setCursorPos(0);
    setAttachedImages([]);
    setAttachedFiles([]);
    setUploadNotice(null);
    setSelectionMoved(false);
    setPaletteDismissed(false);
    setDismissedMentionKey(null);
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

    if (showMentionPalette) {
      if (e.key === "ArrowDown" && mentionItems.length > 0) {
        e.preventDefault();
        setMentionSelectedIdx((idx) => (idx + 1) % mentionItems.length);
        return;
      }
      if (e.key === "ArrowUp" && mentionItems.length > 0) {
        e.preventDefault();
        setMentionSelectedIdx((idx) => (idx - 1 + mentionItems.length) % mentionItems.length);
        return;
      }
      if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && mentionItems.length > 0) {
        e.preventDefault();
        const hit = mentionItems[mentionSelectedIdx] ?? mentionItems[0];
        if (hit) applyMention(hit);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedMentionKey(activeMentionKey);
        return;
      }
    }

    if (showSlashPalette) {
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
      if (showSlashPalette) {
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

  // Only show models belonging to the active provider, ensuring current model is always selectable
  const currentValue = `${provider}::${model}`;
  const modelOptions = models.filter((m) => m.provider === provider);
  if (!modelOptions.some((m) => m.provider === provider && m.id === model)) {
    modelOptions.unshift({
      provider,
      id: model,
      source: "config",
    });
  }

  const hasAttachments = attachedImages.length > 0 || attachedFiles.length > 0;
  const attachmentLimitReached =
    attachedImages.length >= MAX_IMAGES && attachedFiles.length >= MAX_FILES;

  return (
    <div className="composer-dock">
      <div className="composer-wrap">
        {showMentionPalette && (
          <div
            className="slash-palette mention-palette"
            role="listbox"
            aria-label={t.mentionPaletteAria}
          >
            <div className="slash-palette-head">
              <span>{t.mentionsCount(mentionTotalMatched)}</span>
              <span>{t.mentionPaletteHint}</span>
            </div>
            <div className="slash-palette-list">
              {mentionItems.length === 0 ? (
                <div className="mention-empty">{t.mentionNoMatches}</div>
              ) : (
                mentionItems.map((item, idx) => (
                  <button
                    key={item.path}
                    type="button"
                    role="option"
                    aria-selected={idx === mentionSelectedIdx}
                    className={`slash-item mention-item${idx === mentionSelectedIdx ? " selected" : ""}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyMention(item);
                    }}
                  >
                    <span className="mention-item-main">
                      <span
                        className={`mention-item-icon${item.kind === "directory" ? " is-dir" : ""}`}
                        aria-hidden="true"
                      >
                        {item.kind === "directory" ? (
                          <FolderIcon size={13} />
                        ) : (
                          <FileTextIcon size={13} />
                        )}
                      </span>
                      <span className="slash-item-cmd mention-item-path" title={item.path}>
                        {item.label}
                      </span>
                    </span>
                    <span className="slash-item-desc">{item.description}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {showSlashPalette && (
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

        <section
          aria-label={t.send}
          className={`composer-box${isDragOver ? " is-dragover" : ""}`}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {hasAttachments && (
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
                    title={t.removeAttachmentTitle}
                    aria-label={t.removeAttachmentTitle}
                    onClick={() =>
                      setAttachedImages((prev) => prev.filter((item) => item.id !== img.id))
                    }
                  >
                    ×
                  </button>
                </div>
              ))}
              {attachedFiles.map((file) => (
                <div key={file.id} className="attachment-file-chip" title={file.name}>
                  <FileTextIcon size={13} />
                  <span className="attachment-file-name">{file.name}</span>
                  <span className="attachment-file-size mono">{formatByteSize(file.size)}</span>
                  <button
                    type="button"
                    className="attachment-file-remove"
                    title={t.removeAttachmentTitle}
                    aria-label={t.removeAttachmentTitle}
                    onClick={() =>
                      setAttachedFiles((prev) => prev.filter((item) => item.id !== file.id))
                    }
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          {uploadNotice && (
            <div className="composer-upload-notice" role="status">
              {uploadNotice}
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
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              compositionEndAtRef.current = Date.now();
              syncCursorFromEl(e.currentTarget);
            }}
            onChange={(e) => {
              onChange(e.target.value);
              syncCursorFromEl(e.currentTarget);
              setPaletteDismissed(false);
              setDismissedMentionKey(null);
            }}
            onClick={(e) => syncCursorFromEl(e.currentTarget)}
            onKeyUp={(e) => syncCursorFromEl(e.currentTarget)}
            onSelect={(e) => syncCursorFromEl(e.currentTarget)}
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
          />

          <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: "none" }}
            onChange={handleFileChange}
          />

          <div className="composer-footer">
            <div className="composer-controls">
              <button
                type="button"
                className="icon-btn"
                title={t.attachFileTitle}
                aria-label={t.attachFileTitle}
                disabled={attachmentLimitReached}
                onClick={() => fileInputRef.current?.click()}
              >
                <PaperclipIcon size={14} />
              </button>

              <button
                type="button"
                className="icon-btn"
                title={t.mentionFileTitle}
                aria-label={t.mentionFileTitle}
                onClick={triggerAtMentionButton}
              >
                <AtSignIcon size={14} />
              </button>

              <FlatSelect
                size="md"
                placement="top"
                className="control-select mono"
                menuClassName="mono"
                ariaLabel={t.activeModelAria}
                value={currentValue}
                options={modelOptions.map((m) => ({
                  value: `${m.provider}::${m.id}`,
                  label: `${m.id}${m.source === "remote" ? t.remoteTag : ""}`,
                }))}
                onChange={(val) => {
                  const [nextProvider, ...rest] = val.split("::");
                  const nextModel = rest.join("::");
                  if (nextProvider && nextModel) {
                    onSelectModel(nextProvider, nextModel);
                  }
                }}
              />

              <button
                type="button"
                className="icon-btn"
                title={t.refreshRemoteModelsTitle}
                disabled={refreshingModels}
                onClick={onRefreshRemoteModels}
              >
                <RefreshIcon size={14} />
              </button>

              <div ref={controlsMenuRef} className="composer-icon-menus">
                <div className="composer-icon-menu">
                  <button
                    type="button"
                    className={`icon-btn composer-mode-btn${thinkingLevel !== "off" ? " active" : ""}${openMenu === "thinking" ? " menu-open" : ""}`}
                    aria-label={`${t.thinkingLevelAria}: ${t.thinkingLabels[thinkingLevel]}`}
                    aria-haspopup="menu"
                    aria-expanded={openMenu === "thinking"}
                    title={`${t.thinkingPrefix} ${t.thinkingLabels[thinkingLevel]}`}
                    onClick={() => setOpenMenu((cur) => (cur === "thinking" ? null : "thinking"))}
                  >
                    <SparkleIcon size={14} />
                    {THINKING_SHORT_BADGE[thinkingLevel] && (
                      <span className="composer-icon-badge mono">
                        {THINKING_SHORT_BADGE[thinkingLevel]}
                      </span>
                    )}
                  </button>
                  {openMenu === "thinking" && (
                    <div className="composer-popover" role="menu" aria-label={t.thinkingLevelAria}>
                      <div className="composer-popover-title">{t.thinkingLevelAria}</div>
                      {THINKING_LEVELS.map((lvl) => (
                        <button
                          key={lvl}
                          type="button"
                          role="menuitemradio"
                          aria-checked={lvl === thinkingLevel}
                          className={`composer-popover-item${lvl === thinkingLevel ? " selected" : ""}`}
                          onClick={() => {
                            onSelectThinking(lvl);
                            setOpenMenu(null);
                          }}
                        >
                          <span className="composer-popover-item-main">
                            <SparkleIcon size={13} />
                            <span>{t.thinkingLabels[lvl]}</span>
                          </span>
                          {lvl === thinkingLevel && <CheckIcon size={12} />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="composer-icon-menu">
                  <button
                    type="button"
                    className={`icon-btn composer-mode-btn perm-mode-${permissionMode}${openMenu === "mode" ? " menu-open" : ""}`}
                    aria-label={`${t.permissionModeAria}: ${t.permissionModeLabels[permissionMode]}`}
                    aria-haspopup="menu"
                    aria-expanded={openMenu === "mode"}
                    title={`${t.permissionModePrefix} ${t.permissionModeLabels[permissionMode]} — ${t.permissionModeTitles[permissionMode]}`}
                    onClick={() => setOpenMenu((cur) => (cur === "mode" ? null : "mode"))}
                  >
                    <PermissionModeIcon mode={permissionMode} size={14} />
                  </button>
                  {openMenu === "mode" && (
                    <div
                      className="composer-popover composer-popover-wide"
                      role="menu"
                      aria-label={t.permissionModeAria}
                    >
                      <div className="composer-popover-title">{t.permissionModeAria}</div>
                      {PERMISSION_MODES.map((m) => (
                        <button
                          key={m}
                          type="button"
                          role="menuitemradio"
                          aria-checked={m === permissionMode}
                          className={`composer-popover-item perm-mode-${m}${m === permissionMode ? " selected" : ""}`}
                          onClick={() => {
                            onSelectPermissionMode(m);
                            setOpenMenu(null);
                          }}
                        >
                          <span className="composer-popover-item-col">
                            <span className="composer-popover-item-main">
                              <PermissionModeIcon mode={m} size={13} />
                              <span>{t.permissionModeLabels[m]}</span>
                            </span>
                            <span className="composer-popover-item-desc">
                              {t.permissionModeTitles[m]}
                            </span>
                          </span>
                          {m === permissionMode && <CheckIcon size={12} />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="composer-actions">
              {contextUsage &&
                (() => {
                  const ratio = Math.min(1, Math.max(0, contextUsage.usageRatio));
                  const pct = ratio * 100;
                  const pctLabel =
                    pct === 0
                      ? "0%"
                      : pct < 1
                        ? "<1%"
                        : pct >= 100
                          ? "100%"
                          : `${Math.round(pct)}%`;
                  const pctDetail = pct === 0 ? "0%" : pct >= 100 ? "100%" : `${pct.toFixed(1)}%`;
                  const radius = 7.5;
                  const circumference = 2 * Math.PI * radius;
                  const dashOffset = circumference * (1 - ratio);
                  const tone = ratio >= 0.8 ? "danger" : ratio >= 0.6 ? "warning" : "normal";
                  return (
                    <div
                      className={`context-usage-ring tone-${tone}`}
                      role="img"
                      aria-label={t.contextUsageAria(pctDetail)}
                      title={t.contextUsageTooltip(
                        pctDetail,
                        contextUsage.usedTokens.toLocaleString(),
                        contextUsage.contextWindow.toLocaleString(),
                      )}
                    >
                      <svg width={18} height={18} viewBox="0 0 18 18" aria-hidden="true">
                        <circle
                          className="context-usage-track"
                          cx={9}
                          cy={9}
                          r={radius}
                          strokeWidth={2.2}
                          fill="none"
                        />
                        <circle
                          className="context-usage-fill"
                          cx={9}
                          cy={9}
                          r={radius}
                          strokeWidth={2.2}
                          fill="none"
                          strokeDasharray={circumference}
                          strokeDashoffset={dashOffset}
                          strokeLinecap="round"
                          transform="rotate(-90 9 9)"
                        />
                      </svg>
                      <span className="context-usage-pct mono">{pctLabel}</span>
                    </div>
                  );
                })()}
              {isRunning && (
                <button
                  type="button"
                  className="btn icon-only-btn"
                  title={t.steer}
                  aria-label={t.steer}
                  disabled={!value.trim()}
                  onClick={() => {
                    const trimmed = value.trim();
                    if (!trimmed) return;
                    onSteer(trimmed);
                    onChange("");
                    setCursorPos(0);
                  }}
                >
                  <CompassIcon size={14} />
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary icon-only-btn"
                title={isRunning ? `${t.send} (${t.followUp})` : t.send}
                aria-label={isRunning ? `${t.send} (${t.followUp})` : t.send}
                disabled={!value.trim() && !hasAttachments}
                onClick={() => handleSubmit()}
              >
                <SendIcon size={15} />
              </button>
              {isRunning && (
                <button
                  type="button"
                  className="btn btn-danger icon-only-btn"
                  title={t.stop}
                  aria-label={t.stop}
                  onClick={onAbort}
                >
                  <StopIcon size={14} />
                </button>
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
