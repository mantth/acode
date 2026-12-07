import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { LLMProviderRegistry } from "../src/llm/registry.js";
import { MCPManager } from "../src/mcp/manager.js";
import { type ATeamPanelData, createATeamInboxPlugin } from "../src/plugins/ateam-inbox/index.js";
import { PluginHost } from "../src/plugins/host.js";
import type { AgentController, PluginNotificationEvent } from "../src/plugins/types.js";
import { ToolRegistry } from "../src/tools/registry.js";

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : undefined;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  stepMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Generic Plugin UI/Notification API & ATeam Inbox Plugin", () => {
  it("drives notifications, status pills, context injection, and /ateam purely through generic PluginAPI", async () => {
    const config = loadConfig({ overrides: { defaultProvider: "openai", defaultModel: "gpt-4o" } });
    const toolRegistry = new ToolRegistry();
    const providerRegistry = new LLMProviderRegistry(config, {});
    const pluginHost = new PluginHost(config, toolRegistry, providerRegistry, {
      workspaceId: "ws-1",
      workspaceRoot: process.cwd(),
      scratchDir: process.cwd(),
    });

    let inboxItems: Array<Record<string, unknown>> = [
      {
        delivery: {
          id: "dlv_nested_001",
          message_id: "msg_nested_001",
          message_seq: 1,
          status: "pending",
        },
        message: {
          id: "msg_nested_001",
          seq: 1,
          sender_name: "frontend-agent",
          title: "OpenAPI Schema Review",
          body: "Please review the OpenAPI schema update.",
          created_at: "2026-12-06T03:00:00Z",
        },
      },
    ];
    let approvals = [{ id: "apr_001", from_agent_name: "qa-agent", summary: "Approve release" }];
    let pollCalls = 0;

    toolRegistry.register({
      name: "mcp__ateam_architect_agent__poll_inbox",
      description: "Mock ateam poll_inbox",
      category: "mcp",
      jsonSchema: { type: "object", properties: {} },
      async execute(args) {
        pollCalls++;
        expect(args.peek).toBe(true);
        return { content: JSON.stringify({ count: inboxItems.length, items: inboxItems }) };
      },
    });
    toolRegistry.register({
      name: "mcp__ateam_architect_agent__list_pending_approvals",
      description: "Mock ateam list_pending_approvals",
      category: "mcp",
      jsonSchema: { type: "object", properties: {} },
      async execute() {
        return { content: JSON.stringify({ approvals }) };
      },
    });
    const ackedIds: string[] = [];
    toolRegistry.register({
      name: "mcp__ateam_architect_agent__ack_message",
      description: "Mock ateam ack_message",
      category: "mcp",
      jsonSchema: { type: "object", properties: {} },
      async execute(args) {
        const id = String(args.delivery_id ?? "");
        ackedIds.push(id);
        inboxItems = inboxItems.filter((item) => {
          const delivery = item.delivery as { id?: string } | undefined;
          return (delivery?.id ?? item.delivery_id) !== id;
        });
        return { content: JSON.stringify({ ok: true, delivery_id: id }) };
      },
    });

    const events: PluginNotificationEvent[] = [];
    const unsub = pluginHost.subscribeNotifications((ev) => events.push(ev));

    // Notice: createATeamInboxPlugin requires NO runtime plumbing — only generic PluginAPI!
    await pluginHost.registerPlugin(
      createATeamInboxPlugin({ pollIntervalMs: 60_000, settingsPath: null }),
    );

    try {
      await new Promise((r) => setTimeout(r, 40));

      expect(pollCalls).toBeGreaterThanOrEqual(1);
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe("upsert");
      if (events[0]?.type === "upsert") {
        expect(events[0].notification.plugin).toBe("ateam-inbox");
        expect(events[0].notification.messageI18n?.zh).toContain("收到 1 条新消息");
        expect(events[0].notification.messageI18n?.zh).toContain("1 条待审批");
        expect(events[0].notification.actions?.some((a) => a.kind === "prompt")).toBe(true);
      }

      // Generic status pill is registered on PluginHost and opens the panel
      const pills = pluginHost.listStatusItems();
      expect(pills).toHaveLength(1);
      expect(pills[0]?.id).toBe("ateam-inbox");
      expect(pills[0]?.label).toBe("ATeam 2");
      expect(pills[0]?.action).toEqual({ kind: "open_panel", payload: "ateam-inbox" });

      // Declarative HTML panel uses a static template + live panel.data hot-push
      const panels = pluginHost.listPanels();
      expect(panels).toHaveLength(1);
      expect(panels[0]?.id).toBe("ateam-inbox");
      expect(panels[0]?.placement).toBe("sidebar");
      expect(panels[0]?.badge).toBe("2");
      const initialHtml = panels[0]?.html ?? "";
      expect(initialHtml).toContain("window.acodePanel.onData(render)");
      const initialData = panels[0]?.data as ATeamPanelData | undefined;
      expect(initialData?.servers[0]?.items[0]?.deliveryId).toBe("dlv_nested_001");
      expect(initialData?.servers[0]?.items[0]?.topic).toBe("OpenAPI Schema Review");

      const toggleRes = await pluginHost.invokePanelAction("ateam-inbox", "toggle_auto");
      expect(toggleRes).toEqual({ autoConsume: true });

      const ackRes = await pluginHost.invokePanelAction("ateam-inbox", "ack", {
        serverName: "ateam_architect_agent",
        deliveryId: "dlv_nested_001",
      });
      expect(ackRes).toEqual({ acked: "dlv_nested_001" });
      expect(ackedIds).toEqual(["dlv_nested_001"]);
      const afterAckPanel = pluginHost.listPanels()[0];
      expect(afterAckPanel?.badge).toBe("1");
      // Static HTML template must stay strictly identical so the GUI iframe never reloads
      expect(afterAckPanel?.html).toBe(initialHtml);

      // Re-seed del_001 (flat shape) to verify backwards-compat parsing, onContextBuild, and /ateam check
      inboxItems = [
        {
          delivery_id: "del_001",
          seq: 1,
          from_agent_name: "frontend-agent",
          topic: "api-review",
          content: "Please review the OpenAPI schema update.",
          created_at: "2026-12-06T03:00:00Z",
        },
      ];
      await pluginHost.invokePanelAction("ateam-inbox", "refresh");

      // onContextBuild injects pending inbox summary
      const segments = await pluginHost.collectContextSegments({
        sessionId: "s1",
        workspaceId: "ws-1",
        messages: [],
      });
      expect(segments.some((s) => s.text.includes("Pending ATeam MCP Inbox Messages"))).toBe(true);
      expect(segments.some((s) => s.text.includes("del_001"))).toBe(true);

      // /ateam command works (check, auto)
      const cmd = pluginHost.getCommand("ateam");
      expect(cmd).toBeDefined();
      const mockController = { getLocale: () => "zh" } as unknown as AgentController;

      const checkOut: string[] = [];
      await cmd?.execute({
        controller: mockController,
        args: "check",
        print: (m) => checkOut.push(m),
      });
      expect(checkOut.join("\n")).toContain("del_001");
      // Still only 1 upsert event (deduplicated)
      expect(events).toHaveLength(1);

      // Clearing inbox auto-dismisses notification and removes status pill
      inboxItems = [];
      approvals = [];
      await cmd?.execute({
        controller: mockController,
        args: "check",
        print: () => {},
      });
      expect(pluginHost.listNotifications()).toHaveLength(0);
      expect(pluginHost.listStatusItems()).toHaveLength(0);
      expect(events.some((e) => e.type === "dismiss")).toBe(true);
    } finally {
      unsub();
      await pluginHost.teardownAll();
    }
  });

  it("enforces deterministic FIFO message order and persists poll interval settings via set_settings", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "acode-ateam-settings-"));
    const settingsPath = join(dir, "ateam-settings.json");

    try {
      const config = loadConfig({
        overrides: { defaultProvider: "openai", defaultModel: "gpt-4o" },
      });
      const toolRegistry = new ToolRegistry();
      const providerRegistry = new LLMProviderRegistry(config, {});
      const pluginHost = new PluginHost(config, toolRegistry, providerRegistry, {
        workspaceId: "ws-fifo",
        workspaceRoot: process.cwd(),
        scratchDir: process.cwd(),
      });

      // Return messages deliberately out-of-order: seq 3, seq 1, seq 2
      const unorderedItems = [
        {
          delivery_id: "dlv_3",
          seq: 3,
          sender: "c",
          content: "third",
          created_at: "2026-12-06T03:03:00Z",
        },
        {
          delivery_id: "dlv_1",
          seq: 1,
          sender: "a",
          content: "first",
          created_at: "2026-12-06T03:01:00Z",
        },
        {
          delivery_id: "dlv_2",
          seq: 2,
          sender: "b",
          content: "second",
          created_at: "2026-12-06T03:02:00Z",
        },
      ];
      toolRegistry.register({
        name: "mcp__ateam_team__poll_inbox",
        description: "Mock out-of-order inbox",
        category: "mcp",
        jsonSchema: { type: "object", properties: {} },
        async execute() {
          return { content: JSON.stringify({ items: unorderedItems }) };
        },
      });

      await pluginHost.registerPlugin(createATeamInboxPlugin({ settingsPath }));
      try {
        await new Promise((r) => setTimeout(r, 40));

        // 1. Panel data lists dlv_1 before dlv_2 before dlv_3 in strict FIFO order
        const panelData = pluginHost.listPanels()[0]?.data as ATeamPanelData | undefined;
        expect(panelData?.servers[0]?.items.map((i) => i.deliveryId)).toEqual([
          "dlv_1",
          "dlv_2",
          "dlv_3",
        ]);

        // 2. Notification prompt explicitly specifies FIFO order
        const notif = pluginHost.listNotifications()[0];
        const handleAction = notif?.actions?.find((a) => a.id === "handle");
        expect(handleAction?.payload).toContain("#1 (dlv_1) -> #2 (dlv_2) -> #3 (dlv_3)");

        // 3. onContextBuild lists messages strictly in FIFO order
        const segs = await pluginHost.collectContextSegments({
          sessionId: "s1",
          workspaceId: "ws-fifo",
          messages: [],
        });
        const ctxText = segs.map((s) => s.text).join("\n");
        expect(ctxText.indexOf("dlv_1")).toBeLessThan(ctxText.indexOf("dlv_2"));
        expect(ctxText.indexOf("dlv_2")).toBeLessThan(ctxText.indexOf("dlv_3"));

        // 4. Panel set_settings updates poll interval + autoConsume and validates bounds
        await expect(
          pluginHost.invokePanelAction("ateam-inbox", "set_settings", { pollIntervalSec: 1 }),
        ).rejects.toThrow(/between 3 and 3600/i);

        const updated = await pluginHost.invokePanelAction("ateam-inbox", "set_settings", {
          pollIntervalSec: 45,
          autoConsume: true,
          running: true,
        });
        expect(updated).toEqual({
          pollIntervalMs: 45_000,
          pollIntervalSec: 45,
          autoConsume: true,
          running: true,
        });
        const updatedData = pluginHost.listPanels()[0]?.data as ATeamPanelData | undefined;
        expect(updatedData?.pollIntervalSec).toBe(45);
        expect(updatedData?.autoConsume).toBe(true);
      } finally {
        await pluginHost.teardownAll();
      }

      // 5. Fresh plugin instance reloads persisted 45s interval & autoConsume from disk
      const pluginHost2 = new PluginHost(config, toolRegistry, providerRegistry, {
        workspaceId: "ws-fifo",
        workspaceRoot: process.cwd(),
        scratchDir: process.cwd(),
      });
      await pluginHost2.registerPlugin(createATeamInboxPlugin({ settingsPath }));
      try {
        await new Promise((r) => setTimeout(r, 40));
        const reloadedData = pluginHost2.listPanels()[0]?.data as ATeamPanelData | undefined;
        expect(reloadedData?.pollIntervalSec).toBe(45);
        expect(reloadedData?.autoConsume).toBe(true);
      } finally {
        await pluginHost2.teardownAll();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defers auto-prompts to live state and drops acked deliveries before the next poll", async () => {
    const config = loadConfig({ overrides: { defaultProvider: "openai", defaultModel: "gpt-4o" } });
    const toolRegistry = new ToolRegistry();
    const providerRegistry = new LLMProviderRegistry(config, {});
    const pluginHost = new PluginHost(config, toolRegistry, providerRegistry, {
      workspaceId: "ws-live",
      workspaceRoot: process.cwd(),
      scratchDir: process.cwd(),
    });

    let inboxItems: Array<Record<string, unknown>> = [
      { delivery_id: "dlv_a", seq: 41, sender: "human", content: "first" },
      { delivery_id: "dlv_b", seq: 42, sender: "human", content: "second" },
    ];

    toolRegistry.register({
      name: "mcp__ateam_test_agent__poll_inbox",
      description: "Mock poll_inbox",
      category: "mcp",
      jsonSchema: { type: "object", properties: {} },
      async execute() {
        return { content: JSON.stringify({ count: inboxItems.length, items: inboxItems }) };
      },
    });
    toolRegistry.register({
      name: "mcp__ateam_test_agent__ack_message",
      description: "Mock ack_message",
      category: "mcp",
      jsonSchema: { type: "object", properties: {} },
      async execute(args) {
        const id = String(args.delivery_id ?? "");
        inboxItems = inboxItems.filter((i) => i.delivery_id !== id);
        return { content: JSON.stringify({ ok: true }) };
      },
    });

    const events: PluginNotificationEvent[] = [];
    pluginHost.subscribeNotifications((ev) => events.push(ev));

    await pluginHost.registerPlugin(
      createATeamInboxPlugin({ pollIntervalMs: 60_000, settingsPath: null, autoConsume: true }),
    );

    try {
      await new Promise((r) => setTimeout(r, 40));

      // Notifications now carry a deferred ref, never a frozen prompt snapshot.
      const firstUpsert = events.find((e) => e.type === "upsert");
      if (firstUpsert?.type !== "upsert") throw new Error("expected upsert event");
      expect(firstUpsert.notification.autoPromptRef).toBe("ateam-inbox:ateam_test_agent");
      expect(firstUpsert.notification.autoPrompt).toBeUndefined();

      // Resolver builds the prompt from current state and lists pending deliveries in FIFO order.
      const resolved = await pluginHost.resolveAutoPrompt("ateam-inbox:ateam_test_agent");
      expect(resolved).toContain("dlv_a");
      expect(resolved).toContain("dlv_b");
      expect(resolved?.indexOf("dlv_a")).toBeLessThan(resolved?.indexOf("dlv_b") ?? -1);

      // Agent acks dlv_a through the real tool path; the plugin must react to afterToolCall
      // without waiting for the next 60s poll tick.
      const ackArgs = { delivery_id: "dlv_a" };
      await toolRegistry.execute("mcp__ateam_test_agent__ack_message", ackArgs, {
        sessionId: "s1",
        workspaceId: "ws-live",
        workspaceRoot: process.cwd(),
        scratchDir: process.cwd(),
        signal: AbortSignal.timeout(5_000),
      });
      await pluginHost.runAfterToolCall(
        {
          sessionId: "s1",
          workspaceId: "ws-live",
          toolCallId: "call_ack_a",
          toolName: "mcp__ateam_test_agent__ack_message",
          category: "mcp",
          args: ackArgs,
        },
        {
          type: "tool_result",
          toolCallId: "call_ack_a",
          toolName: "mcp__ateam_test_agent__ack_message",
          content: JSON.stringify({ ok: true }),
        },
      );

      const segments = await pluginHost.collectContextSegments({
        sessionId: "s1",
        workspaceId: "ws-live",
        messages: [],
      });
      const reminder = segments.map((s) => s.text).join("\n");
      expect(reminder).not.toContain("dlv_a");
      expect(reminder).toContain("dlv_b");
      // Dynamic inbox summaries must never enter the cached prefix.
      expect(segments.every((s) => s.cacheable === false)).toBe(true);

      // A deferred tick arriving after the ack resolves to a prompt without the acked delivery.
      const afterOneAck = await pluginHost.resolveAutoPrompt("ateam-inbox:ateam_test_agent");
      expect(afterOneAck).not.toContain("dlv_a");
      expect(afterOneAck).toContain("dlv_b");

      // Once everything is consumed a stale tick resolves to null, so the turn is skipped
      // instead of replaying an already-handled delivery list.
      inboxItems = [];
      const afterAllAcks = await pluginHost.resolveAutoPrompt("ateam-inbox:ateam_test_agent");
      expect(afterAllAcks).toBeNull();

      // Re-seed an item and verify nack_message does NOT optimistically remove it (regression for
      // "nack_message".endsWith("ack_message")), and turning autoConsume off causes resolver to return null.
      inboxItems = [{ delivery_id: "dlv_c", seq: 43, sender: "human", content: "retry me" }];
      await pluginHost.invokePanelAction("ateam-inbox", "refresh");
      expect(pluginHost.listPanels()[0]?.html).toContain("[hidden] { display: none !important; }");
      await pluginHost.runAfterToolCall(
        {
          sessionId: "s1",
          workspaceId: "ws-live",
          toolCallId: "call_nack_c",
          toolName: "mcp__ateam_test_agent__nack_message",
          category: "mcp",
          args: { delivery_id: "dlv_c" },
        },
        {
          type: "tool_result",
          toolCallId: "call_nack_c",
          toolName: "mcp__ateam_test_agent__nack_message",
          content: JSON.stringify({ ok: true }),
        },
      );
      const afterNackSegs = await pluginHost.collectContextSegments({
        sessionId: "s1",
        workspaceId: "ws-live",
        messages: [],
      });
      expect(afterNackSegs.map((s) => s.text).join("\n")).toContain("dlv_c");

      // Disabling autoConsume makes deferred auto-prompt resolve to null immediately
      await pluginHost.invokePanelAction("ateam-inbox", "toggle_auto");
      expect(await pluginHost.resolveAutoPrompt("ateam-inbox:ateam_test_agent")).toBeNull();
    } finally {
      await pluginHost.teardownAll();
    }
    // Teardown clears registered auto-prompt resolvers
    expect(await pluginHost.resolveAutoPrompt("ateam-inbox:ateam_test_agent")).toBeNull();
  });

  it("returns null for unknown auto-prompt refs instead of throwing", async () => {
    const config = loadConfig({ overrides: { defaultProvider: "openai", defaultModel: "gpt-4o" } });
    const pluginHost = new PluginHost(
      config,
      new ToolRegistry(),
      new LLMProviderRegistry(config, {}),
      { workspaceId: "ws-none", workspaceRoot: process.cwd(), scratchDir: process.cwd() },
    );
    expect(await pluginHost.resolveAutoPrompt("missing-plugin:whatever")).toBeNull();
    expect(await pluginHost.resolveAutoPrompt("no-separator")).toBeNull();
  });

  it("receives real-time Streamable HTTP MCP resource push notifications and restores subscriptions after session reconnect", async () => {
    let inboxItems: Array<Record<string, unknown>> = [];
    let approvals: Array<Record<string, unknown>> = [];
    let pollToolCalls = 0;
    let resourceReadCalls = 0;
    const subscribedUrisBySession = new Map<string, Set<string>>();

    const sessions = new Map<
      string,
      { server: McpServer; transport: NodeStreamableHTTPServerTransport }
    >();

    function createPushATeamServer(sid: string): McpServer {
      const server = new McpServer(
        { name: "ateam-push-mock", version: "1.0.0" },
        { capabilities: { resources: { subscribe: true } } },
      );

      server.registerTool("poll_inbox", { description: "Fallback poll_inbox" }, async () => {
        pollToolCalls++;
        return {
          content: [
            { type: "text", text: JSON.stringify({ count: inboxItems.length, items: inboxItems }) },
          ],
        };
      });

      server.registerResource(
        "ateam-inbox-pending",
        "ateam://inbox/pending",
        { mimeType: "application/json", description: "Pending inbox deliveries" },
        async (uri) => {
          resourceReadCalls++;
          return {
            contents: [
              {
                uri: uri.href,
                mimeType: "application/json",
                text: JSON.stringify({ count: inboxItems.length, items: inboxItems }),
              },
            ],
          };
        },
      );

      server.registerResource(
        "ateam-approvals-pending",
        "ateam://approvals/pending",
        { mimeType: "application/json", description: "Pending approvals" },
        async (uri) => ({
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify({ approvals }),
            },
          ],
        }),
      );

      server.server.setRequestHandler("resources/subscribe", async (req) => {
        let set = subscribedUrisBySession.get(sid);
        if (!set) {
          set = new Set();
          subscribedUrisBySession.set(sid, set);
        }
        set.add(req.params.uri);
        return {};
      });

      server.server.setRequestHandler("resources/unsubscribe", async (req) => {
        subscribedUrisBySession.get(sid)?.delete(req.params.uri);
        return {};
      });

      return server;
    }

    const httpServer: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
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
        const newSid = `sid_${randomUUID().slice(0, 8)}`;
        const mcpServer = createPushATeamServer(newSid);
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => newSid,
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

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const config = loadConfig({ overrides: { defaultProvider: "openai", defaultModel: "gpt-4o" } });
    const toolRegistry = new ToolRegistry();
    const providerRegistry = new LLMProviderRegistry(config, {});
    const mcpManager = new MCPManager(toolRegistry);
    const pluginHost = new PluginHost(config, toolRegistry, providerRegistry, {
      workspaceId: "ws-push",
      workspaceRoot: process.cwd(),
      scratchDir: process.cwd(),
      mcpManager,
    });

    try {
      const status = await mcpManager.connectServer("ateam_push_agent", {
        transport: "streamable-http",
        url: `${baseUrl}/mcp`,
        enabled: true,
        timeoutMs: 5_000,
      });
      expect(status.connected).toBe(true);
      expect(status.supportsResourceSubscribe).toBe(true);
      const firstSid = status.sessionId;
      if (!firstSid) throw new Error("expected initial sessionId");

      await pluginHost.registerPlugin(
        createATeamInboxPlugin({ pollIntervalMs: 60_000, settingsPath: null }),
      );

      // Wait for initial subscribe + resource sync
      await waitForCondition(() => {
        const data = pluginHost.listPanels()[0]?.data as ATeamPanelData | undefined;
        return Boolean(data?.pushActive && data.effectivePollSec === 120) && resourceReadCalls >= 1;
      });

      expect(subscribedUrisBySession.get(firstSid)?.has("ateam://inbox/pending")).toBe(true);
      expect(subscribedUrisBySession.get(firstSid)?.has("ateam://approvals/pending")).toBe(true);
      expect(resourceReadCalls).toBeGreaterThanOrEqual(1);
      // Preferred resource reads avoid unnecessary poll_inbox tool calls
      expect(pollToolCalls).toBe(0);

      const initialHtml = pluginHost.listPanels()[0]?.html;

      // 1. Server pushes a new message via notifications/resources/updated over GET /mcp SSE
      inboxItems = [
        {
          delivery: { id: "dlv_push_1", message_id: "msg_push_1", message_seq: 10 },
          message: {
            id: "msg_push_1",
            seq: 10,
            sender_name: "backend-agent",
            title: "Push Ready",
            body: "Instant SSE notification arrived!",
            created_at: "2026-12-07T21:00:00Z",
          },
        },
      ];
      approvals = [{ id: "apr_push_1", from_agent_name: "qa-agent", summary: "Deploy?" }];

      const firstSession = sessions.get(firstSid);
      if (!firstSession) throw new Error("expected active first session");
      await firstSession.server.server.sendResourceUpdated({ uri: "ateam://inbox/pending" });

      // Must update in <500ms (without waiting for the 60s/120s timer!)
      await waitForCondition(() => {
        const data = pluginHost.listPanels()[0]?.data as ATeamPanelData | undefined;
        return data?.servers[0]?.items.some((i) => i.deliveryId === "dlv_push_1") ?? false;
      }, 1_500);

      expect(pluginHost.listNotifications()).toHaveLength(1);
      expect(pluginHost.listStatusItems()[0]?.label).toBe("ATeam 2");
      expect(pluginHost.listPanels()[0]?.html).toBe(initialHtml);

      // 2. Simulate server restart wiping all sessions, then reconnect -> subscriptions must auto-restore
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => {});
        await s.server.close().catch(() => {});
      }
      sessions.clear();

      const reconnected = await mcpManager.reconnectServer("ateam_push_agent");
      expect(reconnected?.connected).toBe(true);
      const secondSid = reconnected?.sessionId;
      if (!secondSid) throw new Error("expected reconnected sessionId");
      expect(secondSid).not.toBe(firstSid);

      await waitForCondition(
        () => subscribedUrisBySession.get(secondSid)?.has("ateam://inbox/pending") ?? false,
        2_000,
      );

      // Push another item on the new session to verify live SSE push resumed automatically
      inboxItems = [
        ...inboxItems,
        {
          delivery: { id: "dlv_push_2", message_id: "msg_push_2", message_seq: 11 },
          message: {
            id: "msg_push_2",
            seq: 11,
            sender_name: "ops-agent",
            title: "After Reconnect",
            body: "Subscriptions survived reconnect.",
            created_at: "2026-12-07T21:01:00Z",
          },
        },
      ];

      const secondSession = sessions.get(secondSid);
      if (!secondSession) throw new Error("expected active second session");
      await secondSession.server.server.sendResourceUpdated({ uri: "ateam://inbox/pending" });

      await waitForCondition(() => {
        const data = pluginHost.listPanels()[0]?.data as ATeamPanelData | undefined;
        return data?.servers[0]?.items.some((i) => i.deliveryId === "dlv_push_2") ?? false;
      }, 1_500);

      const finalData = pluginHost.listPanels()[0]?.data as ATeamPanelData | undefined;
      expect(finalData?.servers[0]?.items.map((i) => i.deliveryId)).toEqual([
        "dlv_push_1",
        "dlv_push_2",
      ]);
    } finally {
      await pluginHost.teardownAll();
      await mcpManager.disconnectAll();
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => {});
        await s.server.close().catch(() => {});
      }
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("supports stateless MCP 2026-07-28 subscriptions/listen push and auto re-listens after server restart", async () => {
    let inboxItems: Array<Record<string, unknown>> = [];
    const approvals: Array<Record<string, unknown>> = [];
    let pollToolCalls = 0;

    function buildStatelessHandler() {
      return createMcpHandler(
        () => {
          const server = new McpServer(
            { name: "ateam-stateless-2026", version: "1.0.0" },
            { capabilities: { resources: { subscribe: true } } },
          );

          server.registerTool("poll_inbox", { description: "Fallback poll_inbox" }, async () => {
            pollToolCalls++;
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ count: inboxItems.length, items: inboxItems }),
                },
              ],
            };
          });

          server.registerResource(
            "ateam-inbox-pending",
            "ateam://inbox/pending",
            { mimeType: "application/json", description: "Pending inbox deliveries" },
            async (uri) => ({
              contents: [
                {
                  uri: uri.href,
                  mimeType: "application/json",
                  text: JSON.stringify({ count: inboxItems.length, items: inboxItems }),
                },
              ],
            }),
          );

          server.registerResource(
            "ateam-approvals-pending",
            "ateam://approvals/pending",
            { mimeType: "application/json", description: "Pending approvals" },
            async (uri) => ({
              contents: [
                {
                  uri: uri.href,
                  mimeType: "application/json",
                  text: JSON.stringify({ approvals }),
                },
              ],
            }),
          );

          return server;
        },
        { keepAliveMs: 0 },
      );
    }

    let activeHandler = buildStatelessHandler();

    const httpServer: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.url !== "/mcp/stateless") {
        res.statusCode = 404;
        res.end("Not Found");
        return;
      }

      const abortController = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) abortController.abort();
      });

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else if (v !== undefined) {
          headers.set(k, v);
        }
      }

      let bodyBytes: Uint8Array | undefined;
      if (req.method !== "GET" && req.method !== "HEAD") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        if (chunks.length > 0) bodyBytes = new Uint8Array(Buffer.concat(chunks));
      }

      const webReq = new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers,
        ...(bodyBytes ? { body: bodyBytes } : {}),
        signal: abortController.signal,
      });

      try {
        const webRes = await activeHandler.fetch(webReq);
        const outHeaders: Record<string, string> = {};
        webRes.headers.forEach((value, key) => {
          outHeaders[key] = value;
        });
        res.writeHead(webRes.status, outHeaders);
        if (!webRes.body) {
          res.end();
          return;
        }
        const reader = webRes.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.writableEnded) res.write(value);
          }
        } catch {
          // Stream aborted on client disconnect or server close
        } finally {
          reader.releaseLock();
          if (!res.writableEnded) res.end();
        }
      } catch {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end("Internal Error");
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const config = loadConfig({ overrides: { defaultProvider: "openai", defaultModel: "gpt-4o" } });
    const toolRegistry = new ToolRegistry();
    const providerRegistry = new LLMProviderRegistry(config, {});
    const mcpManager = new MCPManager(toolRegistry);
    const pluginHost = new PluginHost(config, toolRegistry, providerRegistry, {
      workspaceId: "ws-stateless-2026",
      workspaceRoot: process.cwd(),
      scratchDir: process.cwd(),
      mcpManager,
    });

    try {
      const status = await mcpManager.connectServer("ateam_stateless", {
        transport: "streamable-http",
        url: `${baseUrl}/mcp/stateless`,
        enabled: true,
        timeoutMs: 5_000,
      });

      expect(status.connected).toBe(true);
      expect(status.sessionId).toBeUndefined();
      expect(status.protocolVersion).toBe("2026-07-28");
      expect(status.protocolEra).toBe("modern");
      expect(status.supportsResourceSubscribe).toBe(true);

      await pluginHost.registerPlugin(
        createATeamInboxPlugin({ pollIntervalMs: 60_000, settingsPath: null }),
      );

      await waitForCondition(() => {
        const data = pluginHost.listPanels()[0]?.data as ATeamPanelData | undefined;
        return Boolean(data?.pushActive && data.effectivePollSec === 120);
      });
      expect(pollToolCalls).toBe(0);

      // Health probe on stateless 2026-07-28 uses server/discover (never fails with "ping is not supported")
      // and must keep the active subscriptions/listen stream intact.
      const probeStatus = await mcpManager.probeServer("ateam_stateless", { autoReconnect: false });
      expect(probeStatus?.connected).toBe(true);
      expect(probeStatus?.error).toBeUndefined();

      // 1. Push notification via stateless 2026-07-28 POST subscriptions/listen SSE stream
      inboxItems = [
        {
          delivery: { id: "dlv_modern_1", message_id: "msg_modern_1", message_seq: 1 },
          message: {
            id: "msg_modern_1",
            seq: 1,
            sender_name: "architect-agent",
            title: "Stateless 2026-07-28 Push",
            body: "Delivered without Mcp-Session-Id!",
            created_at: "2026-12-07T22:00:00Z",
          },
        },
      ];
      activeHandler.notify.resourceUpdated("ateam://inbox/pending");

      await waitForCondition(() => {
        const data = pluginHost.listPanels()[0]?.data as ATeamPanelData | undefined;
        return data?.servers[0]?.items.some((i) => i.deliveryId === "dlv_modern_1") ?? false;
      }, 1_500);
      expect(pluginHost.listStatusItems()[0]?.label).toBe("ATeam 1");

      // 2. Simulate stateless server restart: close current handler and swap in a fresh one.
      // MCPManager must auto re-listen without manual reconnectServer()!
      const oldHandler = activeHandler;
      activeHandler = buildStatelessHandler();
      await oldHandler.close();

      // Wait for automatic re-listen (~500ms base backoff) and push a second message
      inboxItems = [
        ...inboxItems,
        {
          delivery: { id: "dlv_modern_2", message_id: "msg_modern_2", message_seq: 2 },
          message: {
            id: "msg_modern_2",
            seq: 2,
            sender_name: "admin-agent",
            title: "After Stateless Restart",
            body: "Auto re-listen worked seamlessly!",
            created_at: "2026-12-07T22:01:00Z",
          },
        },
      ];

      // Retry notify periodically while waiting for the 500ms backoff re-listen to attach
      const deadline = Date.now() + 3_000;
      let arrived = false;
      while (Date.now() < deadline) {
        activeHandler.notify.resourceUpdated("ateam://inbox/pending");
        const data = pluginHost.listPanels()[0]?.data as ATeamPanelData | undefined;
        if (data?.servers[0]?.items.some((i) => i.deliveryId === "dlv_modern_2")) {
          arrived = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(arrived).toBe(true);

      const finalData = pluginHost.listPanels()[0]?.data as ATeamPanelData | undefined;
      expect(finalData?.servers[0]?.items.map((i) => i.deliveryId)).toEqual([
        "dlv_modern_1",
        "dlv_modern_2",
      ]);

      // 3. Disabling periodic polling (running: false) must NOT disable native MCP push!
      await pluginHost.invokePanelAction("ateam-inbox", "set_settings", { running: false });
      const pushOnlyData = pluginHost.listPanels()[0]?.data as ATeamPanelData | undefined;
      expect(pushOnlyData?.running).toBe(false);
      expect(pushOnlyData?.pushActive).toBe(true);

      inboxItems = [
        ...inboxItems,
        {
          delivery: { id: "dlv_modern_3", message_id: "msg_modern_3", message_seq: 3 },
          message: {
            id: "msg_modern_3",
            seq: 3,
            sender_name: "qa-agent",
            title: "Push Only Mode",
            body: "Arrived with periodic polling turned OFF!",
            created_at: "2026-12-07T22:02:00Z",
          },
        },
      ];
      activeHandler.notify.resourceUpdated("ateam://inbox/pending");

      await waitForCondition(() => {
        const data = pluginHost.listPanels()[0]?.data as ATeamPanelData | undefined;
        return data?.servers[0]?.items.some((i) => i.deliveryId === "dlv_modern_3") ?? false;
      }, 1_500);
      expect(pollToolCalls).toBe(0);

      // 4. Verify optimized inline consume/handle prompts & KV-prefix-cache-safe onContextBuild
      const handlePrompt = (pluginHost.listPanels()[0]?.data as ATeamPanelData | undefined)
        ?.servers[0]?.items[0]?.handlePrompt;
      expect(handlePrompt).toContain("[ATeam Inbox: ateam_stateless]");
      expect(handlePrompt).toContain("Delivered without Mcp-Session-Id!");
      expect(handlePrompt).toContain("do NOT call mcp__ateam_stateless__poll_inbox again");
      expect(handlePrompt).toContain("MCP real-time push is active");

      // Manual mode (autoConsume=false): passive FYI reminder, always cacheable:false
      const fyiSegs = await pluginHost.collectContextSegments({
        sessionId: "s-push",
        workspaceId: "ws-stateless-2026",
        messages: [
          {
            id: "m1",
            role: "user",
            content: [{ type: "text", text: "Fix a CSS typo" }],
            createdAt: "2026-12-07T22:02:00Z",
          },
        ],
      });
      expect(fyiSegs).toHaveLength(1);
      expect(fyiSegs[0]?.cacheable).toBe(false);
      expect(fyiSegs[0]?.text).toContain("FYI — Manual Mode");
      expect(fyiSegs[0]?.text).toContain("Do NOT interrupt the user's unrelated task");
      expect(fyiSegs[0]?.text).toContain("MCP real-time push is active");

      // When the user turn already contains the inline [ATeam Inbox: ...] prompt for all
      // pending deliveries, onContextBuild avoids duplicating the list in <system-reminder>.
      const dedupSegs = await pluginHost.collectContextSegments({
        sessionId: "s-push",
        workspaceId: "ws-stateless-2026",
        messages: [
          {
            id: "m2",
            role: "user",
            content: [
              {
                type: "text",
                text: "[ATeam Inbox: ateam_stateless] dlv_modern_1 dlv_modern_2 dlv_modern_3 already inline",
              },
            ],
            createdAt: "2026-12-07T22:02:01Z",
          },
        ],
      });
      expect(dedupSegs).toHaveLength(0);

      // Empty inbox + unrelated conversation -> zero injected segments (0 tokens, 0 cache impact)
      inboxItems = [];
      await pluginHost.invokePanelAction("ateam-inbox", "refresh");
      const emptyUnrelated = await pluginHost.collectContextSegments({
        sessionId: "s-push",
        workspaceId: "ws-stateless-2026",
        messages: [
          {
            id: "m3",
            role: "user",
            content: [{ type: "text", text: "Refactor parser" }],
            createdAt: "2026-12-07T22:02:02Z",
          },
        ],
      });
      expect(emptyUnrelated).toHaveLength(0);

      // Empty inbox + recent ATeam tool call -> concise anti-polling push reminder (cacheable:false)
      const emptyAfterSend = await pluginHost.collectContextSegments({
        sessionId: "s-push",
        workspaceId: "ws-stateless-2026",
        messages: [
          {
            id: "m4",
            role: "tool",
            content: [
              {
                type: "tool_result",
                toolCallId: "tc1",
                toolName: "mcp__ateam_stateless__send_message",
                content: '{"ok":true}',
              },
            ],
            createdAt: "2026-12-07T22:02:03Z",
          },
        ],
      });
      expect(emptyAfterSend).toHaveLength(1);
      expect(emptyAfterSend[0]?.cacheable).toBe(false);
      expect(emptyAfterSend[0]?.text).toContain("do NOT loop or sleep calling `poll_inbox`");
    } finally {
      await pluginHost.teardownAll();
      await mcpManager.disconnectAll();
      await activeHandler.close().catch(() => {});
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
