import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { ToolAuthorizer } from "../src/core/tool-authorizer.js";
import type { ToolApprovalRequest } from "../src/core/types.js";
import { createWorkspaceContext } from "../src/core/workspace.js";
import { SkillManager } from "../src/skills/manager.js";
import { buildSkillMarkdown, createSkillTools, isValidSkillName } from "../src/skills/tools.js";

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

function makeSkillEnv() {
  const workspaceRoot = makeTempDir("acode-skill-ws-");
  const homeDir = makeTempDir("acode-skill-home-");
  const manager = new SkillManager({ workspaceRoot, homeDir });
  const tools = createSkillTools(manager);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return { workspaceRoot, homeDir, manager, tools, byName };
}

async function call(
  tools: Map<string, { execute: (a: Record<string, unknown>, c: never) => Promise<unknown> }>,
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: string; isError?: boolean; details?: Record<string, unknown> }> {
  const tool = tools.get(name);
  if (!tool) throw new Error(`tool ${name} missing`);
  return (await tool.execute(args, {} as never)) as {
    content: string;
    isError?: boolean;
    details?: Record<string, unknown>;
  };
}

describe("skill_write (procedural memory)", () => {
  describe("validation helpers", () => {
    it("accepts path-safe skill names and rejects traversal", () => {
      expect(isValidSkillName("deploy-checklist")).toBe(true);
      expect(isValidSkillName("ci.fix_v2")).toBe(true);
      expect(isValidSkillName("../escape")).toBe(false);
      expect(isValidSkillName("has/slash")).toBe(false);
      expect(isValidSkillName("has space")).toBe(false);
      expect(isValidSkillName("-leading-dash")).toBe(false);
      expect(isValidSkillName("")).toBe(false);
      expect(isValidSkillName("x".repeat(65))).toBe(false);
    });

    it("prepends frontmatter only when the body does not already have it", () => {
      const generated = buildSkillMarkdown({
        name: "release",
        description: "Cut a release",
        tags: ["git", "ops"],
        body: "# Steps\n\n1. tag it\n",
      });
      expect(generated.startsWith("---\nname: release\n")).toBe(true);
      expect(generated).toContain("description: Cut a release");
      expect(generated).toContain("tags: [git, ops]");
      expect(generated).toContain("# Steps");

      const preserved = buildSkillMarkdown({
        name: "release",
        body: "---\nname: release\ndisable-model-invocation: true\n---\n\n# Custom\n",
      });
      // Author-supplied frontmatter is kept verbatim so advanced fields survive.
      expect(preserved).toContain("disable-model-invocation: true");
      expect(preserved.startsWith("---\nname: release\ndisable-model-invocation")).toBe(true);
    });

    it("quotes YAML values that would otherwise change meaning", () => {
      const markdown = buildSkillMarkdown({
        name: "quoted",
        description: "has: a colon",
        body: "body\n",
      });
      expect(markdown).toContain('description: "has: a colon"');
    });
  });

  describe("writing", () => {
    it("creates a workspace skill that is immediately discoverable", async () => {
      const { workspaceRoot, manager, byName } = makeSkillEnv();
      expect(manager.list()).toHaveLength(0);

      const result = await call(byName as never, "skill_write", {
        name: "deploy-checklist",
        description: "How to ship a release safely",
        tags: ["ops"],
        body: "# Deploy\n\n1. pnpm test\n2. pnpm build\n",
      });

      expect(result.isError).toBeFalsy();
      expect(result.details?.created).toBe(true);

      const filePath = join(workspaceRoot, ".acode", "skills", "deploy-checklist", "SKILL.md");
      expect(existsSync(filePath)).toBe(true);
      const written = readFileSync(filePath, "utf8");
      expect(written).toContain("name: deploy-checklist");
      expect(written).toContain("pnpm build");

      // No reload call needed by the caller: the manager picked it up.
      const listed = manager.list();
      expect(listed.map((s) => s.name)).toEqual(["deploy-checklist"]);
      expect(listed[0]?.scope).toBe("workspace");
      expect(listed[0]?.description).toBe("How to ship a release safely");

      // Tier 2 load works on the freshly authored skill.
      expect(manager.loadInstructions("deploy-checklist").instructions).toContain("pnpm test");
    });

    it("refuses to clobber an existing skill unless overwrite is set", async () => {
      const { byName } = makeSkillEnv();
      await call(byName as never, "skill_write", { name: "dup", body: "first\n" });

      const blocked = await call(byName as never, "skill_write", { name: "dup", body: "second\n" });
      expect(blocked.isError).toBe(true);
      expect(blocked.content).toContain("already exists");
      expect(blocked.content).toContain("overwrite: true");

      const replaced = await call(byName as never, "skill_write", {
        name: "dup",
        body: "second\n",
        overwrite: true,
      });
      expect(replaced.isError).toBeFalsy();
      expect(replaced.details?.created).toBe(false);
      expect(replaced.content).toContain("Updated");
    });

    it("writes global-scope skills to the home directory", async () => {
      const { homeDir, manager, byName } = makeSkillEnv();
      const result = await call(byName as never, "skill_write", {
        name: "everywhere",
        body: "# Global workflow\n",
        scope: "global",
      });
      expect(result.isError).toBeFalsy();

      const globalPath = join(homeDir, "skills", "everywhere", "SKILL.md");
      expect(existsSync(globalPath)).toBe(true);
      expect(manager.get("everywhere")?.scope).toBe("global");
    });

    it("rejects unsafe names and oversized bodies", async () => {
      const { byName } = makeSkillEnv();
      const traversal = await call(byName as never, "skill_write", {
        name: "../../etc/passwd",
        body: "x",
      });
      expect(traversal.isError).toBe(true);
      expect(traversal.content).toContain("Invalid skill name");

      const oversized = await call(byName as never, "skill_write", {
        name: "huge",
        body: "x".repeat(100_001),
      });
      expect(oversized.isError).toBe(true);
      expect(oversized.content).toContain("too large");
    });

    it("leaves no temp file behind after a successful write", async () => {
      const { workspaceRoot, byName } = makeSkillEnv();
      await call(byName as never, "skill_write", { name: "clean", body: "body\n" });
      const dir = join(workspaceRoot, ".acode", "skills", "clean");
      const { readdirSync } = await import("node:fs");
      expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toHaveLength(0);
    });
  });

  describe("deleting", () => {
    it("removes an authored skill and drops it from the index", async () => {
      const { manager, byName } = makeSkillEnv();
      await call(byName as never, "skill_write", { name: "temp-skill", body: "body\n" });
      expect(manager.get("temp-skill")).toBeDefined();

      const deleted = await call(byName as never, "skill_delete", { name: "temp-skill" });
      expect(deleted.isError).toBeFalsy();
      expect(manager.get("temp-skill")).toBeUndefined();
      expect(manager.list()).toHaveLength(0);
    });

    it("errors when the skill does not exist", async () => {
      const { byName } = makeSkillEnv();
      const missing = await call(byName as never, "skill_delete", { name: "nope" });
      expect(missing.isError).toBe(true);
      expect(missing.content).toContain("No skill named");
    });

    it("can be scoped to a single root", async () => {
      const { byName } = makeSkillEnv();
      await call(byName as never, "skill_write", { name: "scoped", body: "ws\n" });
      await call(byName as never, "skill_write", {
        name: "scoped",
        body: "global\n",
        scope: "global",
      });

      await call(byName as never, "skill_delete", { name: "scoped", scope: "global" });
      // Workspace copy survives.
      const remaining = await call(byName as never, "skill_load", { name: "scoped" });
      expect(remaining.isError).toBeFalsy();
      expect(remaining.content).toContain("ws");
    });
  });

  describe("authorization", () => {
    function authorizerFor(workspaceRoot: string, overrides: Record<string, unknown> = {}) {
      const config = loadConfig({
        workspaceRoot,
        homeDir: makeTempDir("acode-skill-auth-home-"),
        overrides,
      });
      const workspace = createWorkspaceContext(workspaceRoot, config.homeDir as string);
      return new ToolAuthorizer(
        config,
        {
          collectContextSegments: async () => [],
          // The hook result contract requires an object, not undefined.
          runBeforeToolCall: async () => ({}),
          runAfterToolCall: async (_req: ToolApprovalRequest, result: unknown) => result,
        } as never,
        workspace,
      );
    }

    function request(args: Record<string, unknown>): ToolApprovalRequest {
      return {
        sessionId: "sess_auth",
        toolName: "skill_write",
        category: "write",
        args,
        workspaceRoot: "",
        requireApproval: true,
        dryRun: false,
      } as unknown as ToolApprovalRequest;
    }

    it("treats a workspace-scope skill write as an in-workspace write", async () => {
      const workspaceRoot = makeTempDir("acode-skill-auth-ws-");
      const authorizer = authorizerFor(workspaceRoot, { permissions: { write: "allow" } });
      const result = await authorizer.authorize(request({ name: "local", body: "x" }));
      expect(result.allowed).toBe(true);
      expect(result.allowOutsideWorkspace).toBeFalsy();
    });

    it("routes a global-scope skill write through outside-workspace approval", async () => {
      const workspaceRoot = makeTempDir("acode-skill-auth-ws2-");
      // write is allowed in-workspace, but outside-workspace writes must still ask.
      const authorizer = authorizerFor(workspaceRoot, {
        permissions: { write: "allow", outsideWorkspaceWrite: "deny" },
      });

      const local = await authorizer.authorize(request({ name: "here", body: "x" }));
      expect(local.allowed).toBe(true);

      // The derived target path (~/.acode/skills/<name>) is outside the workspace.
      const global = await authorizer.authorize(
        request({ name: "everywhere", body: "x", scope: "global" }),
      );
      expect(global.allowed).toBe(false);
      expect(global.reason ?? "").toMatch(/outside workspace|Outside workspace/i);
    });
  });
});
