import { randomUUID } from "node:crypto";
import { computeRetryDelayMs, isRetryableLLMError, sleepWithAbort } from "../llm/retry.js";
import type { LLMProvider, LLMRequest } from "../llm/types.js";
import { guardToolOutput } from "../tools/output-guard.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { AgentEventBus } from "./event-bus.js";
import {
  type AgentMessage,
  type ContentBlock,
  createUserMessage,
  type ImageContentBlock,
  type StopReason,
  type TokenUsage,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolCallContentBlock,
  type ToolResultContentBlock,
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
}

/**
 * Pi-style Two-Layer Agent Loop:
 * - Outer Loop: processes the initial prompt and automatically continues with any queued follow-up turns.
 * - Inner Loop: streams LLM responses, executes tool calls, and supports mid-turn steering interruption
 *   (skipping remaining queued tool calls with protocol-valid skipped tool_results and injecting steering input).
 */
export class AgentLoop {
  private readonly steeringQueue: string[] = [];
  private readonly followUpQueue: string[] = [];
  private running = false;
  private abortController: AbortController | null = null;

  constructor(private readonly deps: AgentLoopDependencies) {}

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
  followUp(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.followUpQueue.push(trimmed);
  }

  abort(): void {
    this.abortController?.abort();
  }

  async run(initialPrompt: string, images?: ImageContentBlock[]): Promise<void> {
    if (this.running) {
      this.followUp(initialPrompt);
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

      // === OUTER LOOP: drives turns and drains queued follow-up inputs ===
      while (nextUserText !== undefined && !signal.aborted) {
        totalTurns++;
        const userMessage = createUserMessage(randomUUID(), nextUserText, undefined, nextImages);
        nextImages = undefined;
        await this.deps.onPersistMessage(userMessage);

        eventBus.emit({
          type: "turn_start",
          sessionId,
          turnIndex: totalTurns,
          input: userMessage,
          timestamp: new Date().toISOString(),
        });

        const turnResult = await this.runInnerLoop(signal);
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
        nextUserText = this.followUpQueue.shift();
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

  // === INNER LOOP: LLM stream -> Tool calls -> Mid-turn Steering -> Repeat ===
  private async runInnerLoop(
    signal: AbortSignal,
  ): Promise<{ stopReason: StopReason; usage?: TokenUsage }> {
    const { eventBus, sessionId } = this.deps;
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

    for (let step = 0; maxSteps === 0 || step < maxSteps; step++) {
      if (signal.aborted) {
        return { stopReason: "aborted", usage: aggregateUsage };
      }

      const { provider, providerName, model } = this.deps.getProvider();
      const request = await this.deps.buildLLMRequest(signal);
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

      for (let attempt = 0; ; attempt++) {
        let hasEmittedOutput = false;
        try {
          for await (const ev of provider.stream(request)) {
            if (signal.aborted) {
              stepStopReason = "aborted";
              break;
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
          break;
        } catch (err) {
          if (signal.aborted) {
            stepStopReason = "aborted";
            break;
          }

          const decision = isRetryableLLMError(err);
          if (!hasEmittedOutput && decision.retryable && attempt < llmMaxRetries) {
            const nextAttempt = attempt + 1;
            const delayMs = computeRetryDelayMs(nextAttempt, {
              baseDelayMs: llmRetryBaseDelayMs,
              maxDelayMs: llmRetryMaxDelayMs,
              retryAfterMs: decision.retryAfterMs,
            });
            const statusTag = decision.statusCode ? `HTTP ${decision.statusCode}` : "network error";
            const delayLabel = `${(delayMs / 1000).toFixed(1)}s`;
            eventBus.emit({
              type: "info",
              sessionId,
              message: `LLM request failed (${statusTag}), retrying in ${delayLabel} (attempt ${nextAttempt}/${llmMaxRetries})...`,
              timestamp: new Date().toISOString(),
            });
            await sleepWithAbort(delayMs, signal);
            if (signal.aborted) {
              stepStopReason = "aborted";
              break;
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

      // Execute tool calls if the model requested any
      if (toolCalls.length > 0) {
        const toolResults: ToolResultContentBlock[] = [];
        let steeredMidBatch = false;
        let hitToolCallLimit = false;
        let hitConsecutiveErrorLimit = false;
        let skippedCount = 0;

        for (let i = 0; i < toolCalls.length; ) {
          const tc = toolCalls[i];
          if (!tc) {
            i++;
            continue;
          }

          if (signal.aborted) {
            toolResults.push({
              type: "tool_result",
              toolCallId: tc.id,
              toolName: tc.name,
              content: "Skipped: execution aborted by user.",
              isError: true,
            });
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
            i++;
            continue;
          }

          // Batch consecutive read-only tool calls for bounded parallel execution
          if (maxParallelTools > 1 && this.isParallelSafeToolCall(tc)) {
            let end = i + 1;
            const remainingBudget =
              maxToolCalls > 0 ? Math.max(1, maxToolCalls - totalToolCalls) : toolCalls.length - i;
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
                signal,
                maxParallelTools,
              );
              for (const resultBlock of batchResults) {
                toolResults.push(resultBlock);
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
          const resultBlock = await this.executeSingleTool(tc, signal);
          toolResults.push(resultBlock);

          if (resultBlock.isError) {
            consecutiveToolErrors++;
            if (maxConsecutiveErrors > 0 && consecutiveToolErrors >= maxConsecutiveErrors) {
              hitConsecutiveErrorLimit = true;
            }
          } else {
            consecutiveToolErrors = 0;
          }

          // Pi-style mid-turn steering check after each tool execution
          if (
            !hitConsecutiveErrorLimit &&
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

        if (hitToolCallLimit) {
          eventBus.emit({
            type: "info",
            sessionId,
            message: `Reached maximum tool calls per turn (${maxToolCalls}). Stopping turn.`,
            timestamp: new Date().toISOString(),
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
          return { stopReason: "error", usage: aggregateUsage };
        }

        // Drain any steering messages that arrived during tool execution
        if (this.steeringQueue.length > 0) {
          await this.injectSteeringMessages(skippedCount);
        }

        // Loop back to LLM with tool results (and optional steering message)
        continue;
      }

      // No tool calls: check if steering arrived during final assistant response
      if (this.steeringQueue.length > 0) {
        await this.injectSteeringMessages(0);
        continue;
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
    return { stopReason: "length", usage: aggregateUsage };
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

  private isParallelSafeToolCall(tc: ToolCallContentBlock): boolean {
    const toolDef = this.deps.toolRegistry.get(tc.name);
    if (!toolDef) return false;
    return toolDef.category === "read" || toolDef.name === "memory_search";
  }

  private async executeToolsConcurrently(
    batch: ToolCallContentBlock[],
    signal: AbortSignal,
    maxConcurrency: number,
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
        results[idx] = await this.executeSingleTool(tc, signal);
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
  }

  private async executeSingleTool(
    tc: ToolCallContentBlock,
    signal: AbortSignal,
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

    let effectiveArgs = tc.arguments;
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

    const rawResult = await toolRegistry.execute(tc.name, effectiveArgs, {
      sessionId,
      workspaceId,
      workspaceRoot: this.deps.workspaceRoot,
      scratchDir: this.deps.scratchDir,
      signal,
      allowOutsideWorkspace,
      emitUpdate: (chunk) => {
        eventBus.emit({
          type: "tool_update",
          sessionId,
          toolCallId: tc.id,
          toolName: tc.name,
          chunk,
        });
      },
    });

    const guarded = guardToolOutput(rawResult.content, {
      maxBytes: this.deps.toolOutputMaxBytes,
      maxLines: this.deps.toolOutputMaxLines,
      scratchDir: this.deps.scratchDir,
      toolCallId: tc.id,
      toolName: tc.name,
    });

    let finalBlock: ToolResultContentBlock = {
      type: "tool_result",
      toolCallId: tc.id,
      toolName: tc.name,
      content: guarded.content,
      isError: rawResult.isError,
      truncated: guarded.truncated,
      artifactPath: guarded.artifactPath,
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
