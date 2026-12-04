import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AgentEvent,
  type AgentMessage,
  type ImageContentBlock,
  normalizePermissionMode,
  PERMISSION_MODES,
  type PermissionMode,
  THINKING_LEVELS,
  type ThinkingLevel,
  type TodoItem,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
} from "../../core/types.js";
import { LOCALES, type Locale, normalizeLocale } from "../../i18n/index.js";
import type { ListedModel } from "../../llm/types.js";
import type { AgentController, MCPServerStatus } from "../../plugins/types.js";
import type {
  MemoryRecord,
  MemoryScope,
  SessionRecord,
  WorkspaceRecord,
} from "../../storage/sqlite-store.js";
import { getSlashSuggestions } from "../tui/slash-hints.js";

export interface GuiServerOptions {
  /** Bind host (default: 127.0.0.1 for local-only security) */
  host?: string;
  /** Listen port (default: 3789; pass 0 for an ephemeral OS-assigned port) */
  port?: number;
  /** Directory containing built static frontend assets (default: dist/ui/gui/public) */
  staticDir?: string;
  /** Optional explicit bearer token; generated randomly per launch if omitted */
  authToken?: string;
  /** Require bearer token on /api/* endpoints (default: true) */
  requireAuth?: boolean;
  /** Optional factory to create a new AgentController when switching workspaces in the GUI */
  onSwitchWorkspace?: (workspaceRoot: string, current: AgentController) => Promise<AgentController>;
}

export interface PendingApprovalItem {
  id: string;
  request: ToolApprovalRequest;
  createdAt: string;
}

export interface GuiSkillItem {
  name: string;
  description: string;
  scope: string;
  resourceFiles: string[];
  active: boolean;
}

export interface GuiToolSummary {
  name: string;
  category: string;
  description: string;
}

export interface GuiStateSnapshot {
  session: SessionRecord;
  workspaceRoot: string;
  workspaces: WorkspaceRecord[];
  canSwitchWorkspace: boolean;
  locale: Locale;
  messages: AgentMessage[];
  sessions: SessionRecord[];
  subagents: SessionRecord[];
  thinkingLevel: ThinkingLevel;
  permissionMode: PermissionMode;
  providerDisplayName: string;
  providers: string[];
  models: ListedModel[];
  skills: GuiSkillItem[];
  memories: MemoryRecord[];
  mcpServers: MCPServerStatus[];
  tools: GuiToolSummary[];
  todos: TodoItem[];
  pendingApprovals: PendingApprovalItem[];
  isRunning: boolean;
}

interface PendingApprovalEntry {
  item: PendingApprovalItem;
  resolve: (decision: ToolApprovalDecision) => void;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const VALID_MEMORY_SCOPES: ReadonlySet<string> = new Set(["session", "workspace", "global"]);
const VALID_DECISIONS: ReadonlySet<string> = new Set(["allow", "allow_session", "deny"]);
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_PROMPT_IMAGES = 6;

function resolveDefaultStaticDir(): string {
  const here = fileURLToPath(new URL(".", import.meta.url));
  // Works from both dist/ui/gui/server.js and src/ui/gui/server.ts
  const candidates = [
    resolve(here, "public"),
    resolve(here, "../../../dist/ui/gui/public"),
    resolve(process.cwd(), "dist/ui/gui/public"),
  ];
  for (const dir of candidates) {
    if (existsSync(resolve(dir, "index.html"))) {
      return dir;
    }
  }
  return resolve(here, "../../../dist/ui/gui/public");
}

function safeTokenCompare(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, "Request payload too large");
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};

  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new HttpError(400, "JSON body must be an object");
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "Invalid JSON request body");
  }
}

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/**
 * Local HTTP + SSE gateway bridging an AgentController to the Web/Desktop GUI.
 * Binds to 127.0.0.1 by default with per-launch bearer token authentication.
 */
export class GuiServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly staticDir: string;
  private readonly authToken: string;
  private readonly requireAuth: boolean;
  private readonly onSwitchWorkspace?: (
    workspaceRoot: string,
    current: AgentController,
  ) => Promise<AgentController>;

  private server: Server | null = null;
  private boundPort: number | null = null;
  private unsubscribeEventBus: (() => void) | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private controllerSwapped = false;

  private readonly sseClients = new Set<ServerResponse>();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly guiModelCache = new Map<string, ListedModel[]>();
  private readonly initialRemoteAttempted = new Set<string>();
  private runningPrompt: Promise<void> | null = null;

  constructor(
    private controller: AgentController,
    options: GuiServerOptions = {},
  ) {
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 3789;
    this.staticDir = options.staticDir ? resolve(options.staticDir) : resolveDefaultStaticDir();
    this.authToken = options.authToken ?? randomBytes(24).toString("hex");
    this.requireAuth = options.requireAuth ?? true;
    this.onSwitchWorkspace = options.onSwitchWorkspace;
  }

  get token(): string {
    return this.authToken;
  }

  get port(): number {
    return this.boundPort ?? this.requestedPort;
  }

  get url(): string {
    return `http://${this.host}:${this.port}`;
  }

  async start(): Promise<{ url: string; host: string; port: number }> {
    if (this.server) {
      return { url: this.url, host: this.host, port: this.port };
    }

    this.controller.setApprovalHandler((req) => this.handleApprovalRequest(req));
    this.unsubscribeEventBus = this.controller.eventBus.subscribe((event) => {
      this.broadcastSse("agent_event", event);
    });

    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (res.headersSent) {
          res.end();
          return;
        }
        if (err instanceof HttpError) {
          sendJson(res, err.statusCode, { error: err.message });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 500, { error: message });
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.requestedPort, this.host);
    });

    this.server = server;
    const addr = server.address() as AddressInfo | null;
    this.boundPort = addr?.port ?? this.requestedPort;

    this.keepaliveTimer = setInterval(() => {
      for (const client of this.sseClients) {
        try {
          client.write(": keepalive\n\n");
        } catch {
          this.sseClients.delete(client);
        }
      }
    }, 20_000);
    this.keepaliveTimer.unref?.();

    return { url: this.url, host: this.host, port: this.port };
  }

  async stop(): Promise<void> {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }

    if (this.unsubscribeEventBus) {
      this.unsubscribeEventBus();
      this.unsubscribeEventBus = null;
    }

    this.controller.setApprovalHandler(null);

    // Fail-safe deny any unresolved interactive approvals
    for (const [id, entry] of this.pendingApprovals) {
      entry.resolve("deny");
      this.pendingApprovals.delete(id);
    }

    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // Ignore closed streams
      }
    }
    this.sseClients.clear();

    const server = this.server;
    this.server = null;
    this.boundPort = null;

    if (server) {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      });
    }

    if (this.controllerSwapped) {
      this.controllerSwapped = false;
      await this.controller.dispose();
    }
  }

  private handleApprovalRequest(req: ToolApprovalRequest): Promise<ToolApprovalDecision> {
    const id = randomUUID();
    const item: PendingApprovalItem = {
      id,
      request: req,
      createdAt: new Date().toISOString(),
    };

    return new Promise<ToolApprovalDecision>((resolveDecision) => {
      this.pendingApprovals.set(id, {
        item,
        resolve: resolveDecision,
      });
      this.broadcastSse("approval_required", item);
    });
  }

  private broadcastSse(eventName: string, payload: unknown): void {
    if (this.sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(frame);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private isAuthorized(req: IncomingMessage, url: URL): boolean {
    if (!this.requireAuth) return true;

    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      const candidate = authHeader.slice("Bearer ".length).trim();
      if (safeTokenCompare(this.authToken, candidate)) {
        return true;
      }
    }

    const queryToken = url.searchParams.get("token");
    if (queryToken && safeTokenCompare(this.authToken, queryToken)) {
      return true;
    }

    return false;
  }

  private async listGuiModelsForProvider(
    providerName: string,
    fetchRemote: boolean,
    isActiveProvider: boolean,
  ): Promise<ListedModel[]> {
    const providerCfg = this.controller.config.providers[providerName];
    const hasUserConfiguredModels = Boolean(providerCfg?.modelsConfigured);

    if (fetchRemote) {
      const fetched = await this.controller.listModels({
        provider: providerName,
        fetchRemote: true,
      });
      const filtered = hasUserConfiguredModels
        ? fetched
        : fetched.filter((m) => m.source === "remote");
      this.guiModelCache.set(providerName, filtered);
      this.initialRemoteAttempted.add(providerName);
      return filtered;
    }

    const cached = this.guiModelCache.get(providerName);
    if (cached) {
      return cached;
    }

    if (isActiveProvider && !this.initialRemoteAttempted.has(providerName)) {
      this.initialRemoteAttempted.add(providerName);
      try {
        const existing = await this.controller.listModels({
          provider: providerName,
          fetchRemote: false,
        });
        if (existing.some((m) => m.source === "remote")) {
          const filtered = hasUserConfiguredModels
            ? existing
            : existing.filter((m) => m.source === "remote");
          this.guiModelCache.set(providerName, filtered);
          return filtered;
        }
      } catch {
        // Ignore and try explicit remote fetch below
      }

      try {
        const fetched = await this.controller.listModels({
          provider: providerName,
          fetchRemote: true,
        });
        if (fetched.some((m) => m.source === "remote")) {
          const filtered = hasUserConfiguredModels
            ? fetched
            : fetched.filter((m) => m.source === "remote");
          this.guiModelCache.set(providerName, filtered);
          return filtered;
        }
      } catch {
        // Fall through to user-configured models (if any) when implicit /models fetch fails
      }
    }

    if (hasUserConfiguredModels) {
      return await this.controller.listModels({
        provider: providerName,
        fetchRemote: false,
      });
    }

    return [];
  }

  private async listGuiModels(options: {
    provider?: string;
    fetchRemote?: boolean;
  }): Promise<ListedModel[]> {
    const activeProvider = this.controller.getSessionInfo().provider;

    if (options.provider) {
      return await this.listGuiModelsForProvider(
        options.provider,
        Boolean(options.fetchRemote),
        options.provider === activeProvider,
      );
    }

    const targetProviders: string[] = [activeProvider];
    for (const [name, cfg] of Object.entries(this.controller.config.providers)) {
      if (name !== activeProvider && cfg.modelsConfigured) {
        targetProviders.push(name);
      }
    }

    const results: ListedModel[] = [];
    for (const name of targetProviders) {
      const isActive = name === activeProvider;
      const items = await this.listGuiModelsForProvider(
        name,
        isActive && Boolean(options.fetchRemote),
        isActive,
      );
      results.push(...items);
    }
    return results;
  }

  private async buildStateSnapshot(): Promise<GuiStateSnapshot> {
    const session = this.controller.getSessionInfo();
    const activeSkills = new Set(this.controller.skills.listActiveForSession(session.sessionId));
    const skills: GuiSkillItem[] = this.controller.skills.list().map((s) => ({
      name: s.name,
      description: s.description,
      scope: s.scope,
      resourceFiles: s.resourceFiles,
      active: activeSkills.has(s.name),
    }));

    const models = await this.listGuiModels({
      fetchRemote: false,
    });

    const memories = this.controller.memory.list(
      { workspaceId: session.workspaceId, sessionId: session.sessionId },
      { limit: 50 },
    );

    const tools: GuiToolSummary[] = this.controller.listTools().map((t) => ({
      name: t.name,
      category: t.category,
      description: t.description,
    }));

    const workspaces = this.listAvailableWorkspaces();

    return {
      session,
      workspaceRoot: this.controller.getWorkspaceRoot(),
      workspaces,
      canSwitchWorkspace: Boolean(this.onSwitchWorkspace),
      locale: this.controller.getLocale(),
      messages: this.controller.getActiveMessages(),
      sessions: this.controller.listSessions(50),
      subagents: this.controller.listSubAgents(30),
      thinkingLevel: this.controller.getThinkingLevel(),
      permissionMode: this.controller.getPermissionMode(),
      providerDisplayName: this.controller.getProviderDisplayName(session.provider),
      providers: this.controller.listProviders(),
      models,
      skills,
      memories,
      mcpServers: this.controller.listMcpServers(),
      tools,
      todos: this.controller.getTodos(),
      pendingApprovals: [...this.pendingApprovals.values()].map((e) => e.item),
      isRunning: this.controller.isRunning() || this.runningPrompt !== null,
    };
  }

  private parsePromptImages(raw: unknown): ImageContentBlock[] | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (!Array.isArray(raw)) {
      throw new HttpError(400, "'images' must be an array");
    }
    if (raw.length === 0) return undefined;
    if (raw.length > MAX_PROMPT_IMAGES) {
      throw new HttpError(400, `At most ${MAX_PROMPT_IMAGES} images are allowed per prompt`);
    }
    const parsed: ImageContentBlock[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") {
        throw new HttpError(400, "Each image must be an object");
      }
      const item = entry as Record<string, unknown>;
      const mediaType = typeof item.mediaType === "string" ? item.mediaType.trim() : "";
      const data = typeof item.data === "string" ? item.data.trim() : "";
      const filename =
        typeof item.filename === "string"
          ? item.filename.trim()
          : typeof item.name === "string"
            ? item.name.trim()
            : undefined;
      if (!mediaType.startsWith("image/") || !data) {
        throw new HttpError(400, "Each image must include valid 'mediaType' (image/*) and 'data'");
      }
      parsed.push({
        type: "image",
        mediaType,
        data,
        ...(filename ? { filename } : {}),
      });
    }
    return parsed;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${this.host}:${this.port}`);
    const pathname = url.pathname;

    if (pathname === "/api/health" && method === "GET") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname.startsWith("/api/")) {
      if (!this.isAuthorized(req, url)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      await this.handleApiRequest(method, pathname, url, req, res);
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    this.serveStaticAsset(pathname, method === "HEAD", res);
  }

  private listAvailableWorkspaces(): WorkspaceRecord[] {
    return this.controller.listWorkspaces(50).filter((w) => {
      try {
        return existsSync(w.workspaceRoot) && statSync(w.workspaceRoot).isDirectory();
      } catch {
        return false;
      }
    });
  }

  private expandUserPath(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (trimmed === "~") return homedir();
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      return join(homedir(), trimmed.slice(2));
    }
    return resolve(this.controller.getWorkspaceRoot(), trimmed);
  }

  private async switchWorkspace(rawPath: string): Promise<{
    workspaceRoot: string;
    session: SessionRecord;
    switched: boolean;
  }> {
    if (!this.onSwitchWorkspace) {
      throw new HttpError(501, "Workspace switching is not enabled in this server instance");
    }
    if (this.controller.isRunning() || this.runningPrompt) {
      throw new HttpError(409, "Cannot switch workspace while a turn is running");
    }

    const targetDir = this.expandUserPath(rawPath);
    if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
      throw new HttpError(400, `Directory does not exist: ${targetDir}`);
    }

    if (targetDir === this.controller.getWorkspaceRoot()) {
      return {
        workspaceRoot: targetDir,
        session: this.controller.getSessionInfo(),
        switched: false,
      };
    }

    const oldController = this.controller;
    const nextController = await this.onSwitchWorkspace(targetDir, oldController);

    if (this.unsubscribeEventBus) {
      this.unsubscribeEventBus();
      this.unsubscribeEventBus = null;
    }
    oldController.setApprovalHandler(null);
    for (const [id, entry] of this.pendingApprovals) {
      entry.resolve("deny");
      this.pendingApprovals.delete(id);
    }
    this.guiModelCache.clear();
    this.initialRemoteAttempted.clear();

    this.controller = nextController;
    this.controllerSwapped = true;
    this.controller.setApprovalHandler((req) => this.handleApprovalRequest(req));
    this.unsubscribeEventBus = this.controller.eventBus.subscribe((event) => {
      this.broadcastSse("agent_event", event);
    });

    await oldController.dispose();

    this.broadcastSse("state_changed", {
      reason: "workspace_switched",
      workspaceRoot: targetDir,
    });

    return {
      workspaceRoot: targetDir,
      session: this.controller.getSessionInfo(),
      switched: true,
    };
  }

  private async handleApiRequest(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (pathname === "/api/events" && method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      this.sseClients.add(res);
      req.on("close", () => {
        this.sseClients.delete(res);
      });
      return;
    }

    if (pathname === "/api/state" && method === "GET") {
      const snapshot = await this.buildStateSnapshot();
      sendJson(res, 200, snapshot);
      return;
    }

    if (pathname === "/api/workspaces" && method === "GET") {
      sendJson(res, 200, {
        workspaceRoot: this.controller.getWorkspaceRoot(),
        workspaces: this.listAvailableWorkspaces(),
      });
      return;
    }

    if (pathname === "/api/workspace" && method === "POST") {
      const body = await readJsonBody(req);
      const workspaceRoot = typeof body.workspaceRoot === "string" ? body.workspaceRoot.trim() : "";
      if (!workspaceRoot) {
        throw new HttpError(400, "Missing 'workspaceRoot'");
      }
      const result = await this.switchWorkspace(workspaceRoot);
      sendJson(res, 200, result);
      return;
    }

    if (pathname === "/api/fs/dirs" && method === "GET") {
      const rawPath = url.searchParams.get("path")?.trim() || this.controller.getWorkspaceRoot();
      const showHidden = url.searchParams.get("hidden") === "true";
      const targetDir = this.expandUserPath(rawPath);
      if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
        throw new HttpError(400, `Directory does not exist: ${targetDir}`);
      }
      const entries = readdirSync(targetDir, { withFileTypes: true });
      const dirs = entries
        .filter((e) => e.isDirectory() && (showHidden || !e.name.startsWith(".")))
        .map((e) => ({ name: e.name, path: join(targetDir, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const parent = dirname(targetDir);
      sendJson(res, 200, {
        currentPath: targetDir,
        parentPath: parent !== targetDir ? parent : null,
        dirs,
      });
      return;
    }

    if (pathname === "/api/slash-hints" && method === "GET") {
      const q = url.searchParams.get("q") ?? "/";
      const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "12", 10);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 30) : 12;
      const hintLocale =
        normalizeLocale(url.searchParams.get("lang") ?? url.searchParams.get("locale")) ??
        this.controller.getLocale();
      const result = getSlashSuggestions(
        q,
        this.controller.listCommands(),
        this.controller.listProviders(),
        limit,
        hintLocale,
      );
      // Filter out TUI-only /exit in GUI suggestions
      const items = result.items.filter((item) => item.label !== "/exit");
      sendJson(res, 200, {
        items,
        totalMatched:
          items.length < result.items.length ? result.totalMatched - 1 : result.totalMatched,
      });
      return;
    }

    if (pathname === "/api/prompt" && method === "POST") {
      const body = await readJsonBody(req);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      const images = this.parsePromptImages(body.images);
      if (!text && (!images || images.length === 0)) {
        throw new HttpError(400, "Missing non-empty 'text' or 'images'");
      }

      if (this.controller.isRunning() || this.runningPrompt) {
        this.controller.followUp(text || "[image attached]");
        sendJson(res, 202, { ok: true, queued: "follow_up" });
        return;
      }

      const run = this.controller
        .prompt(text, images)
        .catch((err) => {
          const errorEvent: AgentEvent = {
            type: "error",
            sessionId: this.controller.getSessionInfo().sessionId,
            error: err instanceof Error ? err.message : String(err),
            recoverable: true,
            timestamp: new Date().toISOString(),
          };
          this.broadcastSse("agent_event", errorEvent);
        })
        .finally(() => {
          this.runningPrompt = null;
          this.broadcastSse("state_changed", { reason: "prompt_finished" });
        });

      this.runningPrompt = run;
      sendJson(res, 202, { ok: true, queued: "prompt" });
      return;
    }

    if (pathname === "/api/steer" && method === "POST") {
      const body = await readJsonBody(req);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) throw new HttpError(400, "Missing non-empty 'text'");
      this.controller.steer(text);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/api/follow-up" && method === "POST") {
      const body = await readJsonBody(req);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) throw new HttpError(400, "Missing non-empty 'text'");
      this.controller.followUp(text);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/api/abort" && method === "POST") {
      this.controller.abort();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/api/command" && method === "POST") {
      const body = await readJsonBody(req);
      const line = typeof body.line === "string" ? body.line.trim() : "";
      if (!line.startsWith("/")) {
        throw new HttpError(400, "Command must start with '/'");
      }
      const output: string[] = [];
      const handled = await this.controller.runCommand(line, (msg) => {
        output.push(msg);
      });
      this.broadcastSse("state_changed", { reason: "command", line });
      sendJson(res, 200, { handled, output });
      return;
    }

    if (pathname === "/api/sessions" && method === "POST") {
      const body = await readJsonBody(req);
      const title =
        typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined;
      const session = this.controller.createNewSession(title);
      this.broadcastSse("state_changed", {
        reason: "session_created",
        sessionId: session.sessionId,
      });
      sendJson(res, 201, { session });
      return;
    }

    if (pathname === "/api/sessions/switch" && method === "POST") {
      const body = await readJsonBody(req);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
      if (!sessionId) throw new HttpError(400, "Missing 'sessionId'");
      const session = this.controller.switchSession(sessionId);
      this.broadcastSse("state_changed", {
        reason: "session_switched",
        sessionId: session.sessionId,
      });
      sendJson(res, 200, { session });
      return;
    }

    if (pathname === "/api/sessions/fork" && method === "POST") {
      const body = await readJsonBody(req);
      const title =
        typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined;
      const session = this.controller.forkCurrentSession(title);
      this.broadcastSse("state_changed", {
        reason: "session_forked",
        sessionId: session.sessionId,
      });
      sendJson(res, 201, { session });
      return;
    }

    const sessionDeleteMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (sessionDeleteMatch?.[1] && method === "DELETE") {
      const sessionId = decodeURIComponent(sessionDeleteMatch[1]);
      const deleted = this.controller.deleteSession(sessionId);
      if (!deleted) {
        throw new HttpError(404, `Session "${sessionId}" not found`);
      }
      this.broadcastSse("state_changed", {
        reason: "session_deleted",
        sessionId,
      });
      sendJson(res, 200, {
        deleted: true,
        sessionId,
        activeSession: this.controller.getSessionInfo(),
      });
      return;
    }

    if (pathname === "/api/compact" && method === "POST") {
      const body = await readJsonBody(req);
      const instructions =
        typeof body.instructions === "string" && body.instructions.trim()
          ? body.instructions.trim()
          : undefined;
      const result = await this.controller.compact(instructions);
      this.broadcastSse("state_changed", { reason: "compacted" });
      sendJson(res, 200, result);
      return;
    }

    if (pathname === "/api/models" && method === "GET") {
      const provider = url.searchParams.get("provider") || undefined;
      const fetchRemote = url.searchParams.get("remote") === "true";
      const models = await this.listGuiModels({
        provider,
        fetchRemote,
      });
      sendJson(res, 200, { models });
      return;
    }

    if (pathname === "/api/model" && method === "POST") {
      const body = await readJsonBody(req);
      const provider = typeof body.provider === "string" ? body.provider.trim() : "";
      const model = typeof body.model === "string" ? body.model.trim() : "";
      if (!provider || !model) {
        throw new HttpError(400, "Both 'provider' and 'model' are required");
      }
      this.controller.setModel(provider, model);
      this.broadcastSse("state_changed", { reason: "model_changed", provider, model });
      sendJson(res, 200, { provider, model });
      return;
    }

    if (pathname === "/api/thinking" && method === "POST") {
      const body = await readJsonBody(req);
      const level = typeof body.level === "string" ? body.level.trim().toLowerCase() : "";
      if (!THINKING_LEVELS.includes(level as ThinkingLevel)) {
        throw new HttpError(
          400,
          `Invalid thinking level "${level}". Expected one of: ${THINKING_LEVELS.join(", ")}`,
        );
      }
      this.controller.setThinkingLevel(level as ThinkingLevel);
      this.broadcastSse("state_changed", { reason: "thinking_changed", level });
      sendJson(res, 200, { level });
      return;
    }

    if (pathname === "/api/permission-mode" && method === "POST") {
      const body = await readJsonBody(req);
      const raw = typeof body.mode === "string" ? body.mode : "";
      const mode = normalizePermissionMode(raw);
      if (!mode) {
        throw new HttpError(
          400,
          `Invalid permission mode "${raw}". Expected one of: ${PERMISSION_MODES.join(", ")}`,
        );
      }
      this.controller.setPermissionMode(mode);
      this.broadcastSse("state_changed", { reason: "permission_mode_changed", mode });
      sendJson(res, 200, { mode, permissions: this.controller.getEffectivePermissions() });
      return;
    }

    if (pathname === "/api/locale" && method === "POST") {
      const body = await readJsonBody(req);
      const raw = typeof body.locale === "string" ? body.locale : "";
      const locale = normalizeLocale(raw);
      if (!locale) {
        throw new HttpError(400, `Invalid locale "${raw}". Expected one of: ${LOCALES.join(", ")}`);
      }
      this.controller.setLocale(locale);
      this.broadcastSse("state_changed", { reason: "locale_changed", locale });
      sendJson(res, 200, { locale });
      return;
    }

    if (pathname === "/api/skills/toggle" && method === "POST") {
      const body = await readJsonBody(req);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const active = Boolean(body.active);
      if (!name) throw new HttpError(400, "Missing skill 'name'");
      const sessionId = this.controller.getSessionInfo().sessionId;
      if (active) {
        this.controller.skills.activateForSession(sessionId, name);
      } else {
        this.controller.skills.deactivateForSession(sessionId, name);
      }
      this.broadcastSse("state_changed", { reason: "skill_toggled", name, active });
      sendJson(res, 200, { name, active });
      return;
    }

    if (pathname === "/api/skills/reload" && method === "POST") {
      const skills = this.controller.skills.reload();
      this.broadcastSse("state_changed", { reason: "skills_reloaded" });
      sendJson(res, 200, { count: skills.length });
      return;
    }

    if (pathname === "/api/memories" && method === "GET") {
      const session = this.controller.getSessionInfo();
      const q = (url.searchParams.get("q") ?? "").trim();
      const scopeCtx = { workspaceId: session.workspaceId, sessionId: session.sessionId };
      const memories = q
        ? this.controller.memory.search(q, scopeCtx, { limit: 50 })
        : this.controller.memory.list(scopeCtx, { limit: 50 });
      sendJson(res, 200, { memories });
      return;
    }

    if (pathname === "/api/memories" && method === "POST") {
      const body = await readJsonBody(req);
      const scope = typeof body.scope === "string" ? body.scope.trim() : "workspace";
      const content = typeof body.content === "string" ? body.content.trim() : "";
      if (!VALID_MEMORY_SCOPES.has(scope)) {
        throw new HttpError(400, "Invalid memory scope. Expected: session, workspace, global");
      }
      if (!content) {
        throw new HttpError(400, "Memory content cannot be empty");
      }
      const category = typeof body.category === "string" ? body.category.trim() : "general";
      const importance =
        typeof body.importance === "number" && Number.isFinite(body.importance)
          ? Math.max(1, Math.min(5, Math.round(body.importance)))
          : 3;
      const tags = Array.isArray(body.tags)
        ? body.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        : [];
      const session = this.controller.getSessionInfo();
      const record = this.controller.memory.save(
        {
          scope: scope as MemoryScope,
          content,
          category,
          tags,
          importance,
        },
        { workspaceId: session.workspaceId, sessionId: session.sessionId },
      );
      this.broadcastSse("state_changed", { reason: "memory_saved", id: record.id });
      sendJson(res, 201, { memory: record });
      return;
    }

    if (pathname.startsWith("/api/memories/") && method === "DELETE") {
      const id = decodeURIComponent(pathname.slice("/api/memories/".length));
      if (!id) throw new HttpError(400, "Missing memory id");
      const session = this.controller.getSessionInfo();
      const deleted = this.controller.memory.delete(id, {
        workspaceId: session.workspaceId,
        sessionId: session.sessionId,
      });
      if (!deleted) {
        throw new HttpError(404, `Memory "${id}" not found`);
      }
      this.broadcastSse("state_changed", { reason: "memory_deleted", id });
      sendJson(res, 200, { ok: true, id });
      return;
    }

    if (pathname.startsWith("/api/approvals/") && method === "POST") {
      const id = decodeURIComponent(pathname.slice("/api/approvals/".length));
      const entry = this.pendingApprovals.get(id);
      if (!entry) {
        throw new HttpError(404, `Pending approval "${id}" not found`);
      }
      const body = await readJsonBody(req);
      const decision = typeof body.decision === "string" ? body.decision.trim() : "";
      if (!VALID_DECISIONS.has(decision)) {
        throw new HttpError(400, "Invalid decision. Expected: allow, allow_session, deny");
      }
      this.pendingApprovals.delete(id);
      entry.resolve(decision as ToolApprovalDecision);
      this.broadcastSse("approval_resolved", { id, decision });
      sendJson(res, 200, { ok: true, id, decision });
      return;
    }

    sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
  }

  private serveStaticAsset(pathname: string, headOnly: boolean, res: ServerResponse): void {
    const indexPath = resolve(this.staticDir, "index.html");
    if (!existsSync(indexPath)) {
      const fallback = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>acode GUI — Assets Not Built</title></head>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:64px auto;padding:0 20px;line-height:1.6;">
  <h1>acode GUI assets not found</h1>
  <p>Run <code>pnpm build:gui</code> (or <code>pnpm build</code>) to compile the Web UI into <code>dist/ui/gui/public/</code>, then refresh this page.</p>
</body>
</html>`;
      res.writeHead(503, { "Content-Type": "text/html; charset=utf-8" });
      res.end(headOnly ? undefined : fallback);
      return;
    }

    const decodedPath = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
    const relativePath = decodedPath.replace(/^\/+/, "");
    const candidate = resolve(this.staticDir, relativePath);

    // Prevent directory traversal outside staticDir
    const normalizedRoot = this.staticDir.endsWith(sep)
      ? this.staticDir
      : `${this.staticDir}${sep}`;
    let filePath = indexPath;
    if (
      (candidate === this.staticDir || candidate.startsWith(normalizedRoot)) &&
      existsSync(candidate) &&
      statSync(candidate).isFile()
    ) {
      filePath = candidate;
    }

    const ext = extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";

    if (filePath === indexPath) {
      let html = readFileSync(indexPath, "utf8");
      if (this.requireAuth) {
        const metaTag = `<meta name="acode-token" content="${escapeHtmlAttr(this.authToken)}" />`;
        html = html.includes("</head>")
          ? html.replace("</head>", `  ${metaTag}\n  </head>`)
          : `${metaTag}\n${html}`;
      }
      res.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
      });
      res.end(headOnly ? undefined : html);
      return;
    }

    const content = readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": filePath.includes(`${sep}assets${sep}`)
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    });
    res.end(headOnly ? undefined : content);
  }
}

export function createGuiServer(
  controller: AgentController,
  options?: GuiServerOptions,
): GuiServer {
  return new GuiServer(controller, options);
}
