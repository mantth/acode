import { join } from "node:path";
import { z } from "zod";
import type { AgentConfig } from "../config/types.js";
import type { LLMProviderRegistry } from "../llm/registry.js";
import { resolvePromptTokenAccounting } from "../llm/usage.js";
import type { PluginHost } from "../plugins/host.js";
import type { SessionRepository } from "../storage/session-repo.js";
import type { SessionRecord } from "../storage/sqlite-store.js";
import { ToolRegistry } from "../tools/registry.js";
import { AgentLoop } from "./agent-loop.js";
import { AgentEventBus } from "./event-bus.js";
import type { LLMRequestPipeline } from "./request-pipeline.js";
import type { ToolAuthorizer } from "./tool-authorizer.js";
import { createTraceSink, type TraceSink } from "./trace.js";
import {
  type AgentMessage,
  extractTextFromBlocks,
  type StopReason,
  type ThinkingLevel,
  type TokenUsage,
  type ToolDefinition,
} from "./types.js";
import { getSessionScratchDir, type WorkspaceContext } from "./workspace.js";
import {
  createGitWorktree,
  getWorktreeStatus,
  removeGitWorktree,
  type WorktreeInfo,
} from "./worktree.js";

export interface SubAgentRunOptions {
  task: string;
  role?: string;
  title?: string;
  contextSummary?: string;
  provider?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  allowedTools?: string[];
  readOnly?: boolean;
  /** Isolate this sub-agent in its own dedicated git worktree + branch for safe parallel edits */
  useWorktree?: boolean;
  /** Optional explicit git branch name when useWorktree is true */
  worktreeBranch?: string;
  /** Remove the git worktree after completion (default: false so parent/user can inspect & merge) */
  cleanupWorktree?: boolean;
  maxInnerSteps?: number;
  maxToolCallsPerTurn?: number;
  signal?: AbortSignal;
}

export interface SubAgentParentContext {
  parentSessionId: string;
  parentDepth: number;
  defaultProvider: string;
  defaultModel: string;
  defaultThinkingLevel?: ThinkingLevel;
}

export interface SubAgentRunResult {
  subSessionId: string;
  parentSessionId: string;
  role: string;
  depth: number;
  provider: string;
  model: string;
  output: string;
  stopReason: StopReason;
  toolCallCount: number;
  durationMs: number;
  usage?: TokenUsage;
  worktreePath?: string;
  worktreeBranch?: string;
  error?: string;
}

export interface SubAgentManagerDeps {
  config: AgentConfig;
  workspace: WorkspaceContext;
  repo: SessionRepository;
  parentEventBus: AgentEventBus;
  parentToolRegistry: ToolRegistry;
  providerRegistry: LLMProviderRegistry;
  pluginHost: PluginHost;
  requestPipeline: LLMRequestPipeline;
  authorizer: ToolAuthorizer;
}

const SUBAGENT_TOOL_NAMES = new Set(["spawn_subagent", "spawn_subagents"]);

function isReadOnlyAllowedTool(tool: ToolDefinition): boolean {
  if (SUBAGENT_TOOL_NAMES.has(tool.name)) return false;
  return (
    tool.category === "read" ||
    tool.name === "memory_search" ||
    tool.name === "web_search" ||
    tool.name === "web_fetch"
  );
}

function buildSubAgentSystemDirective(options: {
  role: string;
  depth: number;
  readOnly: boolean;
  contextSummary?: string;
  worktree?: WorktreeInfo | null;
}): string {
  const lines = [
    `# Sub-Agent Execution Context`,
    `You are an isolated sub-agent (role="${options.role}", depth=${options.depth}) spawned by a parent agent to complete a focused sub-task.`,
    `- Work autonomously using only your available tools and return a concise, factual, self-contained report for the parent agent.`,
    `- Include concrete file paths, line numbers, command results, or findings directly in your final response.`,
  ];
  if (options.readOnly) {
    lines.push(
      `- You are running in READ-ONLY mode and cannot modify files or execute shell commands.`,
    );
  }
  if (options.worktree) {
    lines.push(
      `- You are isolated in a dedicated git worktree at "${options.worktree.path}" on branch "${options.worktree.branch}" (branched from ${options.worktree.baseBranch ?? options.worktree.headCommit}).`,
      `- Your edits will not conflict with other parallel agents. Commit your changes on this branch if appropriate, or leave them clean for the parent agent to review and merge.`,
    );
  }
  if (options.contextSummary?.trim()) {
    lines.push("", "## Handoff Context from Parent Agent", options.contextSummary.trim());
  }
  return lines.join("\n");
}

/**
 * Manages isolated sub-agent derivation with:
 * - Separate child sessions (JSONL + SQLite lineage with parentSessionId, depth, role)
 * - Scoped ToolRegistry (read-only research vs worker vs explicit allowlist)
 * - Nesting depth & concurrency guardrails
 * - Parent AbortSignal cascading cancellation
 */
export class SubAgentManager {
  private readonly activeControllers = new Map<string, () => void>();
  private readonly traceSink: TraceSink | null;

  constructor(private readonly deps: SubAgentManagerDeps) {
    // Child sessions get their own trace records so a sub-agent's steps are measurable
    // even though its event bus is never forwarded to the parent bus.
    this.traceSink = createTraceSink({
      dir: join(deps.workspace.workspaceDataDir, "traces"),
      workspaceId: deps.workspace.workspaceId,
      config: deps.config.trace,
    });
  }

  listChildSessions(parentSessionId: string, limit = 50): SessionRecord[] {
    return this.deps.repo.listChildSessions(parentSessionId, limit);
  }

  abortAll(): void {
    for (const abortFn of this.activeControllers.values()) {
      abortFn();
    }
    this.activeControllers.clear();
  }

  async spawn(
    options: SubAgentRunOptions,
    parentCtx: SubAgentParentContext,
  ): Promise<SubAgentRunResult> {
    const subCfg = this.deps.config.subAgents;
    if (!subCfg.enabled) {
      throw new Error("Sub-agent spawning is disabled in configuration.");
    }

    const nextDepth = parentCtx.parentDepth + 1;
    if (nextDepth > subCfg.maxDepth) {
      throw new Error(
        `Maximum sub-agent nesting depth (${subCfg.maxDepth}) reached (attempted depth ${nextDepth}).`,
      );
    }

    const role = (options.role ?? "worker").trim() || "worker";
    const roleCfg = subCfg.roles?.[role];
    const readOnly = options.readOnly ?? roleCfg?.readOnly ?? role === "research";
    const allowedTools = options.allowedTools ?? roleCfg?.allowedTools;
    const providerName =
      options.provider ?? roleCfg?.provider ?? subCfg.defaultProvider ?? parentCtx.defaultProvider;
    const explicitModel = options.model ?? roleCfg?.model ?? subCfg.defaultModel;
    const model =
      explicitModel ??
      (providerName !== parentCtx.defaultProvider
        ? this.deps.config.providers[providerName]?.defaultModel
        : undefined) ??
      parentCtx.defaultModel;
    const resolvedThinkingLevel: ThinkingLevel =
      options.thinkingLevel ??
      roleCfg?.thinkingLevel ??
      subCfg.defaultThinkingLevel ??
      parentCtx.defaultThinkingLevel ??
      this.deps.config.thinkingLevel;

    // Validate provider before creating session
    this.deps.providerRegistry.get(providerName);

    // Optional git worktree isolation for parallel write-capable agents
    let worktree: WorktreeInfo | null = null;
    if (options.useWorktree && !readOnly) {
      worktree = createGitWorktree({
        repoRoot: this.deps.workspace.workspaceRoot,
        worktreesBaseDir: join(this.deps.workspace.workspaceDataDir, "worktrees"),
        label: role,
        branch: options.worktreeBranch,
      });
    }

    const effectiveWorkspaceRoot = worktree?.path ?? this.deps.workspace.workspaceRoot;
    const effectiveAuthorizer = worktree
      ? this.deps.authorizer.forkForWorkspaceRoot(effectiveWorkspaceRoot)
      : this.deps.authorizer;

    const session = this.deps.repo.createSession({
      title: options.title ?? `[${role}] ${options.task.replace(/\s+/g, " ").slice(0, 56)}`,
      provider: providerName,
      model,
      parentSessionId: parentCtx.parentSessionId,
      depth: nextDepth,
      role,
      worktreePath: worktree?.path ?? null,
      worktreeBranch: worktree?.branch ?? null,
    });

    const subSessionId = session.sessionId;
    const workspaceId = this.deps.workspace.workspaceId;
    const scratchDir = getSessionScratchDir(this.deps.workspace, subSessionId);
    const childEventBus = new AgentEventBus();
    const detachTrace = this.traceSink?.attach(childEventBus);
    const scopedTools = this.buildScopedToolRegistry({
      readOnly,
      allowedTools,
      childSessionId: subSessionId,
      childDepth: nextDepth,
      providerName,
      model,
    });

    const subDirective = buildSubAgentSystemDirective({
      role,
      depth: nextDepth,
      readOnly,
      contextSummary: options.contextSummary,
      worktree,
    });

    let lastObservedInputTokens: number | undefined;
    let lastAssistantText = "";
    let toolCallCount = 0;
    let stopReason: StopReason = "stop";
    let aggregateUsage: TokenUsage | undefined;
    let errorMessage: string | undefined;

    childEventBus.subscribe((ev) => {
      if (ev.type === "tool_start") {
        toolCallCount++;
      } else if (ev.type === "message_end" && ev.message.role === "assistant") {
        const text = extractTextFromBlocks(ev.message.content).trim();
        if (text) lastAssistantText = text;
      } else if (ev.type === "turn_end") {
        stopReason = ev.stopReason;
        if (ev.usage) aggregateUsage = ev.usage;
      } else if (ev.type === "error") {
        errorMessage = ev.error;
        stopReason = "error";
      }
    });

    const loop = new AgentLoop({
      sessionId: subSessionId,
      workspaceId,
      workspaceRoot: effectiveWorkspaceRoot,
      scratchDir,
      maxInnerSteps: options.maxInnerSteps ?? roleCfg?.maxInnerSteps ?? subCfg.defaultMaxInnerSteps,
      maxToolCallsPerTurn:
        options.maxToolCallsPerTurn ??
        roleCfg?.maxToolCallsPerTurn ??
        subCfg.defaultMaxToolCallsPerTurn,
      maxConsecutiveToolErrors: this.deps.config.maxConsecutiveToolErrors,
      maxRepeatedToolResults: this.deps.config.maxRepeatedToolResults,
      turnTimeoutMs: this.deps.config.turnTimeoutMs,
      llmIdleTimeoutMs: this.deps.config.llmIdleTimeoutMs,
      toolExecutionTimeoutMs: this.deps.config.toolExecutionTimeoutMs,
      toolTimeoutGraceMs: this.deps.config.toolTimeoutGraceMs,
      maxParallelTools: this.deps.config.maxParallelTools,
      llmMaxRetries: this.deps.config.llmRetry.maxRetries,
      llmRetryBaseDelayMs: this.deps.config.llmRetry.baseDelayMs,
      llmRetryMaxDelayMs: this.deps.config.llmRetry.maxDelayMs,
      toolOutputMaxBytes: this.deps.config.context.toolOutputMaxBytes,
      toolOutputMaxLines: this.deps.config.context.toolOutputMaxLines,
      eventBus: childEventBus,
      toolRegistry: scopedTools,
      getProvider: () => ({
        provider: this.deps.providerRegistry.get(providerName),
        providerName,
        model,
      }),
      buildLLMRequest: (signal: AbortSignal) => {
        return this.deps.requestPipeline.prepare({
          sessionId: subSessionId,
          providerName,
          model,
          thinkingLevel: resolvedThinkingLevel,
          tools: scopedTools.toLLMSchemas(),
          signal,
          leadingSegments: [{ text: subDirective, cacheable: true }],
          lastObservedInputTokens,
          onCompacted: () => {
            lastObservedInputTokens = undefined;
          },
        });
      },
      onPersistMessage: (message: AgentMessage) => {
        const current = this.deps.repo.getSession(subSessionId);
        this.deps.repo.appendMessage(subSessionId, current?.activeLeafId ?? null, message);
        if (message.role === "assistant" && message.usage?.inputTokens) {
          lastObservedInputTokens = resolvePromptTokenAccounting(
            message.usage,
            message.provider,
          ).promptTokens;
        }
      },
      onAfterModelCall: async (message: AgentMessage) => {
        await this.deps.pluginHost.runAfterModelCall(message, {
          sessionId: subSessionId,
          workspaceId,
        });
      },
      onBeforeToolCall: (req) => effectiveAuthorizer.authorize(req),
      onAfterToolCall: (req, result) => this.deps.pluginHost.runAfterToolCall(req, result),
    });

    const onParentAbort = () => {
      loop.abort();
    };
    if (options.signal) {
      if (options.signal.aborted) {
        loop.abort();
      } else {
        options.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }

    this.activeControllers.set(subSessionId, () => loop.abort());
    const startedAt = Date.now();

    this.deps.parentEventBus.emit({
      type: "subagent_start",
      sessionId: parentCtx.parentSessionId,
      subSessionId,
      role,
      depth: nextDepth,
      task: options.task,
      provider: providerName,
      model,
      ...(worktree ? { worktreePath: worktree.path, worktreeBranch: worktree.branch } : {}),
      timestamp: new Date().toISOString(),
    });

    try {
      if (options.signal?.aborted) {
        stopReason = "aborted";
      } else {
        await loop.run(options.task);
      }
    } finally {
      this.activeControllers.delete(subSessionId);
      options.signal?.removeEventListener("abort", onParentAbort);
      // Flush child-session trace records before detaching so a short sub-agent run
      // (fewer records than the sink's batch threshold) is never lost.
      this.traceSink?.flush(subSessionId);
      detachTrace?.();
      childEventBus.clear();
      if (worktree && options.cleanupWorktree) {
        removeGitWorktree(this.deps.workspace.workspaceRoot, worktree.path, {
          branch: worktree.branch,
          deleteBranch: true,
        });
        this.deps.repo.updateSessionWorktree(subSessionId, null, null);
      }
    }

    const durationMs = Date.now() - startedAt;

    this.deps.parentEventBus.emit({
      type: "subagent_end",
      sessionId: parentCtx.parentSessionId,
      subSessionId,
      role,
      depth: nextDepth,
      stopReason,
      durationMs,
      usage: aggregateUsage,
      ...(worktree && !options.cleanupWorktree
        ? { worktreePath: worktree.path, worktreeBranch: worktree.branch }
        : {}),
      timestamp: new Date().toISOString(),
    });

    let worktreeNote = "";
    if (worktree && !options.cleanupWorktree) {
      const wtStatus = getWorktreeStatus(worktree.path, worktree.baseBranch);
      worktreeNote = `\n[worktree branch=${worktree.branch} | path=${worktree.path} | dirty=${wtStatus.dirtyCount} | ahead=${wtStatus.aheadCount}]`;
    }

    return {
      subSessionId,
      parentSessionId: parentCtx.parentSessionId,
      role,
      depth: nextDepth,
      provider: providerName,
      model,
      output:
        (lastAssistantText ||
          (errorMessage
            ? `Sub-agent failed: ${errorMessage}`
            : "(sub-agent returned no text output)")) + worktreeNote,
      stopReason,
      toolCallCount,
      durationMs,
      usage: aggregateUsage,
      ...(worktree && !options.cleanupWorktree
        ? { worktreePath: worktree.path, worktreeBranch: worktree.branch }
        : {}),
      error: errorMessage,
    };
  }

  /**
   * Executes multiple sub-agent tasks in parallel with bounded concurrency (`config.subAgents.maxConcurrent`).
   */
  async spawnParallel(
    tasks: SubAgentRunOptions[],
    parentCtx: SubAgentParentContext,
  ): Promise<SubAgentRunResult[]> {
    const limit = Math.max(1, this.deps.config.subAgents.maxConcurrent);
    const results: SubAgentRunResult[] = new Array(tasks.length);
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= tasks.length) return;
        const task = tasks[idx];
        if (!task) return;
        results[idx] = await this.spawn(task, parentCtx);
      }
    };

    const workerCount = Math.min(limit, tasks.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
  }

  private buildScopedToolRegistry(params: {
    readOnly: boolean;
    allowedTools?: string[];
    childSessionId: string;
    childDepth: number;
    providerName: string;
    model: string;
  }): ToolRegistry {
    const scoped = new ToolRegistry();
    const allowSet =
      params.allowedTools && params.allowedTools.length > 0 ? new Set(params.allowedTools) : null;

    for (const tool of this.deps.parentToolRegistry.list()) {
      if (SUBAGENT_TOOL_NAMES.has(tool.name)) continue;
      if (params.readOnly && !isReadOnlyAllowedTool(tool)) continue;
      if (allowSet && !allowSet.has(tool.name)) continue;
      scoped.register(tool);
    }

    // Expose recursive sub-agent tools only if child has remaining depth budget and is not read-only
    const canSpawnChildren =
      !params.readOnly &&
      params.childDepth < this.deps.config.subAgents.maxDepth &&
      (!allowSet || allowSet.has("spawn_subagent") || allowSet.has("spawn_subagents"));

    if (canSpawnChildren) {
      for (const subTool of createSubAgentTools(this, () => ({
        parentSessionId: params.childSessionId,
        parentDepth: params.childDepth,
        defaultProvider: params.providerName,
        defaultModel: params.model,
      }))) {
        if (!allowSet || allowSet.has(subTool.name)) {
          scoped.register(subTool);
        }
      }
    }

    return scoped;
  }
}

const SingleSubAgentParams = z.object({
  task: z.string().min(1).describe("Clear, self-contained task description for the sub-agent"),
  role: z
    .string()
    .optional()
    .describe(
      "Sub-agent role preset: 'research' (read-only codebase/memory search), 'worker' (full tools), or custom label",
    ),
  title: z.string().optional().describe("Optional short title for the sub-agent session"),
  contextSummary: z
    .string()
    .optional()
    .describe("Optional concise handoff context from the parent conversation"),
  provider: z.string().optional().describe("Optional LLM provider override for this sub-agent"),
  model: z.string().optional().describe("Optional model override for this sub-agent"),
  thinkingLevel: z
    .enum(["off", "low", "medium", "high", "xhigh"])
    .optional()
    .describe("Optional thinking effort override (off | low | medium | high | xhigh)"),
  allowedTools: z
    .array(z.string())
    .optional()
    .describe("Optional explicit allowlist of tool names the sub-agent may invoke"),
  readOnly: z
    .boolean()
    .optional()
    .describe("Force read-only tool restrictions (defaults to true when role is 'research')"),
  useWorktree: z
    .boolean()
    .optional()
    .describe(
      "Isolate this write-capable sub-agent in its own dedicated git worktree + branch for conflict-free parallel collaboration",
    ),
  worktreeBranch: z
    .string()
    .optional()
    .describe("Optional explicit git branch name when useWorktree is true"),
  cleanupWorktree: z
    .boolean()
    .optional()
    .describe("Auto-remove the git worktree after completion (default: false)"),
  maxInnerSteps: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Optional maximum inner loop steps for this sub-agent (0 = unlimited)"),
  maxToolCallsPerTurn: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Optional maximum individual tool executions for this sub-agent (0 = unlimited)"),
});

const ParallelSubAgentsParams = z.object({
  tasks: z
    .array(SingleSubAgentParams)
    .min(1)
    .max(12)
    .describe("List of independent sub-agent tasks to execute concurrently"),
});

function formatSingleResult(res: SubAgentRunResult): string {
  const meta = `[subagent ${res.subSessionId} | role=${res.role} | depth=${res.depth} | ${res.provider}/${res.model} | status=${res.stopReason} | tools=${res.toolCallCount} | ${res.durationMs}ms]`;
  return `${meta}\n${res.output}`;
}

export function createSubAgentTools(
  manager: SubAgentManager,
  getParentContext: () => SubAgentParentContext,
): ToolDefinition[] {
  const spawnOne: ToolDefinition<typeof SingleSubAgentParams> = {
    name: "spawn_subagent",
    description:
      "Spawn an isolated child sub-agent with its own context window and session log to handle a focused task (e.g. 'research' for read-only codebase exploration or 'worker' for targeted implementation).",
    category: "custom",
    group: "agent",
    parameters: SingleSubAgentParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof SingleSubAgentParams>;
      const result = await manager.spawn(
        {
          ...args,
          signal: ctx.signal,
        },
        getParentContext(),
      );
      return {
        content: formatSingleResult(result),
        isError: result.stopReason === "error" || result.stopReason === "aborted",
        details: { subSessionId: result.subSessionId, stopReason: result.stopReason },
      };
    },
  };

  const spawnMany: ToolDefinition<typeof ParallelSubAgentsParams> = {
    name: "spawn_subagents",
    description:
      "Spawn multiple isolated sub-agents in parallel (bounded by configured maxConcurrent) for independent research or parallelizable sub-tasks.",
    category: "custom",
    group: "agent",
    parameters: ParallelSubAgentsParams,
    async execute(rawArgs, ctx) {
      const args = rawArgs as z.infer<typeof ParallelSubAgentsParams>;
      const results = await manager.spawnParallel(
        args.tasks.map((t) => ({ ...t, signal: ctx.signal })),
        getParentContext(),
      );
      const anyError = results.some((r) => r.stopReason === "error" || r.stopReason === "aborted");
      return {
        content: results.map((r, i) => `### Task #${i + 1}\n${formatSingleResult(r)}`).join("\n\n"),
        isError: anyError,
        details: { subSessionIds: results.map((r) => r.subSessionId) },
      };
    },
  };

  return [spawnOne as unknown as ToolDefinition, spawnMany as unknown as ToolDefinition];
}
