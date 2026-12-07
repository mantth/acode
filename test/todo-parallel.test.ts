import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { AgentEvent } from "../src/core/types.js";
import { partitionReadyTodos } from "../src/tools/todo.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Todo parallel execution with dependsOn dependency checks", () => {
  it("partitions ready vs blocked todos accurately", () => {
    const { ready, blocked } = partitionReadyTodos([
      { id: "1", content: "Schema", status: "completed" },
      { id: "2", content: "API", status: "pending", dependsOn: ["1"] },
      { id: "3", content: "UI", status: "pending", dependsOn: ["2"] },
      { id: "4", content: "Docs", status: "pending" },
    ]);

    expect(ready.map((t) => t.id)).toEqual(["2", "4"]);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.item.id).toBe("3");
    expect(blocked[0]?.unmetDependencies).toEqual(["2"]);
  });

  it("only dispatches dependency-ready todos in parallel, blocks unmet explicit IDs, and unlocks next wave after completion", async () => {
    const wsRoot = createTempDir("acode-todo-par-ws-");
    const homeDir = createTempDir("acode-todo-par-home-");

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config: loadConfig({
        workspaceRoot: wsRoot,
        homeDir,
        overrides: { defaultModel: "gpt-4o-mini" },
      }),
      connectMcp: false,
      syncRemoteModels: false,
    });

    try {
      const sid = runtime.getSessionInfo().sessionId;
      const events: AgentEvent[] = [];
      runtime.eventBus.subscribe((ev) => {
        if (ev.type === "todo_updated") events.push(ev);
      });

      // Wave 1: #1 and #2 are independent; Wave 2: #3 depends on both #1 and #2
      runtime.container.todos.set(sid, [
        { id: "1", content: "Audit auth module", status: "pending" },
        { id: "2", content: "Audit billing module", status: "pending" },
        { id: "3", content: "Write combined report", status: "pending", dependsOn: ["1", "2"] },
      ]);

      // Explicitly trying to run blocked #3 should reject with unmet dependency message
      await expect(runtime.runTodosInParallel({ todoIds: ["3"] })).rejects.toThrow(
        /unmet dependencies/i,
      );

      const spawnSpy = vi
        .spyOn(runtime, "spawnSubAgentsParallel")
        .mockImplementation(async (tasks) => {
          return tasks.map((t, idx) => ({
            subSessionId: `sub_w1_${idx + 1}`,
            parentSessionId: sid,
            role: t.role ?? "general",
            depth: 1,
            provider: "openai",
            model: "gpt-4o-mini",
            output: `Finished: ${t.task}`,
            stopReason: "stop",
            toolCallCount: 0,
            durationMs: 20,
          }));
        });

      // Wave 1 via `todo_run_parallel`: only #1 and #2 should run (#3 stays pending because deps unmet)
      const tool = runtime.listTools().find((t) => t.name === "todo_run_parallel");
      expect(tool).toBeDefined();
      const wave1Res = await tool?.execute(
        { role: "researcher" },
        {
          sessionId: sid,
          workspaceId: runtime.getSessionInfo().workspaceId,
          workspaceRoot: wsRoot,
          scratchDir: join(homeDir, "scratch"),
          signal: new AbortController().signal,
        },
      );
      expect(wave1Res?.isError).toBeUndefined();
      expect(wave1Res?.content).toContain("Completed 2 parallel todo task(s)");
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      expect(spawnSpy.mock.calls[0]?.[0]).toHaveLength(2);

      const midTodos = runtime.getTodos();
      expect(midTodos.find((t) => t.id === "1")).toMatchObject({
        status: "completed",
        subSessionId: "sub_w1_1",
      });
      expect(midTodos.find((t) => t.id === "2")).toMatchObject({
        status: "completed",
        subSessionId: "sub_w1_2",
      });
      expect(midTodos.find((t) => t.id === "3")?.status).toBe("pending");

      // Wave 2: now #1 and #2 are completed, so #3 is unlocked and runs cleanly
      spawnSpy.mockResolvedValueOnce([
        {
          subSessionId: "sub_w2_1",
          parentSessionId: sid,
          role: "general",
          depth: 1,
          provider: "openai",
          model: "gpt-4o-mini",
          output: "Combined report done",
          stopReason: "stop",
          toolCallCount: 0,
          durationMs: 15,
        },
      ]);

      const wave2Results = await runtime.runTodosInParallel();
      expect(wave2Results).toHaveLength(1);
      expect(wave2Results[0]?.todoId).toBe("3");
      expect(runtime.getTodos().find((t) => t.id === "3")).toMatchObject({
        status: "completed",
        subSessionId: "sub_w2_1",
      });
      expect(events.length).toBeGreaterThanOrEqual(4);
    } finally {
      await runtime.dispose();
    }
  });
});
