import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { StorageConfigSchema } from "../src/config/types.js";
import { createRuntimeContainer } from "../src/core/runtime-container.js";
import {
  computeWorkspaceId,
  createWorkspaceContext,
  discoverWorkspaceManifests,
  migrateLegacyDb,
  resolveWorkspaceDbPath,
  WORKSPACE_MANIFEST_FILE,
} from "../src/core/workspace.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows may hold handles briefly.
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Storage scope (dbPath isolation)", () => {
  describe("path resolution", () => {
    it("keeps one shared index by default", () => {
      const homeDir = makeTempDir("acode-db-home-");
      const wsA = makeTempDir("acode-db-wsA-");
      const wsB = makeTempDir("acode-db-wsB-");

      const a = createWorkspaceContext(wsA, homeDir);
      const b = createWorkspaceContext(wsB, homeDir);

      expect(a.dbPath).toBe(join(homeDir, "acode.db"));
      expect(b.dbPath).toBe(a.dbPath);
      // Data dirs are already separate.
      expect(a.workspaceDataDir).not.toBe(b.workspaceDataDir);
    });

    it("gives each workspace its own index when dbScope is 'workspace'", () => {
      const homeDir = makeTempDir("acode-db-home2-");
      const wsA = makeTempDir("acode-db-wsA2-");
      const wsB = makeTempDir("acode-db-wsB2-");

      const a = createWorkspaceContext(wsA, homeDir, { dbScope: "workspace" });
      const b = createWorkspaceContext(wsB, homeDir, { dbScope: "workspace" });

      expect(a.dbPath).toBe(join(a.workspaceDataDir, "acode.db"));
      expect(b.dbPath).toBe(join(b.workspaceDataDir, "acode.db"));
      expect(a.dbPath).not.toBe(b.dbPath);
      expect(a.dbPath.startsWith(a.workspaceDataDir)).toBe(true);
    });

    it("resolveWorkspaceDbPath defaults to the shared location", () => {
      expect(resolveWorkspaceDbPath({ workspaceDataDir: "/h/workspaces/x", homeDir: "/h" })).toBe(
        join("/h", "acode.db"),
      );
      expect(
        resolveWorkspaceDbPath({
          workspaceDataDir: "/h/workspaces/x",
          homeDir: "/h",
          dbScope: "workspace",
        }),
      ).toBe(join("/h/workspaces/x", "acode.db"));
    });
  });

  describe("legacy migration", () => {
    it("copies the shared index into a newly separated workspace file, once", () => {
      const homeDir = makeTempDir("acode-db-mig-home-");
      const workspaceRoot = makeTempDir("acode-db-mig-ws-");

      // Seed a legacy shared DB with a row so we can prove the copy is lossless.
      const legacyPath = join(homeDir, "acode.db");
      const seed = new SqliteStore(legacyPath);
      seed.upsertWorkspace(computeWorkspaceId(workspaceRoot), workspaceRoot);
      seed.close();
      expect(existsSync(legacyPath)).toBe(true);

      const ctx = createWorkspaceContext(workspaceRoot, homeDir, { dbScope: "workspace" });
      expect(ctx.dbPath).toBe(join(ctx.workspaceDataDir, "acode.db"));
      expect(existsSync(ctx.dbPath)).toBe(true);

      // The copied file carries the legacy row.
      const copied = new SqliteStore(ctx.dbPath);
      try {
        const listed = copied.listWorkspaces(10);
        expect(listed.map((w) => w.workspaceId)).toContain(computeWorkspaceId(workspaceRoot));
      } finally {
        copied.close();
      }

      // Re-running does not clobber the now-independent file.
      writeFileSync(join(ctx.workspaceDataDir, "marker.txt"), "keep", "utf8");
      migrateLegacyDb({ legacyPath, targetPath: ctx.dbPath });
      expect(existsSync(join(ctx.workspaceDataDir, "marker.txt"))).toBe(true);
    });

    it("does nothing when the target already exists or the legacy file is absent", () => {
      const homeDir = makeTempDir("acode-db-mig-home2-");
      const target = join(homeDir, "workspaces", "abc", "acode.db");
      mkdirSync(join(homeDir, "workspaces", "abc"), { recursive: true });
      writeFileSync(target, "existing", "utf8");

      const res = migrateLegacyDb({ legacyPath: join(homeDir, "acode.db"), targetPath: target });
      expect(res.migrated).toBe(false);
      expect(readFileSync(target, "utf8")).toBe("existing");

      const res2 = migrateLegacyDb({
        legacyPath: join(homeDir, "does-not-exist.db"),
        targetPath: join(homeDir, "workspaces", "def", "acode.db"),
      });
      expect(res2.migrated).toBe(false);
    });
  });

  describe("isolation in practice", () => {
    it("keeps memories and sessions apart across two workspace-scoped indexes", async () => {
      const homeDir = makeTempDir("acode-db-iso-home-");
      const wsA = makeTempDir("acode-db-iso-A-");
      const wsB = makeTempDir("acode-db-iso-B-");

      const makeContainer = async (workspaceRoot: string) =>
        await createRuntimeContainer({
          workspaceRoot,
          homeDir,
          config: loadConfig({
            workspaceRoot,
            homeDir,
            overrides: {
              defaultProvider: "mock",
              defaultModel: "mock-m1",
              providers: { mock: { protocol: "openai-compat", models: ["mock-m1"] } },
              storage: StorageConfigSchema.parse({ dbScope: "workspace" }),
            },
          }),
          connectMcp: false,
          syncRemoteModels: false,
        });

      const a = await makeContainer(wsA);
      const b = await makeContainer(wsB);
      try {
        expect(a.workspace.dbPath).not.toBe(b.workspace.dbPath);

        a.memory.save(
          { scope: "global", content: "workspace A learned that X is true" },
          { workspaceId: a.workspace.workspaceId, sessionId: "sess_a" },
        );

        // A global memory written under an isolated index must not appear in the other.
        const bMemories = b.memory.search("workspace A learned", {
          workspaceId: b.workspace.workspaceId,
          sessionId: "sess_b",
        });
        expect(bMemories).toHaveLength(0);

        const aMemories = a.memory.search("workspace A learned", {
          workspaceId: a.workspace.workspaceId,
          sessionId: "sess_a",
        });
        expect(aMemories.length).toBeGreaterThan(0);
      } finally {
        await disposeQuietly(a);
        await disposeQuietly(b);
      }
    }, 60_000);
  });

  describe("discovery manifests", () => {
    it("writes a manifest per workspace so isolated indexes stay discoverable", () => {
      const homeDir = makeTempDir("acode-db-man-home-");
      const wsA = makeTempDir("acode-db-man-A-");
      const wsB = makeTempDir("acode-db-man-B-");

      createWorkspaceContext(wsA, homeDir, { dbScope: "workspace" });
      createWorkspaceContext(wsB, homeDir, { dbScope: "workspace" });

      const manifests = discoverWorkspaceManifests(homeDir);
      expect(manifests).toHaveLength(2);
      expect(manifests.map((m) => m.workspaceRoot).sort()).toEqual([wsA, wsB].sort());

      const fileA = join(homeDir, "workspaces", computeWorkspaceId(wsA), WORKSPACE_MANIFEST_FILE);
      expect(existsSync(fileA)).toBe(true);
      const parsed = JSON.parse(readFileSync(fileA, "utf8")) as { workspaceId: string };
      expect(parsed.workspaceId).toBe(computeWorkspaceId(wsA));
    });

    it("skips corrupt manifests instead of failing discovery", () => {
      const homeDir = makeTempDir("acode-db-man2-home-");
      const broken = join(homeDir, "workspaces", "broken");
      mkdirSync(broken, { recursive: true });
      writeFileSync(join(broken, WORKSPACE_MANIFEST_FILE), "{not json", "utf8");

      expect(() => discoverWorkspaceManifests(homeDir)).not.toThrow();
      expect(discoverWorkspaceManifests(homeDir)).toHaveLength(0);
    });

    it("returns an empty list for a home dir with no workspaces", () => {
      expect(discoverWorkspaceManifests(makeTempDir("acode-db-empty-"))).toEqual([]);
    });
  });

  describe("concurrency settings", () => {
    it("sets a busy timeout so concurrent writers wait instead of failing", () => {
      const dir = makeTempDir("acode-db-busy-");
      const store = new SqliteStore(join(dir, "acode.db"));
      try {
        const row = (
          store as unknown as { db: { prepare: (sql: string) => { get: () => unknown } } }
        ).db
          .prepare("PRAGMA busy_timeout")
          .get() as { timeout?: number } | undefined;
        expect(Number(row?.timeout)).toBeGreaterThan(0);
      } finally {
        store.close();
      }
    });
  });
});

async function disposeQuietly(container: {
  backgroundProcesses: { stopAll(): Promise<number> };
  sqlite: { close(): void };
}): Promise<void> {
  try {
    await container.backgroundProcesses.stopAll();
  } catch {
    // ignore
  }
  try {
    container.sqlite.close();
  } catch {
    // ignore
  }
}

describe("Workspace deletion with manifests", () => {
  it("removes the manifest so a deleted workspace cannot reappear via discovery", async () => {
    const { createGuiServer } = await import("../src/ui/gui/server.js");
    const { SessionRuntime } = await import("../src/core/session-runtime.js");

    const homeDir = makeTempDir("acode-db-del-home-");
    const wsA = makeTempDir("acode-db-del-A-");
    const wsB = makeTempDir("acode-db-del-B-");

    const buildContainer = async (workspaceRoot: string) =>
      await createRuntimeContainer({
        workspaceRoot,
        homeDir,
        env: {},
        config: loadConfig({
          workspaceRoot,
          homeDir,
          env: {},
          overrides: {
            defaultProvider: "openai",
            defaultModel: "gpt-4o",
            storage: StorageConfigSchema.parse({ dbScope: "workspace" }),
          },
        }),
      });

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
      const openRes = await fetch(`${url}/api/projects`, {
        method: "POST",
        headers,
        body: JSON.stringify({ workspaceRoot: wsB, switchTo: false }),
      });
      expect(openRes.status).toBe(200);

      const wsBId = computeWorkspaceId(wsB);
      expect(discoverWorkspaceManifests(homeDir).map((m) => m.workspaceId)).toContain(wsBId);

      const delRes = await fetch(`${url}/api/workspaces/${wsBId}`, {
        method: "DELETE",
        headers,
      });
      expect(delRes.status).toBe(200);

      // Even if the directory itself cannot be fully removed (an open SQLite handle on Windows
      // blocks it), the manifest is gone so the deleted workspace cannot be rediscovered.
      expect(discoverWorkspaceManifests(homeDir).map((m) => m.workspaceId)).not.toContain(wsBId);
    } finally {
      await server.stop();
      await runtimeA.dispose();
    }
  }, 60_000);
});
