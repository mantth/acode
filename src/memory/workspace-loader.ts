import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface InstructionFile {
  path: string;
  scope: "global" | "workspace";
  content: string;
}

const MAX_INSTRUCTION_CHARS = 24_000;

/**
 * Discovers project & global agent instruction files (compatible with pi AGENTS.md and Claude Code CLAUDE.md).
 */
export function loadWorkspaceInstructions(
  workspaceRoot: string,
  homeDir: string,
): InstructionFile[] {
  const candidates: Array<{ path: string; scope: "global" | "workspace" }> = [
    { path: join(resolve(homeDir), "AGENTS.md"), scope: "global" },
    { path: join(resolve(workspaceRoot), "AGENTS.md"), scope: "workspace" },
    { path: join(resolve(workspaceRoot), ".ateam", "AGENTS.md"), scope: "workspace" },
    { path: join(resolve(workspaceRoot), "CLAUDE.md"), scope: "workspace" },
    { path: join(resolve(workspaceRoot), ".claude", "CLAUDE.md"), scope: "workspace" },
  ];

  const seen = new Set<string>();
  const loaded: InstructionFile[] = [];

  for (const item of candidates) {
    const abs = resolve(item.path);
    if (seen.has(abs) || !existsSync(abs)) continue;
    seen.add(abs);

    try {
      let content = readFileSync(abs, "utf8").trim();
      if (!content) continue;
      if (content.length > MAX_INSTRUCTION_CHARS) {
        content = `${content.slice(0, MAX_INSTRUCTION_CHARS)}\n\n[Instruction file truncated at ${MAX_INSTRUCTION_CHARS} chars]`;
      }
      loaded.push({
        path: abs,
        scope: item.scope,
        content,
      });
    } catch {
      // Ignore unreadable instruction files
    }
  }

  return loaded;
}

export function formatWorkspaceInstructions(files: InstructionFile[]): string | null {
  if (files.length === 0) return null;
  const sections = files.map((f) => `### Instructions (${f.scope}: ${f.path})\n${f.content}`);
  return `# Workspace & Global Instructions\n\n${sections.join("\n\n")}`;
}
