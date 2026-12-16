import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

/** Skill names become directory names, so they must be path-safe. */
const SKILL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

const MAX_SKILL_NAME_LENGTH = 64;
const MAX_SKILL_BODY_CHARS = 100_000;

export function isValidSkillName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= MAX_SKILL_NAME_LENGTH &&
    SKILL_NAME_PATTERN.test(name) &&
    !name.includes("..")
  );
}

function yamlScalar(value: string): string {
  // Quote only when the value would otherwise change meaning in YAML.
  return /^[A-Za-z0-9][A-Za-z0-9 ._()/+-]*$/.test(value) ? value : JSON.stringify(value);
}

/**
 * Builds a SKILL.md document, adding frontmatter only when the caller did not supply it.
 */
export function buildSkillMarkdown(params: {
  name: string;
  description?: string;
  tags?: string[];
  body: string;
}): string {
  const body = params.body.replace(/\r\n/g, "\n").trim();
  if (body.startsWith("---\n")) {
    // Caller supplied frontmatter; keep it verbatim so advanced fields survive round-trips.
    return `${body}\n`;
  }
  const frontmatter: string[] = ["---", `name: ${yamlScalar(params.name)}`];
  if (params.description?.trim()) {
    frontmatter.push(`description: ${yamlScalar(params.description.trim())}`);
  }
  if (params.tags && params.tags.length > 0) {
    frontmatter.push(`tags: [${params.tags.map((t) => yamlScalar(t)).join(", ")}]`);
  }
  frontmatter.push("---", "");
  return `${frontmatter.join("\n")}${body}\n`;
}

const SkillWriteParams = z.object({
  name: z
    .string()
    .min(1)
    .describe("Skill name; becomes the directory name under the skills root (must be path-safe)"),
  body: z
    .string()
    .min(1)
    .describe(
      "Markdown instructions for SKILL.md. Frontmatter is prepended automatically unless the body already starts with a `---` block.",
    ),
  description: z
    .string()
    .optional()
    .describe("One-line description shown in the Tier 1 index (falls back to the first body line)"),
  tags: z.array(z.string()).optional().describe("Optional tags for discovery"),
  scope: z
    .enum(["workspace", "global"])
    .optional()
    .describe(
      "Where to write: `workspace` (default) keeps the skill with this project; `global` shares it across projects.",
    ),
  overwrite: z
    .boolean()
    .optional()
    .describe("Replace an existing skill of the same name (default: false, refuses to clobber)"),
});

const SkillDeleteParams = z.object({
  name: z.string().min(1).describe("Skill name to remove"),
  scope: z
    .enum(["workspace", "global"])
    .optional()
    .describe("Limit deletion to one scope (default: whichever scope holds it)"),
});

/**
 * Progressive Disclosure Skill Tools:
 * - skill_list: Tier 1 metadata overview
 * - skill_load: Tier 2 on-demand SKILL.md full instructions + bundled resource manifest
 * - skill_read_resource: Tier 3 on-demand bundled file reader
 * - skill_write: author a new skill (procedural memory); approval-gated like any write
 * - skill_delete: remove an authored skill
 */
export function createSkillTools(skillManager: SkillManager): ToolDefinition[] {
  const listTool: ToolDefinition = {
    name: "skill_list",
    description:
      "List all discovered skills with their lightweight Tier 1 metadata (name, scope, description, bundled file count).",
    category: "read",
    group: "skills",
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
    group: "skills",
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
    group: "skills",
    parameters: SkillReadResourceParams,
    async execute(rawArgs) {
      const args = rawArgs as z.infer<typeof SkillReadResourceParams>;
      const content = skillManager.readResource(args.name, args.path);
      return {
        content: `# Skill Resource: ${args.name}/${args.path}\n\n${content}`,
      };
    },
  };

  const writeTool: ToolDefinition<typeof SkillWriteParams> = {
    name: "skill_write",
    description:
      "Create or update a reusable skill (SKILL.md) capturing a procedure worth repeating later. Skills are procedural memory: unlike memory_save (which stores facts), a skill is a step-by-step how-to that future sessions load with skill_load. Requires approval like any other write.",
    category: "write",
    group: "skills",
    parameters: SkillWriteParams,
    async execute(rawArgs) {
      const args = rawArgs as z.infer<typeof SkillWriteParams>;

      if (!isValidSkillName(args.name)) {
        return {
          content: `Invalid skill name "${args.name}". Use letters, digits, dot, dash or underscore (max ${MAX_SKILL_NAME_LENGTH} chars), starting with an alphanumeric character.`,
          isError: true,
        };
      }
      if (args.body.length > MAX_SKILL_BODY_CHARS) {
        return {
          content: `Skill body is too large (${args.body.length} chars, limit ${MAX_SKILL_BODY_CHARS}). Move long material into bundled resource files instead.`,
          isError: true,
        };
      }

      const scope = args.scope ?? "workspace";
      const roots = skillManager.authoringRoots();
      const skillDir = join(roots[scope], args.name);
      const filePath = join(skillDir, "SKILL.md");
      const existed = existsSync(filePath);

      if (existed && !args.overwrite) {
        return {
          content: `Skill "${args.name}" already exists at ${filePath}. Pass overwrite: true to replace it, or call skill_load to read the current version first.`,
          isError: true,
        };
      }

      try {
        mkdirSync(skillDir, { recursive: true });
        const markdown = buildSkillMarkdown({
          name: args.name,
          description: args.description,
          tags: args.tags,
          body: args.body,
        });
        // Write-then-rename so a crash cannot leave a half-written SKILL.md behind.
        const tmpPath = `${filePath}.tmp-${process.pid}`;
        writeFileSync(tmpPath, markdown, "utf8");
        renameSync(tmpPath, filePath);

        // Make the new skill discoverable immediately (Tier 1 index + skill_load).
        skillManager.reload();

        return {
          content: `${existed ? "Updated" : "Created"} skill "${args.name}" (${scope}) at ${filePath} — ${markdown.length} bytes. It is now available via skill_list / skill_load.`,
          details: { name: args.name, scope, path: filePath, created: !existed },
        };
      } catch (err) {
        return {
          content: `Failed to write skill "${args.name}": ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    },
  };

  const deleteTool: ToolDefinition<typeof SkillDeleteParams> = {
    name: "skill_delete",
    description:
      "Remove an authored skill and its directory. Use when a skill turned out to be wrong or obsolete so it stops polluting the Tier 1 index.",
    category: "write",
    group: "skills",
    parameters: SkillDeleteParams,
    async execute(rawArgs) {
      const args = rawArgs as z.infer<typeof SkillDeleteParams>;
      if (!isValidSkillName(args.name)) {
        return { content: `Invalid skill name "${args.name}".`, isError: true };
      }

      const roots = skillManager.authoringRoots();
      const scopes: Array<"workspace" | "global"> = args.scope
        ? [args.scope]
        : ["workspace", "global"];

      const removed: string[] = [];
      for (const scope of scopes) {
        const skillDir = join(roots[scope], args.name);
        if (!existsSync(skillDir)) continue;
        try {
          rmSync(skillDir, { recursive: true, force: true });
          removed.push(`${scope} (${skillDir})`);
        } catch (err) {
          return {
            content: `Failed to delete skill "${args.name}" in ${scope}: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      }

      if (removed.length === 0) {
        return {
          content: `No skill named "${args.name}" found in the workspace or global skill directories.`,
          isError: true,
        };
      }

      skillManager.reload();
      return {
        content: `Deleted skill "${args.name}" from ${removed.join(", ")}.`,
        details: { name: args.name, removed: removed.length },
      };
    },
  };

  return [
    listTool,
    loadTool as unknown as ToolDefinition,
    readResourceTool as unknown as ToolDefinition,
    writeTool as unknown as ToolDefinition,
    deleteTool as unknown as ToolDefinition,
  ];
}
