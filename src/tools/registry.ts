import { z } from "zod";
import {
  isToolParallelSafe,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolExecutionResult,
} from "../core/types.js";
import type { LLMToolSchema } from "../llm/types.js";

/**
 * Central tool registry supporting Zod-validated built-in/plugin tools as well as
 * raw JSON-Schema tools bridged from MCP servers.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register<TSchema extends z.ZodType>(tool: ToolDefinition<TSchema>): void {
    this.tools.set(tool.name, tool as unknown as ToolDefinition);
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  unregisterByPrefix(prefix: string): number {
    let removed = 0;
    for (const name of [...this.tools.keys()]) {
      if (name.startsWith(prefix)) {
        this.tools.delete(name);
        removed++;
      }
    }
    return removed;
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  toLLMSchemas(): LLMToolSchema[] {
    // Deterministic name-sorted order so MCP reconnects or tool re-registrations
    // never shuffle tool schemas and bust provider KV prefix caches.
    return this.list()
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((tool) => {
        const parallelTag = isToolParallelSafe(tool) ? " [parallel-safe]" : "";
        const description =
          parallelTag && !tool.description.includes("[parallel-safe]")
            ? `${tool.description}${parallelTag}`
            : tool.description;
        return {
          name: tool.name,
          description,
          parameters: this.extractJsonSchema(tool),
        };
      });
  }

  async execute(
    name: string,
    rawArgs: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        content: `Tool "${name}" is not registered.`,
        isError: true,
      };
    }

    let validatedArgs: Record<string, unknown> = rawArgs;
    if (tool.parameters) {
      const parsed = tool.parameters.safeParse(rawArgs);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
          .join("; ");
        return {
          content: `Invalid arguments for tool "${name}": ${issues}`,
          isError: true,
        };
      }
      validatedArgs = parsed.data as Record<string, unknown>;
    }

    try {
      return await tool.execute(validatedArgs, ctx);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: `Error executing tool "${name}": ${msg}`,
        isError: true,
      };
    }
  }

  private extractJsonSchema(tool: ToolDefinition): Record<string, unknown> {
    if (tool.jsonSchema) {
      return tool.jsonSchema;
    }
    if (tool.parameters) {
      const schema = z.toJSONSchema(tool.parameters) as Record<string, unknown>;
      delete schema.$schema;
      return schema;
    }
    return { type: "object", properties: {}, additionalProperties: false };
  }
}
