import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { MemoryConfig } from "../config/types.js";
import { createUserMessage } from "../core/types.js";
import type { LLMProvider } from "../llm/types.js";
import type { MemoryRecord, MemoryScope } from "../storage/sqlite-store.js";
import type { MemoryManager, MemorySessionScope } from "./manager.js";

const REORGANIZE_SYSTEM_PROMPT = `You are a memory maintenance and reorganization assistant for a lightweight coding agent.
You will receive a list of stored memories with metadata (id, scope, category, importance, createdAt, updatedAt, recallCount, lastRecalledAt, content).

Your job is to keep the memory store high-signal, non-redundant, and up to date:
1. MERGE fragmented or overlapping memories on the same topic into a single concise, self-contained memory.
2. UPDATE memories that are verbose, partially superseded, or have inaccurate importance/category.
3. DELETE memories that are clearly outdated, completed ephemeral todos, contradicted by newer memories, or have no lasting reference value (especially old low-importance memories with recallCount=0).
4. KEEP good, distinct, durable memories untouched (do NOT include unchanged memories in the output).

Output STRICT JSON ONLY (no prose, no explanations) matching this schema:
{
  "merges": [
    {
      "sourceIds": ["mem_aaa", "mem_bbb"],
      "scope": "workspace" | "global" | "session",
      "category": "architecture" | "decision" | "preference" | "todo" | "note" | "general",
      "content": "Concise merged factual statement (<= 260 chars)",
      "tags": ["tag1", "tag2"],
      "importance": 4
    }
  ],
  "updates": [
    {
      "id": "mem_ccc",
      "content": "Rewritten concise statement",
      "category": "decision",
      "tags": ["tag1"],
      "importance": 3
    }
  ],
  "deletes": [
    {
      "id": "mem_ddd",
      "reason": "Short reason"
    }
  ]
}

Rules:
- Only reference IDs that appear in the input list.
- Never put the same ID in multiple operations.
- Be conservative with high-importance (4-5) durable architecture/preference memories unless clearly superseded or merged.
- If the memory store is already clean, return {"merges": [], "updates": [], "deletes": []}.`;

const MergeOpSchema = z.object({
  sourceIds: z.array(z.string().trim().min(1)).min(2).max(10),
  scope: z.enum(["session", "workspace", "global"]).optional(),
  category: z.string().trim().min(1).max(40).default("general"),
  content: z.string().trim().min(6).max(500),
  tags: z.array(z.string().trim().min(1).max(32)).max(8).optional().default([]),
  importance: z.number().int().min(1).max(5).optional().default(3),
});

const UpdateOpSchema = z.object({
  id: z.string().trim().min(1),
  content: z.string().trim().min(6).max(500).optional(),
  category: z.string().trim().min(1).max(40).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(8).optional(),
  importance: z.number().int().min(1).max(5).optional(),
});

const DeleteOpSchema = z.object({
  id: z.string().trim().min(1),
  reason: z.string().trim().max(160).optional(),
});

export interface ParsedReorganizePlan {
  merges: Array<z.infer<typeof MergeOpSchema>>;
  updates: Array<z.infer<typeof UpdateOpSchema>>;
  deletes: Array<z.infer<typeof DeleteOpSchema>>;
}

export interface ReorganizeMemoriesOptions {
  provider: LLMProvider;
  model: string;
  memoryManager: MemoryManager;
  scopeCtx: MemorySessionScope;
  scopes?: MemoryScope[];
  maxInspect?: number;
  signal?: AbortSignal;
}

export interface ReorganizeMemoriesResult {
  inspectedCount: number;
  mergedCount: number;
  updatedCount: number;
  deletedCount: number;
  createdIds: string[];
  updatedIds: string[];
  deletedIds: string[];
}

function extractJsonObject(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    return fenceMatch[1].trim();
  }
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first !== -1 && last > first) {
    return trimmed.slice(first, last + 1);
  }
  return null;
}

/**
 * Safely parses LLM reorganization JSON output into validated merge/update/delete operations.
 */
export function parseReorganizeResponse(raw: string): ParsedReorganizePlan {
  const empty: ParsedReorganizePlan = { merges: [], updates: [], deletes: [] };
  const slice = extractJsonObject(raw);
  if (!slice) return empty;

  let parsed: unknown;
  try {
    parsed = JSON.parse(slice);
  } catch {
    return empty;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return empty;
  }
  const rec = parsed as Record<string, unknown>;

  const merges: ParsedReorganizePlan["merges"] = [];
  if (Array.isArray(rec.merges)) {
    for (const item of rec.merges) {
      const res = MergeOpSchema.safeParse(item);
      if (res.success) merges.push(res.data);
    }
  }

  const updates: ParsedReorganizePlan["updates"] = [];
  if (Array.isArray(rec.updates)) {
    for (const item of rec.updates) {
      const res = UpdateOpSchema.safeParse(item);
      if (res.success) updates.push(res.data);
    }
  }

  const deletes: ParsedReorganizePlan["deletes"] = [];
  if (Array.isArray(rec.deletes)) {
    for (const item of rec.deletes) {
      const res = DeleteOpSchema.safeParse(item);
      if (res.success) deletes.push(res.data);
    }
  }

  return { merges, updates, deletes };
}

/**
 * Determines whether automatic background memory reorganization should run for a workspace.
 */
export function shouldAutoReorganize(params: {
  memoryConfig: MemoryConfig;
  memoryManager: MemoryManager;
  scopeCtx: MemorySessionScope;
  nowMs?: number;
}): boolean {
  const { memoryConfig, memoryManager, scopeCtx } = params;
  if (!memoryConfig.enabled || !memoryConfig.autoReorganize) {
    return false;
  }

  const visible = memoryManager.list(scopeCtx, {
    scopes: ["session", "workspace"],
    limit: memoryConfig.reorganizeMinMemories + 1,
  });
  if (visible.length < memoryConfig.reorganizeMinMemories) {
    return false;
  }

  const cooldownMs = Math.max(0, memoryConfig.reorganizeCooldownHours) * 3_600_000;
  if (cooldownMs > 0) {
    const lastIso = memoryManager.getLastReorganizedAt(scopeCtx.workspaceId);
    if (lastIso) {
      const lastMs = Date.parse(lastIso);
      const nowMs = params.nowMs ?? Date.now();
      if (Number.isFinite(lastMs) && nowMs - lastMs < cooldownMs) {
        return false;
      }
    }
  }

  return true;
}

function formatMemoriesForPrompt(records: MemoryRecord[]): string {
  return records
    .map((m) => {
      const tags = m.tags.length > 0 ? ` tags=[${m.tags.join(", ")}]` : "";
      const recallInfo = ` recalls=${m.recallCount ?? 0}${m.lastRecalledAt ? ` lastRecalled=${m.lastRecalledAt}` : ""}`;
      return `- id=${m.id} | scope=${m.scope} | category=${m.category} | imp=${m.importance}${tags} | updated=${m.updatedAt} |${recallInfo}\n  content: ${m.content.replace(/\n/g, " ")}`;
    })
    .join("\n");
}

/**
 * Automatic & on-demand Memory Reorganizer:
 * Reviews stored memories and merges overlapping notes, rewrites stale/verbose entries,
 * and deletes outdated or low-value memories.
 */
export class MemoryReorganizer {
  async reorganize(options: ReorganizeMemoriesOptions): Promise<ReorganizeMemoriesResult> {
    const scopes = options.scopes ?? ["session", "workspace", "global"];
    const maxInspect = options.maxInspect ?? 80;
    const records = options.memoryManager.list(options.scopeCtx, {
      scopes,
      limit: maxInspect,
    });

    if (records.length < 2) {
      return {
        inspectedCount: records.length,
        mergedCount: 0,
        updatedCount: 0,
        deletedCount: 0,
        createdIds: [],
        updatedIds: [],
        deletedIds: [],
      };
    }

    const byId = new Map<string, MemoryRecord>(records.map((r) => [r.id, r]));
    const userPrompt =
      `Review these ${records.length} memories (current time: ${new Date().toISOString()}) and return JSON with any recommended merges, updates, and deletes:\n\n` +
      formatMemoriesForPrompt(records);

    let rawOutput = "";
    try {
      for await (const event of options.provider.stream({
        model: options.model,
        sessionId: options.scopeCtx.sessionId,
        systemPrompt: REORGANIZE_SYSTEM_PROMPT,
        messages: [createUserMessage(randomUUID(), userPrompt)],
        maxTokens: 2048,
        temperature: 0.1,
        signal: options.signal,
      })) {
        if (event.type === "text_delta") {
          rawOutput += event.delta;
        }
      }
    } catch {
      // Fail-safe: reorganization failure must never disrupt user workflow
      return {
        inspectedCount: records.length,
        mergedCount: 0,
        updatedCount: 0,
        deletedCount: 0,
        createdIds: [],
        updatedIds: [],
        deletedIds: [],
      };
    }

    const plan = parseReorganizeResponse(rawOutput);
    const touchedIds = new Set<string>();
    const createdIds: string[] = [];
    const updatedIds: string[] = [];
    const deletedIds: string[] = [];
    let mergedCount = 0;

    // 1. Apply merges first
    for (const merge of plan.merges) {
      const validSources = [...new Set(merge.sourceIds)].filter(
        (id) => byId.has(id) && !touchedIds.has(id),
      );
      if (validSources.length < 2) continue;

      const firstSource = byId.get(validSources[0] as string);
      const targetScope: MemoryScope = merge.scope ?? firstSource?.scope ?? "workspace";

      try {
        const created = options.memoryManager.save(
          {
            scope: targetScope,
            category: merge.category,
            content: merge.content,
            tags: merge.tags,
            importance: merge.importance,
          },
          options.scopeCtx,
        );
        createdIds.push(created.id);
        mergedCount++;

        for (const srcId of validSources) {
          touchedIds.add(srcId);
          if (options.memoryManager.delete(srcId, options.scopeCtx)) {
            deletedIds.push(srcId);
          }
        }
      } catch {
        // Ignore individual merge failure without deleting sources
      }
    }

    // 2. Apply in-place updates
    for (const upd of plan.updates) {
      if (!byId.has(upd.id) || touchedIds.has(upd.id)) continue;
      if (
        upd.content === undefined &&
        upd.category === undefined &&
        upd.tags === undefined &&
        upd.importance === undefined
      ) {
        continue;
      }
      const updated = options.memoryManager.update(
        upd.id,
        {
          content: upd.content,
          category: upd.category,
          tags: upd.tags,
          importance: upd.importance,
        },
        options.scopeCtx,
      );
      if (updated) {
        touchedIds.add(upd.id);
        updatedIds.push(upd.id);
      }
    }

    // 3. Apply deletes
    for (const del of plan.deletes) {
      if (!byId.has(del.id) || touchedIds.has(del.id)) continue;
      if (options.memoryManager.delete(del.id, options.scopeCtx)) {
        touchedIds.add(del.id);
        deletedIds.push(del.id);
      }
    }

    options.memoryManager.markReorganized(options.scopeCtx.workspaceId);

    return {
      inspectedCount: records.length,
      mergedCount,
      updatedCount: updatedIds.length,
      deletedCount: deletedIds.length,
      createdIds,
      updatedIds,
      deletedIds,
    };
  }
}
