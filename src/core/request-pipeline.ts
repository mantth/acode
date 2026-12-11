import type { AgentConfig } from "../config/types.js";
import type { ContextBuilder } from "../context/builder.js";
import type { ContextCompactor } from "../context/compactor.js";
import type { LLMProviderRegistry } from "../llm/registry.js";
import type { LLMRequest, LLMToolSchema } from "../llm/types.js";
import type { MemoryManager } from "../memory/manager.js";
import type { PluginHost } from "../plugins/host.js";
import type { ContextSegment } from "../plugins/types.js";
import type { SkillManager } from "../skills/manager.js";
import type { SessionRepository } from "../storage/session-repo.js";
import type { AgentEventBus } from "./event-bus.js";
import type { SessionMessenger } from "./session-messenger.js";
import { type ThinkingLevel, thinkingLevelToBudgetTokens } from "./types.js";
import type { WorkspaceContext } from "./workspace.js";

export interface LLMRequestPipelineDeps {
  config: AgentConfig;
  workspace: WorkspaceContext;
  repo: SessionRepository;
  memory: MemoryManager;
  messenger?: SessionMessenger;
  skills: SkillManager;
  providerRegistry: LLMProviderRegistry;
  pluginHost: PluginHost;
  contextBuilder: ContextBuilder;
  compactor: ContextCompactor;
}

export interface PrepareLLMRequestParams {
  sessionId: string;
  providerName: string;
  model: string;
  thinkingLevel: ThinkingLevel;
  tools: LLMToolSchema[];
  signal: AbortSignal;
  /** Optional segments prepended before plugin context segments (e.g. sub-agent directive) */
  leadingSegments?: ContextSegment[];
  /** Last provider-reported input token count for calibrated budget estimation */
  lastObservedInputTokens?: number;
  /** Optional callback invoked when auto-compaction resets observed input token baseline */
  onCompacted?: () => void;
  /** Optional event bus for emitting compaction_start / compaction_end notifications */
  eventBus?: AgentEventBus;
}

/**
 * Shared single-step LLM request preparation pipeline used by both SessionRuntime and SubAgentManager:
 * active branch window -> plugin context segments -> per-model limits -> ContextBuilder
 * -> non-destructive auto-compaction -> thinking effort mapping -> beforeModelCall hooks.
 */
export class LLMRequestPipeline {
  constructor(private readonly deps: LLMRequestPipelineDeps) {}

  async prepare(params: PrepareLLMRequestParams): Promise<LLMRequest> {
    const workspaceId = this.deps.workspace.workspaceId;
    let activeWindow = this.deps.repo.getActiveWindow(params.sessionId);

    const pluginSegments = await this.deps.pluginHost.collectContextSegments({
      sessionId: params.sessionId,
      workspaceId,
      messages: activeWindow.messages,
    });

    const extraSegments: ContextSegment[] = [...(params.leadingSegments ?? []), ...pluginSegments];

    if (this.deps.messenger) {
      const unread = this.deps.messenger.drainUnread(workspaceId, params.sessionId, 10);
      const formattedInbox = this.deps.messenger.formatUnreadMessages(unread);
      if (formattedInbox) {
        extraSegments.push({ text: formattedInbox, cacheable: false });
      }
    }

    const limits = this.deps.providerRegistry.resolveModelLimits(params.providerName, params.model);

    let built = this.deps.contextBuilder.build({
      config: this.deps.config,
      workspaceRoot: this.deps.workspace.workspaceRoot,
      homeDir: this.deps.workspace.homeDir,
      workspaceId,
      sessionId: params.sessionId,
      messages: activeWindow.messages,
      compactionSummary: activeWindow.compactionSummary,
      tools: params.tools,
      memoryManager: this.deps.memory,
      skillManager: this.deps.skills,
      extraContextSegments: extraSegments,
      lastObservedInputTokens: params.lastObservedInputTokens,
      contextWindow: limits.contextWindow,
      maxOutputTokens: limits.maxOutputTokens,
    });

    // Trigger non-destructive auto-compaction when approaching context limit
    if (built.budget.shouldCompact) {
      params.eventBus?.emit({
        type: "compaction_start",
        sessionId: params.sessionId,
        reason: "auto",
        timestamp: new Date().toISOString(),
      });

      const provider = this.deps.providerRegistry.get(params.providerName);
      const shouldConsolidate =
        this.deps.config.memory.enabled &&
        this.deps.config.memory.autoConsolidate &&
        this.deps.config.memory.maxConsolidateItems > 0;
      const compacted = await this.deps.compactor.compact({
        sessionId: params.sessionId,
        provider,
        model: params.model,
        keepRecentEntries: this.deps.config.context.keepRecentEntries,
        consolidation: shouldConsolidate
          ? {
              memoryManager: this.deps.memory,
              workspaceId,
              maxItems: this.deps.config.memory.maxConsolidateItems,
            }
          : undefined,
        signal: params.signal,
      });

      params.eventBus?.emit({
        type: "compaction_end",
        sessionId: params.sessionId,
        compactedEntryCount: compacted.compactedEntryCount,
        summaryLength: compacted.summary.length,
        consolidatedMemoryCount: compacted.consolidatedMemories.length,
        timestamp: new Date().toISOString(),
      });

      if (compacted.compacted) {
        params.onCompacted?.();
        activeWindow = this.deps.repo.getActiveWindow(params.sessionId);
        built = this.deps.contextBuilder.build({
          config: this.deps.config,
          workspaceRoot: this.deps.workspace.workspaceRoot,
          homeDir: this.deps.workspace.homeDir,
          workspaceId,
          sessionId: params.sessionId,
          messages: activeWindow.messages,
          compactionSummary: activeWindow.compactionSummary,
          tools: params.tools,
          memoryManager: this.deps.memory,
          skillManager: this.deps.skills,
          extraContextSegments: extraSegments,
          contextWindow: limits.contextWindow,
          maxOutputTokens: limits.maxOutputTokens,
        });
      }
    }

    const thinkingBudgetTokens =
      params.thinkingLevel === "off"
        ? undefined
        : (thinkingLevelToBudgetTokens(params.thinkingLevel) ??
          this.deps.config.thinkingBudgetTokens);

    const request: LLMRequest = {
      model: params.model,
      sessionId: params.sessionId,
      systemPrompt: built.systemPrompt,
      systemSegments: built.systemSegments,
      messages: built.messages,
      tools: params.tools,
      maxTokens: limits.maxOutputTokens,
      temperature: this.deps.config.temperature,
      thinkingLevel: params.thinkingLevel,
      thinkingBudgetTokens,
      signal: params.signal,
    };

    return await this.deps.pluginHost.runBeforeModelCall(request, {
      sessionId: params.sessionId,
      workspaceId,
    });
  }
}
