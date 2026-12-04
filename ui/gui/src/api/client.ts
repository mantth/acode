import type {
  AgentEvent,
  DirectoryListing,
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
  ThinkingLevel,
  ToolApprovalDecision,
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
  getState(): Promise<GuiStateSnapshot> {
    return apiFetch<GuiStateSnapshot>("/api/state");
  },

  listWorkspaces(): Promise<{ workspaceRoot: string; workspaces: WorkspaceRecord[] }> {
    return apiFetch("/api/workspaces");
  },

  switchWorkspace(
    workspaceRoot: string,
  ): Promise<{ workspaceRoot: string; session: SessionRecord; switched: boolean }> {
    return apiFetch("/api/workspace", {
      method: "POST",
      body: JSON.stringify({ workspaceRoot }),
    });
  },

  listDirectories(path?: string): Promise<DirectoryListing> {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    const qs = params.toString();
    return apiFetch(`/api/fs/dirs${qs ? `?${qs}` : ""}`);
  },

  sendPrompt(text: string, images?: ImageContentBlock[]): Promise<{ ok: boolean; queued: string }> {
    const payload = images && images.length > 0 ? { text, images } : { text };
    return apiFetch("/api/prompt", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  steer(text: string): Promise<{ ok: boolean }> {
    return apiFetch("/api/steer", {
      method: "POST",
      body: JSON.stringify({ text }),
    });
  },

  followUp(text: string): Promise<{ ok: boolean }> {
    return apiFetch("/api/follow-up", {
      method: "POST",
      body: JSON.stringify({ text }),
    });
  },

  abort(): Promise<{ ok: boolean }> {
    return apiFetch("/api/abort", { method: "POST" });
  },

  runCommand(line: string): Promise<{ handled: boolean; output: string[] }> {
    return apiFetch("/api/command", {
      method: "POST",
      body: JSON.stringify({ line }),
    });
  },

  getSlashHints(q: string, locale?: Locale): Promise<SlashSuggestionResult> {
    const params = new URLSearchParams({ q, limit: "12" });
    if (locale) params.set("lang", locale);
    return apiFetch(`/api/slash-hints?${params.toString()}`);
  },

  createSession(title?: string): Promise<{ session: SessionRecord }> {
    return apiFetch("/api/sessions", {
      method: "POST",
      body: JSON.stringify(title ? { title } : {}),
    });
  },

  switchSession(sessionId: string): Promise<{ session: SessionRecord }> {
    return apiFetch("/api/sessions/switch", {
      method: "POST",
      body: JSON.stringify({ sessionId }),
    });
  },

  forkSession(title?: string): Promise<{ session: SessionRecord }> {
    return apiFetch("/api/sessions/fork", {
      method: "POST",
      body: JSON.stringify(title ? { title } : {}),
    });
  },

  deleteSession(
    sessionId: string,
  ): Promise<{ deleted: boolean; sessionId: string; activeSession: SessionRecord }> {
    return apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    });
  },

  compact(instructions?: string): Promise<{
    compacted: boolean;
    compactedEntryCount: number;
    summary: string;
    consolidatedMemoryCount?: number;
  }> {
    return apiFetch("/api/compact", {
      method: "POST",
      body: JSON.stringify(instructions ? { instructions } : {}),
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

  setModel(provider: string, model: string): Promise<{ provider: string; model: string }> {
    return apiFetch("/api/model", {
      method: "POST",
      body: JSON.stringify({ provider, model }),
    });
  },

  setThinkingLevel(level: ThinkingLevel): Promise<{ level: ThinkingLevel }> {
    return apiFetch("/api/thinking", {
      method: "POST",
      body: JSON.stringify({ level }),
    });
  },

  setPermissionMode(mode: PermissionMode): Promise<{ mode: PermissionMode }> {
    return apiFetch("/api/permission-mode", {
      method: "POST",
      body: JSON.stringify({ mode }),
    });
  },

  setLocale(locale: Locale): Promise<{ locale: Locale }> {
    return apiFetch("/api/locale", {
      method: "POST",
      body: JSON.stringify({ locale }),
    });
  },

  toggleSkill(name: string, active: boolean): Promise<{ name: string; active: boolean }> {
    return apiFetch("/api/skills/toggle", {
      method: "POST",
      body: JSON.stringify({ name, active }),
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

  resolveApproval(id: string, decision: ToolApprovalDecision): Promise<{ ok: boolean }> {
    return apiFetch(`/api/approvals/${encodeURIComponent(id)}`, {
      method: "POST",
      body: JSON.stringify({ decision }),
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
