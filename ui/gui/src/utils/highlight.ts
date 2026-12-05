import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import makefile from "highlight.js/lib/languages/makefile";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { createElement, type ReactNode } from "react";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("csharp", csharp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("go", go);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("kotlin", kotlin);
hljs.registerLanguage("makefile", makefile);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("php", php);
hljs.registerLanguage("plaintext", plaintext);
hljs.registerLanguage("python", python);
hljs.registerLanguage("ruby", ruby);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("scss", scss);
hljs.registerLanguage("shell", shell);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("swift", swift);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

const ALIAS_TO_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  json: "json",
  jsonc: "json",
  py: "python",
  python: "python",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  shell: "shell",
  console: "shell",
  css: "css",
  scss: "scss",
  less: "scss",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  vue: "xml",
  svelte: "xml",
  sql: "sql",
  go: "go",
  rs: "rust",
  rust: "rust",
  java: "java",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  csharp: "csharp",
  yml: "yaml",
  yaml: "yaml",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  dockerfile: "dockerfile",
  docker: "dockerfile",
  diff: "diff",
  patch: "diff",
  toml: "ini",
  ini: "ini",
  env: "ini",
  conf: "ini",
  cfg: "ini",
  php: "php",
  rb: "ruby",
  ruby: "ruby",
  kt: "kotlin",
  kts: "kotlin",
  kotlin: "kotlin",
  swift: "swift",
  makefile: "makefile",
  mk: "makefile",
  text: "plaintext",
  txt: "plaintext",
  plaintext: "plaintext",
};

const MAX_HIGHLIGHT_CHARS = 180_000;

export function resolveHighlightLanguage(langOrPath?: string): string | null {
  if (!langOrPath) return null;
  const trimmed = langOrPath.trim().toLowerCase();
  if (!trimmed) return null;

  const direct = ALIAS_TO_LANG[trimmed];
  if (direct) return direct;

  // Extract filename / extension when a path is passed
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  if (base.startsWith(".env")) return "ini";

  const dotIdx = base.lastIndexOf(".");
  if (dotIdx >= 0 && dotIdx < base.length - 1) {
    const ext = base.slice(dotIdx + 1);
    if (ALIAS_TO_LANG[ext]) return ALIAS_TO_LANG[ext];
  }

  return hljs.getLanguage(trimmed) ? trimmed : null;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

interface FlatToken {
  text: string;
  className: string | null;
}

/**
 * Parses highlight.js `<span class="...">` HTML output into flat styled text tokens
 * without ever using `dangerouslySetInnerHTML`.
 */
function parseHljsHtml(html: string): FlatToken[] {
  const tokens: FlatToken[] = [];
  const classStack: string[] = [];
  const tagRegex = /<span class="([^"]+)">|<\/span>/g;
  let lastIndex = 0;

  let match = tagRegex.exec(html);
  while (match !== null) {
    if (match.index > lastIndex) {
      const text = decodeHtmlEntities(html.slice(lastIndex, match.index));
      if (text) {
        tokens.push({
          text,
          className: classStack.length > 0 ? classStack.join(" ") : null,
        });
      }
    }
    if (match[1]) {
      classStack.push(match[1]);
    } else {
      classStack.pop();
    }
    lastIndex = match.index + match[0].length;
    match = tagRegex.exec(html);
  }

  if (lastIndex < html.length) {
    const text = decodeHtmlEntities(html.slice(lastIndex));
    if (text) {
      tokens.push({
        text,
        className: classStack.length > 0 ? classStack.join(" ") : null,
      });
    }
  }

  return tokens;
}

function runHighlight(
  code: string,
  langOrPath?: string,
): { tokens: FlatToken[]; language: string } {
  const resolved = resolveHighlightLanguage(langOrPath);
  if (code.length > MAX_HIGHLIGHT_CHARS || resolved === "plaintext") {
    return {
      tokens: [{ text: code, className: null }],
      language: resolved ?? "plaintext",
    };
  }

  try {
    if (resolved) {
      const res = hljs.highlight(code, { language: resolved, ignoreIllegals: true });
      return {
        tokens: parseHljsHtml(res.value),
        language: resolved,
      };
    }
    const auto = hljs.highlightAuto(code);
    return {
      tokens: parseHljsHtml(auto.value),
      language: auto.language ?? "plaintext",
    };
  } catch {
    return {
      tokens: [{ text: code, className: null }],
      language: resolved ?? "plaintext",
    };
  }
}

/**
 * Highlights source code into safe React nodes for inline `<pre><code>` blocks.
 */
export function highlightToNodes(
  code: string,
  langOrPath?: string,
): { nodes: ReactNode[]; language: string } {
  const { tokens, language } = runHighlight(code, langOrPath);
  let key = 0;
  const nodes: ReactNode[] = tokens.map((tok) =>
    tok.className
      ? createElement("span", { key: `h-${key++}`, className: tok.className }, tok.text)
      : tok.text,
  );
  return { nodes, language };
}

/**
 * Highlights source code and splits tokens cleanly by line for line-numbered code viewers.
 */
export function highlightLines(
  code: string,
  langOrPath?: string,
): { lines: Array<{ lineNo: number; nodes: ReactNode[] }>; language: string } {
  const { tokens, language } = runHighlight(code, langOrPath);
  const lines: Array<{ lineNo: number; nodes: ReactNode[] }> = [{ lineNo: 1, nodes: [] }];
  let key = 0;

  for (const tok of tokens) {
    const parts = tok.text.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) {
        lines.push({ lineNo: lines.length + 1, nodes: [] });
      }
      const part = parts[i];
      if (!part) continue;
      const current = lines[lines.length - 1];
      if (!current) continue;
      current.nodes.push(
        tok.className
          ? createElement("span", { key: `l-${key++}`, className: tok.className }, part)
          : part,
      );
    }
  }

  return { lines, language };
}
