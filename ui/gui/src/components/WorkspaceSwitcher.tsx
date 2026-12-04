import { useEffect, useState } from "react";
import { guiApi } from "../api/client";
import type { GuiMessages } from "../i18n";
import type { DirectoryListing, WorkspaceRecord } from "../types";
import { CheckIcon, ChevronDownIcon, CloseIcon, FolderIcon } from "./Icons";

interface WorkspaceSwitcherProps {
  messages: GuiMessages;
  workspaceRoot: string;
  workspaces: WorkspaceRecord[];
  canSwitch: boolean;
  isRunning: boolean;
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
  isRunning,
  onSwitchWorkspace,
}: WorkspaceSwitcherProps) {
  const [open, setOpen] = useState(false);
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
  }, [open, switching]);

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
    if (isRunning) {
      setError(t.cannotSwitchWhileRunning);
      return;
    }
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

            {isRunning && <div className="workspace-modal-warn">{t.cannotSwitchWhileRunning}</div>}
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
                  className="btn"
                  disabled={switching || loadingDir}
                  onClick={() => void loadDirectory(pathInput || workspaceRoot)}
                >
                  {t.browseFolderBtn}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={switching || isRunning || !pathInput.trim()}
                  onClick={() => void handleSelectWorkspace(pathInput)}
                >
                  {switching ? t.switchingWorkspace : t.openFolderBtn}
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
                        className="icon-text-btn"
                        disabled={loadingDir || switching}
                        onClick={() => void loadDirectory(dirListing.parentPath ?? undefined)}
                      >
                        {t.parentFolderBtn}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={switching || isRunning}
                      onClick={() => void handleSelectWorkspace(dirListing.currentPath)}
                    >
                      {t.selectCurrentFolderBtn}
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
                        disabled={switching || (isRunning && !isCurrent)}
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
