import { join, resolve } from "node:path";
import {
  type DiscoverSkillsOptions,
  discoverSkills,
  type LoadedSkill,
  loadSkillInstructions,
  readSkillResourceFile,
  type SkillMetadata,
} from "./loader.js";

/**
 * Progressive Disclosure Skill Manager:
 * - Tier 1: Lightweight metadata index (name + description) injected into cacheable prompt prefix.
 * - Tier 2: Full SKILL.md instructions loaded on demand via `skill_load` or `/skills use <name>`.
 * - Tier 3: Bundled resource files (scripts/references/assets) read on demand via `skill_read_resource`.
 */
export class SkillManager {
  private skills = new Map<string, SkillMetadata>();
  private readonly loadedCache = new Map<string, LoadedSkill>();
  private readonly activeSessionSkills = new Map<string, Set<string>>();

  constructor(private readonly options: DiscoverSkillsOptions) {
    this.reload();
  }

  reload(): SkillMetadata[] {
    this.skills.clear();
    this.loadedCache.clear();
    const discovered = discoverSkills(this.options);
    for (const skill of discovered) {
      this.skills.set(skill.name, skill);
    }
    return discovered;
  }

  list(): SkillMetadata[] {
    return [...this.skills.values()];
  }

  /**
   * Directories where agent-authored skills are written, keyed by scope.
   *
   * Workspace scope is the default so a learned procedure stays with the project that
   * taught it; global scope is for workflows the user wants everywhere.
   */
  authoringRoots(): { workspace: string; global: string } {
    return {
      workspace: join(resolve(this.options.workspaceRoot), ".acode", "skills"),
      global: join(resolve(this.options.homeDir), "skills"),
    };
  }

  get(name: string): SkillMetadata | undefined {
    return this.skills.get(name);
  }

  /**
   * Tier 2: Loads full SKILL.md instructions for a skill on demand (cached until reload).
   */
  loadInstructions(name: string): LoadedSkill {
    const meta = this.skills.get(name);
    if (!meta) {
      const available = this.list()
        .map((s) => s.name)
        .join(", ");
      throw new Error(
        `Skill "${name}" not found.${available ? ` Available skills: ${available}` : ""}`,
      );
    }
    const cached = this.loadedCache.get(name);
    if (cached) return cached;

    const loaded = loadSkillInstructions(meta);
    this.loadedCache.set(name, loaded);
    return loaded;
  }

  /**
   * Tier 3: Reads a specific bundled file inside a skill directory on demand.
   */
  readResource(name: string, relativePath: string): string {
    const meta = this.skills.get(name);
    if (!meta) {
      throw new Error(`Skill "${name}" not found.`);
    }
    return readSkillResourceFile(meta, relativePath);
  }

  /**
   * Pins a skill as active in a specific isolated session so its Tier 2 instructions
   * are automatically included in that session's context.
   */
  activateForSession(sessionId: string, skillName: string): LoadedSkill {
    const loaded = this.loadInstructions(skillName);
    let set = this.activeSessionSkills.get(sessionId);
    if (!set) {
      set = new Set();
      this.activeSessionSkills.set(sessionId, set);
    }
    set.add(skillName);
    return loaded;
  }

  deactivateForSession(sessionId: string, skillName: string): boolean {
    const set = this.activeSessionSkills.get(sessionId);
    if (!set) return false;
    return set.delete(skillName);
  }

  listActiveForSession(sessionId: string): string[] {
    const set = this.activeSessionSkills.get(sessionId);
    return set ? [...set] : [];
  }

  /**
   * Tier 1 Prompt Segment (cacheable): compact index of skill names & descriptions only.
   * Instructs the model to call `skill_load` before executing a relevant skill.
   */
  formatTier1PromptIndex(): string | null {
    const visible = this.list().filter((s) => !s.disableModelInvocation);
    if (visible.length === 0) return null;

    const rows = visible.map((s) => {
      const resHint =
        s.resourceFiles.length > 0 ? ` [${s.resourceFiles.length} bundled files]` : "";
      return `- **${s.name}** (${s.scope}${resHint}): ${s.description}`;
    });

    return [
      "# Available Skills (Progressive Disclosure)",
      "Only lightweight skill metadata is listed below to keep context compact.",
      "When a skill is relevant to the user's request, call `skill_load` with its `name` to load its full SKILL.md instructions (Tier 2). Only if SKILL.md references bundled scripts/references/assets, call `skill_read_resource` for the specific file you need (Tier 3).",
      "",
      ...rows,
    ].join("\n");
  }

  /**
   * Tier 2 Prompt Segment (session-scoped): full instructions for skills explicitly pinned
   * in the current session via `/skills use <name>`.
   */
  formatActivatedSkillsPrompt(sessionId: string): string | null {
    const activeNames = this.listActiveForSession(sessionId);
    if (activeNames.length === 0) return null;

    const sections: string[] = [];
    for (const name of activeNames) {
      try {
        const loaded = this.loadInstructions(name);
        const resLine =
          loaded.metadata.resourceFiles.length > 0
            ? `\nBundled resources (load on demand via skill_read_resource): ${loaded.metadata.resourceFiles.join(", ")}`
            : "";
        sections.push(
          `## Active Skill: ${loaded.metadata.name}\nSource: ${loaded.metadata.filePath}${resLine}\n\n${loaded.instructions}`,
        );
      } catch {
        // Ignore if skill was deleted on disk
      }
    }

    if (sections.length === 0) return null;
    return `# Active Session Skills\n\n${sections.join("\n\n---\n\n")}`;
  }
}
