import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { MCPServerConfig } from "../config/types.js";

export interface ConnectedMCPClient {
  client: Client;
  transport: Transport;
  resolvedTransport: "stdio" | "streamable-http" | "sse";
  getSessionId: () => string | undefined;
}

const CLIENT_INFO = {
  name: "acode",
  version: "0.1.0",
};

function createSseTransport(url: URL, headers?: Record<string, string>): SSEClientTransport {
  if (!headers || Object.keys(headers).length === 0) {
    return new SSEClientTransport(url);
  }
  return new SSEClientTransport(url, {
    requestInit: { headers },
    eventSourceInit: {
      fetch: (input, init) => {
        const mergedHeaders = new Headers(init?.headers);
        for (const [k, v] of Object.entries(headers)) {
          mergedHeaders.set(k, v);
        }
        return fetch(input, { ...init, headers: mergedHeaders });
      },
    },
  });
}

function createStreamableHttpTransport(
  url: URL,
  headers?: Record<string, string>,
  sessionId?: string,
): StreamableHTTPClientTransport {
  return new StreamableHTTPClientTransport(url, {
    ...(headers && Object.keys(headers).length > 0 ? { requestInit: { headers } } : {}),
    ...(sessionId ? { sessionId } : {}),
  });
}

/**
 * Connects an MCP Client using the configured transport:
 * - "stdio": local subprocess MCP server
 * - "streamable-http": modern MCP 2025-03-26+ Streamable HTTP (supports both stateless and stateful Mcp-Session-Id servers)
 * - "sse": legacy stateful HTTP+SSE MCP server (spec 2024-11-05)
 * - "auto": attempts Streamable HTTP first, automatically falling back to legacy SSE on failure
 */
export async function connectMCPServer(
  serverName: string,
  config: MCPServerConfig,
): Promise<ConnectedMCPClient> {
  if (config.transport === "stdio") {
    const client = new Client(CLIENT_INFO);
    const transport = new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: config.env ? ({ ...process.env, ...config.env } as Record<string, string>) : undefined,
      cwd: config.cwd,
      stderr: "pipe",
    });
    await client.connect(transport);
    return {
      client,
      transport,
      resolvedTransport: "stdio",
      getSessionId: () => undefined,
    };
  }

  const url = new URL(config.url);

  if (config.transport === "streamable-http") {
    const client = new Client(CLIENT_INFO);
    const transport = createStreamableHttpTransport(url, config.headers, config.sessionId);
    await client.connect(transport);
    return {
      client,
      transport,
      resolvedTransport: "streamable-http",
      getSessionId: () => transport.sessionId,
    };
  }

  if (config.transport === "sse") {
    const client = new Client(CLIENT_INFO);
    const transport = createSseTransport(url, config.headers);
    await client.connect(transport);
    return {
      client,
      transport,
      resolvedTransport: "sse",
      getSessionId: () => undefined,
    };
  }

  // "auto": try modern Streamable HTTP first, then fall back to legacy stateful SSE
  const streamableClient = new Client(CLIENT_INFO);
  const streamableTransport = createStreamableHttpTransport(url, config.headers, config.sessionId);
  try {
    await streamableClient.connect(streamableTransport);
    return {
      client: streamableClient,
      transport: streamableTransport,
      resolvedTransport: "streamable-http",
      getSessionId: () => streamableTransport.sessionId,
    };
  } catch (streamableErr) {
    await streamableClient.close().catch(() => {});

    const sseClient = new Client(CLIENT_INFO);
    const sseTransport = createSseTransport(url, config.headers);
    try {
      await sseClient.connect(sseTransport);
      return {
        client: sseClient,
        transport: sseTransport,
        resolvedTransport: "sse",
        getSessionId: () => undefined,
      };
    } catch (sseErr) {
      await sseClient.close().catch(() => {});
      const sMsg = streamableErr instanceof Error ? streamableErr.message : String(streamableErr);
      const lMsg = sseErr instanceof Error ? sseErr.message : String(sseErr);
      throw new Error(
        `MCP server "${serverName}" auto-connect failed (Streamable HTTP: ${sMsg}; Legacy SSE: ${lMsg})`,
      );
    }
  }
}
