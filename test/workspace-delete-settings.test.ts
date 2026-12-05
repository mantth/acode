import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { createRuntimeContainer } from "../src/core/runtime-container.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";
import { createGuiServer } from "../src/ui/gui/server.js";

describe("Workspace cascade delete & Settings API", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("cascade-deletes a project and all of its sessions, and guards the last project", async () => {
    const homeDir = makeTempDir("acode-del-home-");
    const wsA = makeTempDir("acode-del-wsa-");
    const wsB = makeTempDir("acode-del-wsb-");

    const buildContainer = async (workspaceRoot: string) => {
      const cfg = loadConfig({
        workspaceRoot,
        homeDir,
        env: {},
        overrides: { defaultProvider: "openai", defaultModel: "gpt-4o" },
      });
      return await createRuntimeContainer({ workspaceRoot, config: cfg });
    };

    const containerA = await buildContainer(wsA);
    const runtimeA = await SessionRuntime.fromContainer(containerA, { ownsContainer: true });
    const server = createGuiServer(runtimeA, {
      port: 0,
      requireAuth: true,
      createWorkspaceContainer: async (targetRoot) => buildContainer(targetRoot),
    });

    const { url } = await server.start();
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${server.token}`,
    };

    try {
      // Open project B and create an extra session in it
      const openRes = await fetch(`${url}/api/projects`, {
        method: "POST",
        headers,
        body: JSON.stringify({ workspaceRoot: wsB, switchTo: true }),
      });
      expect(openRes.status).toBe(200);
      const opened = (await openRes.json()) as {
        workspaceId: string;
        session: { sessionId: string; jsonlPath: string };
      };

      const sess2Res = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ workspaceId: opened.workspaceId, title: "Extra session" }),
      });
      expect(sess2Res.status).toBe(201);
      const sess2 = (await sess2Res.json()) as {
        session: { sessionId: string; jsonlPath: string };
      };
      expect(existsSync(sess2.session.jsonlPath)).toBe(true);

      // Cascade delete project B
      const delRes = await fetch(
        `${url}/api/workspaces/${encodeURIComponent(opened.workspaceId)}`,
        {
          method: "DELETE",
          headers,
        },
      );
      expect(delRes.status).toBe(200);
      const delBody = (await delRes.json()) as {
        deleted: boolean;
        deletedSessionCount: number;
        deletedSessionIds: string[];
        activeWorkspaceId: string;
      };
      expect(delBody.deleted).toBe(true);
      expect(delBody.deletedSessionCount).toBeGreaterThanOrEqual(2);
      const wsAId = runtimeA.getSessionInfo().workspaceId;
      expect(delBody.deletedSessionIds).toContain(sess2.session.sessionId);
      expect(existsSync(sess2.session.jsonlPath)).toBe(false);
      expect(delBody.activeWorkspaceId).toBe(wsAId);

      // Attempting to delete the last remaining project A should fail with 400
      const delLast = await fetch(`${url}/api/workspaces/${encodeURIComponent(wsAId)}`, {
        method: "DELETE",
        headers,
      });
      expect(delLast.status).toBe(400);
    } finally {
      await server.stop();
      await runtimeA.dispose();
    }
  });

  it("reads, validates, saves, and live-applies settings via GET/PUT /api/settings", async () => {
    const homeDir = makeTempDir("acode-cfg-home-");
    const ws = makeTempDir("acode-cfg-ws-");
    const cfg = loadConfig({
      workspaceRoot: ws,
      homeDir,
      env: {},
      overrides: { defaultProvider: "openai", defaultModel: "gpt-4o" },
    });
    const container = await createRuntimeContainer({ workspaceRoot: ws, config: cfg });
    const runtime = await SessionRuntime.fromContainer(container, { ownsContainer: true });
    const server = createGuiServer(runtime, { port: 0, requireAuth: true });
    const { url } = await server.start();
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${server.token}`,
    };

    try {
      const getRes = await fetch(`${url}/api/settings`, { headers });
      expect(getRes.status).toBe(200);
      const initial = (await getRes.json()) as {
        globalConfigPath: string;
        projectConfigPath: string;
        globalExists: boolean;
        projectExists: boolean;
      };
      expect(initial.globalConfigPath).toBe(join(homeDir, "config.json"));
      expect(initial.projectConfigPath).toBe(join(ws, ".acode", "config.json"));
      expect(initial.globalExists).toBe(false);
      expect(initial.projectExists).toBe(false);

      // Invalid config should be rejected with 400 and not written
      const badRes = await fetch(`${url}/api/settings`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          scope: "project",
          config: { permissionMode: "not-a-valid-mode" },
        }),
      });
      expect(badRes.status).toBe(400);
      expect(existsSync(initial.projectConfigPath)).toBe(false);

      // Valid save to project scope creates .acode/config.json and applies live settings
      const saveRes = await fetch(`${url}/api/settings`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          scope: "project",
          config: {
            defaultProvider: "deepseek",
            defaultModel: "deepseek-chat",
            locale: "zh",
            permissionMode: "auto-edit",
            thinkingLevel: "medium",
          },
        }),
      });
      expect(saveRes.status).toBe(200);
      expect(existsSync(initial.projectConfigPath)).toBe(true);
      const written = JSON.parse(readFileSync(initial.projectConfigPath, "utf8")) as Record<
        string,
        unknown
      >;
      expect(written.defaultProvider).toBe("deepseek");
      expect(written.locale).toBe("zh");
      expect(runtime.getLocale()).toBe("zh");
      expect(runtime.getPermissionMode()).toBe("auto-edit");
      expect(runtime.getThinkingLevel()).toBe("medium");
    } finally {
      await server.stop();
      await runtime.dispose();
    }
  });

  it("starts GUI in deferred workspace mode until user explicitly trusts and opens a directory", async () => {
    const homeDir = makeTempDir("acode-defer-home-");
    const ws = makeTempDir("acode-defer-ws-");
    const baseConfig = loadConfig({
      workspaceRoot: ws,
      homeDir,
      env: {},
      overrides: { defaultProvider: "openai", defaultModel: "gpt-4o" },
    });
    const sharedSqlite = new SqliteStore(join(homeDir, "acode.db"));
    const server = createGuiServer(null, {
      port: 0,
      requireAuth: true,
      baseConfig,
      sharedSqlite,
      createWorkspaceContainer: async (targetRoot) => {
        const cfg = loadConfig({
          workspaceRoot: targetRoot,
          homeDir,
          env: {},
          overrides: { defaultProvider: "openai", defaultModel: "gpt-4o" },
        });
        return await createRuntimeContainer({ workspaceRoot: targetRoot, config: cfg });
      },
    });

    const { url } = await server.start();
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${server.token}`,
    };

    try {
      // Initially no workspace is initialized and none is registered in SQLite
      const stateRes = await fetch(`${url}/api/state`, { headers });
      expect(stateRes.status).toBe(200);
      const state0 = (await stateRes.json()) as {
        workspaceReady: boolean;
        session: unknown;
        workspaces: unknown[];
      };
      expect(state0.workspaceReady).toBe(false);
      expect(state0.session).toBeNull();
      expect(state0.workspaces).toHaveLength(0);

      // Directory browsing & global settings work before trusting a workspace
      const dirsRes = await fetch(`${url}/api/fs/dirs?path=${encodeURIComponent(ws)}`, { headers });
      expect(dirsRes.status).toBe(200);
      const settingsRes = await fetch(`${url}/api/settings`, { headers });
      expect(settingsRes.status).toBe(200);

      // User explicitly trusts & opens `ws`
      const openRes = await fetch(`${url}/api/workspace`, {
        method: "POST",
        headers,
        body: JSON.stringify({ workspaceRoot: ws }),
      });
      expect(openRes.status).toBe(200);

      const state1Res = await fetch(`${url}/api/state`, { headers });
      const state1 = (await state1Res.json()) as {
        workspaceReady: boolean;
        workspaceRoot: string;
        session: { sessionId: string } | null;
      };
      expect(state1.workspaceReady).toBe(true);
      expect(state1.workspaceRoot).toBe(ws);
      expect(state1.session?.sessionId).toBeTruthy();

      // Stream terminal output in real time over SSE
      const streamRes = await fetch(`${url}/api/terminal/stream`, {
        method: "POST",
        headers,
        body: JSON.stringify({ command: "echo line-1 && echo line-2" }),
      });
      expect(streamRes.status).toBe(200);
      const sseText = await streamRes.text();
      expect(sseText).toContain("event: start");
      expect(sseText).toContain("event: chunk");
      expect(sseText).toContain("line-1");
      expect(sseText).toContain("line-2");
      expect(sseText).toContain("event: exit");
    } finally {
      await server.stop();
      sharedSqlite.close();
    }
  });
});
