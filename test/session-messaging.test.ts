import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { ContextBuilder } from "../src/context/builder.js";
import { ContextCompactor } from "../src/context/compactor.js";
import { LLMRequestPipeline } from "../src/core/request-pipeline.js";
import { createSessionMessagingTools, SessionMessenger } from "../src/core/session-messenger.js";
import type { ToolExecutionContext } from "../src/core/types.js";
import { createWorkspaceContext } from "../src/core/workspace.js";
import { LLMProviderRegistry } from "../src/llm/registry.js";
import { MemoryManager } from "../src/memory/manager.js";
import { PluginHost } from "../src/plugins/host.js";
import { SkillManager } from "../src/skills/manager.js";
import { SessionRepository } from "../src/storage/session-repo.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";
import { ToolRegistry } from "../src/tools/registry.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createToolCtx(
  workspaceId: string,
  workspaceRoot: string,
  sessionId: string,
): ToolExecutionContext {
  return {
    workspaceId,
    workspaceRoot,
    sessionId,
    scratchDir: join(workspaceRoot, ".scratch"),
    signal: new AbortController().signal,
  };
}

describe("Same-Workspace Cross-Session Messaging", () => {
  it("supports direct & broadcast messaging with per-session read tracking and strict workspace isolation", () => {
    const homeDir = createTempDir("acode-msg-home-");
    const ws1Root = createTempDir("acode-msg-ws1-");
    const ws2Root = createTempDir("acode-msg-ws2-");

    const ws1 = createWorkspaceContext(ws1Root, homeDir);
    const ws2 = createWorkspaceContext(ws2Root, homeDir);

    const sqlite = new SqliteStore(ws1.dbPath);
    try {
      const repo1 = new SessionRepository(ws1, sqlite);
      const repo2 = new SessionRepository(ws2, sqlite);
      const messenger = new SessionMessenger(sqlite);

      const s1 = repo1.createSession({ title: "Backend", provider: "openai", model: "gpt-4o" });
      const s2 = repo1.createSession({ title: "Frontend", provider: "openai", model: "gpt-4o" });
      const s3 = repo1.createSession({ title: "Tests", provider: "openai", model: "gpt-4o" });
      const otherWsSession = repo2.createSession({
        title: "Other Repo",
        provider: "openai",
        model: "gpt-4o",
      });

      const receivedEvents: string[] = [];
      const unsub = messenger.subscribe((msg) => receivedEvents.push(msg.id));

      // Direct message s1 -> s2
      const direct = messenger.send({
        workspaceId: ws1.workspaceId,
        fromSessionId: s1.sessionId,
        toSessionId: s2.sessionId,
        topic: "api-contract",
        content: "Added POST /api/session-messages endpoint.",
      });
      expect(receivedEvents).toEqual([direct.id]);

      // s2 sees it; s3 does not
      const s2Inbox = messenger.listInbox({
        workspaceId: ws1.workspaceId,
        sessionId: s2.sessionId,
        unreadOnly: true,
      });
      expect(s2Inbox).toHaveLength(1);
      expect(s2Inbox[0]?.topic).toBe("api-contract");
      expect(s2Inbox[0]?.fromSessionTitle).toBe("Backend");
      expect(
        messenger.listInbox({
          workspaceId: ws1.workspaceId,
          sessionId: s3.sessionId,
          unreadOnly: true,
        }),
      ).toHaveLength(0);

      // Broadcast from s1
      const bc = messenger.send({
        workspaceId: ws1.workspaceId,
        fromSessionId: s1.sessionId,
        broadcast: true,
        topic: "status",
        content: "Migration complete.",
      });

      // s1 does not see its own broadcast
      expect(
        messenger.listInbox({
          workspaceId: ws1.workspaceId,
          sessionId: s1.sessionId,
          unreadOnly: true,
        }),
      ).toHaveLength(0);

      // s2 marks broadcast read -> s3 still has it unread
      messenger.markRead(s2.sessionId, [bc.id]);
      expect(
        messenger.listInbox({
          workspaceId: ws1.workspaceId,
          sessionId: s2.sessionId,
          unreadOnly: true,
        }),
      ).toHaveLength(1); // only direct remains unread
      expect(
        messenger.listInbox({
          workspaceId: ws1.workspaceId,
          sessionId: s3.sessionId,
          unreadOnly: true,
        }),
      ).toHaveLength(1); // broadcast still unread for s3

      // Cross-workspace isolation: cannot target session in ws2, and ws2 cannot see ws1 broadcast
      expect(() =>
        messenger.send({
          workspaceId: ws1.workspaceId,
          fromSessionId: s1.sessionId,
          toSessionId: otherWsSession.sessionId,
          content: "Should fail",
        }),
      ).toThrow(/not found in the current workspace/i);

      expect(
        messenger.listInbox({
          workspaceId: ws2.workspaceId,
          sessionId: otherWsSession.sessionId,
          unreadOnly: false,
        }),
      ).toHaveLength(0);

      unsub();
    } finally {
      sqlite.close();
    }
  });

  it("exposes session_list, session_send, and session_inbox tools and auto-injects unread messages in LLMRequestPipeline", async () => {
    const homeDir = createTempDir("acode-msg-pipe-home-");
    const wsRoot = createTempDir("acode-msg-pipe-ws-");
    const ws = createWorkspaceContext(wsRoot, homeDir);
    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      overrides: { defaultProvider: "openai", defaultModel: "gpt-4o" },
    });

    const sqlite = new SqliteStore(ws.dbPath);
    try {
      const repo = new SessionRepository(ws, sqlite);
      const memory = new MemoryManager(sqlite);
      const messenger = new SessionMessenger(sqlite);
      const skills = new SkillManager({ workspaceRoot: wsRoot, homeDir });
      const toolRegistry = new ToolRegistry();
      const providerRegistry = new LLMProviderRegistry(config, {});
      const pluginHost = new PluginHost(config, toolRegistry, providerRegistry);

      const tools = createSessionMessagingTools(messenger);
      const listTool = tools.find((t) => t.name === "session_list")!;
      const sendTool = tools.find((t) => t.name === "session_send")!;
      const inboxTool = tools.find((t) => t.name === "session_inbox")!;
      expect(listTool.category).toBe("custom");
      expect(sendTool.category).toBe("custom");
      expect(inboxTool.category).toBe("custom");

      const sA = repo.createSession({ title: "Session A", provider: "openai", model: "gpt-4o" });
      const sB = repo.createSession({ title: "Session B", provider: "openai", model: "gpt-4o" });

      const listRes = await listTool.execute(
        {},
        createToolCtx(ws.workspaceId, wsRoot, sA.sessionId),
      );
      expect(listRes.isError).toBeFalsy();
      expect(listRes.content).toContain(`${sA.sessionId} [current]`);
      expect(listRes.content).toContain(sB.sessionId);

      // Session A sends a message to Session B via tool
      const sendRes = await sendTool.execute(
        {
          toSessionId: sB.sessionId,
          topic: "handoff",
          content: "Please run the GUI tests after my API changes.",
        },
        createToolCtx(ws.workspaceId, wsRoot, sA.sessionId),
      );
      expect(sendRes.isError).toBeFalsy();
      expect(sendRes.content).toContain("Sent cross-session message");

      // Session B checks inbox without marking read
      const peekRes = await inboxTool.execute(
        { unreadOnly: true, markRead: false },
        createToolCtx(ws.workspaceId, wsRoot, sB.sessionId),
      );
      expect(peekRes.content).toContain("Please run the GUI tests after my API changes.");

      // LLMRequestPipeline automatically injects unread messages into Session B's next LLM call and marks them read
      const pipeline = new LLMRequestPipeline({
        config,
        workspace: ws,
        repo,
        memory,
        messenger,
        skills,
        providerRegistry,
        pluginHost,
        contextBuilder: new ContextBuilder(),
        compactor: new ContextCompactor(repo),
      });

      const req1 = await pipeline.prepare({
        sessionId: sB.sessionId,
        providerName: "openai",
        model: "gpt-4o",
        thinkingLevel: "off",
        tools: [],
        signal: new AbortController().signal,
      });
      const joined1 = (req1.systemSegments ?? []).map((s) => s.text).join("\n");
      expect(joined1).toContain("Incoming Cross-Session Messages");
      expect(joined1).toContain("Please run the GUI tests after my API changes.");

      // Second prepare should not re-inject already-delivered messages
      const req2 = await pipeline.prepare({
        sessionId: sB.sessionId,
        providerName: "openai",
        model: "gpt-4o",
        thinkingLevel: "off",
        tools: [],
        signal: new AbortController().signal,
      });
      const joined2 = (req2.systemSegments ?? []).map((s) => s.text).join("\n");
      expect(joined2).not.toContain("Incoming Cross-Session Messages");
    } finally {
      sqlite.close();
    }
  });
});
