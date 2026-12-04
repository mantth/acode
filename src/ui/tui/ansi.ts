const useColor =
  process.stdout.isTTY === true && !process.env.NO_COLOR && process.env.TERM !== "dumb";

function wrap(code: string, reset: string): (text: string) => string {
  return (text: string) => (useColor ? `\x1b[${code}m${text}\x1b[${reset}m` : text);
}

export const ansi = {
  bold: wrap("1", "22"),
  dim: wrap("2", "22"),
  italic: wrap("3", "23"),
  red: wrap("31", "39"),
  green: wrap("32", "39"),
  yellow: wrap("33", "39"),
  blue: wrap("34", "39"),
  magenta: wrap("35", "39"),
  cyan: wrap("36", "39"),
  gray: wrap("90", "39"),
};

export function horizontalRule(width = Math.min(process.stdout.columns || 80, 96)): string {
  return ansi.gray("─".repeat(Math.max(20, width)));
}

export function truncateInline(text: string, maxLen = 120): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}
