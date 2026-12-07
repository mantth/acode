import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { SessionRuntime } from "../core/session-runtime.js";
import {
  type AgentEvent,
  extractTextFromBlocks,
  type ImageContentBlock,
  normalizePermissionMode,
  PERMISSION_MODES,
  type PermissionMode,
  type StopReason,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolCategory,
} from "../core/types.js";

export const ACP_PROTOCOL_VERSION = 1;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface AcpPromptContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  title?: string;
  resource?: {
    uri?: string;
    text?: string;
    mimeType?: string;
  };
}

export interface AcpRuntimeFactoryParams {
  cwd: string;
  sessionId?: string;
}

export interface AcpServerOptions {
  input?: Readable;
  output?: Writable;
  defaultCwd?: string;
  agentName?: string;
  agentVersion?: string;
  createRuntime: (params: AcpRuntimeFactoryParams) => Promise<SessionRuntime>;
}

interface AcpSessionEntry {
  sessionId: string;
  runtime: SessionRuntime;
  cancelled: boolean;
}

interface PendingOutgoingRequest {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

function mapToolCategoryToAcpKind(category: ToolCategory, toolName?: string): string {
  const lower = (toolName ?? "").toLowerCase();
  if (lower.includes("read") || lower.includes("view") || lower.includes("glob")) return "read";
  if (lower.includes("grep") || lower.includes("search") || lower.includes("find")) return "search";
  if (lower.includes("write") || lower.includes("edit") || lower.includes("patch")) return "edit";
  if (lower.includes("delete") || lower.includes("remove")) return "delete";
  if (lower.includes("fetch") || lower.includes("web")) return "fetch";
  switch (category) {
    case "read":
      return "read";
    case "write":
      return "edit";
    case "execute":
      return "execute";
    case "network":
      return "fetch";
    default:
      return "other";
  }
}

function mapStopReasonToAcp(reason: StopReason, cancelled: boolean): string {
  if (cancelled || reason === "aborted") return "cancelled";
  switch (reason) {
    case "length":
      return "max_tokens";
    case "error":
      return "refusal";
    default:
      return "end_turn";
  }
}

function buildModesPayload(currentMode: PermissionMode) {
  const descriptions: Record<PermissionMode, { name: string; description: string }> = {
    default: {
      name: "Default",
      description: "Read-only tools run automatically; mutating or shell tools ask for permission.",
    },
    "read-only": {
      name: "Read-Only",
      description: "Only read-only inspection and analysis tools are permitted.",
    },
    "auto-edit": {
      name: "Auto-Edit",
      description:
        "File edits are approved automatically; shell commands still ask for permission.",
    },
    "full-auto": {
      name: "Full Auto",
      description: "All workspace tools execute automatically without interactive approval.",
    },
  };

  return {
    currentModeId: currentMode,
    availableModes: PERMISSION_MODES.map((id) => ({
      id,
      name: descriptions[id].name,
      description: descriptions[id].description,
    })),
  };
}

export function extractAcpPromptInput(blocks: AcpPromptContentBlock[]): {
  text: string;
  images: ImageContentBlock[];
} {
  const textParts: string[] = [];
  const images: ImageContentBlock[] = [];

  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (
      block.type === "image" &&
      typeof block.data === "string" &&
      typeof block.mimeType === "string"
    ) {
      images.push({
        type: "image",
        data: block.data,
        mediaType: block.mimeType,
      });
    } else if (block.type === "resource" && block.resource) {
      const uri = block.resource.uri ?? "resource";
      if (typeof block.resource.text === "string") {
        textParts.push(`<resource uri="${uri}">\n${block.resource.text}\n</resource>`);
      } else {
        textParts.push(`[Resource: ${uri}]`);
      }
    } else if (block.type === "resource_link" && typeof block.uri === "string") {
      const label = block.title || block.name || block.uri;
      textParts.push(`[Resource Link: ${label} (${block.uri})]`);
    }
  }

  return {
    text: textParts.join("\n").trim(),
    images,
  };
}

/**
 * Agent Client Protocol (ACP) stdio JSON-RPC 2.0 server backed by acode's SessionRuntime.
 * Supports bidirectional communication (streaming session/update, session/cancel,
 * and interactive session/request_permission).
 */
export class AcpServer {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly defaultCwd: string;
  private readonly agentName: string;
  private readonly agentVersion: string;
  private readonly createRuntime: (params: AcpRuntimeFactoryParams) => Promise<SessionRuntime>;

  private readonly sessions = new Map<string, AcpSessionEntry>();
  private readonly pendingOutgoing = new Map<number, PendingOutgoingRequest>();
  private nextOutgoingId = 1;
  private closed = false;
  private rl: ReturnType<typeof createInterface> | null = null;

  constructor(options: AcpServerOptions) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.defaultCwd = options.defaultCwd ?? process.cwd();
    this.agentName = options.agentName ?? "acode";
    this.agentVersion = options.agentVersion ?? "0.1.0";
    this.createRuntime = options.createRuntime;
  }

  private sendMessage(payload: Record<string, unknown>): void {
    if (this.closed) return;
    this.output.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
  }

  private sendResult(id: string | number | null, result: unknown): void {
    this.sendMessage({ id, result });
  }

  private sendError(
    id: string | number | null,
    code: number,
    message: string,
    data?: unknown,
  ): void {
    const error: Record<string, unknown> = { code, message };
    if (data !== undefined) error.data = data;
    this.sendMessage({ id, error });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.sendMessage({ method, params });
  }

  private sendRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("ACP server is closed"));
    }
    const id = this.nextOutgoingId++;
    return new Promise((resolve, reject) => {
      this.pendingOutgoing.set(id, { resolve, reject });
      this.sendMessage({ id, method, params });
    });
  }

  private sendSessionUpdate(sessionId: string, update: Record<string, unknown>): void {
    this.sendNotification("session/update", {
      sessionId,
      update,
    });
  }

  private wireSessionApproval(sessionId: string, runtime: SessionRuntime): void {
    runtime.setApprovalHandler(async (req: ToolApprovalRequest): Promise<ToolApprovalDecision> => {
      const content: Array<Record<string, unknown>> = [];
      if (req.previewDiff) {
        content.push({
          type: "content",
          content: { type: "text", text: req.previewDiff },
        });
      }
      try {
        const raw = (await this.sendRequest("session/request_permission", {
          sessionId,
          toolCall: {
            toolCallId: req.toolCallId,
            title: req.reason ? `${req.toolName}: ${req.reason}` : req.toolName,
            kind: mapToolCategoryToAcpKind(req.category, req.toolName),
            status: "pending",
            rawInput: req.args,
            ...(content.length > 0 ? { content } : {}),
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow_always", name: "Allow for session", kind: "allow_always" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        })) as { outcome?: { outcome?: string; optionId?: string } } | undefined;

        const outcome = raw?.outcome;
        if (!outcome || outcome.outcome === "cancelled") {
          return "deny";
        }
        if (outcome.optionId === "allow_always") return "allow_session";
        if (outcome.optionId === "allow_once") return "allow";
        return "deny";
      } catch {
        return "deny";
      }
    });
  }

  private async handleInitialize(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const requestedVersion =
      typeof params.protocolVersion === "number" ? params.protocolVersion : ACP_PROTOCOL_VERSION;
    return {
      protocolVersion: Math.min(requestedVersion, ACP_PROTOCOL_VERSION),
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: true,
          embeddedContext: true,
        },
      },
      agentInfo: {
        name: this.agentName,
        title: this.agentName,
        version: this.agentVersion,
      },
      authMethods: [],
    };
  }

  private async handleSessionNew(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const cwd =
      typeof params.cwd === "string" && params.cwd.trim().length > 0 ? params.cwd : this.defaultCwd;
    const runtime = await this.createRuntime({ cwd });
    const sessionInfo = runtime.getSessionInfo();
    const sessionId = sessionInfo.sessionId;
    this.wireSessionApproval(sessionId, runtime);
    this.sessions.set(sessionId, {
      sessionId,
      runtime,
      cancelled: false,
    });
    return {
      sessionId,
      modes: buildModesPayload(runtime.getPermissionMode()),
    };
  }

  private async handleSessionLoad(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
    if (!sessionId) {
      throw Object.assign(new Error("Missing required parameter: sessionId"), { code: -32602 });
    }
    const cwd =
      typeof params.cwd === "string" && params.cwd.trim().length > 0 ? params.cwd : this.defaultCwd;

    let entry = this.sessions.get(sessionId);
    if (!entry) {
      const runtime = await this.createRuntime({ cwd, sessionId });
      this.wireSessionApproval(sessionId, runtime);
      entry = {
        sessionId,
        runtime,
        cancelled: false,
      };
      this.sessions.set(sessionId, entry);
    }

    // Replay existing session messages as ACP session/update notifications per spec
    for (const msg of entry.runtime.getActiveMessages()) {
      const text = extractTextFromBlocks(msg.content);
      if (!text) continue;
      if (msg.role === "user") {
        this.sendSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text },
        });
      } else if (msg.role === "assistant") {
        this.sendSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        });
      }
    }

    return {
      sessionId,
      modes: buildModesPayload(entry.runtime.getPermissionMode()),
    };
  }

  private async handleSessionSetMode(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const modeIdRaw = typeof params.modeId === "string" ? params.modeId : "";
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: -32602 });
    }
    const normalized = normalizePermissionMode(modeIdRaw);
    if (!normalized) {
      throw Object.assign(
        new Error(`Invalid modeId "${modeIdRaw}". Expected one of: ${PERMISSION_MODES.join(", ")}`),
        { code: -32602 },
      );
    }
    entry.runtime.setPermissionMode(normalized);
    this.sendSessionUpdate(sessionId, {
      sessionUpdate: "current_mode_update",
      currentModeId: normalized,
    });
    return {};
  }

  private async handleSessionPrompt(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: -32602 });
    }
    const promptBlocks = Array.isArray(params.prompt)
      ? (params.prompt as AcpPromptContentBlock[])
      : [];
    const { text, images } = extractAcpPromptInput(promptBlocks);
    if (!text && images.length === 0) {
      throw Object.assign(new Error("Prompt content is empty"), { code: -32602 });
    }

    entry.cancelled = false;
    let stopReason: StopReason = "stop";

    const unsubscribe = entry.runtime.eventBus.subscribe((event: AgentEvent) => {
      if (event.type === "message_delta") {
        this.sendSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: event.delta },
        });
      } else if (event.type === "thinking_delta") {
        this.sendSessionUpdate(sessionId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: event.delta },
        });
      } else if (event.type === "tool_start") {
        const toolDef = entry.runtime.toolRegistry.get(event.toolName);
        this.sendSessionUpdate(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: event.toolCallId,
          title: event.toolName,
          kind: mapToolCategoryToAcpKind(toolDef?.category ?? "custom", event.toolName),
          status: "in_progress",
          rawInput: event.args,
        });
      } else if (event.type === "tool_end") {
        this.sendSessionUpdate(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: event.toolCallId,
          status: event.result.isError ? "failed" : "completed",
          rawOutput: event.result.content,
          content: [
            {
              type: "content",
              content: { type: "text", text: event.result.content },
            },
          ],
        });
      } else if (event.type === "todo_updated") {
        this.sendSessionUpdate(sessionId, {
          sessionUpdate: "plan",
          entries: event.items.map((item) => ({
            content: item.content,
            priority: item.priority ?? "medium",
            status: item.status === "cancelled" ? "completed" : item.status,
          })),
        });
      } else if (event.type === "turn_end" || event.type === "agent_end") {
        stopReason = event.stopReason;
      }
    });

    try {
      await entry.runtime.prompt(text, images.length > 0 ? images : undefined);
    } catch (err) {
      if (entry.cancelled) {
        return { stopReason: "cancelled" };
      }
      throw err;
    } finally {
      unsubscribe();
    }

    return {
      stopReason: mapStopReasonToAcp(stopReason as StopReason, entry.cancelled),
    };
  }

  private handleSessionCancel(params: Record<string, unknown>): void {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.cancelled = true;
    entry.runtime.abort();
  }

  private async handleIncomingLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      this.sendError(null, -32700, "Parse error");
      return;
    }

    if (!msg || typeof msg !== "object") {
      this.sendError(null, -32600, "Invalid Request");
      return;
    }

    // Response to an outgoing Agent -> Client request (e.g. session/request_permission)
    if (msg.method === undefined && msg.id !== undefined && msg.id !== null) {
      const numericId = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const pending = this.pendingOutgoing.get(numericId);
      if (pending) {
        this.pendingOutgoing.delete(numericId);
        if (msg.error) {
          pending.reject(new Error(msg.error.message || "Client returned JSON-RPC error"));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    const method = msg.method;
    const params =
      msg.params && typeof msg.params === "object" ? msg.params : ({} as Record<string, unknown>);
    const isNotification = msg.id === undefined;

    if (typeof method !== "string") {
      if (!isNotification) {
        this.sendError(msg.id ?? null, -32600, "Invalid Request");
      }
      return;
    }

    if (method === "session/cancel") {
      this.handleSessionCancel(params);
      if (!isNotification) {
        this.sendResult(msg.id ?? null, {});
      }
      return;
    }

    if (isNotification) {
      // Ignore unknown notifications per JSON-RPC 2.0
      return;
    }

    const requestId = msg.id ?? null;
    try {
      let result: Record<string, unknown>;
      switch (method) {
        case "initialize":
          result = await this.handleInitialize(params);
          break;
        case "authenticate":
          result = {};
          break;
        case "session/new":
          result = await this.handleSessionNew(params);
          break;
        case "session/load":
          result = await this.handleSessionLoad(params);
          break;
        case "session/set_mode":
          result = await this.handleSessionSetMode(params);
          break;
        case "session/prompt":
          result = await this.handleSessionPrompt(params);
          break;
        default:
          this.sendError(requestId, -32601, `Method not found: ${method}`);
          return;
      }
      this.sendResult(requestId, result);
    } catch (err) {
      const code =
        typeof (err as { code?: unknown })?.code === "number"
          ? (err as { code: number }).code
          : -32603;
      const message = err instanceof Error ? err.message : String(err);
      this.sendError(requestId, code, message);
    }
  }

  /**
   * Starts reading NDJSON JSON-RPC messages from `input` until EOF or `stop()`.
   */
  async start(): Promise<void> {
    if (this.rl) return;
    this.rl = createInterface({
      input: this.input,
      crlfDelay: Number.POSITIVE_INFINITY,
    });

    await new Promise<void>((resolveDone) => {
      const rl = this.rl;
      if (!rl) {
        resolveDone();
        return;
      }
      rl.on("line", (line) => {
        // Dispatch asynchronously so session/cancel and permission responses are processed
        // concurrently while session/prompt is awaiting LLM/tool execution!
        void this.handleIncomingLine(line);
      });
      rl.once("close", () => {
        resolveDone();
      });
    });

    await this.stop();
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rl?.close();
    this.rl = null;

    for (const [id, pending] of this.pendingOutgoing.entries()) {
      this.pendingOutgoing.delete(id);
      pending.reject(new Error("ACP server stopped"));
    }

    const entries = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(entries.map((entry) => entry.runtime.dispose()));
  }
}
