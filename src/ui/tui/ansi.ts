const defaultUseColor =
  process.stdout.isTTY === true && !process.env.NO_COLOR && process.env.TERM !== "dumb";

export interface AnsiStyler {
  bold(text: string): string;
  dim(text: string): string;
  italic(text: string): string;
  underline(text: string): string;
  strikethrough(text: string): string;
  red(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  blue(text: string): string;
  magenta(text: string): string;
  cyan(text: string): string;
  brightCyan(text: string): string;
  gray(text: string): string;
}

export function createAnsi(enabled: boolean): AnsiStyler {
  const wrap = (code: string, reset: string) => (text: string) =>
    enabled ? `\x1b[${code}m${text}\x1b[${reset}m` : text;

  return {
    bold: wrap("1", "22"),
    dim: wrap("2", "22"),
    italic: wrap("3", "23"),
    underline: wrap("4", "24"),
    strikethrough: wrap("9", "29"),
    red: wrap("31", "39"),
    green: wrap("32", "39"),
    yellow: wrap("33", "39"),
    blue: wrap("34", "39"),
    magenta: wrap("35", "39"),
    cyan: wrap("36", "39"),
    brightCyan: wrap("96", "39"),
    gray: wrap("90", "39"),
  };
}

export const ansi: AnsiStyler = createAnsi(defaultUseColor);

// Matches standard CSI ANSI escape sequences (e.g. colors, cursor movement)
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI escape stripper
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    code === 0x2329 ||
    code === 0x232a ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

/**
 * Computes terminal display width in columns, stripping ANSI escapes and counting
 * CJK / full-width / emoji characters as 2 columns.
 */
export function displayWidth(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    width += isWideCodePoint(code) ? 2 : 1;
  }
  return width;
}

/**
 * Truncates plain text to fit strictly within `maxCols` visual terminal columns.
 */
export function truncateDisplayWidth(text: string, maxCols: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (maxCols <= 0) return "";
  if (displayWidth(singleLine) <= maxCols) return singleLine;
  if (maxCols === 1) return "…";

  let out = "";
  let used = 0;
  const target = maxCols - 1;
  for (const ch of singleLine) {
    const code = ch.codePointAt(0) ?? 0;
    const w = isWideCodePoint(code) ? 2 : 1;
    if (used + w > target) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

/**
 * Pads plain text on the right to a target visual column width.
 */
export function padEndDisplayWidth(text: string, targetCols: number): string {
  const w = displayWidth(text);
  if (w >= targetCols) return text;
  return `${text}${" ".repeat(targetCols - w)}`;
}

export function horizontalRule(width = Math.min(process.stdout.columns || 80, 96)): string {
  return ansi.gray("─".repeat(Math.max(16, width)));
}

export function truncateInline(text: string, maxLen = 120): string {
  return truncateDisplayWidth(text, maxLen);
}
