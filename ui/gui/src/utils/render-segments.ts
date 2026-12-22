import type {
  AgentMessage,
  ToolCallContentBlock,
  ToolCallTally,
  ToolResultContentBlock,
} from "../types.js";

/** An assistant message that carries at least one tool call. */
export function hasToolCalls(msg: AgentMessage): boolean {
  return msg.role === "assistant" && msg.content.some((b) => b.type === "tool_call");
}

/** Assistant prose carried by a step — the visible "正文" of the transcript. */
export function messageNarration(msg: AgentMessage): string {
  return msg.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
}

/** Whether a step contributes visible prose, which always renders in the outer layer. */
export function isProseStep(msg: AgentMessage): boolean {
  return msg.role === "assistant" && messageNarration(msg).trim().length > 0;
}

/**
 * Tally tool calls by tool name, in first-seen order.
 *
 * A folded group summarises as `read_file ×2 bash ×1` rather than a single opaque
 * "3 tool calls": the point of the collapsed block is to still say what the agent
 * did, which needs the per-tool breakdown.
 */
export function tallyToolCalls(toolCalls: ToolCallContentBlock[]): ToolCallTally[] {
  const order: string[] = [];
  const counts = new Map<string, number>();
  for (const call of toolCalls) {
    if (!counts.has(call.name)) order.push(call.name);
    counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  }
  return order.map((name) => ({ name, count: counts.get(name) ?? 0 }));
}

/** Number of tool calls that ended in an error (persisted result or live status). */
export function countFailedToolCalls(
  toolCalls: ToolCallContentBlock[],
  toolResultById: Map<string, ToolResultContentBlock>,
  liveErrorIds: Set<string>,
): number {
  let failed = 0;
  for (const call of toolCalls) {
    if (toolResultById.get(call.id)?.isError || liveErrorIds.has(call.id)) failed++;
  }
  return failed;
}

export const INTERACTIVE_UI_TOOL_NAME = "render_ui";

export type RenderSegment =
  /** A message rendered as-is (user turns, and assistant answers without tools). */
  | { kind: "message"; msg: AgentMessage }
  /** The prose of a tool-calling step: text only, rendered in the outer layer. */
  | { kind: "prose"; id: string; msg: AgentMessage }
  /** An inline interactive UI widget emitted via `render_ui`, always visible outside tool groups. */
  | { kind: "interactive_ui"; id: string; msg: AgentMessage; call: ToolCallContentBlock }
  /** Folded process: reasoning + tool calls of one or more consecutive steps. */
  | { kind: "tool_group"; id: string; steps: AgentMessage[]; collapsedByDefault: boolean };

/**
 * Turns the visible transcript into render segments.
 *
 * Assistant prose ("正文") and `render_ui` interactive widgets always render in the outer
 * layer. Reasoning and other tool calls never do: they are collected into collapsible groups,
 * and every tool-calling step between two prose/widget steps shares ONE group. A turn that runs
 * `prose → tool → tool → prose → tool` therefore renders as
 * `[prose] [group: 2 steps] [prose] [group: 1 step]`, so a finished turn reads as a
 * normal conversation with the process folded between the paragraphs.
 *
 * A prose step's own tool calls still belong to the group after it — the paragraph
 * boundary is what splits the groups.
 *
 * Default open/closed state per group:
 * - the turn finished → folded into a one-line summary, expandable;
 * - while running → the newest group stays open so the live step is watchable,
 *   earlier ones fold away instead of piling up.
 *
 * This depends only on the message list, never on the streaming draft, so a draft
 * delta cannot flip a group open/closed and make the transcript jump.
 */
export function buildRenderSegments(
  visibleMessages: AgentMessage[],
  isRunning: boolean,
): RenderSegment[] {
  const segments: RenderSegment[] = [];

  // Tool-calling steps collected since the last prose step or user message.
  let pending: AgentMessage[] = [];

  const flushGroup = () => {
    if (pending.length === 0) return;
    const first = pending[0];
    segments.push({
      kind: "tool_group",
      id: `tool-group-${first?.id ?? segments.length}`,
      steps: pending,
      collapsedByDefault: false,
    });
    pending = [];
  };

  for (const msg of visibleMessages) {
    // Tool-result messages are not transcript content: they feed the tool cards
    // via the toolResultById map. Skipping them here keeps the function correct
    // even when a caller passes the raw message list instead of the filtered one.
    if (msg.role !== "user" && msg.role !== "assistant") continue;

    if (msg.role === "user") {
      // A new turn starts: close whatever the previous one left open.
      flushGroup();
      segments.push({ kind: "message", msg });
      continue;
    }

    if (!hasToolCalls(msg)) {
      flushGroup();
      segments.push({ kind: "message", msg });
      continue;
    }

    const toolCalls = msg.content.filter((b): b is ToolCallContentBlock => b.type === "tool_call");
    const uiCalls = toolCalls.filter((call) => call.name === INTERACTIVE_UI_TOOL_NAME);

    if (uiCalls.length === 0) {
      // Standard tool-calling step: its prose stays outside, its reasoning and tools go into
      // the group that follows.
      if (isProseStep(msg)) {
        flushGroup();
        segments.push({ kind: "prose", id: `prose-${msg.id}`, msg });
      }
      pending.push(msg);
      continue;
    }

    // Step contains one or more `render_ui` widgets: emit prose, keep any non-UI tool calls
    // in the preceding tool group, then surface each widget directly in the outer transcript.
    const otherCalls = toolCalls.filter((call) => call.name !== INTERACTIVE_UI_TOOL_NAME);
    const hasThinking = msg.content.some(
      (b) => b.type === "thinking" && b.thinking.trim().length > 0,
    );

    if (isProseStep(msg)) {
      flushGroup();
      segments.push({ kind: "prose", id: `prose-${msg.id}`, msg });
    }

    if (otherCalls.length > 0 || (hasThinking && !isProseStep(msg))) {
      pending.push({
        ...msg,
        content: msg.content.filter(
          (b) => b.type !== "tool_call" || b.name !== INTERACTIVE_UI_TOOL_NAME,
        ),
      });
    }

    flushGroup();
    for (const call of uiCalls) {
      segments.push({
        kind: "interactive_ui",
        id: `ui-${call.id}`,
        msg,
        call,
      });
    }
  }
  flushGroup();

  // Fold every group once the turn is over; while running, keep the newest one
  // open so the live step is visible without a manual click.
  const groupIndices: number[] = [];
  segments.forEach((seg, i) => {
    if (seg.kind === "tool_group") groupIndices.push(i);
  });
  const lastGroupIndex = groupIndices[groupIndices.length - 1];
  for (const i of groupIndices) {
    const seg = segments[i];
    if (seg?.kind !== "tool_group") continue;
    seg.collapsedByDefault = !isRunning || i !== lastGroupIndex;
  }

  return segments;
}
