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

        // 1. Panel HTML renders dlv_1 before dlv_2 before dlv_3
        const html = pluginHost.listPanels()[0]?.html ?? "";
        const i1 = html.indexOf("dlv_1");
        const i2 = html.indexOf("dlv_2");
        const i3 = html.indexOf("dlv_3");
        expect(i1).toBeGreaterThan(-1);
        expect(i1).toBeLessThan(i2);
        expect(i2).toBeLessThan(i3);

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
        expect(pluginHost.listPanels()[0]?.html).toContain("Polling 45s");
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
        expect(pluginHost2.listPanels()[0]?.html).toContain("Polling 45s");
        expect(pluginHost2.listPanels()[0]?.html).toContain("Auto: ON");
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
});
