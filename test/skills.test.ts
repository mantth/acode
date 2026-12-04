import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { SessionRuntime } from "../src/core/session-runtime.js";
import type { LLMProvider, LLMRequest, LLMStreamEvent } from "../src/llm/types.js";
import { builtinCommandsPlugin } from "../src/plugins/builtin-commands.js";
import type { AgentPlugin } from "../src/plugins/types.js";
import { parseSkillMarkdown } from "../src/skills/loader.js";

describe("Progressive Disclosure Skills (Tier 1 Metadata -> Tier 2 SKILL.md -> Tier 3 Resources)", () => {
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

  it("parses YAML frontmatter including multiline descriptions, arrays, and flags", () => {
    const parsed = parseSkillMarkdown(`---
name: release-check
description: >
  Verify release readiness
  before publishing.
tags: [release, ci]
disable-model-invocation: true
---
# Release Checklist

1. Run tests
`);
    expect(parsed.fields.name).toBe("release-check");
    expect(parsed.fields.description).toBe("Verify release readiness before publishing.");
    expect(parsed.fields.tags).toEqual(["release", "ci"]);
    expect(parsed.fields["disable-model-invocation"]).toBe(true);
    expect(parsed.body).toContain("# Release Checklist");
  });

  it("loads skills progressively (Tier 1 index only in prompt, Tier 2 via skill_load, Tier 3 via skill_read_resource) with workspace override & path confinement", async () => {
    const homeDir = makeTempDir("ateam-skills-home-");
    const wsRoot = makeTempDir("ateam-skills-ws-");

    // Global skill (will be overridden by workspace skill of same name)
    const globalSkillDir = join(homeDir, "skills", "deploy-helper");
    mkdirSync(globalSkillDir, { recursive: true });
    writeFileSync(
      join(globalSkillDir, "SKILL.md"),
      `---\nname: deploy-helper\ndescription: Global deploy helper\n---\nGLOBAL_BODY_SHOULD_BE_OVERRIDDEN`,
      "utf8",
    );

    // Workspace skill overriding global + bundled Tier 3 resource
    const wsSkillDir = join(wsRoot, ".ateam", "skills", "deploy-helper");
    mkdirSync(join(wsSkillDir, "references"), { recursive: true });
    writeFileSync(
      join(wsSkillDir, "SKILL.md"),
      `---
name: deploy-helper
description: Guide production deployments safely
---
TIER2_SECRET_INSTRUCTIONS: Always read references/checklist.md before deploying.
`,
      "utf8",
    );
    writeFileSync(
      join(wsSkillDir, "references", "checklist.md"),
      "TIER3_RESOURCE_CONTENT: Verify canary metrics for 10 minutes.",
      "utf8",
    );
    writeFileSync(join(wsRoot, "outside-secret.txt"), "DO_NOT_LEAK", "utf8");

    // Hidden skill with disable-model-invocation: true
    const hiddenDir = join(wsRoot, ".claude", "skills", "manual-only");
    mkdirSync(hiddenDir, { recursive: true });
    writeFileSync(
      join(hiddenDir, "SKILL.md"),
      `---\nname: manual-only\ndescription: Manual only skill\ndisable-model-invocation: true\n---\nMANUAL_BODY`,
      "utf8",
    );

    const capturedSystemTexts: string[] = [];
    let step = 0;

    const mockProvider: LLMProvider = {
      name: "mock",
      protocol: "mock",
      async *stream(req: LLMRequest): AsyncIterable<LLMStreamEvent> {
        step++;
        const sysText = (req.systemSegments ?? []).map((s) => s.text).join("\n\n");
        capturedSystemTexts.push(sysText);

        if (step === 1) {
          // Tier 2: load SKILL.md on demand
          yield {
            type: "tool_call_complete",
            id: "tc_load",
            name: "skill_load",
            arguments: { name: "deploy-helper" },
          };
          yield { type: "done", stopReason: "tool_use" };
        } else if (step === 2) {
          // Tier 3: read bundled resource file on demand
          yield {
            type: "tool_call_complete",
            id: "tc_res",
            name: "skill_read_resource",
            arguments: { name: "deploy-helper", path: "references/checklist.md" },
          };
          yield { type: "done", stopReason: "tool_use" };
        } else {
          yield { type: "text_delta", delta: "Deployment verified via progressive skill loading." };
          yield { type: "done", stopReason: "stop" };
        }
      },
    };

    const mockPlugin: AgentPlugin = {
      name: "mock-provider",
      setup(api) {
        api.registerProvider("mock", mockProvider);
      },
    };

    const config = loadConfig({
      workspaceRoot: wsRoot,
      homeDir,
      overrides: {
        defaultProvider: "mock",
        defaultModel: "mock-1",
      },
    });

    const runtime = await SessionRuntime.create({
      workspaceRoot: wsRoot,
      homeDir,
      config,
      plugins: [builtinCommandsPlugin, mockPlugin],
      connectMcp: false,
      syncRemoteModels: false,
    });

    try {
      // Discovery precedence: workspace overrides global
      const meta = runtime.skills.get("deploy-helper");
      expect(meta?.scope).toBe("workspace");
      expect(meta?.resourceFiles).toEqual(["references/checklist.md"]);

      await runtime.prompt("Help me deploy safely");

      // Step 1 system prompt has Tier 1 metadata ONLY (no Tier 2 body, no Tier 3 content, no disabled skill)
      const firstSys = capturedSystemTexts[0] ?? "";
      expect(firstSys).toContain("deploy-helper");
      expect(firstSys).toContain("Guide production deployments safely");
      expect(firstSys).not.toContain("TIER2_SECRET_INSTRUCTIONS");
      expect(firstSys).not.toContain("TIER3_RESOURCE_CONTENT");
      expect(firstSys).not.toContain("manual-only");

      // Tool results in history received Tier 2 body and Tier 3 resource content progressively
      const activeMessages = runtime.repo.getActiveWindow(
        runtime.getSessionInfo().sessionId,
      ).messages;
      const toolTexts = activeMessages
        .filter((m) => m.role === "tool")
        .flatMap((m) => m.content)
        .filter((b) => b.type === "tool_result")
        .map((b) => b.content)
        .join("\n");
      expect(toolTexts).toContain("TIER2_SECRET_INSTRUCTIONS");
      expect(toolTexts).toContain("references/checklist.md");
      expect(toolTexts).toContain("TIER3_RESOURCE_CONTENT");

      // Path traversal outside skill dir is strictly blocked
      expect(() =>
        runtime.skills.readResource("deploy-helper", "../../../outside-secret.txt"),
      ).toThrow(/escapes skill/);

      // /skills use pins Tier 2 into the current session ONLY (session-isolated)
      const cmdOut: string[] = [];
      await runtime.runCommand("/skills use deploy-helper", (m) => cmdOut.push(m));
      expect(cmdOut.join("\n")).toContain('Pinned skill "deploy-helper"');
      const sess1Id = runtime.getSessionInfo().sessionId;
      expect(runtime.skills.formatActivatedSkillsPrompt(sess1Id)).toContain(
        "TIER2_SECRET_INSTRUCTIONS",
      );

      const sess2 = runtime.createNewSession("Session 2");
      expect(runtime.skills.formatActivatedSkillsPrompt(sess2.sessionId)).toBeNull();

      // Switch back and unload
      runtime.switchSession(sess1Id);
      await runtime.runCommand("/skills unload deploy-helper", (m) => cmdOut.push(m));
      expect(runtime.skills.formatActivatedSkillsPrompt(sess1Id)).toBeNull();
    } finally {
      await runtime.dispose();
    }
  });
});
