import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildToolApprovalDiff } from "../src/core/diff.js";
import type { ToolExecutionContext } from "../src/core/types.js";
import { createBuiltinTools } from "../src/tools/builtin/index.js";

function getWriteTool() {
  const tool = createBuiltinTools().find((t) => t.name === "write");
  if (!tool) throw new Error("builtin write tool not found");
  return tool;
}

function makeCtx(workspaceRoot: string): ToolExecutionContext {
  return {
    workspaceId: "ws-write-append",
    workspaceRoot,
    sessionId: "sess-write-append",
    scratchDir: join(workspaceRoot, ".scratch"),
    signal: new AbortController().signal,
  };
}

describe("builtin write tool append mode", () => {
  it("creates, appends chunks, overwrites by default, and builds accurate approval diffs", async () => {
    const wsRoot = mkdtempSync(join(tmpdir(), "acode-write-append-"));
    try {
      const writeTool = getWriteTool();
      const ctx = makeCtx(wsRoot);

      // 1. append: true creates parent dirs and file if missing
      const first = await writeTool.execute(
        { path: "ui/part.html", content: "<div>Part 1</div>\n", append: true },
        ctx,
      );
      expect(first.isError).toBeFalsy();
      expect(first.content).toContain("Appended");
      expect(readFileSync(join(wsRoot, "ui/part.html"), "utf8")).toBe("<div>Part 1</div>\n");

      // 2. Approval preview diff for append: true shows only additions, not deletions of existing lines
      const appendDiff = buildToolApprovalDiff(
        "write",
        { path: "ui/part.html", content: "<div>Part 2</div>\n", append: true },
        wsRoot,
      );
      expect(appendDiff).toContain("+<div>Part 2</div>");
      expect(appendDiff).not.toContain("-<div>Part 1</div>");

      // 3. append: true appends to existing content
      const second = await writeTool.execute(
        { path: "ui/part.html", content: "<div>Part 2</div>\n", append: true },
        ctx,
      );
      expect(second.isError).toBeFalsy();
      expect(second.content).toContain("total 36 bytes");
      expect(readFileSync(join(wsRoot, "ui/part.html"), "utf8")).toBe(
        "<div>Part 1</div>\n<div>Part 2</div>\n",
      );

      // 4. Default (append omitted/false) overwrites the file
      const overwrite = await writeTool.execute(
        { path: "ui/part.html", content: "<div>Reset</div>\n" },
        ctx,
      );
      expect(overwrite.isError).toBeFalsy();
      expect(overwrite.content).toContain("Wrote");
      expect(readFileSync(join(wsRoot, "ui/part.html"), "utf8")).toBe("<div>Reset</div>\n");
    } finally {
      rmSync(wsRoot, { recursive: true, force: true });
    }
  });
});
