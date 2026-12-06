import type { LLMRequest } from "../types.js";

export interface PartitionedSystemContext {
  /** Stable prefix segments (cacheable !== false) that belong in the top-level system prompt */
  stableParts: string[];
  /** Dynamic per-turn/ephemeral segments (cacheable === false) formatted for tail injection */
  dynamicReminder: string | null;
}

/**
 * Separates stable system prompt prefix from dynamic per-turn context (auto-recalled memories,
 * unread inbox/ATeam notifications, dynamically activated skills) so that dynamic updates never
 * mutate messages[0] / top-level system instructions and invalidate the KV prefix cache.
 */
export function partitionSystemSegments(request: LLMRequest): PartitionedSystemContext {
  const stableParts: string[] = [];
  const dynamicParts: string[] = [];

  if (request.systemPrompt?.trim()) {
    stableParts.push(request.systemPrompt);
  }

  if (request.systemSegments) {
    for (const seg of request.systemSegments) {
      if (!seg.text.trim()) continue;
      if (seg.cacheable === false) {
        dynamicParts.push(seg.text);
      } else {
        stableParts.push(seg.text);
      }
    }
  }

  const dynamicReminder =
    dynamicParts.length > 0
      ? `<system-reminder>\n${dynamicParts.join("\n\n")}\n</system-reminder>`
      : null;

  return { stableParts, dynamicReminder };
}
