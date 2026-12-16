import { z } from "zod";
import type { ToolDefinition } from "../core/types.js";
import type { MemoryManager } from "./manager.js";

const MemoryScopeEnum = z.enum(["session", "workspace", "global"]);

const MemorySaveParams = z.object({
  scope: MemoryScopeEnum.describe(
    "Memory scope: 'session' (L1 current session only), 'workspace' (L2 current repo/project), or 'global' (L3 user preferences across projects)",
  ),
  content: z.string().min(1).describe("Concise, durable fact, decision, or preference to remember"),
  category: z
    .string()
    .optional()
    .describe("Category such as 'decision', 'preference', 'architecture', 'todo'"),
  tags: z.array(z.string()).optional().describe("Optional keyword tags"),
  importance: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe("Importance 1-5 (4-5 auto-pinned in workspace/session)"),
});

const MemorySearchParams = z.object({
  query: z.string().describe("Search keywords (empty string lists top recent/important memories)"),
  scopes: z
    .array(MemoryScopeEnum)
    .optional()
    .describe("Scopes to search (default: all visible scopes)"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(30)
    .optional()
    .describe("Maximum results to return (default 8)"),
});

const MemoryDeleteParams = z.object({
  id: z.string().min(1).describe("Memory ID (e.g., mem_xxxxxxxxxxxx) to delete"),
});

const MemoryUpdateParams = z.object({
  id: z.string().min(1).describe("Memory ID (e.g., mem_xxxxxxxxxxxx) to update"),
  content: z.string().min(1).optional().describe("Updated concise memory content"),
  category: z.string().min(1).optional().describe("Updated category"),
  tags: z.array(z.string()).optional().describe("Updated keyword tags"),
  importance: z.number().int().min(1).max(5).optional().describe("Updated importance 1-5"),
});

export function createMemoryTools(memoryManager: MemoryManager): ToolDefinition[] {
  const saveTool: ToolDefinition<typeof MemorySaveParams> = {
    name: "memory_save",
    description:
      "Save a durable fact, architectural decision, session note, or user preference into multi-layer memory (session/workspace/global).",
    category: "memory",
    group: "memory",
    parameters: MemorySaveParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof MemorySaveParams>;
      const record = memoryManager.save(args, {
        workspaceId: ctx.workspaceId,
        sessionId: ctx.sessionId,
      });
      return {
        content: `Saved ${record.scope} memory (${record.id}) [${record.category}, importance=${record.importance}]: ${record.content}`,
      };
    },
  };

  const searchTool: ToolDefinition<typeof MemorySearchParams> = {
    name: "memory_search",
    description:
      "Search multi-layer memories visible to the current isolated session (L1 session, L2 workspace, L3 global).",
    category: "memory",
    group: "memory",
    parallelSafe: true,
    parameters: MemorySearchParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof MemorySearchParams>;
      const records = memoryManager.search(
        args.query,
        { workspaceId: ctx.workspaceId, sessionId: ctx.sessionId },
        { scopes: args.scopes, limit: args.limit },
      );
      if (records.length === 0) {
        return { content: "No matching memories found." };
      }
      const formatted = records
        .map((r) => `- [${r.id}] (${r.scope}/${r.category}, imp=${r.importance}) ${r.content}`)
        .join("\n");
      return { content: formatted };
    },
  };

  const deleteTool: ToolDefinition<typeof MemoryDeleteParams> = {
    name: "memory_delete",
    description: "Delete an outdated or incorrect memory by ID within visible scopes.",
    category: "memory",
    group: "memory",
    parameters: MemoryDeleteParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof MemoryDeleteParams>;
      const deleted = memoryManager.delete(args.id, {
        workspaceId: ctx.workspaceId,
        sessionId: ctx.sessionId,
      });
      return {
        content: deleted
          ? `Deleted memory ${args.id}.`
          : `Memory ${args.id} was not found in visible scopes.`,
        isError: !deleted,
      };
    },
  };

  const updateTool: ToolDefinition<typeof MemoryUpdateParams> = {
    name: "memory_update",
    description:
      "Update/rewrite an existing memory in place (content, category, tags, or importance) by ID within visible scopes.",
    category: "memory",
    group: "memory",
    parameters: MemoryUpdateParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof MemoryUpdateParams>;
      const updated = memoryManager.update(
        args.id,
        {
          content: args.content,
          category: args.category,
          tags: args.tags,
          importance: args.importance,
        },
        { workspaceId: ctx.workspaceId, sessionId: ctx.sessionId },
      );
      return {
        content: updated
          ? `Updated memory ${updated.id} [${updated.category}, importance=${updated.importance}]: ${updated.content}`
          : `Memory ${args.id} was not found in visible scopes.`,
        isError: !updated,
      };
    },
  };

  return [
    saveTool as unknown as ToolDefinition,
    searchTool as unknown as ToolDefinition,
    updateTool as unknown as ToolDefinition,
    deleteTool as unknown as ToolDefinition,
  ];
}
