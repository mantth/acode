import { z } from "zod";
import type { TodoItem, ToolDefinition } from "../core/types.js";

export type TodoChangeListener = (sessionId: string, items: TodoItem[]) => void;

/**
 * Manages per-session structured task lists so agents can plan and track
 * multi-step work explicitly while frontends (TUI/GUI) render live progress.
 */
export class TodoManager {
  private readonly sessionTodos = new Map<string, TodoItem[]>();
  private readonly listeners = new Set<TodoChangeListener>();

  subscribe(listener: TodoChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get(sessionId: string): TodoItem[] {
    return [...(this.sessionTodos.get(sessionId) ?? [])];
  }

  set(sessionId: string, items: TodoItem[]): TodoItem[] {
    const normalized = items.map((item) => ({
      id: item.id.trim(),
      content: item.content.trim(),
      status: item.status,
      ...(item.priority ? { priority: item.priority } : {}),
    }));
    this.sessionTodos.set(sessionId, normalized);
    for (const listener of this.listeners) {
      listener(sessionId, [...normalized]);
    }
    return [...normalized];
  }

  clear(sessionId: string): void {
    this.sessionTodos.delete(sessionId);
    for (const listener of this.listeners) {
      listener(sessionId, []);
    }
  }
}

const TodoItemSchema = z.object({
  id: z.string().min(1).describe("Stable short identifier for the task (e.g. '1', 'auth-fix')"),
  content: z.string().min(1).describe("Clear, concise task description"),
  status: z
    .enum(["pending", "in_progress", "completed", "cancelled"])
    .describe("Current task status"),
  priority: z.enum(["low", "medium", "high"]).optional().describe("Optional task priority"),
});

const TodoWriteParams = z.object({
  items: z
    .array(TodoItemSchema)
    .max(50)
    .describe("Complete updated task list for the current session"),
});

const TodoReadParams = z.object({});

export function formatTodoSummary(items: TodoItem[]): string {
  if (items.length === 0) return "No tasks in current session.";
  const completed = items.filter((i) => i.status === "completed").length;
  const inProgress = items.filter((i) => i.status === "in_progress").length;
  const lines = items.map((item) => {
    const mark =
      item.status === "completed"
        ? "[x]"
        : item.status === "in_progress"
          ? "[~]"
          : item.status === "cancelled"
            ? "[-]"
            : "[ ]";
    const prio = item.priority ? ` (${item.priority})` : "";
    return `${mark} ${item.id}: ${item.content}${prio}`;
  });
  return `Tasks (${completed}/${items.length} completed, ${inProgress} in progress):\n${lines.join("\n")}`;
}

export function createTodoTools(manager: TodoManager): ToolDefinition[] {
  const readTool: ToolDefinition<typeof TodoReadParams> = {
    name: "todo_read",
    description: "Read the current session's structured task checklist and completion progress.",
    category: "read",
    parameters: TodoReadParams,
    async execute(_rawArgs, ctx) {
      const items = manager.get(ctx.sessionId);
      return { content: formatTodoSummary(items) };
    },
  };

  const writeTool: ToolDefinition<typeof TodoWriteParams> = {
    name: "todo_write",
    description:
      "Create or update the structured task checklist for multi-step work. Pass the full updated items list.",
    category: "memory",
    parameters: TodoWriteParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof TodoWriteParams>;
      const updated = manager.set(ctx.sessionId, args.items);
      return { content: formatTodoSummary(updated) };
    },
  };

  return [readTool, writeTool];
}
