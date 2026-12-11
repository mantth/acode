import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createUserMessage } from "../core/types.js";
import type { LLMProvider } from "../llm/types.js";
import type { MemoryRecord, MemoryScope } from "../storage/sqlite-store.js";
import type { MemoryManager, MemorySessionScope } from "./manager.js";

const CONSOLIDATION_SYSTEM_PROMPT = `You are a memory consolidation assistant for a lightweight coding agent.
Given a conversation transcript that is about to be compacted, extract ONLY durable, high-signal facts worth remembering across future turns or sessions.

Output STRICT JSON ONLY (no prose, no explanations) matching this schema:
{
  "memories": [
    {
      "scope": "workspace" | "global" | "session",
      "category": "architecture" | "decision" | "convention" | "preference" | "constraint" | "fact",
      "content": "Concise, self-contained factual statement",
      "tags": ["keyword1", "keyword2"],
      "importance": 3
    }
  ]
}

Scope guidelines:
- "workspace": durable repository architecture, build/test commands, coding conventions, design decisions, bug root causes.
- "global": user's cross-project personal preferences (language, coding style, workflow rules).
- "session": critical constraints or progress invariants relevant only to the current task.

Rules:
- Skip ephemeral chatter, transient tool outputs, and facts already obvious from standard tooling.
- Keep each memory concise (<= 220 chars), concrete, and self-contained.
- If there is nothing durable worth saving, return {"memories": []}.`;

const ExtractedMemorySchema = z.object({
  scope: z.enum(["session", "workspace", "global"]).default("workspace"),
  category: z.string().trim().min(1).max(40).default("fact"),
  content: z.string().trim().min(6).max(500),
  tags: z.array(z.string().trim().min(1).max(32)).max(8).optional().default([]),
  importance: z.number().int().min(1).max(5).optional().default(3),
});

export interface ExtractedMemoryCandidate {
  scope: MemoryScope;
  category: string;
  content: string;
  tags: string[];
  importance: number;
}

export interface ConsolidateMemoriesOptions {
  transcript: string;
  provider: LLMProvider;
  model: string;
  memoryManager: MemoryManager;
  scopeCtx: MemorySessionScope;
  maxItems?: number;
  signal?: AbortSignal;
}

export interface ConsolidateMemoriesResult {
  saved: MemoryRecord[];
  skippedDuplicates: number;
}

function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeForSimilarity(text: string): Set<string> {
  const normalized = normalizeForComparison(text);
  const tokens = new Set<string>();
  if (!normalized) return tokens;

  for (const word of normalized.split(" ")) {
    if (!word) continue;
    // For CJK / non-Latin runs without spaces, emit character bigrams for accurate Jaccard overlap
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(word)) {
      const chars = [...word];
      if (chars.length === 1) {
        tokens.add(word);
      } else {
        for (let i = 0; i < chars.length - 1; i++) {
          const pair = `${chars[i] ?? ""}${chars[i + 1] ?? ""}`;
          if (pair) tokens.add(pair);
        }
      }
    } else if (word.length >= 2) {
      tokens.add(word);
    }
  }

  return tokens;
}

/**
 * Detects whether a candidate memory duplicates or nearly duplicates an existing memory
 * using normalized exact/containment checks and Latin-word + CJK-bigram Jaccard overlap.
 */
export function isDuplicateMemory(candidateContent: string, existingContents: string[]): boolean {
  const normCandidate = normalizeForComparison(candidateContent);
  if (!normCandidate) return true;

  const candidateTokens = tokenizeForSimilarity(candidateContent);

  for (const existing of existingContents) {
    const normExisting = normalizeForComparison(existing);
    if (!normExisting) continue;

    if (normCandidate === normExisting) return true;

    const shorter = Math.min(normCandidate.length, normExisting.length);
    if (
      shorter >= 16 &&
      (normCandidate.includes(normExisting) || normExisting.includes(normCandidate))
    ) {
      return true;
    }

    if (candidateTokens.size > 0) {
      const existingTokens = tokenizeForSimilarity(existing);
      if (existingTokens.size === 0) continue;
      let intersection = 0;
      for (const tok of candidateTokens) {
        if (existingTokens.has(tok)) intersection++;
      }
      const union = candidateTokens.size + existingTokens.size - intersection;
      if (union > 0 && intersection / union >= 0.72) {
        return true;
      }
    }
  }

  return false;
}

function extractJsonSlice(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Prefer fenced JSON block if present
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    return fenceMatch[1].trim();
  }

  const firstObj = trimmed.indexOf("{");
  const lastObj = trimmed.lastIndexOf("}");
  const firstArr = trimmed.indexOf("[");
  const lastArr = trimmed.lastIndexOf("]");

  if (firstArr !== -1 && lastArr > firstArr && (firstObj === -1 || firstArr < firstObj)) {
    return trimmed.slice(firstArr, lastArr + 1);
  }
  if (firstObj !== -1 && lastObj > firstObj) {
    return trimmed.slice(firstObj, lastObj + 1);
  }

  return null;
}

/**
 * Safely parses LLM output into validated ExtractedMemoryCandidate items.
 * Never throws on malformed or non-JSON responses.
 */
export function parseConsolidatedMemoriesResponse(
  raw: string,
  maxItems = 5,
): ExtractedMemoryCandidate[] {
  if (maxItems <= 0) return [];
  const jsonSlice = extractJsonSlice(raw);
  if (!jsonSlice) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonSlice);
  } catch {
    return [];
  }

  let rawList: unknown[] = [];
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (
    parsed &&
    typeof parsed === "object" &&
    "memories" in parsed &&
    Array.isArray((parsed as { memories: unknown }).memories)
  ) {
    rawList = (parsed as { memories: unknown[] }).memories;
  } else {
    return [];
  }

  const results: ExtractedMemoryCandidate[] = [];
  for (const item of rawList) {
    if (results.length >= maxItems) break;
    const validated = ExtractedMemorySchema.safeParse(item);
    if (!validated.success) continue;
    results.push({
      scope: validated.data.scope,
      category: validated.data.category,
      content: validated.data.content,
      tags: validated.data.tags,
      importance: validated.data.importance,
    });
  }

  return results;
}

/**
 * Automatic Memory Consolidator: extracts durable L1/L2/L3 facts from compacted transcripts,
 * deduplicates against existing visible memories, and persists them via MemoryManager.
 */
export class MemoryConsolidator {
  async consolidate(options: ConsolidateMemoriesOptions): Promise<ConsolidateMemoriesResult> {
    const maxItems = options.maxItems ?? 5;
    if (maxItems <= 0 || !options.transcript.trim()) {
      return { saved: [], skippedDuplicates: 0 };
    }

    const existingRecords = options.memoryManager.list(options.scopeCtx, { limit: 100 });
    const existingContextHint =
      existingRecords.length > 0
        ? `Already stored memories (do NOT repeat these):\n${existingRecords
            .slice(0, 20)
            .map((m) => `- (${m.scope}) ${m.content}`)
            .join("\n")}\n\n---\n\n`
        : "";

    const userPrompt =
      `${existingContextHint}Extract up to ${maxItems} durable memories from this compacted conversation segment:\n\n` +
      options.transcript.slice(0, 24_000);

    let rawOutput = "";
    try {
      for await (const event of options.provider.stream({
        model: options.model,
        sessionId: options.scopeCtx.sessionId,
        systemPrompt: CONSOLIDATION_SYSTEM_PROMPT,
        messages: [createUserMessage(randomUUID(), userPrompt)],
        maxTokens: 1024,
        temperature: 0.1,
        signal: options.signal,
      })) {
        if (event.type === "text_delta") {
          rawOutput += event.delta;
        }
      }
    } catch {
      // Fail-safe: consolidation failure must never abort compaction
      return { saved: [], skippedDuplicates: 0 };
    }

    const candidates = parseConsolidatedMemoriesResponse(rawOutput, maxItems);
    if (candidates.length === 0) {
      return { saved: [], skippedDuplicates: 0 };
    }

    const knownContents = existingRecords.map((m) => m.content);
    const saved: MemoryRecord[] = [];
    let skippedDuplicates = 0;

    for (const candidate of candidates) {
      const ftsHits = options.memoryManager.search(candidate.content, options.scopeCtx, {
        limit: 8,
      });
      const comparePool = [...knownContents, ...ftsHits.map((h) => h.content)];
      if (isDuplicateMemory(candidate.content, comparePool)) {
        skippedDuplicates++;
        continue;
      }

      try {
        const record = options.memoryManager.save(
          {
            scope: candidate.scope,
            category: candidate.category,
            content: candidate.content,
            tags: candidate.tags,
            importance: candidate.importance,
          },
          options.scopeCtx,
        );
        saved.push(record);
        knownContents.push(record.content);
      } catch {
        // Ignore individual write failures
      }
    }

    return { saved, skippedDuplicates };
  }
}
