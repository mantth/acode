import { useCallback, useEffect, useState } from "react";
import { guiApi } from "../api/client";
import type { GuiMessages } from "../i18n";
import type { DirectoryListing, WorkspaceRecord } from "../types";
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  FolderIcon,
  FolderOpenIcon,
} from "./Icons";

interface WorkspaceSwitcherProps {
  messages: GuiMessages;
  workspaceRoot: string;
  workspaces: WorkspaceRecord[];
  canSwitch: boolean;
  activeWorktreeBranch?: string | null;
  modalOpen?: boolean;
  onModalOpenChange?: (open: boolean) => void;
  onSwitchWorkspace: (workspaceRoot: string) => Promise<void>;
}

function basenameOfPath(fullPath: string): string {
  const parts = fullPath.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] ?? fullPath;
}

export function WorkspaceSwitcher({
  messages,
  workspaceRoot,
  workspaces,
  canSwitch,
  activeWorktreeBranch,
  modalOpen,
  onModalOpenChange,
  onSwitchWorkspace,
}: WorkspaceSwitcherProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = modalOpen ?? internalOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      setInternalOpen(next);
      onModalOpenChange?.(next);
    },
    [onModalOpenChange],
  );
  const [pathInput, setPathInput] = useState(workspaceRoot);
  const [browsing, setBrowsing] = useState(false);
  const [dirListing, setDirListing] = useState<DirectoryListing | null>(null);
  const [loadingDir, setLoadingDir] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const t = messages.topbar;

  useEffect(() => {
    setPathInput(workspaceRoot);
  }, [workspaceRoot]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !switching) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, switching, setOpen]);

  const loadDirectory = async (targetPath?: string) => {
    setLoadingDir(true);
    setError(null);
    try {
      const listing = await guiApi.listDirectories(targetPath);
      setDirListing(listing);
      setPathInput(listing.currentPath);
      setBrowsing(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDir(false);
    }
  };

  const handleSelectWorkspace = async (targetPath: string) => {
    const trimmed = targetPath.trim();
    if (!trimmed || switching) return;
    setSwitching(true);
    setError(null);
    try {
      await onSwitchWorkspace(trimmed);
      setOpen(false);
      setBrowsing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSwitching(false);
    }
  };

  if (!canSwitch) {
    return (
      <span className="workspace-pill" title={workspaceRoot}>
        <FolderIcon size={12} />
        <span>{basenameOfPath(workspaceRoot)}</span>
        {activeWorktreeBranch && <span className="pill accent mono">{activeWorktreeBranch}</span>}
      </span>
    );
  }

  return (
    <>
      <button
        type="button"
        className="workspace-pill workspace-pill-btn"
        title={`${t.switchWorkspaceTitle}: ${workspaceRoot}`}
        onClick={() => {
          setError(null);
          setPathInput(workspaceRoot);
          setBrowsing(false);
          setOpen(true);
        }}
      >
        <FolderIcon size={12} />
        <span>{basenameOfPath(workspaceRoot)}</span>
        {activeWorktreeBranch && <span className="pill accent mono">{activeWorktreeBranch}</span>}
        <ChevronDownIcon size={12} />
      </button>

      {open && (
        <div className="modal-backdrop">
          <button
            type="button"
            className="modal-backdrop-dismiss"
            aria-label={messages.common.dismiss}
            disabled={switching}
            onClick={() => setOpen(false)}
          />
          <div
            className="workspace-modal"
            role="dialog"
            aria-modal="true"
            aria-label={t.workspaceModalTitle}
          >
            <div className="workspace-modal-head">
              <div className="workspace-modal-title">
                <FolderIcon size={15} />
                <span>{t.workspaceModalTitle}</span>
              </div>
              <button
                type="button"
                className="icon-btn"
                disabled={switching}
                aria-label={messages.common.dismiss}
                onClick={() => setOpen(false)}
              >
                <CloseIcon size={15} />
              </button>
            </div>

            {error && (
              <div className="workspace-modal-error" role="alert">
                {error}
              </div>
            )}

            <div className="workspace-modal-section">
              <div className="workspace-section-label">{t.openFolderLabel}</div>
              <div className="workspace-path-row">
                <input
                  type="text"
                  className="workspace-path-input mono"
                  value={pathInput}
                  disabled={switching}
                  placeholder={t.openFolderPlaceholder}
                  onChange={(e) => setPathInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      void handleSelectWorkspace(pathInput);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn icon-only-btn"
                  title={t.browseFolderBtn}
                  aria-label={t.browseFolderBtn}
                  disabled={switching || loadingDir}
                  onClick={() => void loadDirectory(pathInput || workspaceRoot)}
                >
                  <FolderOpenIcon size={14} />
                </button>
                <button
                  type="button"
                  className="btn btn-primary icon-only-btn"
                  title={switching ? t.switchingWorkspace : t.openFolderBtn}
                  aria-label={switching ? t.switchingWorkspace : t.openFolderBtn}
                  disabled={switching || !pathInput.trim()}
                  onClick={() => void handleSelectWorkspace(pathInput)}
                >
                  <CheckIcon size={14} />
                </button>
              </div>
            </div>

            {browsing && dirListing && (
              <div className="workspace-browser">
                <div className="workspace-browser-head">
                  <span className="mono workspace-browser-path" title={dirListing.currentPath}>
                    {dirListing.currentPath}
                  </span>
                  <div className="workspace-browser-actions">
                    {dirListing.parentPath && (
                      <button
                        type="button"
                        className="icon-btn compact-icon-btn"
                        title={t.parentFolderBtn}
                        aria-label={t.parentFolderBtn}
                        disabled={loadingDir || switching}
                        onClick={() => void loadDirectory(dirListing.parentPath ?? undefined)}
                      >
                        <ArrowUpIcon size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-primary icon-only-btn"
                      title={t.selectCurrentFolderBtn}
                      aria-label={t.selectCurrentFolderBtn}
                      disabled={switching}
                      onClick={() => void handleSelectWorkspace(dirListing.currentPath)}
                    >
                      <CheckIcon size={14} />
                    </button>
                  </div>
                </div>
                <div className="workspace-browser-list">
                  {dirListing.dirs.length === 0 ? (
                    <div className="empty-hint">{t.noSubfolders}</div>
                  ) : (
                    dirListing.dirs.map((d) => (
                      <button
                        key={d.path}
                        type="button"
                        className="workspace-dir-item"
                        disabled={loadingDir || switching}
                        onClick={() => void loadDirectory(d.path)}
                      >
                        <FolderIcon size={13} />
                        <span>{d.name}</span>
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}

            <div className="workspace-modal-section">
              <div className="workspace-section-label">{t.recentWorkspaces}</div>
              <div className="workspace-recent-list">
                {workspaces.length === 0 ? (
                  <div className="empty-hint">{t.noRecentWorkspaces}</div>
                ) : (
                  workspaces.map((ws) => {
                    const isCurrent = ws.workspaceRoot === workspaceRoot;
                    return (
                      <button
                        key={ws.workspaceId}
                        type="button"
                        className={`workspace-recent-item${isCurrent ? " active" : ""}`}
                        disabled={switching}
                        onClick={() => void handleSelectWorkspace(ws.workspaceRoot)}
                      >
                        <div className="workspace-recent-main">
                          <span className="workspace-recent-name">
                            {basenameOfPath(ws.workspaceRoot)}
                          </span>
                          <span className="workspace-recent-path mono">{ws.workspaceRoot}</span>
                        </div>
                        {isCurrent && <CheckIcon size={14} />}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
