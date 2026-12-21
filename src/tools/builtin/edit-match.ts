export type LineEnding = "\r\n" | "\n" | "\r";

export type TextEditResult =
  | {
      ok: true;
      content: string;
      replacements: number;
      lineEndingAdapted: boolean;
    }
  | {
      ok: false;
      reason: "not_found";
    }
  | {
      ok: false;
      reason: "multiple_matches";
      occurrences: number;
    };

/**
 * Detects the dominant line ending in `text`, or `undefined` if no line breaks exist.
 */
export function detectLineEnding(text: string): LineEnding | undefined {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\r") {
      if (text[i + 1] === "\n") {
        crlf++;
        i++;
      } else {
        cr++;
      }
    } else if (ch === "\n") {
      lf++;
    }
  }
  if (crlf === 0 && lf === 0 && cr === 0) return undefined;
  if (crlf >= lf && crlf >= cr) return "\r\n";
  if (lf >= cr) return "\n";
  return "\r";
}

/** Normalizes `\r\n` and standalone `\r` line endings to `\n`. */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n|\r/g, "\n");
}

/** Converts all line endings in `text` to `eol`. */
export function applyLineEnding(text: string, eol: LineEnding): string {
  const normalized = normalizeLineEndings(text);
  return eol === "\n" ? normalized : normalized.replace(/\n/g, eol);
}

function findNonOverlappingRanges(haystack: string, needle: string): Array<[number, number]> {
  if (!needle) return [];
  const ranges: Array<[number, number]> = [];
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    ranges.push([idx, idx + needle.length]);
    pos = idx + needle.length;
  }
  return ranges;
}

function normalizeWithIndexMap(text: string): { normalized: string; origStartMap: number[] } {
  const chars: string[] = [];
  const origStartMap: number[] = [];
  for (let i = 0; i < text.length; i++) {
    origStartMap.push(i);
    const ch = text[i] ?? "";
    if (ch === "\r") {
      chars.push("\n");
      if (text[i + 1] === "\n") {
        i++;
      }
    } else {
      chars.push(ch);
    }
  }
  origStartMap.push(text.length);
  return { normalized: chars.join(""), origStartMap };
}

function spliceRanges(
  content: string,
  ranges: Array<[number, number]>,
  getReplacement: (start: number, end: number) => string,
): string {
  if (ranges.length === 0) return content;
  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    parts.push(content.slice(cursor, start));
    parts.push(getReplacement(start, end));
    cursor = end;
  }
  parts.push(content.slice(cursor));
  return parts.join("");
}

/**
 * Applies a substring replacement with cross-platform line-ending compatibility:
 * 1. Tries exact substring matching first.
 *    - When `oldText` itself contains no line breaks, `newText` uses bare `\n`, and the file
 *      uses `\r\n` (or `\r`), `newText` is adapted to the file's dominant line ending to avoid
 *      introducing mixed line endings.
 *    - When `oldText` contains explicit line breaks and matches verbatim, `newText` is applied
 *      verbatim so intentional EOL conversions remain possible.
 * 2. If exact matching finds 0 occurrences, falls back to line-ending-normalized matching
 *    (`\r\n` / `\r` / `\n` treated as equivalent), maps each matched range back to the original
 *    file indices, and adapts `newText` to the matched region's (or file's) line ending without
 *    modifying untouched lines.
 */
export function applyTextEdit(
  content: string,
  oldText: string,
  newText: string,
  replaceAll = false,
): TextEditResult {
  if (!oldText) {
    return { ok: false, reason: "not_found" };
  }

  const exactRanges = findNonOverlappingRanges(content, oldText);
  if (exactRanges.length > 0) {
    if (exactRanges.length > 1 && !replaceAll) {
      return { ok: false, reason: "multiple_matches", occurrences: exactRanges.length };
    }
    const targets = replaceAll ? exactRanges : exactRanges.slice(0, 1);
    const oldHasNewline = /[\r\n]/.test(oldText);
    const fileEol = detectLineEnding(content);
    let replacement = newText;
    let lineEndingAdapted = false;
    if (
      !oldHasNewline &&
      fileEol &&
      fileEol !== "\n" &&
      newText.includes("\n") &&
      !newText.includes("\r")
    ) {
      replacement = applyLineEnding(newText, fileEol);
      lineEndingAdapted = true;
    }
    const updated = spliceRanges(content, targets, () => replacement);
    return {
      ok: true,
      content: updated,
      replacements: targets.length,
      lineEndingAdapted,
    };
  }

  // Fallback: line-ending-agnostic match
  const normalizedOld = normalizeLineEndings(oldText);
  if (!normalizedOld) {
    return { ok: false, reason: "not_found" };
  }

  const { normalized, origStartMap } = normalizeWithIndexMap(content);
  const normRanges = findNonOverlappingRanges(normalized, normalizedOld);
  if (normRanges.length === 0) {
    return { ok: false, reason: "not_found" };
  }
  if (normRanges.length > 1 && !replaceAll) {
    return { ok: false, reason: "multiple_matches", occurrences: normRanges.length };
  }

  const selectedNormRanges = replaceAll ? normRanges : normRanges.slice(0, 1);
  const origRanges: Array<[number, number]> = selectedNormRanges.map(([ns, ne]) => [
    origStartMap[ns] ?? 0,
    origStartMap[ne] ?? content.length,
  ]);
  const fileEol = detectLineEnding(content) ?? "\n";

  const updated = spliceRanges(content, origRanges, (start, end) => {
    const matchedSlice = content.slice(start, end);
    const targetEol = detectLineEnding(matchedSlice) ?? fileEol;
    return applyLineEnding(newText, targetEol);
  });

  return {
    ok: true,
    content: updated,
    replacements: origRanges.length,
    lineEndingAdapted: true,
  };
}
