import { randomUUID } from "node:crypto";
import { computeRetryDelayMs, isRetryableLLMError, sleepWithAbort } from "../llm/retry.js";
import type { LLMProvider, LLMRequest } from "../llm/types.js";
import { guardToolOutput } from "../tools/output-guard.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { AgentEventBus } from "./event-bus.js";
import type { ProgressCheckpointReason } from "./progress.js";
import {
  formatProgressCheckpoint,
  PROGRESS_CHECKPOINT_KIND,
  type ProgressCheckpoint,
  type ProgressToolCall,
  toProgressToolCall,
} from "./progress.js";
import { withStreamCancellation } from "./stream-utils.js";
import { runToolWithTimeout, StreamTimeoutController } from "./timeouts.js";
import {
  type AgentMessage,
  type ContentBlock,
  createUserMessage,
  type ImageContentBlock,
  type InteractiveUIHandler,
  isToolParallelSafe,
  RUNTIME_EVENT_MESSAGE_KIND,
  type RuntimeNotification,
  type StopReason,
  type TokenUsage,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolCallContentBlock,
  type ToolResultContentBlock,
  type UserQuestionHandler,
} from "./types.js";

export interface AgentLoopDependencies {
  sessionId: string;
  workspaceId: string;
  workspaceRoot: string;
  scratchDir: string;
  /** Maximum LLM steps per inner loop turn (0 or undefined = unlimited) */
  maxInnerSteps?: number;
  /** Maximum individual tool executions per turn (0 or undefined = unlimited) */
  maxToolCallsPerTurn?: number;
  /** Stop turn after N consecutive failed tool executions (0 or undefined = disabled) */
  maxConsecutiveToolErrors?: number;
  /** Stop an unchanged successful read-only call + result after N executions (default: 2) */
  maxRepeatedToolResults?: number;
  /** Stop turn after N consecutive length-truncated model responses (default: 2; 0 = disabled) */
  maxConsecutiveLengthResponses?: number;
  /** Automatic recovery retries on empty model response before stopping (default: 1; 0 = no retry) */
  maxEmptyResponseRetries?: number;
  /** Wall-clock deadline for one inner turn (0 = disabled) */
  turnTimeoutMs?: number;
  /** Maximum interval without a provider event (default: 60000; 0 = disabled) */
  llmIdleTimeoutMs?: number;
  /** Maximum approval + tool execution wait (default: 300000; 0 = disabled) */
  toolExecutionTimeoutMs?: number;
  /** Cooperative cancellation grace period for tools */
  toolTimeoutGraceMs?: number;
  /** Maximum concurrent read-only tool calls within one step (default: 6; 1 = sequential) */
  maxParallelTools?: number;
  /** Maximum automatic retry attempts for transient LLM errors (default: 3; 0 = disabled) */
  llmMaxRetries?: number;
  /** Initial backoff delay in ms before first LLM retry (default: 1000) */
  llmRetryBaseDelayMs?: number;
  /** Maximum backoff delay cap in ms for LLM retries (default: 15000) */
  llmRetryMaxDelayMs?: number;
  toolOutputMaxBytes: number;
  toolOutputMaxLines: number;
  /**
   * Persist a resumable progress checkpoint when a turn is cut short by
   * maxInnerSteps / maxToolCallsPerTurn / the tool-error circuit breaker (default: true).
   */
  progressCheckpoint?: boolean;
  eventBus: AgentEventBus;
  toolRegistry: ToolRegistry;
  getProvider: () => { provider: LLMProvider; providerName: string; model: string };
  buildLLMRequest: (signal: AbortSignal) => Promise<LLMRequest>;
  onPersistMessage: (message: AgentMessage) => Promise<void> | void;
  onAfterModelCall?: (message: AgentMessage) => Promise<void> | void;
  onBeforeToolCall?: (req: ToolApprovalRequest) => Promise<{
    allowed: boolean;
    reason?: string;
    modifiedArgs?: Record<string, unknown>;
    allowOutsideWorkspace?: boolean;
  }>;
  onAfterToolCall?: (
    req: ToolApprovalRequest,
    result: ToolResultContentBlock,
  ) => Promise<ToolResultContentBlock>;
  requestUserApproval?: (req: ToolApprovalRequest) => Promise<ToolApprovalDecision>;
  /** Interactive question channel exposed to tools (undefined for headless frontends) */
  requestUserQuestion?: UserQuestionHandler;
  /** Interactive HTML/SVG UI channel exposed to tools (undefined for non-GUI frontends) */
  requestInteractiveUI?: InteractiveUIHandler;
  getAllowedExternalPaths?: () => string[];
  /**
   * Pull and acknowledge pending runtime notifications (e.g. completed background tasks).
   * Invoked inside the inner loop after tool execution and before finalizing a turn so
   * completions are coalesced and delivered in-turn rather than spawning extra follow-up turns.
   */
  drainRuntimeNotifications?: () => RuntimeNotification[];
}

/**
 * Pi-style Two-Layer Agent Loop:
 * - Outer Loop: processes the initial prompt and automatically continues with any queued follow-up turns.
 * - Inner Loop: streams LLM responses, executes tool calls, and supports mid-turn steering interruption
 *   (skipping remaining queued tool calls with protocol-valid skipped tool_results and injecting steering input).
 */
export class AgentLoop {
  private readonly steeringQueue: string[] = [];
  private readonly followUpQueue: Array<{ text: string; metadata?: Record<string, unknown> }> = [];
  private running = false;
  private abortController: AbortController | null = null;

  constructor(private readonly deps: AgentLoopDependencies) {}

  /** Updates mutable runtime limits/timeouts/retries in place so Settings changes take effect immediately. */
  updateConfig(
    updates: Partial<
      Pick<
        AgentLoopDependencies,
        | "maxInnerSteps"
        | "maxToolCallsPerTurn"
        | "maxConsecutiveToolErrors"
        | "maxRepeatedToolResults"
        | "maxConsecutiveLengthResponses"
        | "maxEmptyResponseRetries"
        | "turnTimeoutMs"
        | "llmIdleTimeoutMs"
        | "toolExecutionTimeoutMs"
        | "toolTimeoutGraceMs"
        | "maxParallelTools"
        | "llmMaxRetries"
        | "llmRetryBaseDelayMs"
        | "llmRetryMaxDelayMs"
        | "toolOutputMaxBytes"
        | "toolOutputMaxLines"
        | "progressCheckpoint"
      >
    >,
  ): void {
    Object.assign(this.deps, updates);
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * Inject mid-turn steering input. Takes effect after the current tool finishes (or end of current stream).
   */
  steer(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.steeringQueue.push(trimmed);
  }

  /**
   * Queue a follow-up prompt to be executed by the Outer Loop once the current turn finishes.
   */
  followUp(text: string, metadata?: Record<string, unknown>): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.followUpQueue.push({ text: trimmed, metadata });
  }

  abort(): void {
    this.abortController?.abort();
  }

  async run(
    initialPrompt: string,
    images?: ImageContentBlock[],
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    if (this.running) {
      this.followUp(initialPrompt, metadata);
      return;
    }

    this.running = true;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    const { eventBus, sessionId, workspaceId } = this.deps;
    let totalTurns = 0;
    let lastStopReason: StopReason = "stop";

    eventBus.emit({
      type: "agent_start",
      sessionId,
      workspaceId,
      timestamp: new Date().toISOString(),
    });

    try {
      let nextUserText: string | undefined = initialPrompt;
      let nextImages: ImageContentBlock[] | undefined = images;
      let nextMetadata: Record<string, unknown> | undefined = metadata;

      // === OUTER LOOP: drives turns and drains queued follow-up inputs ===
      while (nextUserText !== undefined && !signal.aborted) {
        totalTurns++;
        const userMessage = createUserMessage(randomUUID(), nextUserText, nextMetadata, nextImages);
        nextImages = undefined;
        nextMetadata = undefined;
        await this.deps.onPersistMessage(userMessage);

        eventBus.emit({
          type: "turn_start",
          sessionId,
          turnIndex: totalTurns,
          input: userMessage,
          timestamp: new Date().toISOString(),
        });

        const turnResult = await this.runInnerLoop(signal, {
          task: nextUserText,
          turnIndex: totalTurns,
        });
        lastStopReason = turnResult.stopReason;

        eventBus.emit({
          type: "turn_end",
          sessionId,
          turnIndex: totalTurns,
          stopReason: turnResult.stopReason,
          usage: turnResult.usage,
          timestamp: new Date().toISOString(),
        });

        if (
          signal.aborted ||
          turnResult.stopReason === "aborted" ||
          turnResult.stopReason === "error"
        ) {
          break;
        }

        // Check Outer Loop follow-up queue
        const queued = this.followUpQueue.shift();
        nextUserText = queued?.text;
        nextMetadata = queued?.metadata;
      }
    } catch (err) {
      lastStopReason = signal.aborted ? "aborted" : "error";
      const message = err instanceof Error ? err.message : String(err);
      eventBus.emit({
        type: "error",
        sessionId,
        error: message,
        recoverable: false,
        timestamp: new Date().toISOString(),
      });
    } finally {
      this.running = false;
      this.abortController = null;
      eventBus.emit({
        type: "agent_end",
        sessionId,
        totalTurns,
        stopReason: lastStopReason,
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * Wake an idle loop to process pending runtime notifications (e.g. background task exits)
   * without going through a synthetic user prompt. Returns true if a wakeup turn ran.
   * If the loop is already running, returns false — the active inner loop will drain
   * pending notifications directly before its next LLM call or before ending the turn.
   */
  async runRuntimeEvent(): Promise<boolean> {
    if (this.running) return false;
    const notifications = this.deps.drainRuntimeNotifications?.() ?? [];
    if (notifications.length === 0) return false;

    this.running = true;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    const { eventBus, sessionId, workspaceId } = this.deps;
    let totalTurns = 0;
    let lastStopReason: StopReason = "stop";

    eventBus.emit({
      type: "agent_start",
      sessionId,
      workspaceId,
      timestamp: new Date().toISOString(),
    });

    try {
      const eventMessage = this.buildRuntimeNotificationMessage(notifications, "idle_wakeup");
      totalTurns++;
      await this.deps.onPersistMessage(eventMessage);

      eventBus.emit({
        type: "runtime_notification",
        sessionId,
        message: eventMessage,
        count: notifications.length,
        delivery: "idle_wakeup",
        timestamp: new Date().toISOString(),
      });

      eventBus.emit({
        type: "turn_start",
        sessionId,
        turnIndex: totalTurns,
        input: eventMessage,
        timestamp: new Date().toISOString(),
      });

      const firstResult = await this.runInnerLoop(signal, {
        task: "",
        turnIndex: totalTurns,
      });
      lastStopReason = firstResult.stopReason;

      eventBus.emit({
        type: "turn_end",
        sessionId,
        turnIndex: totalTurns,
        stopReason: firstResult.stopReason,
        usage: firstResult.usage,
        timestamp: new Date().toISOString(),
      });

      if (
        !signal.aborted &&
        firstResult.stopReason !== "aborted" &&
        firstResult.stopReason !== "error"
      ) {
        let queued = this.followUpQueue.shift();
        while (queued && !signal.aborted) {
          totalTurns++;
          const userMessage = createUserMessage(randomUUID(), queued.text, queued.metadata);
          await this.deps.onPersistMessage(userMessage);

          eventBus.emit({
            type: "turn_start",
            sessionId,
            turnIndex: totalTurns,
            input: userMessage,
            timestamp: new Date().toISOString(),
          });

          const turnResult = await this.runInnerLoop(signal, {
            task: queued.text,
            turnIndex: totalTurns,
          });
          lastStopReason = turnResult.stopReason;

          eventBus.emit({
            type: "turn_end",
            sessionId,
            turnIndex: totalTurns,
            stopReason: turnResult.stopReason,
            usage: turnResult.usage,
            timestamp: new Date().toISOString(),
          });

          if (
            signal.aborted ||
            turnResult.stopReason === "aborted" ||
            turnResult.stopReason === "error"
          ) {
            break;
          }
          queued = this.followUpQueue.shift();
        }
      }
    } catch (err) {
      lastStopReason = signal.aborted ? "aborted" : "error";
      const message = err instanceof Error ? err.message : String(err);
      eventBus.emit({
        type: "error",
        sessionId,
        error: message,
        recoverable: false,
        timestamp: new Date().toISOString(),
      });
    } finally {
      this.running = false;
      this.abortController = null;
      eventBus.emit({
        type: "agent_end",
        sessionId,
        totalTurns,
        stopReason: lastStopReason,
        timestamp: new Date().toISOString(),
      });
    }
    return true;
  }

  // === INNER LOOP: LLM stream -> Tool calls -> Mid-turn Steering -> Repeat ===
  private async runInnerLoop(
    signal: AbortSignal,
    turn: { task?: string; turnIndex?: number } = {},
  ): Promise<{ stopReason: StopReason; usage?: TokenUsage }> {
    const { eventBus, sessionId } = this.deps;
    // Step / tool-call budgets are exactly what the user configured: `0` (or undefined)
    // means no limit at all. Runaway turns are bounded by the wall-clock and idle
    // watchdogs below plus the user's own abort, not by a hidden built-in ceiling.
    const maxSteps =
      this.deps.maxInnerSteps && this.deps.maxInnerSteps > 0 ? this.deps.maxInnerSteps : 0;
    const maxToolCalls =
      this.deps.maxToolCallsPerTurn && this.deps.maxToolCallsPerTurn > 0
        ? this.deps.maxToolCallsPerTurn
        : 0;
    const maxConsecutiveErrors =
      this.deps.maxConsecutiveToolErrors && this.deps.maxConsecutiveToolErrors > 0
        ? this.deps.maxConsecutiveToolErrors
        : 0;
    const maxConsecutiveLengthResponses =
      this.deps.maxConsecutiveLengthResponses === undefined
        ? 2
        : Math.max(0, this.deps.maxConsecutiveLengthResponses);
    const maxEmptyResponseRetries = Math.max(0, this.deps.maxEmptyResponseRetries ?? 1);

    const maxParallelTools = Math.max(1, this.deps.maxParallelTools ?? 6);
    const llmMaxRetries = Math.max(0, this.deps.llmMaxRetries ?? 3);
    const llmRetryBaseDelayMs = Math.max(0, this.deps.llmRetryBaseDelayMs ?? 1_000);
    const llmRetryMaxDelayMs = Math.max(
      llmRetryBaseDelayMs,
      this.deps.llmRetryMaxDelayMs ?? 15_000,
    );

    let aggregateUsage: TokenUsage | undefined;
    let lastStopReason: StopReason = "stop";
    let totalToolCalls = 0;
    let consecutiveToolErrors = 0;
    let stepsCompleted = 0;
    let consecutiveLengthResponses = 0;
    let emptyResponseRetries = 0;
    const repeatedResults = new Map<string, { count: number; resultHash: string }>();
    const turnTimeouts = new StreamTimeoutController({
      parent: signal,
      turnTimeoutMs: this.deps.turnTimeoutMs,
      idleTimeoutMs: this.deps.llmIdleTimeoutMs ?? 60_000,
    });

    // Cumulative work log for the resume checkpoint (reset each turn).
    const completedToolCalls: ProgressToolCall[] = [];
    let executedToolCalls = 0;
    let failedToolCalls = 0;
    let pendingToolCalls: ProgressToolCall[] = [];

    try {
      for (let step = 0; maxSteps === 0 || step < maxSteps; step++) {
        stepsCompleted = step + 1;
        // Pending calls only describe the step that was cut short.
        pendingToolCalls = [];
        if (signal.aborted) return { stopReason: "aborted", usage: aggregateUsage };
        if (turnTimeouts.signal.aborted) {
          return await this.finishInterruptedTurn("turn-timeout", signal, turn, {
            usage: aggregateUsage,
            steps: stepsCompleted,
            executedToolCalls,
            failedToolCalls,
            completedToolCalls,
            pendingToolCalls,
          });
        }

        const { provider, providerName, model } = this.deps.getProvider();
        let request: LLMRequest;
        try {
          request = await this.deps.buildLLMRequest(turnTimeouts.signal);
        } catch (error) {
          if (!turnTimeouts.signal.aborted) throw error;
          return await this.finishInterruptedTurn(
            turnTimeouts.idleTimedOut ? "llm-idle-timeout" : "turn-timeout",
            signal,
            turn,
            {
              usage: aggregateUsage,
              steps: stepsCompleted,
              executedToolCalls,
              failedToolCalls,
              completedToolCalls,
              pendingToolCalls,
            },
          );
        }
        const messageId = randomUUID();

        eventBus.emit({
          type: "message_start",
          sessionId,
          messageId,
          role: "assistant",
          model,
          provider: providerName,
          timestamp: new Date().toISOString(),
        });

        let textAcc = "";
        let thinkingAcc = "";
        let thinkingSignature: string | undefined;
        const toolCalls: ToolCallContentBlock[] = [];
        let stepUsage: TokenUsage | undefined;
        let stepStopReason: StopReason = "stop";
        let stepDurationMs: number | undefined;

        for (let attempt = 0; ; attempt++) {
          let hasEmittedOutput = false;
          const attemptStartedAt = Date.now();
          try {
            turnTimeouts.startIdle();
            for await (const ev of withStreamCancellation(
              provider.stream(request),
              turnTimeouts.signal,
            )) {
              turnTimeouts.resetIdle();
              if (turnTimeouts.signal.aborted) {
                if (signal.aborted) {
                  stepStopReason = "aborted";
                  break;
                }
                const reason = turnTimeouts.idleTimedOut ? "llm-idle-timeout" : "turn-timeout";
                return await this.finishInterruptedTurn(reason, signal, turn, {
                  usage: aggregateUsage,
                  steps: stepsCompleted,
                  executedToolCalls,
                  failedToolCalls,
                  completedToolCalls,
                  pendingToolCalls,
                });
              }

              switch (ev.type) {
                case "thinking_delta":
                  hasEmittedOutput = true;
                  thinkingAcc += ev.delta;
                  eventBus.emit({
                    type: "thinking_delta",
                    sessionId,
                    messageId,
                    delta: ev.delta,
                  });
                  break;
                case "thinking_signature":
                  thinkingSignature = ev.signature;
                  break;
                case "text_delta":
                  hasEmittedOutput = true;
                  textAcc += ev.delta;
                  eventBus.emit({
                    type: "message_delta",
                    sessionId,
                    messageId,
                    delta: ev.delta,
                  });
                  break;
                case "tool_call_delta":
                  hasEmittedOutput = true;
                  eventBus.emit({
                    type: "tool_call_delta",
                    sessionId,
                    messageId,
                    toolCallId: ev.id ?? `call_${ev.index}`,
                    toolName: ev.name ?? "",
                    argumentsDelta: ev.argumentsDelta,
                  });
                  break;
                case "tool_call_complete":
                  hasEmittedOutput = true;
                  toolCalls.push({
                    type: "tool_call",
                    id: ev.id,
                    name: ev.name,
                    arguments: ev.arguments,
                  });
                  break;
                case "usage":
                  stepUsage = {
                    inputTokens: ev.usage.inputTokens ?? stepUsage?.inputTokens ?? 0,
                    outputTokens: ev.usage.outputTokens ?? stepUsage?.outputTokens ?? 0,
                    cacheReadTokens: ev.usage.cacheReadTokens ?? stepUsage?.cacheReadTokens,
                    cacheWriteTokens: ev.usage.cacheWriteTokens ?? stepUsage?.cacheWriteTokens,
                    totalTokens:
                      ev.usage.totalTokens ??
                      (ev.usage.inputTokens ?? stepUsage?.inputTokens ?? 0) +
                        (ev.usage.outputTokens ?? stepUsage?.outputTokens ?? 0),
                  };
                  break;
                case "done":
                  stepStopReason = ev.stopReason;
                  if (ev.usage) stepUsage = ev.usage;
                  break;
              }
            }
            turnTimeouts.stopIdle();
            stepDurationMs = Math.max(1, Date.now() - attemptStartedAt);
            break;
          } catch (err) {
            turnTimeouts.stopIdle();
            if (turnTimeouts.signal.aborted) {
              if (signal.aborted) {
                stepStopReason = "aborted";
                break;
              }
              const reason = turnTimeouts.idleTimedOut ? "llm-idle-timeout" : "turn-timeout";
              return await this.finishInterruptedTurn(reason, signal, turn, {
                usage: aggregateUsage,
                steps: stepsCompleted,
                executedToolCalls,
                failedToolCalls,
                completedToolCalls,
                pendingToolCalls,
              });
            }

            const decision = isRetryableLLMError(err);
            if (!hasEmittedOutput && decision.retryable && attempt < llmMaxRetries) {
              const nextAttempt = attempt + 1;
              const delayMs = computeRetryDelayMs(nextAttempt, {
                baseDelayMs: llmRetryBaseDelayMs,
                maxDelayMs: llmRetryMaxDelayMs,
                retryAfterMs: decision.retryAfterMs,
              });
              const statusTag = decision.statusCode
                ? `HTTP ${decision.statusCode}`
                : "network error";
              const delayLabel = `${(delayMs / 1000).toFixed(1)}s`;
              eventBus.emit({
                type: "info",
                sessionId,
                message: `LLM request failed (${statusTag}), retrying in ${delayLabel} (attempt ${nextAttempt}/${llmMaxRetries})...`,
                timestamp: new Date().toISOString(),
              });
              await sleepWithAbort(delayMs, turnTimeouts.signal);
              if (signal.aborted) {
                stepStopReason = "aborted";
                break;
              }
              if (turnTimeouts.signal.aborted) {
                return await this.finishInterruptedTurn(
                  turnTimeouts.idleTimedOut ? "llm-idle-timeout" : "turn-timeout",
                  signal,
                  turn,
                  {
                    usage: aggregateUsage,
                    steps: stepsCompleted,
                    executedToolCalls,
                    failedToolCalls,
                    completedToolCalls,
                    pendingToolCalls,
                  },
                );
              }
              continue;
            }

            const errorMsg = err instanceof Error ? err.message : String(err);
            eventBus.emit({
              type: "error",
              sessionId,
              error: errorMsg,
              recoverable: false,
              timestamp: new Date().toISOString(),
            });
            return { stopReason: "error", usage: aggregateUsage };
          }
        }

        if (stepUsage) {
          aggregateUsage = mergeUsage(aggregateUsage, stepUsage);
        }

        const contentBlocks: ContentBlock[] = [];
        if (thinkingAcc) {
          contentBlocks.push({
            type: "thinking",
            thinking: thinkingAcc,
            ...(thinkingSignature ? { signature: thinkingSignature } : {}),
          });
        }
        if (textAcc) {
          contentBlocks.push({ type: "text", text: textAcc });
        }
        for (const tc of toolCalls) {
          contentBlocks.push(tc);
        }

        const assistantMessage: AgentMessage = {
          id: messageId,
          role: "assistant",
          content: contentBlocks.length > 0 ? contentBlocks : [{ type: "text", text: "" }],
          createdAt: new Date().toISOString(),
          model,
          provider: providerName,
          usage: stepUsage,
          ...(stepDurationMs !== undefined ? { durationMs: stepDurationMs } : {}),
          stopReason: stepStopReason,
        };

        await this.deps.onPersistMessage(assistantMessage);
        await this.deps.onAfterModelCall?.(assistantMessage);

        eventBus.emit({
          type: "message_end",
          sessionId,
          message: assistantMessage,
          timestamp: new Date().toISOString(),
        });

        lastStopReason = stepStopReason;

        if (signal.aborted || stepStopReason === "aborted") {
          return { stopReason: "aborted", usage: aggregateUsage };
        }
        if (stepStopReason === "length") {
          consecutiveLengthResponses++;
          if (
            maxConsecutiveLengthResponses > 0 &&
            consecutiveLengthResponses >= maxConsecutiveLengthResponses
          ) {
            return await this.finishInterruptedTurn("output-truncated", signal, turn, {
              usage: aggregateUsage,
              steps: stepsCompleted,
              executedToolCalls,
              failedToolCalls,
              completedToolCalls,
              pendingToolCalls,
            });
          }
        } else {
          consecutiveLengthResponses = 0;
        }

        if (toolCalls.length === 0 && !textAcc.trim()) {
          if (emptyResponseRetries < maxEmptyResponseRetries) {
            emptyResponseRetries++;
            await this.deps.onPersistMessage(
              createUserMessage(
                randomUUID(),
                "The previous model response contained no usable answer or tool call. Provide a concise factual answer now; do not start over or invent tool results.",
                { kind: "empty_response_recovery" },
              ),
            );
            continue;
          }
          return await this.finishInterruptedTurn("empty-model-response", signal, turn, {
            usage: aggregateUsage,
            steps: stepsCompleted,
            executedToolCalls,
            failedToolCalls,
            completedToolCalls,
            pendingToolCalls,
          });
        }

        // Execute tool calls if the model requested any
        if (toolCalls.length > 0) {
          const toolResults: ToolResultContentBlock[] = [];
          let steeredMidBatch = false;
          let hitToolCallLimit = false;
          let hitConsecutiveErrorLimit = false;
          let repeatedToolResultLimit = false;
          let skippedCount = 0;

          for (let i = 0; i < toolCalls.length; ) {
            const tc = toolCalls[i];
            if (!tc) {
              i++;
              continue;
            }

            if (signal.aborted) {
              const skippedResult: ToolResultContentBlock = {
                type: "tool_result",
                toolCallId: tc.id,
                toolName: tc.name,
                content: "Skipped: execution aborted by user.",
                isError: true,
              };
              toolResults.push(skippedResult);
              pendingToolCalls.push(toProgressToolCall(tc, undefined, { skipReason: "aborted" }));
              i++;
              continue;
            }

            if (hitToolCallLimit || (maxToolCalls > 0 && totalToolCalls >= maxToolCalls)) {
              hitToolCallLimit = true;
              toolResults.push({
                type: "tool_result",
                toolCallId: tc.id,
                toolName: tc.name,
                content: `Skipped: reached maximum tool calls per turn (${maxToolCalls}).`,
                isError: true,
              });
              pendingToolCalls.push(
                toProgressToolCall(tc, undefined, { skipReason: "tool call limit reached" }),
              );
              i++;
              continue;
            }

            if (repeatedToolResultLimit) {
              toolResults.push({
                type: "tool_result",
                toolCallId: tc.id,
                toolName: tc.name,
                content: `Skipped: this identical read-only call already returned the same result ${this.deps.maxRepeatedToolResults ?? 2} time(s). Use the previous result, change strategy, or report the blocker; do not poll without new information.`,
                isError: true,
              });
              pendingToolCalls.push(
                toProgressToolCall(tc, undefined, { skipReason: "repeated identical result" }),
              );
              i++;
              continue;
            }

            if (hitConsecutiveErrorLimit) {
              toolResults.push({
                type: "tool_result",
                toolCallId: tc.id,
                toolName: tc.name,
                content: `Skipped: circuit breaker triggered after ${consecutiveToolErrors} consecutive tool errors.`,
                isError: true,
              });
              pendingToolCalls.push(
                toProgressToolCall(tc, undefined, { skipReason: "circuit breaker" }),
              );
              i++;
              continue;
            }

            if (steeredMidBatch) {
              skippedCount++;
              toolResults.push({
                type: "tool_result",
                toolCallId: tc.id,
                toolName: tc.name,
                content: "Skipped because user sent a mid-turn steering message.",
                isError: true,
              });
              pendingToolCalls.push(
                toProgressToolCall(tc, undefined, { skipReason: "superseded by steering" }),
              );
              i++;
              continue;
            }

            // Batch consecutive read-only tool calls for bounded parallel execution
            if (maxParallelTools > 1 && this.isParallelSafeToolCall(tc)) {
              let end = i + 1;
              const remainingBudget =
                maxToolCalls > 0
                  ? Math.max(1, maxToolCalls - totalToolCalls)
                  : toolCalls.length - i;
              while (end < toolCalls.length && end - i < remainingBudget) {
                const candidate = toolCalls[end];
                if (!candidate || !this.isParallelSafeToolCall(candidate)) break;
                end++;
              }

              if (end - i > 1) {
                const batch = toolCalls.slice(i, end);
                totalToolCalls += batch.length;
                const batchResults = await this.executeToolsConcurrently(
                  batch,
                  turnTimeouts.signal,
                  maxParallelTools,
                  stepStopReason,
                );
                for (let b = 0; b < batchResults.length; b++) {
                  const resultBlock = batchResults[b];
                  if (!resultBlock) continue;
                  const batchCall = batch[b];
                  toolResults.push(resultBlock);
                  executedToolCalls++;
                  if (resultBlock.isError) failedToolCalls++;
                  if (batchCall) {
                    completedToolCalls.push(toProgressToolCall(batchCall, resultBlock));
                    if (
                      !repeatedToolResultLimit &&
                      !resultBlock.isError &&
                      this.hasRepeatedReadOnlyResult(batchCall, resultBlock, repeatedResults)
                    ) {
                      repeatedToolResultLimit = true;
                    }
                  }
                  if (resultBlock.isError) {
                    consecutiveToolErrors++;
                    if (maxConsecutiveErrors > 0 && consecutiveToolErrors >= maxConsecutiveErrors) {
                      hitConsecutiveErrorLimit = true;
                    }
                  } else {
                    consecutiveToolErrors = 0;
                  }
                }

                if (
                  !hitConsecutiveErrorLimit &&
                  !repeatedToolResultLimit &&
                  this.steeringQueue.length > 0 &&
                  end < toolCalls.length
                ) {
                  steeredMidBatch = true;
                }
                i = end;
                continue;
              }
            }

            totalToolCalls++;
            const resultBlock = await this.executeSingleTool(
              tc,
              turnTimeouts.signal,
              stepStopReason,
            );
            toolResults.push(resultBlock);
            executedToolCalls++;
            if (resultBlock.isError) failedToolCalls++;
            completedToolCalls.push(toProgressToolCall(tc, resultBlock));
            if (
              !repeatedToolResultLimit &&
              !resultBlock.isError &&
              this.hasRepeatedReadOnlyResult(tc, resultBlock, repeatedResults)
            ) {
              repeatedToolResultLimit = true;
            }

            if (resultBlock.isError) {
              consecutiveToolErrors++;
              if (maxConsecutiveErrors > 0 && consecutiveToolErrors >= maxConsecutiveErrors) {
                hitConsecutiveErrorLimit = true;
              }
            } else {
              consecutiveToolErrors = 0;
              // A successful mutation means earlier read results may legitimately be stale.
              if (!this.isParallelSafeToolCall(tc)) repeatedResults.clear();
            }

            // Pi-style mid-turn steering check after each tool execution
            if (
              !hitConsecutiveErrorLimit &&
              !repeatedToolResultLimit &&
              this.steeringQueue.length > 0 &&
              i < toolCalls.length - 1
            ) {
              steeredMidBatch = true;
            }
            i++;
          }

          const toolMessage: AgentMessage = {
            id: randomUUID(),
            role: "tool",
            content: toolResults,
            createdAt: new Date().toISOString(),
          };
          await this.deps.onPersistMessage(toolMessage);

          if (turnTimeouts.signal.aborted && !signal.aborted) {
            return await this.finishInterruptedTurn("turn-timeout", signal, turn, {
              usage: aggregateUsage,
              steps: stepsCompleted,
              executedToolCalls,
              failedToolCalls,
              completedToolCalls,
              pendingToolCalls,
            });
          }

          if (repeatedToolResultLimit) {
            return await this.finishInterruptedTurn("repeated-tool-results", signal, turn, {
              usage: aggregateUsage,
              steps: stepsCompleted,
              executedToolCalls,
              failedToolCalls,
              completedToolCalls,
              pendingToolCalls,
            });
          }

          if (hitToolCallLimit) {
            eventBus.emit({
              type: "info",
              sessionId,
              message: `Reached maximum tool calls per turn (${maxToolCalls}). Stopping turn.`,
              timestamp: new Date().toISOString(),
            });
            await this.persistProgressCheckpoint({
              reason: "max-tool-calls",
              limit: maxToolCalls,
              task: turn.task ?? "",
              turnIndex: turn.turnIndex,
              steps: stepsCompleted,
              toolCalls: executedToolCalls,
              toolErrors: failedToolCalls,
              completed: completedToolCalls,
              pending: pendingToolCalls,
            });
            return { stopReason: "length", usage: aggregateUsage };
          }

          if (hitConsecutiveErrorLimit) {
            eventBus.emit({
              type: "info",
              sessionId,
              message: `Circuit breaker triggered: ${consecutiveToolErrors} consecutive tool errors. Stopping turn.`,
              timestamp: new Date().toISOString(),
            });
            await this.persistProgressCheckpoint({
              reason: "tool-error-circuit-breaker",
              limit: maxConsecutiveErrors,
              task: turn.task ?? "",
              turnIndex: turn.turnIndex,
              steps: stepsCompleted,
              toolCalls: executedToolCalls,
              toolErrors: failedToolCalls,
              completed: completedToolCalls,
              pending: pendingToolCalls,
            });
            return { stopReason: "error", usage: aggregateUsage };
          }

          // Drain any steering messages that arrived during tool execution
          if (this.steeringQueue.length > 0) {
            repeatedResults.clear();
            await this.injectSteeringMessages(skippedCount);
          }

          // Drain any unacknowledged runtime notifications (e.g. background tasks that exited
          // while tools ran) so the model receives them in-turn without spawning a follow-up turn.
          if (this.deps.drainRuntimeNotifications) {
            const injected = await this.drainAndInjectRuntimeNotifications("mid_turn");
            if (injected) {
              repeatedResults.clear();
            }
          }

          // Loop back to LLM with tool results (and optional steering / runtime notifications)
          continue;
        }

        // No tool calls: check if steering arrived during final assistant response
        if (this.steeringQueue.length > 0) {
          repeatedResults.clear();
          await this.injectSteeringMessages(0);
          continue;
        }

        // Check if unacknowledged runtime notifications arrived during final assistant response
        if (this.deps.drainRuntimeNotifications) {
          const injected = await this.drainAndInjectRuntimeNotifications("mid_turn");
          if (injected) {
            repeatedResults.clear();
            continue;
          }
        }

        // Normal completion of inner loop
        return { stopReason: lastStopReason, usage: aggregateUsage };
      }

      // Safety cap reached
      eventBus.emit({
        type: "info",
        sessionId,
        message: `Reached maximum inner loop steps (${maxSteps}). Stopping turn.`,
        timestamp: new Date().toISOString(),
      });
      await this.persistProgressCheckpoint({
        reason: "max-inner-steps",
        limit: maxSteps,
        task: turn.task ?? "",
        turnIndex: turn.turnIndex,
        steps: stepsCompleted,
        toolCalls: executedToolCalls,
        toolErrors: failedToolCalls,
        completed: completedToolCalls,
        pending: pendingToolCalls,
      });
      return { stopReason: "length", usage: aggregateUsage };
    } catch (error) {
      if (signal.aborted) return { stopReason: "aborted", usage: aggregateUsage };
      if (turnTimeouts.signal.aborted) {
        return await this.finishInterruptedTurn(
          turnTimeouts.idleTimedOut ? "llm-idle-timeout" : "turn-timeout",
          signal,
          turn,
          {
            usage: aggregateUsage,
            steps: stepsCompleted,
            executedToolCalls,
            failedToolCalls,
            completedToolCalls,
            pendingToolCalls,
          },
        );
      }
      throw error;
    } finally {
      turnTimeouts.dispose();
    }
  }

  private async finishInterruptedTurn(
    reason: ProgressCheckpointReason,
    signal: AbortSignal,
    turn: { task?: string; turnIndex?: number },
    progress: {
      usage?: TokenUsage;
      steps: number;
      executedToolCalls: number;
      failedToolCalls: number;
      completedToolCalls: ProgressToolCall[];
      pendingToolCalls: ProgressToolCall[];
    },
  ): Promise<{ stopReason: StopReason; usage?: TokenUsage }> {
    if (progress.steps === 0 && progress.pendingToolCalls.length === 0) progress.steps = 1;
    this.deps.eventBus.emit({
      type: "info",
      sessionId: this.deps.sessionId,
      message: `Stopping turn: ${reason}. Returning the best available partial result.`,
      timestamp: new Date().toISOString(),
    });
    const limit =
      reason === "turn-timeout"
        ? (this.deps.turnTimeoutMs ?? 0)
        : reason === "llm-idle-timeout"
          ? (this.deps.llmIdleTimeoutMs ?? 60_000)
          : reason === "repeated-tool-results"
            ? (this.deps.maxRepeatedToolResults ?? 2)
            : reason === "output-truncated"
              ? (this.deps.maxConsecutiveLengthResponses ?? 2)
              : reason === "empty-model-response"
                ? (this.deps.maxEmptyResponseRetries ?? 1)
                : 0;
    await this.persistProgressCheckpoint({
      reason,
      limit,
      task: turn.task ?? "",
      turnIndex: turn.turnIndex,
      steps: progress.steps,
      toolCalls: progress.executedToolCalls,
      toolErrors: progress.failedToolCalls,
      completed: progress.completedToolCalls,
      pending: progress.pendingToolCalls,
    });
    return {
      stopReason: signal.aborted
        ? "aborted"
        : reason === "empty-model-response"
          ? "error"
          : "length",
      usage: progress.usage,
    };
  }

  private hasRepeatedReadOnlyResult(
    call: ToolCallContentBlock,
    result: ToolResultContentBlock,
    history: Map<string, { count: number; resultHash: string }>,
  ): boolean {
    if (!this.isParallelSafeToolCall(call)) return false;
    const max = this.deps.maxRepeatedToolResults ?? 2;
    if (max <= 0) return false;
    const key = stableCallFingerprint(call.name, call.arguments);
    const imageFingerprint = result.images?.map(
      (img) =>
        `${img.mediaType}:${img.data.length}:${img.data.slice(0, 32)}:${img.data.slice(-32)}`,
    );
    const resultHash = stableSerialize(
      imageFingerprint && imageFingerprint.length > 0
        ? { content: result.content, images: imageFingerprint }
        : result.content,
    );
    const previous = history.get(key);
    if (previous?.resultHash === resultHash) {
      previous.count++;
      return previous.count >= max;
    }
    history.set(key, { count: 1, resultHash });
    return false;
  }

  /**
   * Records where the turn got to before a limit cut it short, so the next turn can resume
   * instead of blindly redoing (or dropping) the remaining work.
   *
   * Best effort by design: failing to write the checkpoint must never change the stop reason
   * or throw out of the loop.
   */
  private async persistProgressCheckpoint(
    partial: Omit<ProgressCheckpoint, "createdAt"> & { reason: ProgressCheckpointReason },
  ): Promise<void> {
    if (this.deps.progressCheckpoint === false) return;
    // Nothing was attempted yet: a checkpoint would only add noise.
    if (partial.steps === 0 && partial.toolCalls === 0 && partial.pending.length === 0) return;

    try {
      const checkpoint: ProgressCheckpoint = {
        ...partial,
        createdAt: new Date().toISOString(),
      };
      const text = formatProgressCheckpoint(checkpoint);
      const message = createUserMessage(randomUUID(), text, {
        kind: PROGRESS_CHECKPOINT_KIND,
        reason: checkpoint.reason,
        limit: checkpoint.limit,
        steps: checkpoint.steps,
        toolCalls: checkpoint.toolCalls,
        toolErrors: checkpoint.toolErrors,
        pendingCount: checkpoint.pending.length,
        completedCount: checkpoint.completed.length,
      });
      await this.deps.onPersistMessage(message);
      this.deps.eventBus.emit({
        type: "progress_checkpoint",
        sessionId: this.deps.sessionId,
        reason: checkpoint.reason,
        limit: checkpoint.limit,
        steps: checkpoint.steps,
        toolCalls: checkpoint.toolCalls,
        toolErrors: checkpoint.toolErrors,
        completedCount: checkpoint.completed.length,
        pendingCount: checkpoint.pending.length,
        message: text,
        timestamp: new Date().toISOString(),
      });
    } catch {
      // A checkpoint is a convenience; never let it break the turn.
    }
  }

  private async injectSteeringMessages(skippedToolCalls: number): Promise<void> {
    const combined = this.steeringQueue.splice(0, this.steeringQueue.length).join("\n\n");
    const steeringMsg = createUserMessage(randomUUID(), combined, { steering: true });
    await this.deps.onPersistMessage(steeringMsg);
    this.deps.eventBus.emit({
      type: "steering_injected",
      sessionId: this.deps.sessionId,
      message: steeringMsg,
      skippedToolCalls,
      timestamp: new Date().toISOString(),
    });
  }

  private buildRuntimeNotificationMessage(
    notifications: RuntimeNotification[],
    delivery: "mid_turn" | "idle_wakeup",
  ): AgentMessage {
    const content =
      notifications.length === 1 && notifications[0]
        ? notifications[0].content
        : `[Runtime Updates (${notifications.length})]\n\n${notifications.map((n) => n.content).join("\n\n---\n\n")}`;
    const first = notifications[0];
    const allSameEventType =
      first !== undefined && notifications.every((n) => n.eventType === first.eventType);
    const metadata: Record<string, unknown> = {
      kind: RUNTIME_EVENT_MESSAGE_KIND,
      eventType: allSameEventType ? first.eventType : "mixed",
      delivery,
      count: notifications.length,
      tasks: notifications.map((n) => ({
        id: n.id,
        source: n.source,
        eventType: n.eventType,
        ...(n.metadata ?? {}),
      })),
      ...(notifications.length === 1 && first?.metadata ? first.metadata : {}),
    };
    return createUserMessage(randomUUID(), content, metadata);
  }

  private async drainAndInjectRuntimeNotifications(
    delivery: "mid_turn" | "idle_wakeup",
  ): Promise<boolean> {
    const notifications = this.deps.drainRuntimeNotifications?.() ?? [];
    if (notifications.length === 0) return false;
    const msg = this.buildRuntimeNotificationMessage(notifications, delivery);
    await this.deps.onPersistMessage(msg);
    this.deps.eventBus.emit({
      type: "runtime_notification",
      sessionId: this.deps.sessionId,
      message: msg,
      count: notifications.length,
      delivery,
      timestamp: new Date().toISOString(),
    });
    return true;
  }

  private isParallelSafeToolCall(tc: ToolCallContentBlock): boolean {
    const toolDef = this.deps.toolRegistry.get(tc.name);
    if (!toolDef) return false;
    return isToolParallelSafe(toolDef);
  }

  private buildMalformedToolArgsError(
    tc: ToolCallContentBlock,
    stepStopReason?: StopReason,
  ): string | null {
    const args = tc.arguments;
    const keys = Object.keys(args);
    if (keys.length !== 1 || typeof args._raw !== "string") {
      return null;
    }
    const rawLen = args._raw.length;
    if (stepStopReason === "length") {
      if (tc.name === "render_ui") {
        return (
          `Tool call arguments for "render_ui" were truncated because the model response hit the output token limit ` +
          `(stopReason=length, ${rawLen} raw chars). Do NOT retry with a large inline "html" parameter. ` +
          `Instead, write the HTML (and optional sibling .css/.js files) incrementally to workspace files using ` +
          `"write" and "edit" (for example under .acode/ui/), then call render_ui with "file_path".`
        );
      }
      return (
        `Tool call arguments for "${tc.name}" were truncated because the model response hit the output token limit ` +
        `(stopReason=length, ${rawLen} raw chars). Break the work into smaller incremental steps (for example, ` +
        `write in chunks using "write" with append: true, or write a smaller skeleton first and expand with "edit") ` +
        `instead of emitting one oversized tool call.`
      );
    }

    if (tc.name === "render_ui") {
      return (
        `Tool call arguments for "render_ui" could not be parsed as valid JSON (${rawLen} raw chars; ` +
        `likely truncated or malformed). For complex UIs, write the HTML/CSS/JS to workspace files using ` +
        `"write"/"edit" and call render_ui with "file_path" instead of passing large inline html.`
      );
    }
    return (
      `Tool call arguments for "${tc.name}" could not be parsed as valid JSON (${rawLen} raw chars). ` +
      `Retry with valid, smaller JSON arguments or split the change into smaller steps.`
    );
  }

  private async executeToolsConcurrently(
    batch: ToolCallContentBlock[],
    signal: AbortSignal,
    maxConcurrency: number,
    stepStopReason?: StopReason,
  ): Promise<ToolResultContentBlock[]> {
    const results: ToolResultContentBlock[] = new Array(batch.length);
    const workerCount = Math.min(Math.max(1, maxConcurrency), batch.length);
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= batch.length) return;
        const tc = batch[idx];
        if (!tc) return;
        results[idx] = await this.executeSingleTool(tc, signal, stepStopReason);
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
  }

  private async executeSingleTool(
    tc: ToolCallContentBlock,
    signal: AbortSignal,
    stepStopReason?: StopReason,
  ): Promise<ToolResultContentBlock> {
    const startedAt = Date.now();
    try {
      return await this.executeSingleToolBounded(tc, signal, stepStopReason);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failed: ToolResultContentBlock = {
        type: "tool_result",
        toolCallId: tc.id,
        toolName: tc.name,
        content: message,
        isError: true,
      };
      this.deps.eventBus.emit({
        type: "tool_end",
        sessionId: this.deps.sessionId,
        toolCallId: tc.id,
        toolName: tc.name,
        result: failed,
        durationMs: Date.now() - startedAt,
        timestamp: new Date().toISOString(),
      });
      return failed;
    }
  }

  private async executeSingleToolBounded(
    tc: ToolCallContentBlock,
    signal: AbortSignal,
    stepStopReason?: StopReason,
  ): Promise<ToolResultContentBlock> {
    const { eventBus, sessionId, workspaceId, toolRegistry } = this.deps;
    const toolDef = toolRegistry.get(tc.name);
    const category = toolDef?.category ?? "custom";

    const approvalReq: ToolApprovalRequest = {
      sessionId,
      workspaceId,
      toolCallId: tc.id,
      toolName: tc.name,
      category,
      args: tc.arguments,
    };

    const startedAt = Date.now();
    eventBus.emit({
      type: "tool_start",
      sessionId,
      toolCallId: tc.id,
      toolName: tc.name,
      args: tc.arguments,
      timestamp: new Date().toISOString(),
    });

    const malformedError = this.buildMalformedToolArgsError(tc, stepStopReason);
    if (malformedError) {
      const failed: ToolResultContentBlock = {
        type: "tool_result",
        toolCallId: tc.id,
        toolName: tc.name,
        content: malformedError,
        isError: true,
      };
      eventBus.emit({
        type: "tool_end",
        sessionId,
        toolCallId: tc.id,
        toolName: tc.name,
        result: failed,
        durationMs: Date.now() - startedAt,
        timestamp: new Date().toISOString(),
      });
      return failed;
    }

    let effectiveArgs: Record<string, unknown> = tc.arguments;
    const rawResult = await runToolWithTimeout(
      async (toolSignal) => {
        let allowOutsideWorkspace = false;
        if (this.deps.onBeforeToolCall) {
          const check = await this.deps.onBeforeToolCall(approvalReq);
          if (check.modifiedArgs) {
            effectiveArgs = check.modifiedArgs;
          }
          if (check.allowOutsideWorkspace) {
            allowOutsideWorkspace = true;
          }
          if (!check.allowed) {
            const denied: ToolResultContentBlock = {
              type: "tool_result",
              toolCallId: tc.id,
              toolName: tc.name,
              content: `Tool execution denied: ${check.reason ?? "permission policy"}`,
              isError: true,
            };
            eventBus.emit({
              type: "tool_end",
              sessionId,
              toolCallId: tc.id,
              toolName: tc.name,
              result: denied,
              durationMs: Date.now() - startedAt,
              timestamp: new Date().toISOString(),
            });
            return denied;
          }
        }

        // Nested calls (e.g. PTC-bridged tools) must re-enter the same authorizer,
        // otherwise a tool that composes other tools becomes a permission bypass.
        let nestedCallSeq = 0;
        const authorizeToolCall = this.deps.onBeforeToolCall
          ? async (nestedName: string, nestedArgs: Record<string, unknown>) => {
              const nestedDef = toolRegistry.get(nestedName);
              const nestedReq: ToolApprovalRequest = {
                sessionId,
                workspaceId,
                toolCallId: `${tc.id}:${nestedName}:${++nestedCallSeq}`,
                toolName: nestedName,
                category: nestedDef?.category ?? "custom",
                args: nestedArgs,
              };
              return await this.deps.onBeforeToolCall?.(nestedReq);
            }
          : undefined;

        return await toolRegistry.execute(tc.name, effectiveArgs, {
          sessionId,
          workspaceId,
          workspaceRoot: this.deps.workspaceRoot,
          scratchDir: this.deps.scratchDir,
          signal: toolSignal,
          allowOutsideWorkspace,
          allowedExternalPaths: this.deps.getAllowedExternalPaths?.(),
          authorizeToolCall,
          emitUpdate: (chunk) => {
            eventBus.emit({
              type: "tool_update",
              sessionId,
              toolCallId: tc.id,
              toolName: tc.name,
              chunk,
            });
          },
          requestUserQuestion: this.deps.requestUserQuestion
            ? async (question) => {
                const handler = this.deps.requestUserQuestion;
                if (!handler) return null;
                return await handler({
                  ...question,
                  toolCallId: question.toolCallId ?? tc.id,
                  signal: question.signal ?? toolSignal,
                });
              }
            : undefined,
          requestInteractiveUI: this.deps.requestInteractiveUI
            ? async (uiReq) => {
                const handler = this.deps.requestInteractiveUI;
                if (!handler) return null;
                return await handler({
                  ...uiReq,
                  toolCallId: uiReq.toolCallId ?? tc.id,
                  signal: uiReq.signal ?? toolSignal,
                });
              }
            : undefined,
        });
      },
      {
        parent: signal,
        timeoutMs: this.deps.toolExecutionTimeoutMs ?? 300_000,
        graceMs: this.deps.toolTimeoutGraceMs,
        toolName: tc.name,
      },
    );

    const guarded = guardToolOutput(rawResult.content, {
      maxBytes: this.deps.toolOutputMaxBytes,
      maxLines: this.deps.toolOutputMaxLines,
      scratchDir: this.deps.scratchDir,
      toolCallId: tc.id,
      toolName: tc.name,
      persistArtifact: tc.name !== "read",
    });

    let finalBlock: ToolResultContentBlock = {
      type: "tool_result",
      toolCallId: tc.id,
      toolName: tc.name,
      content: guarded.content,
      ...(rawResult.images && rawResult.images.length > 0 ? { images: rawResult.images } : {}),
      isError: rawResult.isError,
      truncated: guarded.truncated,
      artifactPath: guarded.artifactPath ?? rawResult.artifactPath,
    };

    if (this.deps.onAfterToolCall) {
      finalBlock = await this.deps.onAfterToolCall(
        { ...approvalReq, args: effectiveArgs },
        finalBlock,
      );
    }

    eventBus.emit({
      type: "tool_end",
      sessionId,
      toolCallId: tc.id,
      toolName: tc.name,
      result: finalBlock,
      durationMs: Date.now() - startedAt,
      timestamp: new Date().toISOString(),
    });

    return finalBlock;
  }
}

function stableCallFingerprint(name: string, args: Record<string, unknown>): string {
  return `${name}:${stableSerialize(args)}`;
}

/** Deterministic arguments prevent property-order changes from evading repeat detection. */
function stableSerialize(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableSerialize(item)}`)
    .join(",")}}`;
}

function mergeUsage(prev: TokenUsage | undefined, next: TokenUsage): TokenUsage {
  if (!prev) return { ...next };
  return {
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    cacheReadTokens: (prev.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0) || undefined,
    cacheWriteTokens: (prev.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0) || undefined,
    totalTokens: prev.totalTokens + next.totalTokens,
  };
}
