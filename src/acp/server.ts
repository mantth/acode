import { Readable, Writable } from "node:stream";
import {
  type ContentBlock as AcpContentBlock,
  type StopReason as AcpStopReason,
  type AgentApp,
  type AgentConnection,
  type AgentContext,
  agent,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type SessionModeState,
  type ToolKind,
} from "@agentclientprotocol/sdk";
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

export const ACP_PROTOCOL_VERSION = PROTOCOL_VERSION;
export type AcpPromptContentBlock = AcpContentBlock;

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

function mapToolCategoryToAcpKind(category: ToolCategory, toolName?: string): ToolKind {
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

function mapStopReasonToAcp(reason: StopReason, cancelled: boolean): AcpStopReason {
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

function buildModesPayload(currentMode: PermissionMode): SessionModeState {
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

export function extractAcpPromptInput(blocks: AcpContentBlock[]): {
  text: string;
  images: ImageContentBlock[];
} {
  const textParts: string[] = [];
  const images: ImageContentBlock[] = [];

  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") {
      textParts.push(block.text);
    } else if (block.type === "image") {
      images.push({
        type: "image",
        data: block.data,
        mediaType: block.mimeType,
      });
    } else if (block.type === "resource") {
      const resource = block.resource;
      const uri = resource.uri ?? "resource";
      if ("text" in resource && typeof resource.text === "string") {
        textParts.push(`<resource uri="${uri}">\n${resource.text}\n</resource>`);
      } else {
        textParts.push(`[Resource: ${uri}]`);
      }
    } else if (block.type === "resource_link") {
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
 * Agent Client Protocol (ACP) stdio JSON-RPC 2.0 server built on the official
 * `@agentclientprotocol/sdk` and backed by acode's `SessionRuntime`.
 */
export class AcpServer {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly defaultCwd: string;
  private readonly agentName: string;
  private readonly agentVersion: string;
  private readonly createRuntime: (params: AcpRuntimeFactoryParams) => Promise<SessionRuntime>;

  private readonly sessions = new Map<string, AcpSessionEntry>();
  private connection: AgentConnection | null = null;
  private closed = false;

  readonly app: AgentApp;

  constructor(options: AcpServerOptions) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.defaultCwd = options.defaultCwd ?? process.cwd();
    this.agentName = options.agentName ?? "acode";
    this.agentVersion = options.agentVersion ?? "0.1.0";
    this.createRuntime = options.createRuntime;
    this.app = this.buildAgentApp();
  }

  private wireSessionApproval(
    sessionId: string,
    runtime: SessionRuntime,
    client: AgentContext,
  ): void {
    runtime.setApprovalHandler(async (req: ToolApprovalRequest): Promise<ToolApprovalDecision> => {
      try {
        const res = await client.request("session/request_permission", {
          sessionId,
          toolCall: {
            toolCallId: req.toolCallId,
            title: req.reason ? `${req.toolName}: ${req.reason}` : req.toolName,
            kind: mapToolCategoryToAcpKind(req.category, req.toolName),
            status: "pending",
            rawInput: req.args,
            ...(req.previewDiff
              ? {
                  content: [
                    {
                      type: "content" as const,
                      content: { type: "text" as const, text: req.previewDiff },
                    },
                  ],
                }
              : {}),
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow_always", name: "Allow for session", kind: "allow_always" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        });

        if (res.outcome.outcome === "cancelled") {
          return "deny";
        }
        if (res.outcome.optionId === "allow_always") return "allow_session";
        if (res.outcome.optionId === "allow_once") return "allow";
        return "deny";
      } catch {
        return "deny";
      }
    });
  }

  private async ensureSession(
    cwd: string,
    client: AgentContext,
    sessionId?: string,
  ): Promise<AcpSessionEntry> {
    if (sessionId) {
      const existing = this.sessions.get(sessionId);
      if (existing) {
        this.wireSessionApproval(sessionId, existing.runtime, client);
        return existing;
      }
    }
    const targetCwd = cwd.trim().length > 0 ? cwd : this.defaultCwd;
    const runtime = await this.createRuntime({ cwd: targetCwd, sessionId });
    const resolvedId = runtime.getSessionInfo().sessionId;
    this.wireSessionApproval(resolvedId, runtime, client);
    const entry: AcpSessionEntry = {
      sessionId: resolvedId,
      runtime,
      cancelled: false,
    };
    this.sessions.set(resolvedId, entry);
    return entry;
  }

  private buildAgentApp(): AgentApp {
    return agent()
      .onRequest("initialize", ({ params }) => ({
        protocolVersion: Math.min(params.protocolVersion, PROTOCOL_VERSION),
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {
            image: true,
            embeddedContext: true,
          },
          sessionCapabilities: {
            resume: {},
            close: {},
          },
        },
        agentInfo: {
          name: this.agentName,
          title: this.agentName,
          version: this.agentVersion,
        },
        authMethods: [],
      }))
      .onRequest("authenticate", () => ({}))
      .onRequest("session/new", async ({ params, client }) => {
        const entry = await this.ensureSession(params.cwd, client);
        return {
          sessionId: entry.sessionId,
          modes: buildModesPayload(entry.runtime.getPermissionMode()),
        };
      })
      .onRequest("session/load", async ({ params, client }) => {
        const entry = await this.ensureSession(params.cwd, client, params.sessionId);
        for (const msg of entry.runtime.getActiveMessages()) {
          const text = extractTextFromBlocks(msg.content);
          if (!text) continue;
          if (msg.role === "user") {
            await client.notify("session/update", {
              sessionId: entry.sessionId,
              update: {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text },
              },
            });
          } else if (msg.role === "assistant") {
            await client.notify("session/update", {
              sessionId: entry.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text },
              },
            });
          }
        }
        return {
          modes: buildModesPayload(entry.runtime.getPermissionMode()),
        };
      })
      .onRequest("session/resume", async ({ params, client }) => {
        const entry = await this.ensureSession(params.cwd, client, params.sessionId);
        return {
          modes: buildModesPayload(entry.runtime.getPermissionMode()),
        };
      })
      .onRequest("session/close", async ({ params }) => {
        const entry = this.sessions.get(params.sessionId);
        if (entry) {
          this.sessions.delete(params.sessionId);
          await entry.runtime.dispose();
        }
        return {};
      })
      .onRequest("session/set_mode", async ({ params, client }) => {
        const entry = this.sessions.get(params.sessionId);
        if (!entry) {
          throw RequestError.invalidParams(undefined, `Session not found: ${params.sessionId}`);
        }
        const normalized = normalizePermissionMode(params.modeId);
        if (!normalized) {
          throw RequestError.invalidParams(
            undefined,
            `Invalid modeId "${params.modeId}". Expected one of: ${PERMISSION_MODES.join(", ")}`,
          );
        }
        entry.runtime.setPermissionMode(normalized);
        await client.notify("session/update", {
          sessionId: entry.sessionId,
          update: {
            sessionUpdate: "current_mode_update",
            currentModeId: normalized,
          },
        });
        return {};
      })
      .onRequest("session/prompt", async ({ params, client }) => {
        const entry = this.sessions.get(params.sessionId);
        if (!entry) {
          throw RequestError.invalidParams(undefined, `Session not found: ${params.sessionId}`);
        }
        const { text, images } = extractAcpPromptInput(params.prompt);
        if (!text && images.length === 0) {
          throw RequestError.invalidParams(undefined, "Prompt content is empty");
        }

        entry.cancelled = false;
        let stopReason: StopReason = "stop";
        const pendingUpdates: Promise<void>[] = [];

        const pushUpdate = (promise: Promise<void>) => {
          pendingUpdates.push(promise.catch(() => {}));
        };

        const unsubscribe = entry.runtime.eventBus.subscribe((event: AgentEvent) => {
          if (event.type === "message_delta") {
            pushUpdate(
              client.notify("session/update", {
                sessionId: entry.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: event.delta },
                },
              }),
            );
          } else if (event.type === "thinking_delta") {
            pushUpdate(
              client.notify("session/update", {
                sessionId: entry.sessionId,
                update: {
                  sessionUpdate: "agent_thought_chunk",
                  content: { type: "text", text: event.delta },
                },
              }),
            );
          } else if (event.type === "tool_start") {
            const toolDef = entry.runtime.toolRegistry.get(event.toolName);
            pushUpdate(
              client.notify("session/update", {
                sessionId: entry.sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: event.toolCallId,
                  title: event.toolName,
                  kind: mapToolCategoryToAcpKind(toolDef?.category ?? "custom", event.toolName),
                  status: "in_progress",
                  rawInput: event.args,
                },
              }),
            );
          } else if (event.type === "tool_end") {
            pushUpdate(
              client.notify("session/update", {
                sessionId: entry.sessionId,
                update: {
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
                },
              }),
            );
          } else if (event.type === "todo_updated") {
            pushUpdate(
              client.notify("session/update", {
                sessionId: entry.sessionId,
                update: {
                  sessionUpdate: "plan",
                  entries: event.items.map((item) => ({
                    content: item.content,
                    priority: item.priority ?? "medium",
                    status: item.status === "cancelled" ? "completed" : item.status,
                  })),
                },
              }),
            );
          } else if (event.type === "turn_end" || event.type === "agent_end") {
            stopReason = event.stopReason;
          }
        });

        try {
          await entry.runtime.prompt(text, images.length > 0 ? images : undefined);
          await Promise.allSettled(pendingUpdates);
        } catch (err) {
          await Promise.allSettled(pendingUpdates);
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
      })
      .onNotification("session/cancel", ({ params }) => {
        const entry = this.sessions.get(params.sessionId);
        if (!entry) return;
        entry.cancelled = true;
        entry.runtime.abort();
      });
  }

  /**
   * Connects the ACP AgentApp to the stdio NDJSON stream and resolves once closed.
   */
  async start(): Promise<void> {
    if (this.connection) return;
    const outputWeb = Writable.toWeb(this.output) as WritableStream<Uint8Array>;
    const inputWeb = Readable.toWeb(this.input) as ReadableStream<Uint8Array>;
    const stream = ndJsonStream(outputWeb, inputWeb);
    this.connection = this.app.connect(stream);
    try {
      await this.connection.closed;
    } finally {
      await this.stop();
    }
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.connection?.close();
    this.connection = null;

    const entries = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(entries.map((entry) => entry.runtime.dispose()));
  }
}
