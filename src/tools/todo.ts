import { z } from "zod";
import type { TodoItem, ToolDefinition } from "../core/types.js";

export type TodoChangeListener = (sessionId: string, items: TodoItem[]) => void;

export interface RunTodosParallelOptions {
  /** Specific todo IDs to execute in parallel; defaults to all currently `pending` ready todos */
  todoIds?: string[];
  /** Sub-agent role used for spawned workers (default: "general") */
  role?: "researcher" | "coder" | "reviewer" | "general";
  /** Isolate each write-capable worker in its own git worktree + branch for conflict-free parallel edits */
  useWorktree?: boolean;
  /** Optional shared background context passed to every spawned worker */
  context?: string;
}

export interface TodoParallelRunItemResult {
  todoId: string;
  content: string;
  subSessionId: string;
  stopReason: string;
  finalText: string;
  worktreeBranch?: string;
}

export interface ReadyTodosPartition {
  ready: TodoItem[];
  blocked: Array<{ item: TodoItem; unmetDependencies: string[] }>;
}

/**
 * Partitions candidate todos into those whose `dependsOn` prerequisites are all `completed`
 * (`ready`) vs those still waiting on unfinished prerequisites (`blocked`).
 */
export function partitionReadyTodos(items: TodoItem[], todoIds?: string[]): ReadyTodosPartition {
  const byId = new Map(items.map((item) => [item.id, item]));
  const idFilter = todoIds && todoIds.length > 0 ? new Set(todoIds) : null;
  const candidates = idFilter
    ? items.filter(
        (item) =>
          idFilter.has(item.id) && item.status !== "completed" && item.status !== "cancelled",
      )
    : items.filter((item) => item.status === "pending");

  const ready: TodoItem[] = [];
  const blocked: Array<{ item: TodoItem; unmetDependencies: string[] }> = [];

  for (const item of candidates) {
    const deps = item.dependsOn ?? [];
    const unmet = deps.filter((depId) => {
      if (depId === item.id) return true;
      const dep = byId.get(depId);
      return dep?.status !== "completed";
    });
    if (unmet.length > 0) {
      blocked.push({ item, unmetDependencies: unmet });
    } else {
      ready.push(item);
    }
  }

  return { ready, blocked };
}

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
    const normalized = items.map((item) => {
      const deps = item.dependsOn
        ?.map((d) => d.trim())
        .filter((d) => d.length > 0 && d !== item.id.trim());
      return {
        id: item.id.trim(),
        content: item.content.trim(),
        status: item.status,
        ...(item.priority ? { priority: item.priority } : {}),
        ...(deps && deps.length > 0 ? { dependsOn: [...new Set(deps)] } : {}),
        ...(item.subSessionId ? { subSessionId: item.subSessionId } : {}),
      };
    });
    this.sessionTodos.set(sessionId, normalized);
    for (const listener of this.listeners) {
      listener(sessionId, [...normalized]);
    }
    return [...normalized];
  }

  /**
   * Atomically updates matching todo items in `sessionId` and notifies listeners.
   */
  patchItems(sessionId: string, updater: (item: TodoItem) => TodoItem): TodoItem[] {
    const current = this.sessionTodos.get(sessionId) ?? [];
    if (current.length === 0) return [];
    const next = current.map((item) => updater({ ...item }));
    this.sessionTodos.set(sessionId, next);
    for (const listener of this.listeners) {
      listener(sessionId, [...next]);
    }
    return [...next];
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
  dependsOn: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Optional prerequisite todo IDs that must be completed before this task can be dispatched in parallel",
    ),
  subSessionId: z
    .string()
    .optional()
    .describe("Optional linked sub-agent session ID (managed automatically by todo_run_parallel)"),
});

const TodoWriteParams = z.object({
  items: z
    .array(TodoItemSchema)
    .max(50)
    .describe("Complete updated task list for the current session"),
});

const TodoReadParams = z.object({});

const TodoRunParallelParams = z.object({
  todoIds: z
    .array(z.string().min(1))
    .max(20)
    .optional()
    .describe(
      "Specific independent todo IDs to run in parallel. Omit to run all currently ready (unblocked) pending todos.",
    ),
  role: z
    .enum(["researcher", "coder", "reviewer", "general"])
    .optional()
    .describe("Sub-agent role for the parallel workers (default: 'general')"),
  useWorktree: z
    .boolean()
    .optional()
    .describe(
      "Isolate each worker in its own dedicated git worktree + branch for conflict-free parallel file edits",
    ),
  context: z
    .string()
    .optional()
    .describe("Optional shared context forwarded to each parallel sub-agent"),
});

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
    const deps = item.dependsOn?.length ? ` [after: ${item.dependsOn.join(", ")}]` : "";
    const sub = item.subSessionId ? ` [sub:${item.subSessionId}]` : "";
    return `${mark} ${item.id}: ${item.content}${prio}${deps}${sub}`;
  });
  return `Tasks (${completed}/${items.length} completed, ${inProgress} in progress):\n${lines.join("\n")}`;
}

export function createTodoTools(manager: TodoManager): ToolDefinition[] {
  const readTool: ToolDefinition<typeof TodoReadParams> = {
    name: "todo_read",
    description: "Read the current session's structured task checklist and completion progress.",
    category: "read",
    group: "agent",
    parameters: TodoReadParams,
    async execute(_rawArgs, ctx) {
      const items = manager.get(ctx.sessionId);
      return { content: formatTodoSummary(items) };
    },
  };

  const writeTool: ToolDefinition<typeof TodoWriteParams> = {
    name: "todo_write",
    description:
      "Create or update the structured task checklist for multi-step work. Declare `dependsOn` for tasks that must wait on earlier todo IDs.",
    category: "memory",
    group: "agent",
    parameters: TodoWriteParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof TodoWriteParams>;
      const updated = manager.set(ctx.sessionId, args.items);
      return { content: formatTodoSummary(updated) };
    },
  };

  return [readTool as unknown as ToolDefinition, writeTool as unknown as ToolDefinition];
}

/**
 * Creates the `todo_run_parallel` tool for the main agent to dispatch independent,
 * dependency-ready todo items to parallel isolated sub-agents.
 */
export function createTodoParallelRunnerTool(
  runner: (options: RunTodosParallelOptions) => Promise<TodoParallelRunItemResult[]>,
): ToolDefinition {
  const tool: ToolDefinition<typeof TodoRunParallelParams> = {
    name: "todo_run_parallel",
    description:
      "Dispatch independent, dependency-ready todo items in parallel using isolated sub-agents (bounded by maxConcurrent). Tasks whose `dependsOn` prerequisites are not yet completed are automatically skipped. Use `useWorktree: true` when parallel workers will edit files.",
    category: "custom",
    group: "agent",
    parameters: TodoRunParallelParams,
    async execute(rawArgs) {
      const args = rawArgs as z.infer<typeof TodoRunParallelParams>;
      const results = await runner({
        todoIds: args.todoIds,
        role: args.role,
        useWorktree: args.useWorktree,
        context: args.context,
      });
      if (results.length === 0) {
        return { content: "No ready (unblocked) pending todo items to run in parallel." };
      }
      const lines = results.map((r) => {
        const wt = r.worktreeBranch ? ` | branch=${r.worktreeBranch}` : "";
        const snippet = r.finalText.trim().slice(0, 600) || "(no text output)";
        return `### [${r.todoId}] ${r.content}\nSub-agent: ${r.subSessionId} (${r.stopReason}${wt})\n${snippet}`;
      });
      return {
        content: `Completed ${results.length} parallel todo task(s):\n\n${lines.join("\n\n")}`,
        details: { count: results.length, results },
      };
    },
  };
  return tool as unknown as ToolDefinition;
}
