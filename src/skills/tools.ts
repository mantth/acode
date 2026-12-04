import { z } from "zod";
import type { ToolDefinition } from "../core/types.js";
import type { SkillManager } from "./manager.js";

const SkillLoadParams = z.object({
  name: z
    .string()
    .min(1)
    .describe("Exact name of the skill to load full SKILL.md instructions for"),
});

const SkillReadResourceParams = z.object({
  name: z.string().min(1).describe("Exact name of the skill"),
  path: z
    .string()
    .min(1)
    .describe(
      "Relative path of a bundled resource file listed by skill_load (e.g. references/guide.md)",
    ),
});

/**
 * Progressive Disclosure Skill Tools (all read-only):
 * - skill_list: Tier 1 metadata overview
 * - skill_load: Tier 2 on-demand SKILL.md full instructions + bundled resource manifest
 * - skill_read_resource: Tier 3 on-demand bundled file reader
 */
export function createSkillTools(skillManager: SkillManager): ToolDefinition[] {
  const listTool: ToolDefinition = {
    name: "skill_list",
    description:
      "List all discovered skills with their lightweight Tier 1 metadata (name, scope, description, bundled file count).",
    category: "read",
    async execute() {
      const skills = skillManager.list();
      if (skills.length === 0) {
        return { content: "No skills discovered in global or workspace skill directories." };
      }
      const lines = skills.map((s) => {
        const res = s.resourceFiles.length > 0 ? ` | resources: ${s.resourceFiles.join(", ")}` : "";
        return `- ${s.name} (${s.scope}): ${s.description}${res}`;
      });
      return { content: lines.join("\n") };
    },
  };

  const loadTool: ToolDefinition<typeof SkillLoadParams> = {
    name: "skill_load",
    description:
      "Tier 2 progressive load: fetch the full SKILL.md instructions and bundled resource file list for a specific skill by name.",
    category: "read",
    parameters: SkillLoadParams,
    async execute(rawArgs) {
      const args = rawArgs as z.infer<typeof SkillLoadParams>;
      const loaded = skillManager.loadInstructions(args.name);
      const resSection =
        loaded.metadata.resourceFiles.length > 0
          ? `\n\n---\nBundled resource files (use skill_read_resource only if needed):\n${loaded.metadata.resourceFiles.map((f) => `- ${f}`).join("\n")}`
          : "";
      return {
        content: `# Skill: ${loaded.metadata.name}\nDirectory: ${loaded.metadata.dir}\n\n${loaded.instructions}${resSection}`,
      };
    },
  };

  const readResourceTool: ToolDefinition<typeof SkillReadResourceParams> = {
    name: "skill_read_resource",
    description:
      "Tier 3 progressive load: read a specific bundled resource file (scripts/, references/, assets/) inside a skill's directory.",
    category: "read",
    parameters: SkillReadResourceParams,
    async execute(rawArgs) {
      const args = rawArgs as z.infer<typeof SkillReadResourceParams>;
      const content = skillManager.readResource(args.name, args.path);
      return {
        content: `# Skill Resource: ${args.name}/${args.path}\n\n${content}`,
      };
    },
  };

  return [
    listTool,
    loadTool as unknown as ToolDefinition,
    readResourceTool as unknown as ToolDefinition,
  ];
}
