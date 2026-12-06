import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { LLMProviderRegistry } from "../src/llm/registry.js";
import { createATeamInboxPlugin } from "../src/plugins/ateam-inbox/index.js";
import { PluginHost } from "../src/plugins/host.js";
import type { AgentController, PluginNotificationEvent } from "../src/plugins/types.js";
import { ToolRegistry } from "../src/tools/registry.js";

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
    await pluginHost.registerPlugin(createATeamInboxPlugin({ pollIntervalMs: 60_000 }));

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

      // Declarative HTML panel is registered and supports interactive panel actions
      const panels = pluginHost.listPanels();
      expect(panels).toHaveLength(1);
      expect(panels[0]?.id).toBe("ateam-inbox");
      expect(panels[0]?.placement).toBe("sidebar");
      expect(panels[0]?.badge).toBe("2");
      expect(panels[0]?.html).toContain("dlv_nested_001");
      expect(panels[0]?.html).toContain("OpenAPI Schema Review");

      const toggleRes = await pluginHost.invokePanelAction("ateam-inbox", "toggle_auto");
      expect(toggleRes).toEqual({ autoConsume: true });

      const ackRes = await pluginHost.invokePanelAction("ateam-inbox", "ack", {
        serverName: "ateam_architect_agent",
        deliveryId: "dlv_nested_001",
      });
      expect(ackRes).toEqual({ acked: "dlv_nested_001" });
      expect(ackedIds).toEqual(["dlv_nested_001"]);
      expect(pluginHost.listPanels()[0]?.badge).toBe("1");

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
});
