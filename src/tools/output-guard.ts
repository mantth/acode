import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface OutputGuardOptions {
  maxBytes: number;
  maxLines: number;
  scratchDir: string;
  toolCallId: string;
  toolName: string;
  /**
   * When false, truncates oversized output in-place without writing a duplicate scratch artifact
   * to disk (e.g. for `read`, whose source file is already on disk). Defaults to true.
   */
  persistArtifact?: boolean;
}

export interface GuardedOutput {
  content: string;
  truncated: boolean;
  artifactPath?: string;
}

/**
 * Protects the context window from oversized tool outputs (inspired by pi & Claude Code).
 * When output exceeds maxBytes or maxLines, returns a head+tail preview and (unless
 * `persistArtifact` is false) writes the full text to a session-isolated scratch file
 * with the file path for targeted inspection.
 */
export function guardToolOutput(raw: string, options: OutputGuardOptions): GuardedOutput {
  const totalBytes = Buffer.byteLength(raw, "utf8");
  const lines = raw.split("\n");
  const totalLines = lines.length;

  if (totalBytes <= options.maxBytes && totalLines <= options.maxLines) {
    return { content: raw, truncated: false };
  }

  let artifactPath: string | undefined;
  if (options.persistArtifact !== false) {
    mkdirSync(options.scratchDir, { recursive: true });
    const safeName = options.toolName.replace(/[^a-zA-Z0-9_-]/g, "_");
    const safeId = options.toolCallId.replace(/[^a-zA-Z0-9_-]/g, "_");
    artifactPath = join(options.scratchDir, `${safeName}_${safeId}.txt`);
    writeFileSync(artifactPath, raw, "utf8");
  }

  const headLinesCount = Math.max(10, Math.floor(options.maxLines * 0.6));
  const tailLinesCount = Math.max(5, Math.floor(options.maxLines * 0.25));

  let preview: string;
  if (totalLines > headLinesCount + tailLinesCount) {
    const head = lines.slice(0, headLinesCount).join("\n");
    const tail = lines.slice(totalLines - tailLinesCount).join("\n");
    const omitted = totalLines - headLinesCount - tailLinesCount;
    preview = `${head}\n\n... [${omitted} lines omitted] ...\n\n${tail}`;
  } else {
    preview = raw;
  }

  // Enforce hard byte cap on preview as well (e.g. single minified line)
  if (Buffer.byteLength(preview, "utf8") > options.maxBytes) {
    const headBudget = Math.floor(options.maxBytes * 0.65);
    const tailBudget = Math.floor(options.maxBytes * 0.25);
    const buf = Buffer.from(preview, "utf8");
    const headStr = buf.subarray(0, headBudget).toString("utf8");
    const tailStr = buf.subarray(Math.max(headBudget, buf.length - tailBudget)).toString("utf8");
    preview = `${headStr}\n\n... [bytes omitted] ...\n\n${tailStr}`;
  }

  const notice = artifactPath
    ? `\n\n[Output truncated: ${totalLines} lines / ${totalBytes} bytes. ` +
      `Full output saved to: ${artifactPath}. Use the read tool with offset/limit to inspect specific sections.]`
    : `\n\n[Output truncated: ${totalLines} lines / ${totalBytes} bytes. ` +
      `Re-run ${options.toolName} with a narrower offset/limit to inspect specific sections of the source file.]`;

  return {
    content: `${preview}${notice}`,
    truncated: true,
    ...(artifactPath ? { artifactPath } : {}),
  };
}
