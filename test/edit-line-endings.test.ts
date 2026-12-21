import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildToolApprovalDiff } from "../src/core/diff.js";
import type { ToolExecutionContext } from "../src/core/types.js";
import { applyTextEdit, detectLineEnding } from "../src/tools/builtin/edit-match.js";
import { createBuiltinTools } from "../src/tools/builtin/index.js";

function getEditTool() {
  const tool = createBuiltinTools().find((t) => t.name === "edit");
  if (!tool) throw new Error("builtin edit tool not found");
  return tool;
}

function makeCtx(workspaceRoot: string): ToolExecutionContext {
  return {
    workspaceId: "ws-eol-test",
    workspaceRoot,
    sessionId: "sess-eol-test",
    scratchDir: join(workspaceRoot, ".scratch"),
    signal: new AbortController().signal,
  };
}

describe("edit tool cross-platform line-ending compatibility", () => {
  it("matches LF oldText against a CRLF file and preserves CRLF line endings", () => {
    const content = "function greet() {\r\n  const a = 1;\r\n  return a;\r\n}\r\n";
    const result = applyTextEdit(
      content,
      "  const a = 1;\n  return a;",
      "  const a = 2;\n  return a + 1;",
    );

    expect(result).toEqual({
      ok: true,
      content: "function greet() {\r\n  const a = 2;\r\n  return a + 1;\r\n}\r\n",
      replacements: 1,
      lineEndingAdapted: true,
    });
  });

  it("matches CRLF oldText against an LF file and preserves LF line endings", () => {
    const content = "line1\nline2\nline3\n";
    const result = applyTextEdit(content, "line1\r\nline2", "first\r\nsecond");

    expect(result).toEqual({
      ok: true,
      content: "first\nsecond\nline3\n",
      replacements: 1,
      lineEndingAdapted: true,
    });
  });

  it("supports legacy CR (\\r) files and preserves CR line endings", () => {
    const content = "alpha\rbeta\rgamma\r";
    const result = applyTextEdit(content, "alpha\nbeta", "one\ntwo");

    expect(result).toEqual({
      ok: true,
      content: "one\rtwo\rgamma\r",
      replacements: 1,
      lineEndingAdapted: true,
    });
  });

  it("preserves untouched lines in mixed line-ending files", () => {
    const content = "lf-1\nlf-2\ncrlf-1\r\ncrlf-2\r\n";
    const result = applyTextEdit(content, "crlf-1\ncrlf-2", "updated-1\nupdated-2");

    expect(result).toEqual({
      ok: true,
      content: "lf-1\nlf-2\nupdated-1\r\nupdated-2\r\n",
      replacements: 1,
      lineEndingAdapted: true,
    });
  });

  it("adapts multi-line LF newText to CRLF when exact-matching a single line in a CRLF file", () => {
    const content = "const a = 1;\r\nconst b = 2;\r\n";
    const result = applyTextEdit(content, "const a = 1;", "const a = 1;\nconst a2 = 10;");

    expect(result).toEqual({
      ok: true,
      content: "const a = 1;\r\nconst a2 = 10;\r\nconst b = 2;\r\n",
      replacements: 1,
      lineEndingAdapted: true,
    });
  });

  it("allows explicit EOL conversion when exact CRLF oldText matches verbatim", () => {
    const content = "a\r\nb\r\n";
    const result = applyTextEdit(content, "a\r\nb", "a\nb");

    expect(result).toEqual({
      ok: true,
      content: "a\nb\r\n",
      replacements: 1,
      lineEndingAdapted: false,
    });
  });

  it("supports replaceAll and reports multiple_matches when replaceAll is false", () => {
    const content = "foo\r\nbar\r\nfoo\r\nbar\r\n";

    const ambiguous = applyTextEdit(content, "foo\nbar", "baz\nqux", false);
    expect(ambiguous).toEqual({
      ok: false,
      reason: "multiple_matches",
      occurrences: 2,
    });

    const all = applyTextEdit(content, "foo\nbar", "baz\nqux", true);
    expect(all).toEqual({
      ok: true,
      content: "baz\r\nqux\r\nbaz\r\nqux\r\n",
      replacements: 2,
      lineEndingAdapted: true,
    });
  });

  it("does not misinterpret $-patterns in newText", () => {
    const content = "const price = 1;\r\nconst next = 2;\r\n";
    const result = applyTextEdit(
      content,
      "const price = 1;\nconst next = 2;",
      'const price = "$& $$ $1";\nconst next = 3;',
    );

    expect(result).toEqual({
      ok: true,
      content: 'const price = "$& $$ $1";\r\nconst next = 3;\r\n',
      replacements: 1,
      lineEndingAdapted: true,
    });
  });

  it("executes builtin edit tool and approval diff preview on CRLF files with LF oldText", async () => {
    const wsRoot = mkdtempSync(join(tmpdir(), "acode-edit-eol-"));
    try {
      const target = join(wsRoot, "win.ts");
      writeFileSync(target, "const x = 1;\r\nconst y = 2;\r\n", "utf8");

      const diff = buildToolApprovalDiff(
        "edit",
        {
          path: "win.ts",
          oldText: "const x = 1;\nconst y = 2;",
          newText: "const x = 10;\nconst y = 20;",
        },
        wsRoot,
      );
      expect(diff).toContain("-const x = 1;");
      expect(diff).toContain("+const x = 10;");

      const editTool = getEditTool();
      const res = await editTool.execute(
        {
          path: "win.ts",
          oldText: "const x = 1;\nconst y = 2;",
          newText: "const x = 10;\nconst y = 20;",
        },
        makeCtx(wsRoot),
      );
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain("Updated win.ts (1 replacement)");

      const after = readFileSync(target, "utf8");
      expect(after).toBe("const x = 10;\r\nconst y = 20;\r\n");
      expect(detectLineEnding(after)).toBe("\r\n");
    } finally {
      rmSync(wsRoot, { recursive: true, force: true });
    }
  });
});
