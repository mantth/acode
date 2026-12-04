import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

export type SkillScope = "global" | "workspace" | "custom";

export interface SkillMetadata {
  name: string;
  description: string;
  scope: SkillScope;
  /** Directory containing SKILL.md and optional bundled resources */
  dir: string;
  /** Absolute path to SKILL.md */
  filePath: string;
  tags: string[];
  /** Relative paths of bundled resource files (Tier 3, NOT pre-loaded into memory) */
  resourceFiles: string[];
  /** If true, omit from automatic model index (user can still invoke manually) */
  disableModelInvocation?: boolean;
}

export interface LoadedSkill {
  metadata: SkillMetadata;
  instructions: string;
}

interface ParsedFrontmatter {
  fields: Record<string, string | string[] | boolean>;
  body: string;
}

const IGNORED_RESOURCE_DIRS = new Set([".git", "node_modules", ".DS_Store"]);

/**
 * Lightweight zero-dependency YAML frontmatter parser for SKILL.md files.
 * Supports single-line strings, quoted values, booleans, inline arrays [a, b],
 * YAML list items (- item), and multiline folded/literal blocks (> / |).
 */
export function parseSkillMarkdown(raw: string): ParsedFrontmatter {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { fields: {}, body: normalized.trim() };
  }

  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { fields: {}, body: normalized.trim() };
  }

  const frontmatterRaw = normalized.slice(4, endIdx);
  let rest = normalized.slice(endIdx + 4);
  if (rest.startsWith("\n")) rest = rest.slice(1);

  const fields: Record<string, string | string[] | boolean> = {};
  const lines = frontmatterRaw.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line?.trim() || line.trim().startsWith("#")) continue;

    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;

    const key = match[1];
    const rawVal = (match[2] ?? "").trim();
    if (!key) continue;

    // Multiline block scalar (| or >)
    if (rawVal === "|" || rawVal === ">" || rawVal === "|-" || rawVal === ">-") {
      const blockLines: string[] = [];
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (nextLine !== undefined && (/^\s+/.test(nextLine) || nextLine.trim() === "")) {
          blockLines.push(nextLine.replace(/^\s{1,2}/, ""));
          i++;
        } else {
          break;
        }
      }
      const joined = rawVal.startsWith(">")
        ? blockLines
            .map((l) => l.trim())
            .filter(Boolean)
            .join(" ")
        : blockLines.join("\n").trim();
      fields[key] = joined;
      continue;
    }

    // Empty value followed by YAML list items
    if (rawVal === "") {
      const listItems: string[] = [];
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        const listMatch = nextLine ? /^\s*-\s+(.+)$/.exec(nextLine) : null;
        if (listMatch?.[1]) {
          listItems.push(unquoteYamlScalar(listMatch[1].trim()));
          i++;
        } else {
          break;
        }
      }
      if (listItems.length > 0) {
        fields[key] = listItems;
      }
      continue;
    }

    // Inline array: [a, b, c]
    if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      const inner = rawVal.slice(1, -1).trim();
      fields[key] = inner
        ? inner
            .split(",")
            .map((item) => unquoteYamlScalar(item.trim()))
            .filter(Boolean)
        : [];
      continue;
    }

    if (rawVal === "true") {
      fields[key] = true;
    } else if (rawVal === "false") {
      fields[key] = false;
    } else {
      fields[key] = unquoteYamlScalar(rawVal);
    }
  }

  return { fields, body: rest.trim() };
}

function unquoteYamlScalar(val: string): string {
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    return val.slice(1, -1);
  }
  return val;
}

function listSkillResourceFiles(skillDir: string): string[] {
  const files: string[] = [];
  const walk = (currentDir: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_RESOURCE_DIRS.has(entry.name)) continue;
      const abs = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        const rel = relative(skillDir, abs).replace(/\\/g, "/");
        if (rel.toLowerCase() !== "skill.md") {
          files.push(rel);
        }
      }
    }
  };
  walk(skillDir);
  return files.sort();
}

function readSkillMetadataFromDir(skillDir: string, scope: SkillScope): SkillMetadata | null {
  const filePath = join(skillDir, "SKILL.md");
  if (!existsSync(filePath)) return null;

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  const { fields, body } = parseSkillMarkdown(raw);
  const nameField =
    typeof fields.name === "string" && fields.name.trim() ? fields.name.trim() : basename(skillDir);

  let description =
    typeof fields.description === "string" && fields.description.trim()
      ? fields.description.trim()
      : "";

  // Fallback description: first non-heading non-empty line of body
  if (!description && body) {
    const firstLine = body
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("#"));
    description = firstLine ? firstLine.slice(0, 160) : `Skill "${nameField}"`;
  }

  const tags = Array.isArray(fields.tags)
    ? fields.tags
    : typeof fields.tags === "string"
      ? fields.tags
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

  const disableModelInvocation =
    fields["disable-model-invocation"] === true || fields.disableModelInvocation === true;

  return {
    name: nameField,
    description: description || `Skill "${nameField}"`,
    scope,
    dir: resolve(skillDir),
    filePath: resolve(filePath),
    tags,
    resourceFiles: listSkillResourceFiles(skillDir),
    disableModelInvocation,
  };
}

export interface DiscoverSkillsOptions {
  workspaceRoot: string;
  homeDir: string;
  extraDirs?: string[];
}

/**
 * Tier 1 Discovery: scans standard global, workspace, and custom skill directories,
 * parsing ONLY frontmatter metadata and resource filenames (progressive disclosure).
 * Precedence: custom > workspace > global (later overrides earlier on name collision).
 */
export function discoverSkills(options: DiscoverSkillsOptions): SkillMetadata[] {
  const ws = resolve(options.workspaceRoot);
  const home = resolve(options.homeDir);

  const roots: Array<{ dir: string; scope: SkillScope }> = [
    { dir: join(home, "skills"), scope: "global" },
    { dir: join(resolve(home, ".."), ".agents", "skills"), scope: "global" },
    { dir: join(ws, ".acode", "skills"), scope: "workspace" },
    { dir: join(ws, ".agents", "skills"), scope: "workspace" },
    { dir: join(ws, ".claude", "skills"), scope: "workspace" },
    ...(options.extraDirs ?? []).map((d) => ({
      dir: resolve(ws, d),
      scope: "custom" as const,
    })),
  ];

  const byName = new Map<string, SkillMetadata>();
  const visitedDirs = new Set<string>();

  for (const root of roots) {
    const absRoot = resolve(root.dir);
    if (visitedDirs.has(absRoot) || !existsSync(absRoot)) continue;
    visitedDirs.add(absRoot);

    try {
      if (!statSync(absRoot).isDirectory()) continue;
    } catch {
      continue;
    }

    // Support direct SKILL.md inside the root directory
    const direct = readSkillMetadataFromDir(absRoot, root.scope);
    if (direct) {
      byName.set(direct.name, direct);
    }

    // Standard <skills-root>/<skill-name>/SKILL.md layout
    let children: Dirent[];
    try {
      children = readdirSync(absRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (!child.isDirectory() && !child.isSymbolicLink()) continue;
      if (IGNORED_RESOURCE_DIRS.has(child.name)) continue;
      const meta = readSkillMetadataFromDir(join(absRoot, child.name), root.scope);
      if (meta) {
        byName.set(meta.name, meta);
      }
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Tier 2 Load: reads the full Markdown instruction body of SKILL.md on demand.
 */
export function loadSkillInstructions(metadata: SkillMetadata): LoadedSkill {
  const raw = readFileSync(metadata.filePath, "utf8");
  const { body } = parseSkillMarkdown(raw);
  return {
    metadata,
    instructions: body,
  };
}

/**
 * Tier 3 Load: reads a specific bundled resource file inside the skill directory,
 * strictly enforcing directory confinement to prevent path traversal.
 */
export function readSkillResourceFile(metadata: SkillMetadata, relativePath: string): string {
  const resolved = resolve(metadata.dir, relativePath);
  const rel = relative(metadata.dir, resolved);
  if (rel === "" || rel.startsWith("..") || rel.startsWith("/")) {
    throw new Error(`Resource path "${relativePath}" escapes skill "${metadata.name}" directory.`);
  }
  if (!existsSync(resolved)) {
    throw new Error(
      `Resource "${relativePath}" not found in skill "${metadata.name}". Available resources: ${
        metadata.resourceFiles.length > 0 ? metadata.resourceFiles.join(", ") : "(none)"
      }`,
    );
  }
  return readFileSync(resolved, "utf8");
}
