import type {
  AgentEvent,
  AgentMessage,
  DirectoryListing,
  FileMentionResult,
  GitDiffResponse,
  GuiStateSnapshot,
  ImageContentBlock,
  InteractiveUIResponse,
  ListedModel,
  Locale,
  MCPServerStatus,
  MemoryRecord,
  MemoryScope,
  PendingApprovalItem,
  PendingInteractiveUIItem,
  PendingQuestionItem,
  PermissionMode,
  PluginNotificationEvent,
  PromptFileAttachment,
  SessionRecord,
  SlashSuggestionResult,
  TerminalExecResponse,
  ThinkingLevel,
  ToolApprovalDecision,
  UserQuestionResponse,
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
  onQuestionRequired?: (item: PendingQuestionItem) => void;
  onQuestionResolved?: (payload: { id: string; response: UserQuestionResponse }) => void;
  onInteractiveUIRequired?: (item: PendingInteractiveUIItem) => void;
  onInteractiveUIResolved?: (payload: { id: string; response: InteractiveUIResponse }) => void;
  onStateChanged?: (payload: { reason: string; sessionId?: string; workspaceId?: string }) => void;
  onPluginNotification?: (event: PluginNotificationEvent) => void;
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

  async streamTerminal(
    command: string,
    sessionId: string | undefined,
    handlers: {
      onStart?: (info: { runId: string; command: string; cwd: string }) => void;
      onChunk?: (chunk: { runId: string; stream: "stdout" | "stderr"; data: string }) => void;
      onExit?: (info: {
        runId: string;
        exitCode: number;
        durationMs: number;
        timedOut: boolean;
        truncated: boolean;
        error?: string;
      }) => void;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    const token = readAuthToken();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch("/api/terminal/stream", {
      method: "POST",
      headers,
      body: JSON.stringify(sessionId ? { command, sessionId } : { command }),
      signal,
    });
    if (!res.ok) {
      const text = await res.text();
      let message = `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (parsed.error) message = parsed.error;
      } catch {
        if (text) message = text;
      }
      throw new Error(message);
    }

    const reader = res.body?.getReader();
    if (!reader) {
      throw new Error("Streaming response body is unavailable");
    }

    const decoder = new TextDecoder();
    let buffer = "";

    const dispatchFrame = (rawFrame: string) => {
      const lines = rawFrame.split(/\r?\n/);
      let eventName = "message";
      const dataLines: string[] = [];
      for (const line of lines) {
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) return;
      const dataStr = dataLines.join("\n");
      try {
        const parsed = JSON.parse(dataStr) as Record<string, unknown>;
        if (eventName === "start") {
          handlers.onStart?.(parsed as { runId: string; command: string; cwd: string });
        } else if (eventName === "chunk") {
          handlers.onChunk?.(
            parsed as { runId: string; stream: "stdout" | "stderr"; data: string },
          );
        } else if (eventName === "exit") {
          handlers.onExit?.(
            parsed as {
              runId: string;
              exitCode: number;
              durationMs: number;
              timedOut: boolean;
              truncated: boolean;
              error?: string;
            },
          );
        }
      } catch {
        // ignore malformed SSE frame
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sepIdx = buffer.indexOf("\n\n");
        while (sepIdx !== -1) {
          const frame = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          if (frame.trim()) dispatchFrame(frame);
          sepIdx = buffer.indexOf("\n\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        dispatchFrame(buffer);
      }
    } finally {
      reader.releaseLock();
    }
  },

  killTerminal(runId: string): Promise<{ ok: boolean; killed: boolean }> {
    return apiFetch("/api/terminal/kill", {
      method: "POST",
      body: JSON.stringify({ runId }),
    });
  },

  sendTerminalInput(runId: string, data: string): Promise<{ ok: boolean }> {
    return apiFetch("/api/terminal/stdin", {
      method: "POST",
      body: JSON.stringify({ runId, data }),
    });
  },

  sendPrompt(
    text: string,
    images?: ImageContentBlock[],
    sessionId?: string,
    files?: PromptFileAttachment[],
  ): Promise<{ ok: boolean; queued: string; sessionId: string }> {
    const payload: Record<string, unknown> = { text };
    if (images && images.length > 0) payload.images = images;
    if (files && files.length > 0) payload.files = files;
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

  getFileHints(
    q: string,
    options?: { sessionId?: string; locale?: Locale; limit?: number },
  ): Promise<FileMentionResult> {
    const params = new URLSearchParams({ q, limit: String(options?.limit ?? 15) });
    if (options?.sessionId) params.set("sessionId", options.sessionId);
    if (options?.locale) params.set("lang", options.locale);
    return apiFetch(`/api/file-hints?${params.toString()}`);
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
  ): Promise<{ session: SessionRecord; state?: GuiStateSnapshot }> {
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

  trashSession(
    sessionId: string,
  ): Promise<{ trashed: boolean; sessionId: string; activeSession: SessionRecord | null }> {
    return apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/trash`, {
      method: "POST",
    });
  },

  restoreSession(sessionId: string): Promise<{ restored: boolean; sessionId: string }> {
    return apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/restore`, {
      method: "POST",
    });
  },

  restoreAllTrashedSessions(): Promise<{ restoredCount: number }> {
    return apiFetch("/api/sessions/trash/restore-all", {
      method: "POST",
    });
  },

  emptyTrash(): Promise<{
    deletedSessionIds: string[];
    skippedSessionIds: string[];
    activeSession: SessionRecord | null;
  }> {
    return apiFetch("/api/sessions/trash", {
      method: "DELETE",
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

  undoCheckpoint(
    checkpointId?: string,
    sessionId?: string,
  ): Promise<{
    ok: boolean;
    result: {
      undoneCheckpoints: Array<{ id: string; label: string; files: string[] }>;
      restoredFiles: string[];
      deletedFiles: string[];
    };
    checkpoints: Array<{
      id: string;
      sessionId: string;
      label: string;
      createdAt: string;
      files: string[];
    }>;
  }> {
    const payload: Record<string, unknown> = {};
    if (checkpointId) payload.checkpointId = checkpointId;
    if (sessionId) payload.sessionId = sessionId;
    return apiFetch("/api/checkpoints/undo", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  clearCheckpoints(
    checkpointId?: string,
    sessionId?: string,
  ): Promise<{
    ok: boolean;
    checkpoints: Array<{
      id: string;
      sessionId: string;
      label: string;
      createdAt: string;
      files: string[];
    }>;
  }> {
    const payload: Record<string, unknown> = {};
    if (checkpointId) payload.checkpointId = checkpointId;
    if (sessionId) payload.sessionId = sessionId;
    return apiFetch("/api/checkpoints/clear", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  getBackgroundProcessOutput(
    id: string,
    sessionId?: string,
  ): Promise<{
    snapshot: import("../types").BackgroundProcessSummary;
    output: string;
    truncated: boolean;
  }> {
    const params = new URLSearchParams({ id });
    if (sessionId) params.set("sessionId", sessionId);
    return apiFetch(`/api/background-processes/output?${params.toString()}`);
  },

  stopBackgroundProcess(
    id: string,
    sessionId?: string,
  ): Promise<{
    ok: boolean;
    snapshot: import("../types").BackgroundProcessSummary;
    backgroundProcesses: import("../types").BackgroundProcessSummary[];
  }> {
    const payload: Record<string, unknown> = { id };
    if (sessionId) payload.sessionId = sessionId;
    return apiFetch("/api/background-processes/stop", {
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

  reconnectMcp(name?: string, sessionId?: string): Promise<{ mcpServers: MCPServerStatus[] }> {
    return apiFetch("/api/mcp/reconnect", {
      method: "POST",
      body: JSON.stringify({
        ...(name ? { name } : {}),
        ...(sessionId ? { sessionId } : {}),
      }),
    });
  },

  dismissPluginNotification(id: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/plugin-notifications/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  invokePluginPanelAction(
    panelId: string,
    action: string,
    payload?: Record<string, unknown>,
  ): Promise<{ ok: boolean; data: unknown }> {
    return apiFetch(`/api/plugin-panels/${encodeURIComponent(panelId)}/action`, {
      method: "POST",
      body: JSON.stringify({ action, ...(payload ? { payload } : {}) }),
    });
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

  reorganizeMemories(sessionId?: string): Promise<{
    inspectedCount: number;
    mergedCount: number;
    updatedCount: number;
    deletedCount: number;
  }> {
    return apiFetch("/api/memories/reorganize", {
      method: "POST",
      body: JSON.stringify(sessionId ? { sessionId } : {}),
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

  answerQuestion(id: string, response: UserQuestionResponse): Promise<{ ok: boolean }> {
    return apiFetch(`/api/questions/${encodeURIComponent(id)}`, {
      method: "POST",
      body: JSON.stringify(response),
    });
  },

  submitInteractiveUI(id: string, response: InteractiveUIResponse): Promise<{ ok: boolean }> {
    return apiFetch(`/api/interactive-ui/${encodeURIComponent(id)}`, {
      method: "POST",
      body: JSON.stringify(response),
    });
  },

  getInteractiveUIContent(
    path: string,
    sessionId?: string | null,
  ): Promise<{
    html: string;
    resolvedPath: string;
    inlinedAssets: string[];
    skippedAssets: string[];
  }> {
    const params = new URLSearchParams({ path });
    if (sessionId) params.set("sessionId", sessionId);
    return apiFetch(`/api/interactive-ui/content?${params.toString()}`);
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

    source.addEventListener("question_required", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent<string>).data) as PendingQuestionItem;
        handlers.onQuestionRequired?.(parsed);
      } catch {
        // ignore
      }
    });

    source.addEventListener("question_resolved", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent<string>).data) as {
          id: string;
          response: UserQuestionResponse;
        };
        handlers.onQuestionResolved?.(parsed);
      } catch {
        // ignore
      }
    });

    source.addEventListener("ui_required", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent<string>).data) as PendingInteractiveUIItem;
        handlers.onInteractiveUIRequired?.(parsed);
      } catch {
        // ignore
      }
    });

    source.addEventListener("ui_resolved", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent<string>).data) as {
          id: string;
          response: InteractiveUIResponse;
        };
        handlers.onInteractiveUIResolved?.(parsed);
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

    source.addEventListener("plugin_notification", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent<string>).data) as PluginNotificationEvent;
        handlers.onPluginNotification?.(parsed);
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
