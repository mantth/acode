import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { applyTextEdit } from "../tools/builtin/edit-match.js";

interface DiffOp {
  type: "equal" | "delete" | "insert";
  line: string;
}

/**
 * Computes a compact line-level LCS diff between two line arrays.
 * Falls back to full delete/insert when input is very large to keep approval UI instant.
 */
function diffLines(beforeLines: string[], afterLines: string[]): DiffOp[] {
  const m = beforeLines.length;
  const n = afterLines.length;

  // Guard against O(m*n) blowup on huge files (> 800x800)
  if (m * n > 640_000) {
    return [
      ...beforeLines.map((line): DiffOp => ({ type: "delete", line })),
      ...afterLines.map((line): DiffOp => ({ type: "insert", line })),
    ];
  }

  // Trim common prefix & suffix first for speed
  let prefix = 0;
  while (prefix < m && prefix < n && beforeLines[prefix] === afterLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < m - prefix &&
    suffix < n - prefix &&
    beforeLines[m - 1 - suffix] === afterLines[n - 1 - suffix]
  ) {
    suffix++;
  }

  const a = beforeLines.slice(prefix, m - suffix);
  const b = afterLines.slice(prefix, n - suffix);
  const am = a.length;
  const bn = b.length;

  const dp: Uint32Array[] = Array.from({ length: am + 1 }, () => new Uint32Array(bn + 1));
  for (let i = am - 1; i >= 0; i--) {
    const row = dp[i];
    const nextRow = dp[i + 1];
    if (!row || !nextRow) continue;
    for (let j = bn - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        row[j] = (nextRow[j + 1] ?? 0) + 1;
      } else {
        row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
      }
    }
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: "equal", line: beforeLines[i] ?? "" });
  }

  let i = 0;
  let j = 0;
  while (i < am && j < bn) {
    if (a[i] === b[j]) {
      ops.push({ type: "equal", line: a[i] ?? "" });
      i++;
      j++;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      ops.push({ type: "delete", line: a[i] ?? "" });
      i++;
    } else {
      ops.push({ type: "insert", line: b[j] ?? "" });
      j++;
    }
  }
  while (i < am) {
    ops.push({ type: "delete", line: a[i++] ?? "" });
  }
  while (j < bn) {
    ops.push({ type: "insert", line: b[j++] ?? "" });
  }

  for (let k = m - suffix; k < m; k++) {
    ops.push({ type: "equal", line: beforeLines[k] ?? "" });
  }

  return ops;
}

/**
 * Generates a unified diff string with 3 lines of context and a configurable max line limit.
 */
export function generateUnifiedDiff(
  before: string,
  after: string,
  displayPath: string,
  options: { contextLines?: number; maxLines?: number } = {},
): string {
  const contextLines = options.contextLines ?? 3;
  const maxLines = options.maxLines ?? 80;

  if (before === after) {
    return `--- a/${displayPath}\n+++ b/${displayPath}\n(no changes)`;
  }

  const beforeLines = before === "" ? [] : before.replace(/\r\n/g, "\n").split("\n");
  const afterLines = after === "" ? [] : after.replace(/\r\n/g, "\n").split("\n");
  const ops = diffLines(beforeLines, afterLines);

  // Identify indices of changed ops
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]?.type !== "equal") {
      changedIndices.push(idx);
    }
  }
  if (changedIndices.length === 0) {
    return `--- a/${displayPath}\n+++ b/${displayPath}\n(no changes)`;
  }

  // Group changed indices into hunks with surrounding context
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const out: string[] = [`--- a/${displayPath}`, `+++ b/${displayPath}`];

  for (const hunk of hunks) {
    // Compute 1-based line numbers at hunk.start
    let oldLine = 1;
    let newLine = 1;
    for (let k = 0; k < hunk.start; k++) {
      const op = ops[k];
      if (!op) continue;
      if (op.type === "equal") {
        oldLine++;
        newLine++;
      } else if (op.type === "delete") {
        oldLine++;
      } else {
        newLine++;
      }
    }

    let oldCount = 0;
    let newCount = 0;
    const hunkBody: string[] = [];
    for (let k = hunk.start; k <= hunk.end; k++) {
      const op = ops[k];
      if (!op) continue;
      if (op.type === "equal") {
        oldCount++;
        newCount++;
        hunkBody.push(` ${op.line}`);
      } else if (op.type === "delete") {
        oldCount++;
        hunkBody.push(`-${op.line}`);
      } else {
        newCount++;
        hunkBody.push(`+${op.line}`);
      }
    }

    out.push(`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`);
    out.push(...hunkBody);
  }

  if (out.length > maxLines) {
    const omitted = out.length - maxLines;
    return [...out.slice(0, maxLines), `... (${omitted} more diff lines omitted)`].join("\n");
  }

  return out.join("\n");
}

/**
 * Builds an approval preview diff for `write` and `edit` tool calls.
 * Returns undefined for other tools or when arguments are incomplete.
 */
export function buildToolApprovalDiff(
  toolName: string,
  args: Record<string, unknown>,
  workspaceRoot: string,
): string | undefined {
  if (toolName !== "write" && toolName !== "edit") return undefined;

  const rawPath = typeof args.path === "string" ? args.path.trim() : "";
  if (!rawPath) return undefined;

  const absPath = resolve(workspaceRoot, rawPath);
  const rel = relative(workspaceRoot, absPath);
  const displayPath = rel && !rel.startsWith("..") ? rel : absPath;

  const before = existsSync(absPath) ? readFileSync(absPath, "utf8") : "";

  if (toolName === "write") {
    const content = typeof args.content === "string" ? args.content : "";
    const after = args.append === true ? `${before}${content}` : content;
    return generateUnifiedDiff(before, after, displayPath);
  }

  // edit tool
  const oldText = typeof args.oldText === "string" ? args.oldText : "";
  const newText = typeof args.newText === "string" ? args.newText : "";
  if (!oldText) return undefined;

  const replaceAll = args.replaceAll === true;
  const result = applyTextEdit(before, oldText, newText, replaceAll);
  if (!result.ok) return undefined;
  return generateUnifiedDiff(before, result.content, displayPath);
}
