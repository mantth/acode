import { randomUUID } from "node:crypto";
import { type AgentMessage, createUserMessage, extractTextFromBlocks } from "../core/types.js";
import type { LLMProvider } from "../llm/types.js";
import type { MessageEntry, SessionEntry } from "../storage/jsonl-store.js";
import type { SessionRepository } from "../storage/session-repo.js";
import { estimateMessageTokens } from "./token-budget.js";

const COMPACTION_SYSTEM_PROMPT = `You are a context compaction assistant. Summarize the provided conversation history concisely so an AI agent can seamlessly continue work without losing critical details.
Structure your summary with these headings:
1. Active Goals & User Requirements
2. Completed Work & Key Findings
3. Files Read / Modified (exact paths)
4. Technical Decisions & Constraints
5. Open Issues / Next Steps
Keep facts exact. Do not invent information not present in the transcript.`;

export interface CompactSessionOptions {
  sessionId: string;
  provider: LLMProvider;
  model: string;
  keepRecentEntries: number;
  customInstructions?: string;
  signal?: AbortSignal;
}

export interface CompactSessionResult {
  compacted: boolean;
  compactedEntryCount: number;
  summary: string;
  compactionEntryId?: string;
}

function serializeMessagesForSummary(messages: AgentMessage[]): string {
  const lines: string[] = [];
  for (const msg of messages) {
    const parts: string[] = [];
    for (const block of msg.content) {
      if (block.type === "text" && block.text.trim()) {
        parts.push(block.text.trim());
      } else if (block.type === "tool_call") {
        parts.push(`[call ${block.name}(${JSON.stringify(block.arguments).slice(0, 300)})]`);
      } else if (block.type === "tool_result") {
        parts.push(
          `[result ${block.toolName}${block.isError ? " ERROR" : ""}]: ${block.content.slice(0, 600)}`,
        );
      }
    }
    if (parts.length > 0) {
      lines.push(`[${msg.role.toUpperCase()}]: ${parts.join("\n")}`);
    }
  }
  return lines.join("\n\n");
}

function buildFallbackSummary(previousSummary: string | null, messages: AgentMessage[]): string {
  const snippets = messages
    .slice(-10)
    .map(
      (m) => `- ${m.role}: ${extractTextFromBlocks(m.content).replace(/\s+/g, " ").slice(0, 180)}`,
    )
    .filter((s) => s.length > 10);
  const parts: string[] = [];
  if (previousSummary) {
    parts.push(`Previous summary:\n${previousSummary}`);
  }
  if (snippets.length > 0) {
    parts.push(`Compacted recent highlights:\n${snippets.join("\n")}`);
  }
  return parts.join("\n\n") || "Session compacted.";
}

/**
 * Non-destructive session compactor (inspired by pi agent).
 * Summarizes older entries in the active branch and appends a CompactionEntry to JSONL,
 * keeping raw history untouched while shortening future prompt windows.
 */
export class ContextCompactor {
  constructor(private readonly repo: SessionRepository) {}

  async compact(options: CompactSessionOptions): Promise<CompactSessionResult> {
    const window = this.repo.getActiveWindow(options.sessionId);
    const messageEntries = window.entries.filter((e): e is MessageEntry => e.type === "message");

    if (messageEntries.length <= options.keepRecentEntries) {
      return {
        compacted: false,
        compactedEntryCount: 0,
        summary: window.compactionSummary ?? "",
      };
    }

    // Choose split point so we never split between an assistant tool_call and its tool_result
    let splitIdx = messageEntries.length - options.keepRecentEntries;
    while (splitIdx > 0 && messageEntries[splitIdx]?.message.role === "tool") {
      splitIdx--;
    }
    if (splitIdx <= 0) {
      return {
        compacted: false,
        compactedEntryCount: 0,
        summary: window.compactionSummary ?? "",
      };
    }

    const toCompact = messageEntries.slice(0, splitIdx);
    const firstKept: SessionEntry | undefined = messageEntries[splitIdx];
    const tokensBefore = messageEntries.reduce(
      (sum, e) => sum + estimateMessageTokens(e.message),
      0,
    );

    const transcript = serializeMessagesForSummary(toCompact.map((e) => e.message));
    const promptParts: string[] = [];
    if (window.compactionSummary) {
      promptParts.push(`Existing summary to merge & update:\n${window.compactionSummary}`);
    }
    if (options.customInstructions) {
      promptParts.push(`Additional focus instructions:\n${options.customInstructions}`);
    }
    promptParts.push(`Conversation segment to compact:\n${transcript}`);

    let summary = "";
    try {
      for await (const event of options.provider.stream({
        model: options.model,
        systemPrompt: COMPACTION_SYSTEM_PROMPT,
        messages: [createUserMessage(randomUUID(), promptParts.join("\n\n---\n\n"))],
        maxTokens: 2048,
        temperature: 0.2,
        signal: options.signal,
      })) {
        if (event.type === "text_delta") {
          summary += event.delta;
        }
      }
      summary = summary.trim();
    } catch {
      summary = "";
    }

    if (!summary) {
      summary = buildFallbackSummary(
        window.compactionSummary,
        toCompact.map((e) => e.message),
      );
    }

    const entry = this.repo.appendCompaction({
      sessionId: options.sessionId,
      parentId: window.leafId,
      summary,
      firstKeptEntryId: firstKept?.id ?? null,
      compactedCount: toCompact.length,
      tokensBefore,
    });

    return {
      compacted: true,
      compactedEntryCount: toCompact.length,
      summary,
      compactionEntryId: entry.id,
    };
  }
}
