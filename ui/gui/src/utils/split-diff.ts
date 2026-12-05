export type SplitCellKind = "context" | "add" | "del" | "empty";

export interface SplitDiffRow {
  key: string;
  isHunk?: boolean;
  hunkText?: string;
  oldLineNo: number | null;
  oldText: string;
  oldKind: SplitCellKind;
  newLineNo: number | null;
  newText: string;
  newKind: SplitCellKind;
}

const HUNK_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

/**
 * Parses a unified diff string into paired side-by-side rows for split diff rendering.
 */
export function parseSplitDiff(unifiedDiff: string): SplitDiffRow[] {
  const rawLines = unifiedDiff.split("\n");
  const rows: SplitDiffRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  let rowSeq = 0;

  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i] ?? "";

    // Skip file header metadata lines
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ")
    ) {
      i++;
      continue;
    }

    if (line.startsWith("@@")) {
      const m = HUNK_RE.exec(line);
      if (m) {
        oldLine = Number.parseInt(m[1] ?? "1", 10);
        newLine = Number.parseInt(m[2] ?? "1", 10);
      }
      rows.push({
        key: `hunk-${rowSeq++}`,
        isHunk: true,
        hunkText: line,
        oldLineNo: null,
        oldText: "",
        oldKind: "empty",
        newLineNo: null,
        newText: "",
        newKind: "empty",
      });
      i++;
      continue;
    }

    if (line.startsWith("-") || line.startsWith("+")) {
      const dels: Array<{ lineNo: number; text: string }> = [];
      const adds: Array<{ lineNo: number; text: string }> = [];

      while (i < rawLines.length) {
        const cur = rawLines[i] ?? "";
        if (cur.startsWith("-") && !cur.startsWith("--- ")) {
          dels.push({ lineNo: oldLine++, text: cur.slice(1) });
          i++;
        } else if (cur.startsWith("+") && !cur.startsWith("+++ ")) {
          adds.push({ lineNo: newLine++, text: cur.slice(1) });
          i++;
        } else {
          break;
        }
      }

      const maxLen = Math.max(dels.length, adds.length);
      for (let j = 0; j < maxLen; j++) {
        const d = dels[j];
        const a = adds[j];
        rows.push({
          key: `chg-${rowSeq++}`,
          oldLineNo: d ? d.lineNo : null,
          oldText: d ? d.text : "",
          oldKind: d ? "del" : "empty",
          newLineNo: a ? a.lineNo : null,
          newText: a ? a.text : "",
          newKind: a ? "add" : "empty",
        });
      }
      continue;
    }

    if (line.startsWith("\\ No newline")) {
      i++;
      continue;
    }

    // Context line (starts with space or plain)
    const text = line.startsWith(" ") ? line.slice(1) : line;
    if (i === rawLines.length - 1 && text === "") {
      i++;
      continue;
    }
    rows.push({
      key: `ctx-${rowSeq++}`,
      oldLineNo: oldLine > 0 ? oldLine++ : null,
      oldText: text,
      oldKind: "context",
      newLineNo: newLine > 0 ? newLine++ : null,
      newText: text,
      newKind: "context",
    });
    i++;
  }

  return rows;
}
