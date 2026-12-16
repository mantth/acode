import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import { createTraceSink, traceFilePath } from "../src/core/trace.js";
import {
  createTraceInspectorPlugin,
  extractContextGrowthSeries,
  listTraceSessions,
  loadTraceSnapshot,
} from "../src/plugins/trace-inspector/index.js";

describe("trace-inspector optional right-sidebar plugin", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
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

  it("lists sessions by recency, aggregates metrics, and renders analysis + replay panel with interactive actions", async () => {
    const homeDir = makeTempDir("acode-trace-home-");
    const wsRoot = makeTempDir("acode-trace-ws-");
    const tracesDir = makeTempDir("acode-traces-");

    // Write two trace sessions using TraceSink
    const sinkA = createTraceSink({
      dir: tracesDir,
      workspaceId: "ws-1",
      config: {
        enabled: true,
        includeText: false,
        includeFingerprints: true,
        maxBytes: 1_000_000,
        maxFiles: 2,
        maxPayloadChars: 1_000,
        redact: true,
      },
    });
    expect(sinkA).not.toBeNull();
    sinkA?.handle({
      type: "turn_start",
      sessionId: "sess-older",
      turnIndex: 1,
      input: {
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "hi" }],
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    sinkA?.handle({
      type: "turn_end",
      sessionId: "sess-older",
      turnIndex: 1,
      stopReason: "stop",
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      timestamp: "2026-01-01T00:00:01.000Z",
    });
    sinkA?.flush();

    const sinkB = createTraceSink({
      dir: tracesDir,
      workspaceId: "ws-1",
      config: {
        enabled: true,
        includeText: false,
        includeFingerprints: true,
        maxBytes: 1_000_000,
        maxFiles: 2,
        maxPayloadChars: 1_000,
        redact: true,
      },
    });
    sinkB?.handle({
      type: "turn_start",
      sessionId: "sess-newer",
      turnIndex: 1,
      input: {
        id: "u2",
        role: "user",
        content: [{ type: "text", text: "inspect" }],
        createdAt: "2026-01-01T00:01:00.000Z",
      },
      timestamp: "2026-01-01T00:01:00.000Z",
    });
    sinkB?.handle({
      type: "tool_start",
      sessionId: "sess-newer",
      toolCallId: "tc-1",
      toolName: "read",
      args: { path: "README.md" },
      timestamp: "2026-01-01T00:01:00.100Z",
    });
    sinkB?.handle({
      type: "tool_end",
      sessionId: "sess-newer",
      toolCallId: "tc-1",
      toolName: "read",
      result: { type: "tool_result", toolCallId: "tc-1", toolName: "read", content: "ok" },
      durationMs: 42,
      timestamp: "2026-01-01T00:01:00.142Z",
    });
    sinkB?.handle({
      type: "tool_start",
      sessionId: "sess-newer",
      toolCallId: "tc-2",
      toolName: "bash",
      args: { command: "false" },
      timestamp: "2026-01-01T00:01:00.200Z",
    });
    sinkB?.handle({
      type: "tool_end",
      sessionId: "sess-newer",
      toolCallId: "tc-2",
      toolName: "bash",
      result: {
        type: "tool_result",
        toolCallId: "tc-2",
        toolName: "bash",
        content: "failed",
        isError: true,
      },
      durationMs: 120,
      timestamp: "2026-01-01T00:01:00.320Z",
    });
    sinkB?.handle({
      type: "turn_end",
      sessionId: "sess-newer",
      turnIndex: 1,
      stopReason: "stop",
      usage: { inputTokens: 200, outputTokens: 80, cacheReadTokens: 100, totalTokens: 280 },
      timestamp: "2026-01-01T00:01:01.000Z",
    });
    sinkB?.flush();

    // Ensure deterministic mtime ordering
    utimesSync(
      traceFilePath(tracesDir, "sess-older"),
      new Date(1_700_000_000_000),
      new Date(1_700_000_000_000),
    );
    utimesSync(
      traceFilePath(tracesDir, "sess-newer"),
      new Date(1_700_000_100_000),
      new Date(1_700_000_100_000),
    );

    const sessions = listTraceSessions(tracesDir);
    expect(sessions.map((s) => s.sessionId)).toEqual(["sess-newer", "sess-older"]);

    const snap = loadTraceSnapshot(tracesDir, null);
    expect(snap.selectedSessionId).toBe("sess-newer");
    expect(snap.summary?.toolCalls).toBe(2);
    expect(snap.summary?.toolErrors).toBe(1);
    expect(snap.records.length).toBeGreaterThanOrEqual(6);

    // Verify plugin registers sidebar panel and handles select_session / set_tab / refresh
    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: {
        homeDir,
        defaultModel: "gpt-4o-mini",
      },
    });
    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      plugins: [createTraceInspectorPlugin({ tracesDir })],
    });
    try {
      const panel = runtime.pluginHost.listPanels().find((p) => p.id === "trace-inspector");
      expect(panel).toBeDefined();
      expect(panel?.placement).toBe("inspector");
      expect(panel?.icon).toBe("activity");
      expect(panel?.badge).toBe("!");
      expect(panel?.html).toContain("sess-newer");
      expect(panel?.html).toContain("bash");
      expect(panel?.html).toContain("read");
      expect(panel?.html).toContain("Context Growth");
      expect(panel?.html).toContain("ctx-svg");
      expect(panel?.html).toContain("Replay");

      // Switch chart mode to bars and refresh
      const modeRes = await runtime.pluginHost.invokePanelAction(
        "trace-inspector",
        "set_chart_mode",
        { mode: "bars" },
      );
      expect(modeRes).toEqual({ mode: "bars" });
      await runtime.pluginHost.invokePanelAction("trace-inspector", "refresh", {});
      const barsPanel = runtime.pluginHost.listPanels().find((p) => p.id === "trace-inspector");
      expect(barsPanel?.html).toContain("ctx-bar-prompt");

      // Switch to older session (which has 0 errors -> badge should become "1" turn)
      await runtime.pluginHost.invokePanelAction("trace-inspector", "select_session", {
        sessionId: "sess-older",
      });
      const updated = runtime.pluginHost.listPanels().find((p) => p.id === "trace-inspector");
      expect(updated?.badge).toBe("1");

      // Switch tab to replay
      const tabRes = await runtime.pluginHost.invokePanelAction("trace-inspector", "set_tab", {
        tab: "replay",
      });
      expect(tabRes).toEqual({ tab: "replay" });
    } finally {
      await runtime.dispose();
    }
  });

  it("can be loaded on-demand via config.plugins: ['trace-inspector']", async () => {
    const homeDir = makeTempDir("acode-trace-opt-home-");
    const wsRoot = makeTempDir("acode-trace-opt-ws-");
    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: {
        homeDir,
        defaultModel: "gpt-4o-mini",
        plugins: ["trace-inspector"],
      },
    });
    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
    });
    try {
      const panel = runtime.pluginHost.listPanels().find((p) => p.id === "trace-inspector");
      expect(panel).toBeDefined();
      expect(panel?.title).toBe("Trace Replay");
    } finally {
      await runtime.dispose();
    }
  });

  it("extracts per-step context growth series with compaction markers and fallback to turn_end", () => {
    const msgSeries = extractContextGrowthSeries([
      {
        seq: 1,
        ts: "2026-01-01T00:00:01.000Z",
        sessionId: "s1",
        workspaceId: "w1",
        kind: "message_end",
        data: {
          usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, totalTokens: 1200 },
        },
      },
      {
        seq: 2,
        ts: "2026-01-01T00:00:02.000Z",
        sessionId: "s1",
        workspaceId: "w1",
        kind: "message_end",
        data: {
          usage: { inputTokens: 3200, outputTokens: 300, cacheReadTokens: 1000, totalTokens: 3500 },
        },
      },
      {
        seq: 3,
        ts: "2026-01-01T00:00:03.000Z",
        sessionId: "s1",
        workspaceId: "w1",
        kind: "compaction_end",
        data: { compactedEntryCount: 12 },
      },
      {
        seq: 4,
        ts: "2026-01-01T00:00:04.000Z",
        sessionId: "s1",
        workspaceId: "w1",
        kind: "message_end",
        data: {
          usage: { inputTokens: 1400, outputTokens: 150, cacheReadTokens: 600, totalTokens: 1550 },
        },
      },
    ]);

    expect(msgSeries).toHaveLength(3);
    expect(msgSeries[0]).toMatchObject({
      step: 1,
      source: "message_end",
      label: "#1",
      promptTokens: 1000,
      deltaTokens: 0,
      compacted: false,
    });
    expect(msgSeries[1]).toMatchObject({
      step: 2,
      promptTokens: 3200,
      cacheReadTokens: 1000,
      deltaTokens: 2200,
      compacted: false,
    });
    expect(msgSeries[2]).toMatchObject({
      step: 3,
      promptTokens: 1400,
      deltaTokens: -1800,
      compacted: true,
    });

    // Falls back to turn_end when no message_end usage exists
    const turnSeries = extractContextGrowthSeries([
      {
        seq: 1,
        ts: "2026-01-01T00:00:01.000Z",
        sessionId: "s2",
        workspaceId: "w1",
        kind: "turn_end",
        data: {
          turnIndex: 1,
          usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600 },
        },
      },
      {
        seq: 2,
        ts: "2026-01-01T00:00:02.000Z",
        sessionId: "s2",
        workspaceId: "w1",
        kind: "turn_end",
        data: {
          turnIndex: 2,
          usage: { inputTokens: 1200, outputTokens: 200, totalTokens: 1400 },
        },
      },
    ]);

    expect(turnSeries).toHaveLength(2);
    expect(turnSeries[0]).toMatchObject({ source: "turn_end", label: "T1", promptTokens: 500 });
    expect(turnSeries[1]).toMatchObject({
      source: "turn_end",
      label: "T2",
      promptTokens: 1200,
      deltaTokens: 700,
    });
  });

  it("defaults to and follows the active session on start/switch even when newer traces exist", async () => {
    const homeDir = makeTempDir("acode-trace-active-home-");
    const wsRoot = makeTempDir("acode-trace-active-ws-");
    const tracesDir = join(wsRoot, "traces");
    mkdirSync(tracesDir, { recursive: true });

    const olderFile = join(tracesDir, "sess-older.jsonl");
    const newerFile = join(tracesDir, "sess-newer.jsonl");
    writeFileSync(
      olderFile,
      `${JSON.stringify({
        seq: 1,
        ts: "2026-01-01T00:00:00.000Z",
        sessionId: "sess-older",
        workspaceId: "ws-1",
        kind: "turn_end",
        data: { turnIndex: 1, durationMs: 100 },
      })}\n`,
      "utf8",
    );
    writeFileSync(
      newerFile,
      `${JSON.stringify({
        seq: 1,
        ts: "2026-01-02T00:00:00.000Z",
        sessionId: "sess-newer",
        workspaceId: "ws-1",
        kind: "turn_end",
        data: { turnIndex: 1, durationMs: 200 },
      })}\n`,
      "utf8",
    );
    utimesSync(olderFile, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    utimesSync(newerFile, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));

    const config = loadConfig({
      workspaceRoot: wsRoot,
      overrides: { homeDir, defaultModel: "gpt-4o-mini" },
    });
    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      config,
      connectMcp: false,
      syncRemoteModels: false,
      plugins: [createTraceInspectorPlugin({ tracesDir })],
    });
    try {
      // Switching to sess-older must immediately select sess-older (no 250ms delay)
      await runtime.pluginHost.emitSessionStart({
        sessionId: "sess-older",
        workspaceId: "ws-1",
      });
      const olderPanel = runtime.pluginHost.listPanels().find((p) => p.id === "trace-inspector");
      expect(olderPanel?.html).toContain('<option value="sess-older" selected>');

      // Pinning sess-newer manually works until the user switches to a different session
      await runtime.pluginHost.invokePanelAction("trace-inspector", "select_session", {
        sessionId: "sess-newer",
      });
      const pinnedPanel = runtime.pluginHost.listPanels().find((p) => p.id === "trace-inspector");
      expect(pinnedPanel?.html).toContain('<option value="sess-newer" selected>');

      // Switching to a brand-new session whose trace file does not exist yet must not clobber activeSessionId
      await runtime.pluginHost.emitSessionStart({
        sessionId: "sess-fresh",
        workspaceId: "ws-1",
      });
      const freshFile = join(tracesDir, "sess-fresh.jsonl");
      writeFileSync(
        freshFile,
        `${JSON.stringify({
          seq: 1,
          ts: "2026-01-03T00:00:00.000Z",
          sessionId: "sess-fresh",
          workspaceId: "ws-1",
          kind: "turn_end",
          data: { turnIndex: 1, durationMs: 50 },
        })}\n`,
        "utf8",
      );
      await runtime.pluginHost.invokePanelAction("trace-inspector", "refresh", {});
      const freshPanel = runtime.pluginHost.listPanels().find((p) => p.id === "trace-inspector");
      expect(freshPanel?.html).toContain('<option value="sess-fresh" selected>');
    } finally {
      await runtime.dispose();
    }
  });
});
