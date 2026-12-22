import { describe, expect, it } from "vitest";
import type { AgentMessage } from "../ui/gui/src/types.js";
import {
  buildRenderSegments,
  countFailedToolCalls,
  hasToolCalls,
  isProseStep,
  messageNarration,
  tallyToolCalls,
} from "../ui/gui/src/utils/render-segments.js";

const base = { provider: "openai", model: "gpt-4o", createdAt: "2026-01-01T00:00:00.000Z" };

function userMsg(id: string, text: string): AgentMessage {
  return {
    ...base,
    id,
    role: "user",
    content: [{ type: "text", text }],
  } as AgentMessage;
}

function toolStep(id: string, toolName: string): AgentMessage {
  return {
    ...base,
    id,
    role: "assistant",
    content: [{ type: "tool_call", id: `call-${id}`, name: toolName, arguments: { path: "x" } }],
  } as AgentMessage;
}

function toolResult(id: string): AgentMessage {
  return {
    ...base,
    id: `t-${id}`,
    role: "tool",
    content: [{ type: "tool_result", toolCallId: `call-${id}`, toolName: "x", content: "ok" }],
  } as AgentMessage;
}

function assistantText(id: string, text: string): AgentMessage {
  return {
    ...base,
    id,
    role: "assistant",
    content: [{ type: "text", text }],
  } as AgentMessage;
}

function groups(segments: ReturnType<typeof buildRenderSegments>) {
  return segments.flatMap((seg) => (seg.kind === "tool_group" ? [seg] : []));
}

/** The transcript shape as a compact string, e.g. "user,prose,group(2),message". */
function shape(segments: ReturnType<typeof buildRenderSegments>): string {
  return segments
    .map((seg) => {
      if (seg.kind === "tool_group") return `group(${seg.steps.length})`;
      if (seg.kind === "prose") return `prose:${seg.msg.id}`;
      if (seg.kind === "interactive_ui") return `ui:${seg.call.id}`;
      return `message:${seg.msg.id}`;
    })
    .join(" ");
}

/** A tool-calling step that also carries prose. */
function proseToolStep(id: string, toolName: string, text: string): AgentMessage {
  return {
    ...base,
    id,
    role: "assistant",
    content: [
      { type: "text", text },
      { type: "tool_call", id: `call-${id}`, name: toolName, arguments: {} },
    ],
  } as AgentMessage;
}

describe("message list render segments", () => {
  it("merges consecutive tool steps between two prose steps into ONE group", () => {
    const segments = buildRenderSegments(
      [
        userMsg("u1", "go"),
        toolStep("s1", "read_file"),
        toolResult("s1"),
        toolStep("s2", "bash"),
        toolResult("s2"),
        toolStep("s3", "grep"),
        toolResult("s3"),
        assistantText("end", "done"),
      ],
      false,
    );

    expect(shape(segments)).toBe("message:u1 group(3) message:end");
    expect(groups(segments)[0]?.steps.map((s) => s.id)).toEqual(["s1", "s2", "s3"]);
  });

  it("keeps assistant prose in the outer layer and starts a new group after it", () => {
    const segments = buildRenderSegments(
      [
        userMsg("u1", "go"),
        toolStep("s1", "read_file"),
        toolResult("s1"),
        assistantText("n1", "looking around"),
        toolStep("s2", "bash"),
        toolResult("s2"),
        assistantText("answer", "all done"),
      ],
      false,
    );

    // Prose n1 is NOT folded; the tool runs on each side of it form separate groups.
    expect(shape(segments)).toBe("message:u1 group(1) message:n1 group(1) message:answer");
    expect(groups(segments).map((g) => g.steps.map((s) => s.id))).toEqual([["s1"], ["s2"]]);
  });

  it("renders a tool-calling step's prose outside and its tools inside the group", () => {
    const segments = buildRenderSegments(
      [userMsg("u1", "go"), proseToolStep("p1", "bash", "Let me check.")],
      false,
    );

    expect(shape(segments)).toBe("message:u1 prose:p1 group(1)");
    // The prose step still feeds the group so its tool call is reachable.
    expect(groups(segments)[0]?.steps.map((s) => s.id)).toEqual(["p1"]);
  });

  it("collapses every group once the turn finished", () => {
    const segments = buildRenderSegments(
      [
        userMsg("u1", "go"),
        toolStep("s1", "read_file"),
        assistantText("n1", "mid prose"),
        toolStep("s2", "bash"),
      ],
      false,
    );
    expect(groups(segments).every((g) => g.collapsedByDefault)).toBe(true);
  });

  it("keeps only the newest group expanded while the turn is running", () => {
    const segments = buildRenderSegments(
      [
        userMsg("u1", "go"),
        toolStep("s1", "read_file"),
        assistantText("n1", "mid prose"),
        toolStep("s2", "bash"),
      ],
      true,
    );
    expect(groups(segments).map((g) => g.collapsedByDefault)).toEqual([true, false]);
  });

  it("scopes groups to each turn", () => {
    const segments = buildRenderSegments(
      [
        userMsg("u1", "first"),
        toolStep("s1", "bash"),
        assistantText("a1", "first answer"),
        userMsg("u2", "second"),
        toolStep("s2", "bash"),
        assistantText("a2", "second answer"),
      ],
      false,
    );
    expect(groups(segments).map((g) => g.steps.map((s) => s.id))).toEqual([["s1"], ["s2"]]);
  });

  it("emits no group for a plain assistant answer", () => {
    const segments = buildRenderSegments(
      [userMsg("u1", "go"), assistantText("a1", "hello")],
      false,
    );
    expect(shape(segments)).toBe("message:u1 message:a1");
    expect(groups(segments)).toHaveLength(0);
  });

  it("surfaces render_ui tool calls as outer interactive_ui segments outside tool groups", () => {
    const mixedStep: AgentMessage = {
      ...base,
      id: "m1",
      role: "assistant",
      content: [
        { type: "text", text: "Here is a chart:" },
        { type: "tool_call", id: "call-read", name: "read", arguments: { path: "data.json" } },
        {
          type: "tool_call",
          id: "call-ui",
          name: "render_ui",
          arguments: { title: "Chart", html: "<svg/>" },
        },
      ],
    } as AgentMessage;

    const segments = buildRenderSegments(
      [
        userMsg("u1", "show chart"),
        toolStep("s1", "bash"),
        mixedStep,
        toolStep("u_only", "render_ui"),
        assistantText("done", "All set."),
      ],
      false,
    );

    expect(shape(segments)).toBe(
      "message:u1 group(1) prose:m1 group(1) ui:call-ui ui:call-u_only message:done",
    );
    expect(groups(segments)).toHaveLength(2);
  });

  it("detects tool calls and prose independently", () => {
    expect(hasToolCalls(assistantText("a1", "hello"))).toBe(false);
    expect(hasToolCalls(toolStep("s1", "bash"))).toBe(true);
    expect(messageNarration(assistantText("a1", "hello"))).toBe("hello");
    expect(isProseStep(assistantText("a1", "hello"))).toBe(true);
    expect(isProseStep(toolStep("s1", "bash"))).toBe(false);
  });
});

describe("tool call tally", () => {
  const call = (id: string, name: string) => ({
    type: "tool_call" as const,
    id,
    name,
    arguments: {},
  });

  it("counts calls per tool name, preserving first-seen order", () => {
    expect(
      tallyToolCalls([call("1", "read_file"), call("2", "bash"), call("3", "read_file")]),
    ).toEqual([
      { name: "read_file", count: 2 },
      { name: "bash", count: 1 },
    ]);
  });

  it("returns an empty tally when a step has no tool calls", () => {
    expect(tallyToolCalls([])).toEqual([]);
  });

  it("counts failures from persisted results and live error status", () => {
    const results = new Map([
      [
        "1",
        {
          type: "tool_result" as const,
          toolCallId: "1",
          toolName: "bash",
          content: "",
          isError: true,
        },
      ],
    ]);
    expect(
      countFailedToolCalls([call("1", "bash"), call("2", "bash")], results, new Set(["2"])),
    ).toBe(2);
  });
});
