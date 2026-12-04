import { type ReactNode, useState } from "react";
import { CheckIcon, CopyIcon } from "./Icons";

interface CodeBlockProps {
  lang: string;
  code: string;
  copyLabel: string;
  copiedLabel: string;
}

function CodeBlock({ lang, code, copyLabel, copiedLabel }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div className="md-codeblock">
      <div className="md-codeblock-header">
        <span className="md-codeblock-lang">{lang || "text"}</span>
        <button type="button" className="icon-text-btn" onClick={handleCopy}>
          {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
          <span>{copied ? copiedLabel : copyLabel}</span>
        </button>
      </div>
      <pre className="md-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))/g;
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
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={`i-${key++}`}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith("[") && match[2] && match[3]) {
      nodes.push(
        <a key={`a-${key++}`} href={match[3]} target="_blank" rel="noreferrer" className="md-link">
          {match[2]}
        </a>,
      );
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

interface MarkdownProps {
  content: string;
  copyLabel?: string;
  copiedLabel?: string;
}

/**
 * Lightweight, zero-dependency safe Markdown renderer for streaming agent output.
 */
export function Markdown({ content, copyLabel = "Copy", copiedLabel = "Copied" }: MarkdownProps) {
  const blocks: ReactNode[] = [];
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    // Fenced code block
    const fenceMatch = line.match(/^```([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? "";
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

    // Paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !(lines[i] ?? "").startsWith("```") &&
      !/^(#{1,4})\s+/.test(lines[i] ?? "") &&
      !(lines[i] ?? "").startsWith(">") &&
      !/^\s*[-*+]\s+/.test(lines[i] ?? "") &&
      !/^\s*\d+\.\s+/.test(lines[i] ?? "")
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
}
