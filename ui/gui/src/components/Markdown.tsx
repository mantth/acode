import { memo, type ReactNode, useMemo, useState } from "react";
import { highlightToNodes } from "../utils/highlight";
import { CheckIcon, CopyIcon } from "./Icons";

interface CodeBlockProps {
  lang: string;
  code: string;
  copyLabel: string;
  copiedLabel: string;
}

function CodeBlock({ lang, code, copyLabel, copiedLabel }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const highlighted = useMemo(() => highlightToNodes(code, lang), [code, lang]);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div className="md-codeblock">
      <div className="md-codeblock-header">
        <span className="md-codeblock-lang">{lang || highlighted.language || "text"}</span>
        <button
          type="button"
          className="icon-btn compact-icon-btn"
          title={copied ? copiedLabel : copyLabel}
          aria-label={copied ? copiedLabel : copyLabel}
          onClick={handleCopy}
        >
          {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
        </button>
      </div>
      <pre className="md-pre hljs">
        <code>{highlighted.nodes}</code>
      </pre>
    </div>
  );
}

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|<br\s*\/?>)/gi;
  let lastIndex = 0;
  let match: RegExpExecArray | null = pattern.exec(text);
  let key = 0;

  while (match !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code key={`c-${key++}`} className="md-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (
      (token.startsWith("**") && token.endsWith("**")) ||
      (token.startsWith("__") && token.endsWith("__"))
    ) {
      nodes.push(<strong key={`b-${key++}`}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      nodes.push(<del key={`d-${key++}`}>{token.slice(2, -2)}</del>);
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={`i-${key++}`}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith("[") && match[2] && match[3]) {
      nodes.push(
        <a key={`a-${key++}`} href={match[3]} target="_blank" rel="noreferrer" className="md-link">
          {match[2]}
        </a>,
      );
    } else if (/^<br\s*\/?>$/i.test(token)) {
      nodes.push(<br key={`br-${key++}`} />);
    } else {
      nodes.push(token);
    }
    lastIndex = match.index + token.length;
    match = pattern.exec(text);
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

type TableAlignment = "left" | "center" | "right" | undefined;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let idx = 0; idx < trimmed.length; idx++) {
    const ch = trimmed[idx];
    if (ch === "\\" && trimmed[idx + 1] === "|") {
      current += "|";
      idx++;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string): TableAlignment[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return null;

  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) {
      return null;
    }
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) alignments.push("center");
    else if (right) alignments.push("right");
    else if (left) alignments.push("left");
    else alignments.push(undefined);
  }
  return alignments;
}

function isTableStart(lines: string[], index: number): boolean {
  const headerLine = lines[index] ?? "";
  const separatorLine = lines[index + 1] ?? "";
  if (!headerLine.includes("|")) return false;
  return parseTableAlignments(separatorLine) !== null;
}

interface MarkdownProps {
  content: string;
  copyLabel?: string;
  copiedLabel?: string;
}

/**
 * Lightweight, zero-dependency safe Markdown renderer for streaming agent output.
 */
export const Markdown = memo(function Markdown({
  content,
  copyLabel = "Copy",
  copiedLabel = "Copied",
}: MarkdownProps) {
  const blocks: ReactNode[] = [];
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    // Fenced code block (supports info strings with spaces/symbols, excluding single-line inline ```code```)
    const fenceMatch = line.match(/^```([^\n`]*)$/);
    if (fenceMatch) {
      const lang = (fenceMatch[1] ?? "").trim().split(/\s+/)[0] ?? "";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <CodeBlock
          key={`cb-${key++}`}
          lang={lang}
          code={codeLines.join("\n")}
          copyLabel={copyLabel}
          copiedLabel={copiedLabel}
        />,
      );
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch?.[1] && headingMatch[2]) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      if (level === 1) blocks.push(<h1 key={`h-${key++}`}>{renderInline(text)}</h1>);
      else if (level === 2) blocks.push(<h2 key={`h-${key++}`}>{renderInline(text)}</h2>);
      else if (level === 3) blocks.push(<h3 key={`h-${key++}`}>{renderInline(text)}</h3>);
      else blocks.push(<h4 key={`h-${key++}`}>{renderInline(text)}</h4>);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      blocks.push(<hr key={`hr-${key++}`} className="md-hr" />);
      i++;
      continue;
    }

    // Blockquote
    if (line.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").startsWith(">")) {
        quoteLines.push((lines[i] ?? "").replace(/^>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote key={`q-${key++}`} className="md-quote">
          {renderInline(quoteLines.join("\n"))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: Array<{ id: string; text: string }> = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
        items.push({
          id: `ul-item-${key++}`,
          text: (lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""),
        });
        i++;
      }
      blocks.push(
        <ul key={`ul-${key++}`} className="md-list">
          {items.map((item) => (
            <li key={item.id}>{renderInline(item.text)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: Array<{ id: string; text: string }> = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
        items.push({
          id: `ol-item-${key++}`,
          text: (lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""),
        });
        i++;
      }
      blocks.push(
        <ol key={`ol-${key++}`} className="md-list">
          {items.map((item) => (
            <li key={item.id}>{renderInline(item.text)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // GFM Table
    if (isTableStart(lines, i)) {
      const alignments = parseTableAlignments(lines[i + 1] ?? "") ?? [];
      const rawHeaders = splitTableRow(line);
      const colCount = Math.max(rawHeaders.length, alignments.length);
      const headers = Array.from({ length: colCount }, (_, col) => ({
        id: `th-${key++}`,
        text: rawHeaders[col] ?? "",
        align: alignments[col],
      }));
      i += 2;

      const bodyRows: Array<{
        id: string;
        cells: Array<{ id: string; text: string; align: TableAlignment }>;
      }> = [];
      while (i < lines.length) {
        const rowLine = lines[i] ?? "";
        if (
          !rowLine.trim() ||
          !rowLine.includes("|") ||
          rowLine.startsWith("```") ||
          /^(#{1,4})\s+/.test(rowLine) ||
          rowLine.startsWith(">") ||
          /^\s*[-*+]\s+/.test(rowLine) ||
          /^\s*\d+\.\s+/.test(rowLine)
        ) {
          break;
        }
        const rawCells = splitTableRow(rowLine);
        bodyRows.push({
          id: `tr-${key++}`,
          cells: Array.from({ length: colCount }, (_, col) => ({
            id: `td-${key++}`,
            text: rawCells[col] ?? "",
            align: alignments[col],
          })),
        });
        i++;
      }

      blocks.push(
        <div key={`tbl-${key++}`} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((cell) => (
                  <th key={cell.id} style={cell.align ? { textAlign: cell.align } : undefined}>
                    {renderInline(cell.text)}
                  </th>
                ))}
              </tr>
            </thead>
            {bodyRows.length > 0 && (
              <tbody>
                {bodyRows.map((row) => (
                  <tr key={row.id}>
                    {row.cells.map((cell) => (
                      <td key={cell.id} style={cell.align ? { textAlign: cell.align } : undefined}>
                        {renderInline(cell.text)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>,
      );
      continue;
    }

    // Paragraph (always consume at least one line to guarantee loop termination)
    const paraLines: string[] = [line];
    i++;
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !/^```([^\n`]*)$/.test(lines[i] ?? "") &&
      !/^(#{1,4})\s+.+$/.test(lines[i] ?? "") &&
      !/^(-{3,}|\*{3,})$/.test((lines[i] ?? "").trim()) &&
      !(lines[i] ?? "").startsWith(">") &&
      !/^\s*[-*+]\s+/.test(lines[i] ?? "") &&
      !/^\s*\d+\.\s+/.test(lines[i] ?? "") &&
      !isTableStart(lines, i)
    ) {
      paraLines.push(lines[i] ?? "");
      i++;
    }

    blocks.push(
      <p key={`p-${key++}`} className="md-p">
        {renderInline(paraLines.join("\n"))}
      </p>,
    );
  }

  return <div className="md-body">{blocks}</div>;
});
