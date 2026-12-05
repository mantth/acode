import { useState } from "react";
import type { GuiMessages } from "../i18n";
import type { MemoryRecord } from "../types";
import { memoryCategoryLabel } from "../utils/memory";
import { CloseIcon, CopyIcon, TrashIcon } from "./Icons";
import { Markdown } from "./Markdown";

type Messages = GuiMessages["sidebar"];

/** Rough preview length: memories are long-form, so the card must show only a teaser. */
const PREVIEW_CHARS = 160;
const PREVIEW_LINES = 4;

/** Strips Markdown noise so a preview reads as prose rather than as syntax. */
function toPlainPreview(content: string): string {
  return content
    .replace(/\r\n/g, "\n")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

interface MemoryListProps {
  messages: Messages;
  memories: MemoryRecord[];
  onDeleteMemory: (id: string) => void;
}

/**
 * Compact memory list for the sidebar.
 *
 * Memories are the longest content the sidebar shows (they are paragraphs of Markdown), so
 * rendering them inline produced an unreadable wall of text. Cards now show a bounded teaser
 * and open a dialog with the full, properly formatted content on demand.
 */
export function MemoryList({ messages, memories, onDeleteMemory }: MemoryListProps) {
  const [openMemory, setOpenMemory] = useState<MemoryRecord | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleCopy = (memory: MemoryRecord) => {
    void navigator.clipboard?.writeText(memory.content).then(() => {
      setCopiedId(memory.id);
      setTimeout(() => setCopiedId((current) => (current === memory.id ? null : current)), 1600);
    });
  };

  return (
    <>
      {memories.map((memory) => {
        const preview = toPlainPreview(memory.content);
        const isLong = preview.length > PREVIEW_CHARS || preview.split("\n").length > PREVIEW_LINES;

        return (
          <div key={memory.id} className="memory-card">
            <div className="memory-card-head">
              <span className="pill pill-scope">{memory.scope}</span>
              {memory.category && (
                <span className="pill pill-category">
                  {memoryCategoryLabel(memory.category, messages.memoryCategoryLabels)}
                </span>
              )}
              <div className="memory-card-actions">
                <button
                  type="button"
                  className="icon-btn compact-icon-btn"
                  title={messages.deleteMemoryTitle}
                  aria-label={messages.deleteMemoryTitle}
                  onClick={() => onDeleteMemory(memory.id)}
                >
                  <TrashIcon size={12} />
                </button>
              </div>
            </div>

            <button
              type="button"
              className="memory-card-preview"
              onClick={() => setOpenMemory(memory)}
              aria-label={messages.viewMemoryFull}
            >
              <span className="memory-card-text" style={{ WebkitLineClamp: PREVIEW_LINES }}>
                {preview || memory.content}
              </span>
              {isLong && <span className="memory-card-more">{messages.viewMemoryFull}</span>}
            </button>
          </div>
        );
      })}

      {openMemory && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={messages.memoryDetailTitle}
        >
          <button
            type="button"
            className="modal-backdrop-dismiss"
            aria-label={messages.closeBtn}
            onClick={() => setOpenMemory(null)}
          />
          <div className="modal-card memory-modal-card">
            <div className="modal-header">
              <h3 className="modal-title">{messages.memoryDetailTitle}</h3>
              <div className="memory-modal-actions">
                <span className="pill pill-scope">{openMemory.scope}</span>
                {openMemory.category && (
                  <span className="pill pill-category">
                    {memoryCategoryLabel(openMemory.category, messages.memoryCategoryLabels)}
                  </span>
                )}
                <button
                  type="button"
                  className="icon-btn compact-icon-btn"
                  title={copiedId === openMemory.id ? messages.copiedBtn : messages.copyBtn}
                  aria-label={messages.copyBtn}
                  onClick={() => handleCopy(openMemory)}
                >
                  <CopyIcon size={13} />
                </button>
                <button
                  type="button"
                  className="icon-btn compact-icon-btn"
                  title={messages.closeBtn}
                  aria-label={messages.closeBtn}
                  onClick={() => setOpenMemory(null)}
                >
                  <CloseIcon size={14} />
                </button>
              </div>
            </div>
            <div className="modal-body memory-modal-body">
              <Markdown
                content={openMemory.content}
                copyLabel={messages.copyBtn}
                copiedLabel={messages.copiedBtn}
              />
            </div>
            <div className="memory-modal-footer">
              <span>{openMemory.createdAt}</span>
              {openMemory.importance !== undefined && (
                <span>{messages.importanceLabel(openMemory.importance)}</span>
              )}
              {openMemory.tags.length > 0 && (
                <span className="memory-modal-tags">
                  {openMemory.tags.map((tag) => (
                    <span key={tag} className="pill pill-tag">
                      {tag}
                    </span>
                  ))}
                </span>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
