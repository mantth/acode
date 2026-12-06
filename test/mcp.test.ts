import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { McpServer } from "@modelcontextprotocol/server";
import { SSEServerTransport } from "@modelcontextprotocol/server-legacy/sse";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { MCPManager } from "../src/mcp/manager.js";
import { ToolRegistry } from "../src/tools/registry.js";

function createTestMcpServer(tag: string): McpServer {
  const server = new McpServer({ name: `test-${tag}`, version: "1.0.0" });
  server.registerTool(
    "ping",
    {
      description: "Return a tagged pong message",
      inputSchema: z.object({ name: z.string() }),
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `pong:${tag}:${name}` }],
    }),
  );
  return server;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : undefined;
}

async function listenServer(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

describe("MCPManager (Modern Stateless/Stateful Streamable HTTP & Legacy Stateful SSE)", () => {
  const serversToClose: Server[] = [];

  afterEach(async () => {
    for (const srv of serversToClose.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("connects to a modern STATELESS Streamable HTTP MCP server and bridges tools", async () => {
    const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.url !== "/mcp") {
        res.statusCode = 404;
        res.end("Not Found");
        return;
      }
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const mcpServer = createTestMcpServer("stateless");
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: undefined, // Pure stateless mode!
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
        res.on("close", () => {
          void transport.close();
          void mcpServer.close();
        });
        return;
      }
      res.statusCode = 405;
      res.end("Method Not Allowed");
    });
    serversToClose.push(httpServer);
    const baseUrl = await listenServer(httpServer);

    const registry = new ToolRegistry();
    const manager = new MCPManager(registry);

    try {
      const status = await manager.connectServer("remote_stateless", {
        transport: "streamable-http",
        url: `${baseUrl}/mcp`,
        enabled: true,
        timeoutMs: 10_000,
      });

      expect(status.connected).toBe(true);
      expect(status.transport).toBe("streamable-http");
      expect(status.sessionId).toBeUndefined();
      expect(status.toolCount).toBe(1);
      expect(registry.has("mcp__remote_stateless__ping")).toBe(true);

      const result = await registry.execute(
        "mcp__remote_stateless__ping",
        { name: "acode" },
        {
          sessionId: "s1",
          workspaceId: "w1",
          workspaceRoot: process.cwd(),
          scratchDir: process.cwd(),
          signal: new AbortController().signal,
        },
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("pong:stateless:acode");
    } finally {
      await manager.disconnectAll();
    }
  });

  it("connects to a modern STATEFUL Streamable HTTP MCP server with Mcp-Session-Id", async () => {
    const sessions = new Map<
      string,
      { server: McpServer; transport: NodeStreamableHTTPServerTransport }
    >();

    const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.url !== "/mcp") {
        res.statusCode = 404;
        res.end("Not Found");
        return;
      }

      const incomingSessionId = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(incomingSessionId) ? incomingSessionId[0] : incomingSessionId;

      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const existing = sessionId ? sessions.get(sessionId) : undefined;
        if (existing) {
          await existing.transport.handleRequest(req, res, body);
          return;
        }
        const mcpServer = createTestMcpServer("stateful-http");
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => `sid_${randomUUID().slice(0, 8)}`,
          onsessioninitialized: (sid) => {
            sessions.set(sid, { server: mcpServer, transport });
          },
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      const existing = sessionId ? sessions.get(sessionId) : undefined;
      if ((req.method === "GET" || req.method === "DELETE") && existing) {
        await existing.transport.handleRequest(req, res);
        return;
      }

      res.statusCode = 400;
      res.end("Bad Request");
    });
    serversToClose.push(httpServer);
    const baseUrl = await listenServer(httpServer);

    const registry = new ToolRegistry();
    const manager = new MCPManager(registry);

    try {
      const status = await manager.connectServer("remote_stateful_http", {
        transport: "auto",
        url: `${baseUrl}/mcp`,
        enabled: true,
        timeoutMs: 10_000,
      });

      expect(status.connected).toBe(true);
      expect(status.transport).toBe("streamable-http");
      expect(status.sessionId).toMatch(/^sid_/);

      const result = await registry.execute(
        "mcp__remote_stateful_http__ping",
        { name: "stateful" },
        {
          sessionId: "s1",
          workspaceId: "w1",
          workspaceRoot: process.cwd(),
          scratchDir: process.cwd(),
          signal: new AbortController().signal,
        },
      );
      expect(result.content).toBe("pong:stateful-http:stateful");
    } finally {
      await manager.disconnectAll();
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => {});
        await s.server.close().catch(() => {});
      }
    }
  });

  it("connects to a LEGACY stateful HTTP+SSE MCP server (both explicit 'sse' and 'auto' fallback)", async () => {
    const transports = new Map<string, SSEServerTransport>();
    const mcpServers: McpServer[] = [];

    const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "GET" && url.pathname === "/sse") {
        const transport = new SSEServerTransport("/messages", res);
        const mcpServer = createTestMcpServer("legacy-sse");
        mcpServers.push(mcpServer);
        transports.set(transport.sessionId, transport);
        res.on("close", () => {
          transports.delete(transport.sessionId);
        });
        await mcpServer.connect(transport);
        return;
      }

      if (req.method === "POST" && url.pathname === "/messages") {
        const sid = url.searchParams.get("sessionId") ?? "";
        const transport = transports.get(sid);
        if (!transport) {
          res.statusCode = 404;
          res.end("Unknown SSE session");
          return;
        }
        const body = await readJsonBody(req);
        await transport.handlePostMessage(req, res, body);
        return;
      }

      // Reject POST /sse (so Streamable HTTP probe fails and triggers 'auto' fallback to legacy SSE!)
      res.statusCode = 405;
      res.end("Method Not Allowed");
    });
    serversToClose.push(httpServer);
    const baseUrl = await listenServer(httpServer);

    const registry = new ToolRegistry();
    const manager = new MCPManager(registry);

    try {
      // Test automatic fallback from Streamable HTTP -> Legacy stateful SSE
      const autoStatus = await manager.connectServer("legacy_auto", {
        transport: "auto",
        url: `${baseUrl}/sse`,
        enabled: true,
        timeoutMs: 10_000,
      });

      expect(autoStatus.connected).toBe(true);
      expect(autoStatus.transport).toBe("sse");
      expect(autoStatus.toolCount).toBe(1);

      const result = await registry.execute(
        "mcp__legacy_auto__ping",
        { name: "legacy" },
        {
          sessionId: "s1",
          workspaceId: "w1",
          workspaceRoot: process.cwd(),
          scratchDir: process.cwd(),
          signal: new AbortController().signal,
        },
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("pong:legacy-sse:legacy");
    } finally {
      await manager.disconnectAll();
      for (const t of transports.values()) {
        await t.close().catch(() => {});
      }
      for (const s of mcpServers) {
        await s.close().catch(() => {});
      }
    }
  });

  it("supports health probing, automatic reconnect on recovery, and manual reconnect/refresh", async () => {
    let available = true;
    const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (!available) {
        res.statusCode = 503;
        res.end("Service Unavailable");
        return;
      }
      if (req.url === "/mcp" && req.method === "POST") {
        const body = await readJsonBody(req);
        const mcpServer = createTestMcpServer("health");
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
        res.on("close", () => {
          void transport.close();
          void mcpServer.close();
        });
        return;
      }
      res.statusCode = 405;
      res.end("Method Not Allowed");
    });
    serversToClose.push(httpServer);
    const baseUrl = await listenServer(httpServer);

    const registry = new ToolRegistry();
    const manager = new MCPManager(registry);
    const statusEvents: boolean[] = [];
    const unsub = manager.subscribe((list) => {
      const s = list.find((item) => item.name === "health_srv");
      if (s) statusEvents.push(s.connected);
    });

    try {
      await manager.connectAll({
        health_srv: {
          transport: "streamable-http",
          url: `${baseUrl}/mcp`,
          enabled: true,
          timeoutMs: 3_000,
        },
      });
      expect(manager.listStatus()[0]?.connected).toBe(true);
      expect(registry.has("mcp__health_srv__ping")).toBe(true);

      // Healthy probe succeeds
      const healthy = await manager.probeServer("health_srv", { autoReconnect: false });
      expect(healthy?.connected).toBe(true);
      expect(healthy?.lastCheckedAt).toBeTruthy();

      // Simulate server outage -> probe detects failure and unregisters stale tools
      available = false;
      const down = await manager.probeServer("health_srv", { autoReconnect: false });
      expect(down?.connected).toBe(false);
      expect(down?.error).toBeTruthy();
      expect(registry.has("mcp__health_srv__ping")).toBe(false);

      // Server recovers -> probeAll with autoReconnect brings it back automatically
      available = true;
      const recovered = await manager.probeAll({ autoReconnect: true });
      expect(recovered[0]?.connected).toBe(true);
      expect(registry.has("mcp__health_srv__ping")).toBe(true);

      // Manual reconnectAll refreshes connection cleanly
      const refreshed = await manager.reconnectAll();
      expect(refreshed[0]?.connected).toBe(true);
      expect(statusEvents.length).toBeGreaterThanOrEqual(3);
    } finally {
      unsub();
      await manager.disconnectAll();
    }
  });

  it("auto-reconnects and retries once when a stateful MCP session expires mid-call (404 session not found)", async () => {
    const sessions = new Map<
      string,
      { server: McpServer; transport: NodeStreamableHTTPServerTransport }
    >();

    const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.url !== "/mcp") {
        res.statusCode = 404;
        res.end("Not Found");
        return;
      }

      const incomingSessionId = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(incomingSessionId) ? incomingSessionId[0] : incomingSessionId;

      if (req.method === "POST") {
        const body = await readJsonBody(req);
        if (sessionId) {
          const existing = sessions.get(sessionId);
          if (!existing) {
            res.statusCode = 404;
            res.end("session not found");
            return;
          }
          await existing.transport.handleRequest(req, res, body);
          return;
        }
        const mcpServer = createTestMcpServer("recovered");
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => `sid_${randomUUID().slice(0, 8)}`,
          onsessioninitialized: (sid) => {
            sessions.set(sid, { server: mcpServer, transport });
          },
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      const existing = sessionId ? sessions.get(sessionId) : undefined;
      if ((req.method === "GET" || req.method === "DELETE") && existing) {
        await existing.transport.handleRequest(req, res);
        return;
      }

      res.statusCode = 404;
      res.end("session not found");
    });
    serversToClose.push(httpServer);
    const baseUrl = await listenServer(httpServer);

    const registry = new ToolRegistry();
    const manager = new MCPManager(registry);

    try {
      const initial = await manager.connectServer("stateful_retry", {
        transport: "streamable-http",
        url: `${baseUrl}/mcp`,
        enabled: true,
        timeoutMs: 5_000,
      });
      expect(initial.connected).toBe(true);
      const oldSessionId = initial.sessionId;
      expect(oldSessionId).toBeTruthy();

      // Simulate MCP server restart wiping all active sessions
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => {});
        await s.server.close().catch(() => {});
      }
      sessions.clear();

      // Tool call hits 404 "session not found" -> MCPManager transparently reconnects and retries once
      const result = await registry.execute(
        "mcp__stateful_retry__ping",
        { name: "after-restart" },
        {
          sessionId: "s1",
          workspaceId: "w1",
          workspaceRoot: process.cwd(),
          scratchDir: process.cwd(),
          signal: new AbortController().signal,
        },
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("pong:recovered:after-restart");

      const currentStatus = manager.listStatus()[0];
      expect(currentStatus?.connected).toBe(true);
      expect(currentStatus?.sessionId).toBeTruthy();
      expect(currentStatus?.sessionId).not.toBe(oldSessionId);
    } finally {
      await manager.disconnectAll();
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => {});
        await s.server.close().catch(() => {});
      }
    }
  });
});
