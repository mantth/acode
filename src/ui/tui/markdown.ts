import {
  type AnsiStyler,
  createAnsi,
  ansi as defaultAnsi,
  displayWidth,
  padEndDisplayWidth,
  truncateDisplayWidth,
} from "./ansi.js";

const CODE_KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "def",
  "default",
  "defer",
  "elif",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "fn",
  "for",
  "from",
  "func",
  "function",
  "go",
  "if",
  "impl",
  "import",
  "in",
  "interface",
  "let",
  "match",
  "mut",
  "new",
  "nil",
  "null",
  "package",
  "private",
  "protected",
  "pub",
  "public",
  "readonly",
  "return",
  "static",
  "struct",
  "switch",
  "throw",
  "trait",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "use",
  "var",
  "void",
  "while",
  "yield",
]);

function highlightCodeLine(line: string, styler: AnsiStyler): string {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("-- ")) {
    return styler.gray(line);
  }

  const tokenRe =
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/.*$|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

  let out = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null = tokenRe.exec(line);
  while (match !== null) {
    if (match.index > lastIndex) {
      out += line.slice(lastIndex, match.index);
    }
    const token = match[0];
    if (token.startsWith("//")) {
      out += styler.gray(token);
    } else if (token.startsWith('"') || token.startsWith("'") || token.startsWith("`")) {
      out += styler.green(token);
    } else if (/^\d/.test(token)) {
      out += styler.yellow(token);
    } else if (CODE_KEYWORDS.has(token)) {
      out += styler.magenta(token);
    } else {
      out += token;
    }
    lastIndex = match.index + token.length;
    match = tokenRe.exec(line);
  }

  if (lastIndex < line.length) {
    out += line.slice(lastIndex);
  }
  return out;
}

/**
 * Formats inline Markdown tokens (`code`, **bold**, *italic*, ~~strike~~, [label](url))
 * using theme-agnostic ANSI foreground/text styles safe on both light and dark terminals.
 */
export function formatInlineMarkdown(text: string, styler: AnsiStyler = defaultAnsi): string {
  const pattern =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|\[([^\]\n]+)\]\(([^)\s]+)\))/g;

  let out = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null = pattern.exec(text);

  while (match !== null) {
    if (match.index > lastIndex) {
      out += text.slice(lastIndex, match.index);
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      out += styler.yellow(token.slice(1, -1));
    } else if (
      (token.startsWith("**") && token.endsWith("**")) ||
      (token.startsWith("__") && token.endsWith("__"))
    ) {
      out += styler.bold(formatInlineMarkdown(token.slice(2, -2), styler));
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      out += styler.strikethrough(styler.dim(token.slice(2, -2)));
    } else if (token.startsWith("*") && token.endsWith("*")) {
      out += styler.italic(token.slice(1, -1));
    } else if (token.startsWith("[") && match[2] && match[3]) {
      out += `${styler.underline(styler.cyan(match[2]))} ${styler.dim(`(${match[3]})`)}`;
    } else {
      out += token;
    }
    lastIndex = match.index + token.length;
    match = pattern.exec(text);
  }

  if (lastIndex < text.length) {
    out += text.slice(lastIndex);
  }
  return out;
}

function isTableRowLine(line: string): boolean {
  const t = line.trim();
  return t.startsWith("|") && t.endsWith("|") && t.length >= 3;
}

function isTableSeparatorLine(line: string): boolean {
  const cells = parseTableCells(line);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function parseTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function renderTable(rows: string[], maxWidth: number, styler: AnsiStyler): string[] {
  const parsedRows = rows.map(parseTableCells);
  const hasSeparator = rows.length >= 2 && isTableSeparatorLine(rows[1] ?? "");
  const dataRows = hasSeparator ? [parsedRows[0] ?? [], ...parsedRows.slice(2)] : parsedRows;
  const colCount = Math.max(...dataRows.map((r) => r.length), 1);

  const normalized = dataRows.map((row) => {
    const out = [...row];
    while (out.length < colCount) out.push("");
    return out;
  });

  // Compute natural column widths
  const colWidths = Array.from({ length: colCount }, (_, colIdx) =>
    Math.max(3, ...normalized.map((r) => displayWidth(r[colIdx] ?? ""))),
  );

  // Shrink widest columns gracefully so the rendered table stays within maxWidth
  const borderOverhead = colCount * 3 + 1;
  const maxContentTotal = Math.max(colCount * 4, maxWidth - borderOverhead);
  let currentTotal = colWidths.reduce((a, b) => a + b, 0);
  while (currentTotal > maxContentTotal) {
    let widestIdx = 0;
    for (let i = 1; i < colWidths.length; i++) {
      if ((colWidths[i] ?? 0) > (colWidths[widestIdx] ?? 0)) {
        widestIdx = i;
      }
    }
    const widest = colWidths[widestIdx] ?? 4;
    if (widest <= 4) break;
    colWidths[widestIdx] = widest - 1;
    currentTotal--;
  }

  const topBorder = styler.gray(`┌${colWidths.map((w) => "─".repeat(w + 2)).join("┬")}┐`);
  const midBorder = styler.gray(`├${colWidths.map((w) => "─".repeat(w + 2)).join("┼")}┤`);
  const botBorder = styler.gray(`└${colWidths.map((w) => "─".repeat(w + 2)).join("┴")}┘`);
  const pipe = styler.gray("│");

  const lines: string[] = [topBorder];
  normalized.forEach((row, rowIdx) => {
    const cells = row.map((cell, colIdx) => {
      const w = colWidths[colIdx] ?? 4;
      const clipped = truncateDisplayWidth(cell, w);
      const padded = padEndDisplayWidth(clipped, w);
      const styled =
        hasSeparator && rowIdx === 0
          ? styler.bold(styler.cyan(padded))
          : formatInlineMarkdown(padded, styler);
      return ` ${styled} `;
    });
    lines.push(`${pipe}${cells.join(pipe)}${pipe}`);
    if (hasSeparator && rowIdx === 0 && normalized.length > 1) {
      lines.push(midBorder);
    }
  });
  lines.push(botBorder);
  return lines;
}

export interface StreamingMarkdownOptions {
  /** Override ANSI color styling (defaults to global TTY color detection) */
  color?: boolean;
  /** Dynamic terminal width provider (defaults to process.stdout.columns || 80) */
  getWidth?: () => number;
}

/**
 * Line-buffered streaming Markdown renderer for terminal TUIs.
 * Renders headings, fenced code blocks with syntax tinting, CJK-aligned tables,
 * blockquotes, task/bullet/ordered lists, horizontal rules, and inline styles.
 */
export class StreamingMarkdownRenderer {
  private readonly styler: AnsiStyler;
  private readonly getWidth: () => number;

  private lineBuffer = "";
  private inCodeBlock = false;
  private pendingTableRows: string[] = [];

  constructor(options: StreamingMarkdownOptions = {}) {
    this.styler = options.color === undefined ? defaultAnsi : createAnsi(options.color);
    this.getWidth =
      options.getWidth ?? (() => Math.max(24, Math.min(process.stdout.columns || 80, 100)));
  }

  reset(): void {
    this.lineBuffer = "";
    this.inCodeBlock = false;
    this.pendingTableRows = [];
  }

  push(delta: string): string {
    if (!delta) return "";
    const normalized = delta.replace(/\r\n/g, "\n");
    this.lineBuffer += normalized;

    const out: string[] = [];
    let nlIdx = this.lineBuffer.indexOf("\n");
    while (nlIdx !== -1) {
      const line = this.lineBuffer.slice(0, nlIdx);
      this.lineBuffer = this.lineBuffer.slice(nlIdx + 1);
      const rendered = this.processCompleteLine(line);
      if (rendered !== null) {
        out.push(`${rendered}\n`);
      }
      nlIdx = this.lineBuffer.indexOf("\n");
    }

    return out.join("");
  }

  flush(): string {
    const out: string[] = [];
    if (this.lineBuffer.length > 0) {
      const line = this.lineBuffer;
      this.lineBuffer = "";
      const rendered = this.processCompleteLine(line);
      if (rendered !== null) {
        out.push(`${rendered}\n`);
      }
    }

    if (this.pendingTableRows.length > 0) {
      out.push(`${this.flushTable()}\n`);
    }

    if (this.inCodeBlock) {
      const width = this.getFrameWidth();
      out.push(`${this.styler.gray(`╰${"─".repeat(Math.max(8, width - 1))}`)}\n`);
      this.inCodeBlock = false;
    }

    return out.join("");
  }

  private getFrameWidth(): number {
    return Math.max(24, Math.min(this.getWidth(), 100));
  }

  private flushTable(): string {
    const rows = this.pendingTableRows;
    this.pendingTableRows = [];
    if (rows.length >= 2 && isTableSeparatorLine(rows[1] ?? "")) {
      return renderTable(rows, this.getFrameWidth(), this.styler).join("\n");
    }
    return rows.map((r) => formatInlineMarkdown(r, this.styler)).join("\n");
  }

  private processCompleteLine(line: string): string | null {
    const width = this.getFrameWidth();

    // Fenced code block open/close
    const fenceMatch = line.match(/^\s*```([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const prefixOut = this.pendingTableRows.length > 0 ? `${this.flushTable()}\n` : "";
      if (!this.inCodeBlock) {
        this.inCodeBlock = true;
        const lang = (fenceMatch[1] ?? "").trim();
        const label = lang ? ` ${lang} ` : "";
        const fillLen = Math.max(4, width - 3 - displayWidth(label));
        const header = label
          ? `${this.styler.gray("╭─")}${this.styler.cyan(this.styler.bold(label))}${this.styler.gray("─".repeat(fillLen))}`
          : this.styler.gray(`╭${"─".repeat(Math.max(8, width - 1))}`);
        return `${prefixOut}${header}`;
      }
      this.inCodeBlock = false;
      return `${prefixOut}${this.styler.gray(`╰${"─".repeat(Math.max(8, width - 1))}`)}`;
    }

    if (this.inCodeBlock) {
      return `${this.styler.gray("│")} ${highlightCodeLine(line, this.styler)}`;
    }

    // Table accumulation
    if (isTableRowLine(line)) {
      this.pendingTableRows.push(line);
      return null;
    }

    let prefixOut = "";
    if (this.pendingTableRows.length > 0) {
      prefixOut = `${this.flushTable()}\n`;
    }

    return `${prefixOut}${this.renderBlockLine(line, width)}`;
  }

  private renderBlockLine(line: string, width: number): string {
    if (!line.trim()) return "";

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      return this.styler.gray("─".repeat(Math.max(16, Math.min(width, 72))));
    }

    // Headings
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch?.[1] && headingMatch[2]) {
      const level = headingMatch[1].length;
      const content = formatInlineMarkdown(headingMatch[2].trim(), this.styler);
      if (level === 1) {
        return `${this.styler.brightCyan("▌")} ${this.styler.bold(this.styler.brightCyan(content))}`;
      }
      if (level === 2) {
        return this.styler.bold(this.styler.cyan(`## ${content}`));
      }
      if (level === 3) {
        return this.styler.bold(this.styler.blue(`### ${content}`));
      }
      return this.styler.bold(content);
    }

    // Blockquote
    const quoteMatch = line.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      const body = formatInlineMarkdown(quoteMatch[1] ?? "", this.styler);
      return `${this.styler.gray("┃")} ${this.styler.italic(this.styler.dim(body))}`;
    }

    // Task checkbox list item
    const taskMatch = line.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/);
    if (taskMatch) {
      const indent = taskMatch[1] ?? "";
      const checked = (taskMatch[2] ?? "").toLowerCase() === "x";
      const box = checked ? this.styler.green("☑") : this.styler.gray("☐");
      return `${indent}${box} ${formatInlineMarkdown(taskMatch[3] ?? "", this.styler)}`;
    }

    // Unordered list item
    const ulMatch = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (ulMatch) {
      const indent = ulMatch[1] ?? "";
      return `${indent}${this.styler.cyan("•")} ${formatInlineMarkdown(ulMatch[2] ?? "", this.styler)}`;
    }

    // Ordered list item
    const olMatch = line.match(/^(\s*)(\d+\.)\s+(.*)$/);
    if (olMatch) {
      const indent = olMatch[1] ?? "";
      const num = olMatch[2] ?? "1.";
      return `${indent}${this.styler.cyan(num)} ${formatInlineMarkdown(olMatch[3] ?? "", this.styler)}`;
    }

    return formatInlineMarkdown(line, this.styler);
  }
}

/**
 * Convenience helper to render a full Markdown document for terminal output.
 */
export function renderTerminalMarkdown(
  markdown: string,
  options?: StreamingMarkdownOptions,
): string {
  const renderer = new StreamingMarkdownRenderer(options);
  return `${renderer.push(markdown)}${renderer.flush()}`;
}
