import type {
  AgentEvent,
  AgentMessage,
  DirectoryListing,
  GitDiffResponse,
  GuiStateSnapshot,
  ImageContentBlock,
  ListedModel,
  Locale,
  MemoryRecord,
  MemoryScope,
  PendingApprovalItem,
  PermissionMode,
  SessionRecord,
  SlashSuggestionResult,
  TerminalExecResponse,
  ThinkingLevel,
  ToolApprovalDecision,
  WorkspaceFileContentResponse,
  WorkspaceFileTreeResponse,
  WorkspaceRecord,
} from "../types";

function readAuthToken(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="acode-token"]');
  return meta?.content ?? "";
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = readAuthToken();
  const headers = new Headers(init?.headers);
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(path, {
    ...init,
    headers,
  });

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const json = (await res.json()) as { error?: string };
      if (json.error) detail = json.error;
    } catch {
      // ignore non-json errors
    }
    throw new Error(detail);
  }

  return (await res.json()) as T;
}

export interface StreamHandlers {
  onReady?: () => void;
  onAgentEvent?: (event: AgentEvent) => void;
  onApprovalRequired?: (item: PendingApprovalItem) => void;
  onApprovalResolved?: (payload: { id: string; decision: ToolApprovalDecision }) => void;
  onStateChanged?: (payload: { reason: string }) => void;
  onError?: () => void;
}

export const guiApi = {
  getState(sessionId?: string): Promise<GuiStateSnapshot> {
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
    return apiFetch<GuiStateSnapshot>(`/api/state${qs}`);
  },

  getOlderMessages(
    sessionId: string,
    beforeId: string,
    limit = 40,
  ): Promise<{ messages: AgentMessage[]; hasMore: boolean; totalMessages: number }> {
    const params = new URLSearchParams({
      sessionId,
      beforeId,
      limit: String(limit),
    });
    return apiFetch(`/api/messages?${params.toString()}`);
  },

  listWorkspaces(): Promise<{ workspaceRoot: string; workspaces: WorkspaceRecord[] }> {
    return apiFetch("/api/workspaces");
  },

  switchWorkspace(
    workspaceRoot: string,
    switchTo = true,
  ): Promise<{
    workspaceRoot: string;
    workspaceId: string;
    session: SessionRecord;
    switched: boolean;
  }> {
    return apiFetch("/api/workspace", {
      method: "POST",
      body: JSON.stringify({ workspaceRoot, switchTo }),
    });
  },

  listDirectories(path?: string): Promise<DirectoryListing> {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    const qs = params.toString();
    return apiFetch(`/api/fs/dirs${qs ? `?${qs}` : ""}`);
  },

  listWorkspaceFiles(path?: string, sessionId?: string): Promise<WorkspaceFileTreeResponse> {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    if (sessionId) params.set("sessionId", sessionId);
    const qs = params.toString();
    return apiFetch(`/api/files/tree${qs ? `?${qs}` : ""}`);
  },

  readWorkspaceFile(path: string, sessionId?: string): Promise<WorkspaceFileContentResponse> {
    const params = new URLSearchParams({ path });
    if (sessionId) params.set("sessionId", sessionId);
    return apiFetch(`/api/files/content?${params.toString()}`);
  },

  getGitDiff(options?: { path?: string; sessionId?: string }): Promise<GitDiffResponse> {
    const params = new URLSearchParams();
    if (options?.path) params.set("path", options.path);
    if (options?.sessionId) params.set("sessionId", options.sessionId);
    const qs = params.toString();
    return apiFetch(`/api/git/diff${qs ? `?${qs}` : ""}`);
  },

  execTerminal(command: string, sessionId?: string): Promise<TerminalExecResponse> {
    return apiFetch("/api/terminal/exec", {
      method: "POST",
      body: JSON.stringify(sessionId ? { command, sessionId } : { command }),
    });
  },

  sendPrompt(
    text: string,
    images?: ImageContentBlock[],
    sessionId?: string,
  ): Promise<{ ok: boolean; queued: string; sessionId: string }> {
    const payload: Record<string, unknown> = { text };
    if (images && images.length > 0) payload.images = images;
    if (sessionId) payload.sessionId = sessionId;
    return apiFetch("/api/prompt", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  steer(text: string, sessionId?: string): Promise<{ ok: boolean }> {
    return apiFetch("/api/steer", {
      method: "POST",
      body: JSON.stringify(sessionId ? { text, sessionId } : { text }),
    });
  },

  followUp(text: string, sessionId?: string): Promise<{ ok: boolean }> {
    return apiFetch("/api/follow-up", {
      method: "POST",
      body: JSON.stringify(sessionId ? { text, sessionId } : { text }),
    });
  },

  abort(sessionId?: string): Promise<{ ok: boolean }> {
    return apiFetch("/api/abort", {
      method: "POST",
      body: JSON.stringify(sessionId ? { sessionId } : {}),
    });
  },

  runCommand(line: string, sessionId?: string): Promise<{ handled: boolean; output: string[] }> {
    return apiFetch("/api/command", {
      method: "POST",
      body: JSON.stringify(sessionId ? { line, sessionId } : { line }),
    });
  },

  getSlashHints(q: string, locale?: Locale): Promise<SlashSuggestionResult> {
    const params = new URLSearchParams({ q, limit: "12" });
    if (locale) params.set("lang", locale);
    return apiFetch(`/api/slash-hints?${params.toString()}`);
  },

  createSession(options?: {
    title?: string;
    workspaceId?: string;
    workspaceRoot?: string;
    useWorktree?: boolean;
    worktreeBranch?: string;
    switchTo?: boolean;
  }): Promise<{ session: SessionRecord }> {
    return apiFetch("/api/sessions", {
      method: "POST",
      body: JSON.stringify(options ?? {}),
    });
  },

  switchSession(
    sessionId: string,
    options?: { workspaceId?: string; workspaceRoot?: string },
  ): Promise<{ session: SessionRecord }> {
    return apiFetch("/api/sessions/switch", {
      method: "POST",
      body: JSON.stringify({ sessionId, ...options }),
    });
  },

  forkSession(title?: string, sessionId?: string): Promise<{ session: SessionRecord }> {
    const payload: Record<string, unknown> = {};
    if (title) payload.title = title;
    if (sessionId) payload.sessionId = sessionId;
    return apiFetch("/api/sessions/fork", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  deleteSession(
    sessionId: string,
  ): Promise<{ deleted: boolean; sessionId: string; activeSession: SessionRecord }> {
    return apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    });
  },

  deleteWorkspace(workspaceId: string): Promise<{
    deleted: boolean;
    workspaceId: string;
    deletedSessionCount: number;
    deletedSessionIds: string[];
    activeWorkspaceId: string;
    activeSessionId: string;
  }> {
    return apiFetch(`/api/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: "DELETE",
    });
  },

  getSettings(): Promise<import("../types").GuiSettingsResponse> {
    return apiFetch("/api/settings");
  },

  saveSettings(
    scope: "global" | "project",
    config: Record<string, unknown>,
  ): Promise<{
    ok: boolean;
    scope: "global" | "project";
    filePath: string;
    effectiveConfig: Record<string, unknown>;
  }> {
    return apiFetch("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ scope, config }),
    });
  },

  mergeWorktree(
    sessionId: string,
    options?: { removeAfterMerge?: boolean; deleteBranch?: boolean },
  ): Promise<{
    merged: boolean;
    branch: string;
    targetBranch: string | null;
    summary: string;
    removed: boolean;
  }> {
    return apiFetch("/api/worktrees/merge", {
      method: "POST",
      body: JSON.stringify({ sessionId, ...options }),
    });
  },

  removeWorktree(
    sessionId: string,
    options?: { deleteBranch?: boolean },
  ): Promise<{ ok: boolean; sessionId: string }> {
    const qs = options?.deleteBranch ? "?deleteBranch=true" : "";
    return apiFetch(`/api/worktrees/${encodeURIComponent(sessionId)}${qs}`, {
      method: "DELETE",
    });
  },

  compact(
    instructions?: string,
    sessionId?: string,
  ): Promise<{
    compacted: boolean;
    compactedEntryCount: number;
    summary: string;
    consolidatedMemoryCount?: number;
  }> {
    const payload: Record<string, unknown> = {};
    if (instructions) payload.instructions = instructions;
    if (sessionId) payload.sessionId = sessionId;
    return apiFetch("/api/compact", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  listModels(options?: {
    provider?: string;
    remote?: boolean;
  }): Promise<{ models: ListedModel[] }> {
    const params = new URLSearchParams();
    if (options?.provider) params.set("provider", options.provider);
    if (options?.remote) params.set("remote", "true");
    const qs = params.toString();
    return apiFetch(`/api/models${qs ? `?${qs}` : ""}`);
  },

  setModel(
    provider: string,
    model: string,
    sessionId?: string,
  ): Promise<{ provider: string; model: string }> {
    return apiFetch("/api/model", {
      method: "POST",
      body: JSON.stringify(sessionId ? { provider, model, sessionId } : { provider, model }),
    });
  },

  setThinkingLevel(level: ThinkingLevel, sessionId?: string): Promise<{ level: ThinkingLevel }> {
    return apiFetch("/api/thinking", {
      method: "POST",
      body: JSON.stringify(sessionId ? { level, sessionId } : { level }),
    });
  },

  setPermissionMode(mode: PermissionMode, sessionId?: string): Promise<{ mode: PermissionMode }> {
    return apiFetch("/api/permission-mode", {
      method: "POST",
      body: JSON.stringify(sessionId ? { mode, sessionId } : { mode }),
    });
  },

  setLocale(locale: Locale): Promise<{ locale: Locale }> {
    return apiFetch("/api/locale", {
      method: "POST",
      body: JSON.stringify({ locale }),
    });
  },

  toggleSkill(
    name: string,
    active: boolean,
    sessionId?: string,
  ): Promise<{ name: string; active: boolean }> {
    return apiFetch("/api/skills/toggle", {
      method: "POST",
      body: JSON.stringify(sessionId ? { name, active, sessionId } : { name, active }),
    });
  },

  reloadSkills(): Promise<{ count: number }> {
    return apiFetch("/api/skills/reload", { method: "POST" });
  },

  listMemories(q?: string): Promise<{ memories: MemoryRecord[] }> {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    const qs = params.toString();
    return apiFetch(`/api/memories${qs ? `?${qs}` : ""}`);
  },

  saveMemory(input: {
    scope: MemoryScope;
    content: string;
    category?: string;
    importance?: number;
  }): Promise<{ memory: MemoryRecord }> {
    return apiFetch("/api/memories", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  deleteMemory(id: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/memories/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  listTemporaryExternalPaths(): Promise<{ paths: string[] }> {
    return apiFetch("/api/external-paths");
  },

  addTemporaryExternalPath(path: string): Promise<{ path: string; paths: string[] }> {
    return apiFetch("/api/external-paths", {
      method: "POST",
      body: JSON.stringify({ path }),
    });
  },

  removeTemporaryExternalPath(path: string): Promise<{ removed: boolean; paths: string[] }> {
    return apiFetch(`/api/external-paths?path=${encodeURIComponent(path)}`, {
      method: "DELETE",
    });
  },

  resolveApproval(
    id: string,
    decision: ToolApprovalDecision,
    whitelistPath?: string,
  ): Promise<{ ok: boolean }> {
    return apiFetch(`/api/approvals/${encodeURIComponent(id)}`, {
      method: "POST",
      body: JSON.stringify(whitelistPath ? { decision, whitelistPath } : { decision }),
    });
  },

  subscribe(handlers: StreamHandlers): () => void {
    const token = readAuthToken();
    const url = token ? `/api/events?token=${encodeURIComponent(token)}` : "/api/events";
    const source = new EventSource(url);

    source.addEventListener("ready", () => {
      handlers.onReady?.();
    });

    source.addEventListener("agent_event", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent<string>).data) as AgentEvent;
        handlers.onAgentEvent?.(parsed);
      } catch {
        // ignore malformed frames
      }
    });

    source.addEventListener("approval_required", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent<string>).data) as PendingApprovalItem;
        handlers.onApprovalRequired?.(parsed);
      } catch {
        // ignore
      }
    });

    source.addEventListener("approval_resolved", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent<string>).data) as {
          id: string;
          decision: ToolApprovalDecision;
        };
        handlers.onApprovalResolved?.(parsed);
      } catch {
        // ignore
      }
    });

    source.addEventListener("state_changed", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent<string>).data) as { reason: string };
        handlers.onStateChanged?.(parsed);
      } catch {
        // ignore
      }
    });

    source.onerror = () => {
      handlers.onError?.();
    };

    return () => {
      source.close();
    };
  },
};
