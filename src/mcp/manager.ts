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
}

function sanitizeIdentifier(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_");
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

  constructor(private readonly toolRegistry: ToolRegistry) {}

  async connectAll(serverConfigs: Record<string, MCPServerConfig>): Promise<MCPServerStatus[]> {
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
            const active = this.servers.get(name)?.connection;
            if (!active) {
              return { content: `MCP server "${name}" is not connected.`, isError: true };
            }
            const callResp = await active.client.callTool(
              {
                name: remoteTool.name,
                arguments: args,
              },
              undefined,
              { timeout: config.timeoutMs },
            );
            return formatMcpCallResult(
              callResp as {
                content?: Array<Record<string, unknown>>;
                structuredContent?: Record<string, unknown>;
                isError?: boolean;
              },
            );
          },
        };

        this.toolRegistry.register(toolDef);
        managed.toolNames.push(bridgedName);
      }

      return this.toStatus(managed);
    } catch (err) {
      managed.error = err instanceof Error ? err.message : String(err);
      throw err;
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
    };
  }
}
