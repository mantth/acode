import type { McpSubscription } from "@modelcontextprotocol/client";
import type { MCPServerConfig } from "../config/types.js";
import type { ToolDefinition } from "../core/types.js";
import type {
  MCPNotificationEvent,
  MCPResourceInfo,
  MCPResourceReadResult,
  MCPServerStatus,
} from "../plugins/types.js";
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

interface ModernListenState {
  subscription: McpSubscription | null;
  urisKey: string;
  connection: ConnectedMCPClient;
  syncInFlight: Promise<void> | null;
  pendingResync: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryAttempt: number;
}

export type MCPStatusListener = (statuses: MCPServerStatus[]) => void;
export type MCPNotificationListener = (event: MCPNotificationEvent) => void;

const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 30_000;
const PROBE_TIMEOUT_MS = 8_000;
const TRANSPORT_ERROR_RECONNECT_COOLDOWN_MS = 5_000;
const MODERN_RELISTEN_BASE_MS = 500;
const MODERN_RELISTEN_MAX_MS = 15_000;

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
  private readonly notificationListeners = new Set<MCPNotificationListener>();
  private readonly resourceSubscriptions = new Map<string, Map<string, number>>();
  private readonly modernListens = new Map<string, ModernListenState>();
  private readonly lastTransportReconnectAt = new Map<string, number>();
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

  subscribeNotifications(listener: MCPNotificationListener): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  private emitNotification(
    serverName: string,
    method: string,
    params?: Record<string, unknown>,
  ): void {
    const event: MCPNotificationEvent = {
      serverName,
      safeServerName: sanitizeIdentifier(serverName),
      method,
      ...(params ? { params } : {}),
    };
    for (const listener of this.notificationListeners) {
      try {
        listener(event);
      } catch {
        // Notification listener errors must never disrupt MCP management
      }
    }
  }

  private resolveManagedServer(nameOrSafe: string): ManagedServer | undefined {
    const exact = this.servers.get(nameOrSafe);
    if (exact) return exact;
    for (const managed of this.servers.values()) {
      if (sanitizeIdentifier(managed.name) === nameOrSafe) {
        return managed;
      }
    }
    return undefined;
  }

  private attachNotificationHandlers(name: string, connection: ConnectedMCPClient): void {
    connection.client.setNotificationHandler("notifications/resources/updated", (n) => {
      this.emitNotification(
        name,
        "notifications/resources/updated",
        n.params as Record<string, unknown> | undefined,
      );
    });
    connection.client.setNotificationHandler("notifications/resources/list_changed", (n) => {
      this.emitNotification(
        name,
        "notifications/resources/list_changed",
        n.params as Record<string, unknown> | undefined,
      );
    });
    connection.client.setNotificationHandler("notifications/message", (n) => {
      this.emitNotification(
        name,
        "notifications/message",
        n.params as Record<string, unknown> | undefined,
      );
    });
    connection.client.fallbackNotificationHandler = async (n) => {
      this.emitNotification(name, n.method, n.params as Record<string, unknown> | undefined);
    };

    // If the background GET SSE push stream hits a session-loss error (e.g. HTTP 404 after
    // server restart), trigger a coalesced reconnect with cooldown so live push self-heals fast.
    const prevOnError = connection.transport.onerror;
    connection.transport.onerror = (err: Error) => {
      prevOnError?.(err);
      if (this.servers.get(name)?.connection !== connection) return;
      if (!isReconnectableMcpError(err)) return;
      const now = Date.now();
      const last = this.lastTransportReconnectAt.get(name) ?? 0;
      if (now - last < TRANSPORT_ERROR_RECONNECT_COOLDOWN_MS) return;
      this.lastTransportReconnectAt.set(name, now);
      void this.reconnectServer(name).catch(() => {});
    };
  }

  private getSubscribedUris(name: string): string[] {
    const uriCounts = this.resourceSubscriptions.get(name);
    if (!uriCounts || uriCounts.size === 0) return [];
    return [...uriCounts.entries()]
      .filter(([, count]) => count > 0)
      .map(([uri]) => uri)
      .sort();
  }

  private async teardownModernListen(name: string): Promise<void> {
    const state = this.modernListens.get(name);
    if (!state) return;
    this.modernListens.delete(name);
    if (state.retryTimer) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    const sub = state.subscription;
    state.subscription = null;
    state.urisKey = "";
    if (sub) {
      await sub.close().catch(() => {});
    }
  }

  private scheduleModernRelisten(name: string, connection: ConnectedMCPClient): void {
    const state = this.modernListens.get(name);
    if (!state || state.connection !== connection) return;
    if (this.servers.get(name)?.connection !== connection) return;
    if (this.getSubscribedUris(name).length === 0) return;
    if (state.retryTimer) return;

    const delayMs = Math.min(
      MODERN_RELISTEN_BASE_MS * 2 ** state.retryAttempt,
      MODERN_RELISTEN_MAX_MS,
    );
    state.retryAttempt += 1;

    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      if (this.modernListens.get(name) !== state) return;
      if (this.servers.get(name)?.connection !== connection) return;
      if (this.getSubscribedUris(name).length === 0) return;

      void this.syncModernListen(name).catch((err) => {
        if (this.modernListens.get(name) !== state) return;
        if (this.servers.get(name)?.connection !== connection) return;
        // If a stateful 2026-07-28 server lost its session (404 session not found), reconnect.
        // For stateless endpoints (no sessionId) or transient restarts, retry listen directly.
        if (connection.getSessionId() && isReconnectableMcpError(err)) {
          const now = Date.now();
          const last = this.lastTransportReconnectAt.get(name) ?? 0;
          if (now - last >= TRANSPORT_ERROR_RECONNECT_COOLDOWN_MS) {
            this.lastTransportReconnectAt.set(name, now);
            void this.reconnectServer(name).catch(() => {});
            return;
          }
        }
        this.scheduleModernRelisten(name, connection);
      });
    }, delayMs);
    state.retryTimer.unref?.();
  }

  /**
   * Reconciles the single consolidated MCP 2026-07-28 `subscriptions/listen` stream for a server
   * against `this.resourceSubscriptions`. Opens the replacement stream BEFORE closing the old one
   * so there is no notification gap and online presence stays continuous.
   */
  private async syncModernListen(name: string): Promise<void> {
    const managed = this.servers.get(name);
    const connection = managed?.connection;
    if (!managed || !connection || connection.client.getProtocolEra() !== "modern") {
      await this.teardownModernListen(name);
      return;
    }

    let state = this.modernListens.get(name);
    if (state && state.connection !== connection) {
      await this.teardownModernListen(name);
      state = undefined;
    }
    if (!state) {
      state = {
        subscription: null,
        urisKey: "",
        connection,
        syncInFlight: null,
        pendingResync: false,
        retryTimer: null,
        retryAttempt: 0,
      };
      this.modernListens.set(name, state);
    }

    if (state.syncInFlight) {
      state.pendingResync = true;
      await state.syncInFlight;
      if (this.modernListens.get(name) === state && state.pendingResync) {
        return this.syncModernListen(name);
      }
      return;
    }

    const activeState = state;
    const runSync = async () => {
      for (;;) {
        activeState.pendingResync = false;
        if (activeState.retryTimer) {
          clearTimeout(activeState.retryTimer);
          activeState.retryTimer = null;
        }

        if (this.servers.get(name)?.connection !== connection) return;
        const desiredUris = this.getSubscribedUris(name);
        const desiredKey = JSON.stringify(desiredUris);

        if (activeState.subscription && activeState.urisKey === desiredKey) {
          if (!activeState.pendingResync) return;
          continue;
        }

        if (desiredUris.length === 0) {
          const old = activeState.subscription;
          activeState.subscription = null;
          activeState.urisKey = "";
          if (old) await old.close().catch(() => {});
          if (!activeState.pendingResync) return;
          continue;
        }

        if (!connection.client.getServerCapabilities()?.resources?.subscribe) {
          return;
        }

        const prevSub = activeState.subscription;
        const nextSub = await connection.client.listen(
          { resourceSubscriptions: desiredUris },
          { timeout: managed.config.timeoutMs },
        );

        if (
          this.modernListens.get(name) !== activeState ||
          this.servers.get(name)?.connection !== connection
        ) {
          await nextSub.close().catch(() => {});
          return;
        }

        activeState.subscription = nextSub;
        activeState.urisKey = desiredKey;
        activeState.retryAttempt = 0;

        if (prevSub) {
          await prevSub.close().catch(() => {});
        }

        void nextSub.closed.then((cause) => {
          if (cause === "local") return;
          const curState = this.modernListens.get(name);
          if (!curState || curState.subscription !== nextSub) return;
          curState.subscription = null;
          curState.urisKey = "";
          if (this.servers.get(name)?.connection !== connection) return;
          if (this.getSubscribedUris(name).length === 0) return;
          this.scheduleModernRelisten(name, connection);
        });

        if (!activeState.pendingResync) return;
      }
    };

    const p = runSync();
    activeState.syncInFlight = p;
    try {
      await p;
    } finally {
      if (activeState.syncInFlight === p) {
        activeState.syncInFlight = null;
      }
    }
  }

  private async restoreResourceSubscriptions(
    name: string,
    connection: ConnectedMCPClient,
  ): Promise<void> {
    const uris = this.getSubscribedUris(name);
    if (uris.length === 0) return;
    if (!connection.client.getServerCapabilities()?.resources?.subscribe) return;

    if (connection.client.getProtocolEra() === "modern") {
      await this.syncModernListen(name).catch(() => {});
      return;
    }
    await Promise.allSettled(uris.map((uri) => connection.client.subscribeResource({ uri })));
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
      this.attachNotificationHandlers(name, connection);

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
          group: "mcp",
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

      await this.restoreResourceSubscriptions(name, connection);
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
        if (!cfg?.enabled) return;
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
    const isUnsupportedProbeMethod = (errMsg: string): boolean =>
      errMsg.includes("-32601") ||
      /method not found/i.test(errMsg) ||
      /not supported/i.test(errMsg) ||
      /unsupported/i.test(errMsg);

    try {
      // MCP 2026-07-28 stateless endpoints (e.g. go-sdk Stateless: true) often disallow `ping`.
      // Use `server/discover` on modern 2026-07-28 connections; use `ping` on legacy connections.
      if (managed.connection.client.getProtocolEra() === "modern") {
        await managed.connection.client.discover({ timeout });
      } else {
        await managed.connection.client.ping({ timeout });
      }
      managed.error = undefined;
      managed.lastCheckedAt = new Date().toISOString();
      return this.toStatus(managed);
    } catch (probeErr) {
      // Some MCP servers (e.g. stateless HTTP or older servers) do not support ping/discover;
      // fall back to listTools() before treating the server as disconnected.
      const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
      if (isUnsupportedProbeMethod(msg)) {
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
      await this.teardownModernListen(name);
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

    await this.teardownModernListen(name);

    for (const toolName of managed.toolNames) {
      this.toolRegistry.unregister(toolName);
    }
    managed.toolNames = [];

    if (managed.connection) {
      await managed.connection.client.close().catch(() => {});
      managed.connection = null;
    }

    this.servers.delete(name);
    // Mirror connectServer: session-level registries clone MCP tools off this
    // manager's status notifications, so removals must notify too.
    this.notifyListeners();
  }

  async listResources(serverName: string): Promise<MCPResourceInfo[]> {
    const managed = this.resolveManagedServer(serverName);
    if (!managed?.connection) return [];
    const caps = managed.connection.client.getServerCapabilities();
    if (!caps?.resources) return [];
    try {
      const resp = await managed.connection.client.listResources(undefined, {
        timeout: managed.config.timeoutMs,
      });
      return (resp.resources ?? []).map((r) => ({
        uri: r.uri,
        name: r.name,
        ...(r.description ? { description: r.description } : {}),
        ...(r.mimeType ? { mimeType: r.mimeType } : {}),
      }));
    } catch (err) {
      if (!isReconnectableMcpError(err)) return [];
      const recovered = await this.reconnectServer(managed.name);
      const nextConn = this.servers.get(managed.name)?.connection;
      if (!recovered.connected || !nextConn) return [];
      const resp = await nextConn.client
        .listResources(undefined, { timeout: managed.config.timeoutMs })
        .catch(() => ({ resources: [] }));
      return (resp.resources ?? []).map((r) => ({
        uri: r.uri,
        name: r.name,
        ...(r.description ? { description: r.description } : {}),
        ...(r.mimeType ? { mimeType: r.mimeType } : {}),
      }));
    }
  }

  async readResource(serverName: string, uri: string): Promise<MCPResourceReadResult[]> {
    const managed = this.resolveManagedServer(serverName);
    if (!managed) {
      throw new Error(`MCP server "${serverName}" is not registered.`);
    }
    const readOnce = async (conn: ConnectedMCPClient): Promise<MCPResourceReadResult[]> => {
      const resp = await conn.client.readResource({ uri }, { timeout: managed.config.timeoutMs });
      return (resp.contents ?? []).map((item) => {
        const rec = item as { uri: string; mimeType?: string; text?: string; blob?: string };
        return {
          uri: rec.uri,
          ...(rec.mimeType ? { mimeType: rec.mimeType } : {}),
          ...(typeof rec.text === "string" ? { text: rec.text } : {}),
          ...(typeof rec.blob === "string" ? { blob: rec.blob } : {}),
        };
      });
    };

    let conn = managed.connection;
    if (!conn) {
      const recovered = await this.reconnectServer(managed.name);
      conn = this.servers.get(managed.name)?.connection ?? null;
      if (!recovered.connected || !conn) {
        throw new Error(`MCP server "${managed.name}" is not connected.`);
      }
    }

    try {
      return await readOnce(conn);
    } catch (err) {
      if (!isReconnectableMcpError(err)) throw err;
      const recovered = await this.reconnectServer(managed.name);
      const nextConn = this.servers.get(managed.name)?.connection;
      if (!recovered.connected || !nextConn) throw err;
      return await readOnce(nextConn);
    }
  }

  async subscribeResource(serverName: string, uri: string): Promise<() => Promise<void>> {
    const managed = this.resolveManagedServer(serverName);
    if (!managed) {
      throw new Error(`MCP server "${serverName}" is not registered.`);
    }
    const rawName = managed.name;
    const uriCounts = this.resourceSubscriptions.get(rawName) ?? new Map<string, number>();
    const prevCount = uriCounts.get(uri) ?? 0;
    uriCounts.set(uri, prevCount + 1);
    this.resourceSubscriptions.set(rawName, uriCounts);

    if (prevCount === 0 && managed.connection) {
      if (managed.connection.client.getServerCapabilities()?.resources?.subscribe) {
        try {
          if (managed.connection.client.getProtocolEra() === "modern") {
            await this.syncModernListen(rawName);
          } else {
            await managed.connection.client.subscribeResource(
              { uri },
              { timeout: managed.config.timeoutMs },
            );
          }
        } catch (err) {
          // Roll back refcount if the initial subscribe/listen call fails
          const cur = uriCounts.get(uri) ?? 1;
          if (cur <= 1) {
            uriCounts.delete(uri);
            if (uriCounts.size === 0) this.resourceSubscriptions.delete(rawName);
          } else {
            uriCounts.set(uri, cur - 1);
          }
          throw err;
        }
      }
    }

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      const map = this.resourceSubscriptions.get(rawName);
      if (!map) return;
      const cur = map.get(uri) ?? 0;
      if (cur <= 1) {
        map.delete(uri);
        if (map.size === 0) this.resourceSubscriptions.delete(rawName);
        const conn = this.servers.get(rawName)?.connection;
        if (conn?.client.getServerCapabilities()?.resources?.subscribe) {
          if (conn.client.getProtocolEra() === "modern") {
            await this.syncModernListen(rawName).catch(() => {});
          } else {
            await conn.client
              .unsubscribeResource({ uri }, { timeout: PROBE_TIMEOUT_MS })
              .catch(() => {});
          }
        }
      } else {
        map.set(uri, cur - 1);
      }
    };
  }

  async disconnectAll(): Promise<void> {
    this.stopHealthCheck();
    this.resourceSubscriptions.clear();
    const names = [...this.servers.keys()];
    await Promise.all(names.map((name) => this.disconnectServer(name)));
  }

  listStatus(): MCPServerStatus[] {
    return [...this.servers.values()].map((m) => this.toStatus(m));
  }

  private toStatus(managed: ManagedServer): MCPServerStatus {
    const client = managed.connection?.client;
    const supportsResourceSubscribe = Boolean(
      client?.getServerCapabilities()?.resources?.subscribe,
    );
    const protocolVersion = client?.getNegotiatedProtocolVersion();
    const protocolEra = client?.getProtocolEra();
    return {
      name: managed.name,
      transport: managed.connection?.resolvedTransport ?? managed.config.transport,
      connected: managed.connection !== null,
      toolCount: managed.toolNames.length,
      sessionId: managed.connection?.getSessionId(),
      error: managed.error,
      lastCheckedAt: managed.lastCheckedAt,
      ...(supportsResourceSubscribe ? { supportsResourceSubscribe: true } : {}),
      ...(protocolVersion ? { protocolVersion } : {}),
      ...(protocolEra ? { protocolEra } : {}),
    };
  }
}
