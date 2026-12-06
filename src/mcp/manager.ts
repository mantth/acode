import type { MCPServerConfig } from "../config/types.js";
import type { ToolDefinition } from "../core/types.js";
import type { MCPServerStatus } from "../plugins/types.js";
import type { ToolRegistry } from "../tools/registry.js";
import { type ConnectedMCPClient, connectMCPServer } from "./transport-factory.js";

interface ManagedServer {
  name: string;
  config: MCPServerConfig;
  connection: ConnectedMCPClient | null;
  toolNames: string[];
  error?: string;
  lastCheckedAt?: string;
}

export type MCPStatusListener = (statuses: MCPServerStatus[]) => void;

const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 30_000;
const PROBE_TIMEOUT_MS = 8_000;

function sanitizeIdentifier(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function isReconnectableMcpError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /session not found/i.test(msg) ||
    /invalid session/i.test(msg) ||
    /session expired/i.test(msg) ||
    /no such session/i.test(msg) ||
    /unknown(?: sse)? session/i.test(msg) ||
    /(?:http\s*|status\s*)404\b/i.test(msg) ||
    /\b404\b.*(?:endpoint|session|mcp)/i.test(msg) ||
    /-32001\b/.test(msg) ||
    /not connected/i.test(msg) ||
    /connection closed/i.test(msg) ||
    /transport(?: is)? closed/i.test(msg) ||
    /stream closed/i.test(msg) ||
    /socket hang up/i.test(msg) ||
    /fetch failed/i.test(msg) ||
    /\b(?:ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|ENOTFOUND)\b/i.test(msg)
  );
}

function formatMcpCallResult(result: {
  content?: Array<Record<string, unknown>>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}): { content: string; isError: boolean } {
  const parts: string[] = [];

  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      } else if (item.type === "resource" && typeof item.resource === "object" && item.resource) {
        const res = item.resource as { uri?: string; text?: string };
        parts.push(res.text ? `[Resource ${res.uri ?? ""}]\n${res.text}` : JSON.stringify(res));
      } else if (item.type === "image") {
        parts.push(`[Image: ${String(item.mimeType ?? "image/*")}]`);
      } else {
        parts.push(JSON.stringify(item));
      }
    }
  }

  if (parts.length === 0 && result.structuredContent) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }

  return {
    content: parts.join("\n").trim() || "(empty MCP tool response)",
    isError: Boolean(result.isError),
  };
}

/**
 * Manages multiple MCP server connections (stdio, legacy stateful SSE, modern stateless/stateful Streamable HTTP)
 * and bridges their tools/resources/prompts into the local ToolRegistry.
 */
export class MCPManager {
  private readonly servers = new Map<string, ManagedServer>();
  private readonly listeners = new Set<MCPStatusListener>();
  private readonly reconnecting = new Map<string, Promise<MCPServerStatus>>();
  private serverConfigs: Record<string, MCPServerConfig> = {};
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private probing = false;

  constructor(private readonly toolRegistry: ToolRegistry) {}

  subscribe(listener: MCPStatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(): void {
    const snapshot = this.listStatus();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Listener errors must never disrupt MCP management
      }
    }
  }

  async connectAll(serverConfigs: Record<string, MCPServerConfig>): Promise<MCPServerStatus[]> {
    this.serverConfigs = { ...serverConfigs };
    const entries = Object.entries(serverConfigs);
    await Promise.all(
      entries.map(async ([name, cfg]) => {
        if (!cfg.enabled) return;
        try {
          await this.connectServer(name, cfg);
        } catch {
          // Error is recorded in server status so one failing MCP server never blocks agent startup
        }
      }),
    );
    return this.listStatus();
  }

  async connectServer(name: string, config: MCPServerConfig): Promise<MCPServerStatus> {
    if (this.servers.has(name)) {
      await this.disconnectServer(name);
    }

    const managed: ManagedServer = {
      name,
      config,
      connection: null,
      toolNames: [],
    };
    this.servers.set(name, managed);

    try {
      const connection = await connectMCPServer(name, config);
      managed.connection = connection;

      const toolsResp = await connection.client.listTools();
      const safeServer = sanitizeIdentifier(name);

      for (const remoteTool of toolsResp.tools) {
        const bridgedName = `mcp__${safeServer}__${sanitizeIdentifier(remoteTool.name)}`;
        const jsonSchema: Record<string, unknown> =
          remoteTool.inputSchema && typeof remoteTool.inputSchema === "object"
            ? (remoteTool.inputSchema as Record<string, unknown>)
            : { type: "object", properties: {} };

        const toolDef: ToolDefinition = {
          name: bridgedName,
          description: `[MCP:${name}] ${remoteTool.description ?? remoteTool.name}`,
          category: "mcp",
          jsonSchema,
          execute: async (args) => {
            const invokeOnce = async (conn: ConnectedMCPClient) => {
              const callResp = await conn.client.callTool(
                {
                  name: remoteTool.name,
                  arguments: args,
                },
                { timeout: config.timeoutMs },
              );
              return formatMcpCallResult(
                callResp as {
                  content?: Array<Record<string, unknown>>;
                  structuredContent?: Record<string, unknown>;
                  isError?: boolean;
                },
              );
            };

            let active = this.servers.get(name)?.connection;
            if (!active) {
              const recovered = await this.reconnectServer(name);
              active = this.servers.get(name)?.connection;
              if (!recovered.connected || !active) {
                return {
                  content: `MCP server "${name}" is not connected${recovered.error ? `: ${recovered.error}` : "."}`,
                  isError: true,
                };
              }
            }

            try {
              return await invokeOnce(active);
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              if (!isReconnectableMcpError(err)) {
                return { content: errMsg, isError: true };
              }
              const recovered = await this.reconnectServer(name);
              const nextConn = this.servers.get(name)?.connection;
              if (!recovered.connected || !nextConn) {
                return {
                  content: `MCP server "${name}" connection lost (${errMsg}) and reconnect failed: ${recovered.error ?? "unknown error"}`,
                  isError: true,
                };
              }
              try {
                return await invokeOnce(nextConn);
              } catch (retryErr) {
                const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
                return { content: retryMsg, isError: true };
              }
            }
          },
        };

        this.toolRegistry.register(toolDef);
        managed.toolNames.push(bridgedName);
      }

      managed.lastCheckedAt = new Date().toISOString();
      this.notifyListeners();
      return this.toStatus(managed);
    } catch (err) {
      managed.error = err instanceof Error ? err.message : String(err);
      managed.lastCheckedAt = new Date().toISOString();
      this.notifyListeners();
      throw err;
    }
  }

  async reconnectServer(name: string): Promise<MCPServerStatus> {
    const inflight = this.reconnecting.get(name);
    if (inflight) return inflight;

    const cfg = this.servers.get(name)?.config ?? this.serverConfigs[name];
    if (!cfg) {
      throw new Error(`MCP server "${name}" is not configured.`);
    }

    const promise = (async () => {
      try {
        return await this.connectServer(name, cfg);
      } catch {
        const managed = this.servers.get(name);
        if (managed) return this.toStatus(managed);
        return {
          name,
          transport: cfg.transport,
          connected: false,
          toolCount: 0,
          error: "Failed to reconnect",
          lastCheckedAt: new Date().toISOString(),
        };
      }
    })();

    this.reconnecting.set(name, promise);
    try {
      return await promise;
    } finally {
      if (this.reconnecting.get(name) === promise) {
        this.reconnecting.delete(name);
      }
    }
  }

  async reconnectAll(): Promise<MCPServerStatus[]> {
    const names = new Set<string>([...this.servers.keys(), ...Object.keys(this.serverConfigs)]);
    await Promise.all(
      [...names].map(async (name) => {
        const cfg = this.servers.get(name)?.config ?? this.serverConfigs[name];
        if (!cfg || !cfg.enabled) return;
        await this.reconnectServer(name);
      }),
    );
    return this.listStatus();
  }

  async probeServer(
    name: string,
    options?: { autoReconnect?: boolean },
  ): Promise<MCPServerStatus | null> {
    const managed = this.servers.get(name);
    if (!managed) return null;
    if (!managed.config.enabled) return this.toStatus(managed);

    const autoReconnect = options?.autoReconnect ?? true;

    if (!managed.connection) {
      if (autoReconnect) {
        return await this.reconnectServer(name);
      }
      managed.lastCheckedAt = new Date().toISOString();
      return this.toStatus(managed);
    }

    const timeout = Math.min(managed.config.timeoutMs, PROBE_TIMEOUT_MS);
    try {
      await managed.connection.client.ping({ timeout });
      managed.error = undefined;
      managed.lastCheckedAt = new Date().toISOString();
      return this.toStatus(managed);
    } catch (pingErr) {
      // Some legacy MCP servers do not implement ping (-32601); fall back to listTools()
      const msg = pingErr instanceof Error ? pingErr.message : String(pingErr);
      if (msg.includes("-32601") || /method not found/i.test(msg)) {
        try {
          await managed.connection.client.listTools(undefined, { timeout });
          managed.error = undefined;
          managed.lastCheckedAt = new Date().toISOString();
          return this.toStatus(managed);
        } catch (listErr) {
          managed.error = listErr instanceof Error ? listErr.message : String(listErr);
        }
      } else {
        managed.error = msg;
      }

      // Mark disconnected & clean up dead tools
      for (const toolName of managed.toolNames) {
        this.toolRegistry.unregister(toolName);
      }
      managed.toolNames = [];
      await managed.connection.client.close().catch(() => {});
      managed.connection = null;
      managed.lastCheckedAt = new Date().toISOString();
      this.notifyListeners();

      if (autoReconnect) {
        return await this.reconnectServer(name);
      }
      return this.toStatus(managed);
    }
  }

  async probeAll(options?: { autoReconnect?: boolean }): Promise<MCPServerStatus[]> {
    if (this.probing) return this.listStatus();
    this.probing = true;
    try {
      const names = [...this.servers.keys()];
      await Promise.all(names.map((name) => this.probeServer(name, options)));
      return this.listStatus();
    } finally {
      this.probing = false;
    }
  }

  startHealthCheck(intervalMs = DEFAULT_HEALTH_CHECK_INTERVAL_MS): void {
    this.stopHealthCheck();
    if (intervalMs <= 0) return;
    this.healthTimer = setInterval(() => {
      void this.probeAll({ autoReconnect: true });
    }, intervalMs);
    this.healthTimer.unref?.();
  }

  stopHealthCheck(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  async disconnectServer(name: string): Promise<void> {
    const managed = this.servers.get(name);
    if (!managed) return;

    for (const toolName of managed.toolNames) {
      this.toolRegistry.unregister(toolName);
    }
    managed.toolNames = [];

    if (managed.connection) {
      await managed.connection.client.close().catch(() => {});
      managed.connection = null;
    }

    this.servers.delete(name);
  }

  async disconnectAll(): Promise<void> {
    this.stopHealthCheck();
    const names = [...this.servers.keys()];
    await Promise.all(names.map((name) => this.disconnectServer(name)));
  }

  listStatus(): MCPServerStatus[] {
    return [...this.servers.values()].map((m) => this.toStatus(m));
  }

  private toStatus(managed: ManagedServer): MCPServerStatus {
    return {
      name: managed.name,
      transport: managed.connection?.resolvedTransport ?? managed.config.transport,
      connected: managed.connection !== null,
      toolCount: managed.toolNames.length,
      sessionId: managed.connection?.getSessionId(),
      error: managed.error,
      lastCheckedAt: managed.lastCheckedAt,
    };
  }
}
