import { useCallback, useState } from "react";
import { guiApi } from "../api/client";
import type { DirectoryListing, Locale, WorkspaceRecord } from "../types";
import {
  AcodeLogo,
  ArrowUpIcon,
  FolderIcon,
  FolderPlusIcon,
  SettingsIcon,
  ShieldCheckIcon,
} from "./Icons";

interface WorkspaceTrustScreenProps {
  locale: Locale;
  workspaces: WorkspaceRecord[];
  onTrustedWorkspace: () => Promise<void>;
  onOpenSettings: () => void;
}

export function WorkspaceTrustScreen({
  locale,
  workspaces,
  onTrustedWorkspace,
  onOpenSettings,
}: WorkspaceTrustScreenProps) {
  const isZh = locale === "zh";
  const [pathInput, setPathInput] = useState("");
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadDir = useCallback(async (target?: string) => {
    setBrowsing(true);
    setError(null);
    try {
      const res = await guiApi.listDirectories(target);
      setListing(res);
      setPathInput(res.currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBrowsing(false);
    }
  }, []);

  const handleTrustAndOpen = async (targetPath: string) => {
    const trimmed = targetPath.trim();
    if (!trimmed || opening) return;
    setOpening(true);
    setError(null);
    try {
      await guiApi.switchWorkspace(trimmed);
      await onTrustedWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="trust-screen">
      <div className="trust-card">
        <div className="trust-hero">
          <AcodeLogo size={48} />
          <h2 className="trust-title">{isZh ? "信任并打开工作区" : "Trust & Open a Workspace"}</h2>
          <p className="trust-subtitle">
            {isZh
              ? "acode 不会自动将当前启动目录作为工作空间。请手动选择并信任目标目录后初始化工作区与会话。"
              : "acode does not auto-initialize the launch directory as a workspace. Manually select and trust a directory to start."}
          </p>
        </div>

        {workspaces.length > 0 && (
          <div className="trust-section">
            <div className="trust-section-label">
              <ShieldCheckIcon size={14} />
              <span>{isZh ? "已信任的历史项目" : "Previously Trusted Projects"}</span>
            </div>
            <div className="trust-recent-list">
              {workspaces.map((ws) => {
                const name =
                  ws.workspaceRoot.split(/[\\/]/).filter(Boolean).pop() || ws.workspaceRoot;
                return (
                  <button
                    key={ws.workspaceId}
                    type="button"
                    className="trust-recent-item"
                    disabled={opening}
                    onClick={() => void handleTrustAndOpen(ws.workspaceRoot)}
                  >
                    <FolderIcon size={15} />
                    <div className="trust-recent-meta">
                      <span className="trust-recent-name">{name}</span>
                      <span className="trust-recent-path mono">{ws.workspaceRoot}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="trust-section">
          <div className="trust-section-label">
            <FolderPlusIcon size={14} />
            <span>{isZh ? "选择并信任新目录" : "Trust a Directory"}</span>
          </div>
          <div className="trust-input-row">
            <input
              type="text"
              className="mono"
              value={pathInput}
              placeholder={
                isZh
                  ? "输入目录路径（如 F:\\my-project 或 ~/project）"
                  : "Enter directory path (e.g. /path/to/project)"
              }
              disabled={opening}
              onChange={(e) => setPathInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && pathInput.trim()) {
                  void handleTrustAndOpen(pathInput);
                }
              }}
            />
            <button
              type="button"
              className="btn-secondary"
              disabled={browsing || opening}
              onClick={() => void loadDir(pathInput.trim() || undefined)}
            >
              {browsing ? (isZh ? "读取中..." : "Loading...") : isZh ? "浏览" : "Browse"}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!pathInput.trim() || opening}
              onClick={() => void handleTrustAndOpen(pathInput)}
            >
              <ShieldCheckIcon size={14} />
              <span>
                {opening
                  ? isZh
                    ? "初始化中..."
                    : "Opening..."
                  : isZh
                    ? "信任并打开"
                    : "Trust & Open"}
              </span>
            </button>
          </div>

          {listing && (
            <div className="trust-browser">
              <div className="trust-browser-bar">
                <span className="mono trust-browser-current" title={listing.currentPath}>
                  {listing.currentPath}
                </span>
                <div className="trust-browser-actions">
                  {listing.parentPath && (
                    <button
                      type="button"
                      className="icon-btn compact-icon-btn"
                      title={isZh ? "上一级目录" : "Parent directory"}
                      aria-label={isZh ? "上一级目录" : "Parent directory"}
                      disabled={browsing}
                      onClick={() => void loadDir(listing.parentPath ?? undefined)}
                    >
                      <ArrowUpIcon size={13} />
                    </button>
                  )}
                </div>
              </div>
              <div className="trust-browser-list">
                {listing.dirs.length === 0 ? (
                  <div className="empty-hint compact">
                    {isZh ? "当前目录下没有子文件夹。" : "No subdirectories."}
                  </div>
                ) : (
                  listing.dirs.map((d) => (
                    <button
                      key={d.path}
                      type="button"
                      className="trust-browser-item"
                      disabled={browsing || opening}
                      onClick={() => void loadDir(d.path)}
                    >
                      <FolderIcon size={14} />
                      <span>{d.name}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}
        </div>

        {error && (
          <div className="settings-feedback error" role="alert">
            {error}
          </div>
        )}

        <div className="trust-footer">
          <button type="button" className="btn-secondary" onClick={onOpenSettings}>
            <SettingsIcon size={14} />
            <span>
              {isZh ? "打开设置（配置模型与 API Key）" : "Open Settings (Provider & API Key)"}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
